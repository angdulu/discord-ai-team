const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const { isContextOverflow } = require("./context-status");
const { loadHistory } = require("./session-history");

const MAX_RECENT_PER_CHANNEL = 30;
const MAX_ARCHIVED_PER_CHANNEL = 50;
const SSE_KEEPALIVE_MS = 25000;
const DEFAULT_PORTS = { claude: 3101, gemini: 3102, codex: 3103, chatgpt: 3103 };

function isTailscaleIp(host) {
  const value = String(host || "").trim().toLowerCase();
  const v4 = value.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const octets = v4.slice(1).map(Number);
    if (octets.some((n) => n < 0 || n > 255)) return false;
    // Tailscale IPv4 uses CGNAT 100.64.0.0/10 (100.64.0.0 - 100.127.255.255)
    return octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127;
  }
  return value.startsWith("fd7a:115c:a1e0:");
}

function isLoopbackHost(host) {
  const value = String(host || "").trim().toLowerCase();
  if (value === "localhost" || value === "::1" || value === "0:0:0:0:0:0:0:1") return true;
  const v4 = value.match(/^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!v4) return false;
  return v4.slice(1).map(Number).every((n) => n >= 0 && n <= 255);
}

function isAllowedBindHost(host) {
  return isLoopbackHost(host) || isTailscaleIp(host);
}

function detectTailscaleIp(interfaces = os.networkInterfaces()) {
  let ipv6Fallback = null;
  for (const entries of Object.values(interfaces || {})) {
    for (const info of entries || []) {
      if (!info || info.internal || !info.address) continue;
      if (isTailscaleIp(info.address)) {
        if (info.family === "IPv4" || info.family === 4) return info.address;
        if (!ipv6Fallback) ipv6Fallback = info.address;
      }
    }
  }
  return ipv6Fallback;
}

function defaultPortForBot(botKey, providerId) {
  return DEFAULT_PORTS[String(botKey || "").toLowerCase()]
    || DEFAULT_PORTS[String(providerId || "").toLowerCase()]
    || 3100;
}

function resolveWebUiConfig(env = process.env, { botKey = "", providerId = "", interfaces } = {}) {
  const rawEnabled = String(env.WEB_UI_ENABLED ?? "").trim().toLowerCase();
  const enabled = ["true", "1", "yes", "on"].includes(rawEnabled);

  let port = defaultPortForBot(botKey, providerId);
  const rawPort = String(env.WEB_UI_PORT ?? "").trim();
  if (rawPort !== "") {
    const parsed = Number(rawPort);
    if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
      throw new Error(`Invalid WEB_UI_PORT: "${rawPort}"`);
    }
    port = parsed;
  }

  const rawHost = String(env.WEB_UI_HOST ?? "").trim();
  let host = "127.0.0.1";
  let tailscaleFallback = false;
  if (rawHost && rawHost.toLowerCase() !== "localhost") {
    if (rawHost.toLowerCase() === "tailscale") {
      const detected = detectTailscaleIp(interfaces);
      if (detected) host = detected;
      else tailscaleFallback = true;
    } else {
      if (!isAllowedBindHost(rawHost)) {
        throw new Error(`Refusing to bind Web UI to non-local/non-Tailscale host "${rawHost}"`);
      }
      host = rawHost;
    }
  }

  const archiveDir = String(env.ARCHIVE_DIR || "").trim() || "";
  return { enabled, host, port, archiveDir, tailscaleFallback };
}

function readJsonSafe(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    return data && typeof data === "object" && !Array.isArray(data) ? data : {};
  } catch {
    return {};
  }
}

function listBotNames(stateDir) {
  const agents = readJsonSafe(path.join(stateDir, "agents.json"));
  const names = {};
  for (const [key, info] of Object.entries(agents)) {
    if (info && typeof info === "object" && info.name) names[key] = String(info.name);
  }
  return names;
}

function readArchivedTurns(archiveDir, channelId, limit = MAX_ARCHIVED_PER_CHANNEL) {
  if (!archiveDir || !channelId) return [];
  let files;
  try {
    files = fs.readdirSync(archiveDir)
      .filter((name) => /^\d{4}-\d{2}\.jsonl$/.test(name))
      .sort()
      .reverse()
      .slice(0, 3);
  } catch {
    return [];
  }
  const matches = [];
  for (const file of files) {
    let content;
    try { content = fs.readFileSync(path.join(archiveDir, file), "utf8"); } catch { continue; }
    const lines = content.split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line) continue;
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      if (String(row.channelId || "") !== String(channelId)) continue;
      matches.push({
        ts: row.ts || null,
        bot: row.bot || "",
        name: row.name || row.bot || "Agent",
        author: row.author || "",
        authorIsBot: Boolean(row.authorIsBot),
        request: String(row.request || ""),
        reply: String(row.reply || ""),
      });
      if (matches.length >= limit) break;
    }
    if (matches.length >= limit) break;
  }
  return matches.reverse();
}

function readStateOverview(stateDir, { activeTurns = [], recentByChannel = new Map(), selfBotKey = "", selfBotName = "" } = {}) {
  const botNames = listBotNames(stateDir);
  if (selfBotKey && selfBotName && !botNames[selfBotKey]) botNames[selfBotKey] = selfBotName;

  let entries = [];
  try { entries = fs.readdirSync(stateDir); } catch { entries = []; }

  const sessionsByBot = {};
  const channels = new Map();

  const ensureChannel = (channelId, channelName = "") => {
    const id = String(channelId);
    if (!channels.has(id)) {
      channels.set(id, {
        channelId: id,
        channelName: channelName || id,
        bots: new Set(),
        activeSessions: {},
        historyCount: 0,
        lastUpdatedAt: 0,
        liveCount: 0,
        contextByBot: {},
      });
    }
    const ch = channels.get(id);
    if (channelName && (ch.channelName === id || ch.channelName === "Previous conversation")) {
      ch.channelName = channelName;
    }
    return ch;
  };

  for (const file of entries) {
    const sm = file.match(/^([a-z0-9_-]+)\.sessions\.json$/i);
    if (sm) {
      const botKey = sm[1];
      const data = readJsonSafe(path.join(stateDir, file));
      sessionsByBot[botKey] = data;
      for (const [channelId, sessionId] of Object.entries(data)) {
        if (!channelId || !sessionId) continue;
        const ch = ensureChannel(channelId);
        ch.bots.add(botKey);
        ch.activeSessions[botKey] = sessionId;
      }
      continue;
    }
    const cm = file.match(/^([a-z0-9_-]+)\.context\.json$/i);
    if (cm) {
      const botKey = cm[1];
      const data = readJsonSafe(path.join(stateDir, file));
      for (const [channelId, ctx] of Object.entries(data)) {
        if (!channelId || !ctx || typeof ctx !== "object") continue;
        const ch = ensureChannel(channelId);
        ch.contextByBot[botKey] = ctx;
      }
    }
  }

  const historyEntriesByChannel = new Map();
  for (const file of entries) {
    const hm = file.match(/^([a-z0-9_-]+)\.history\.json$/i);
    if (!hm) continue;
    const botKey = hm[1];
    const history = loadHistory(path.join(stateDir, file));
    for (const item of Object.values(history)) {
      if (!item || !item.id || !item.channelId) continue;
      const ch = ensureChannel(item.channelId, item.channelName);
      ch.bots.add(botKey);
      ch.historyCount += 1;
      const updatedAt = Number(item.updatedAt) || 0;
      if (updatedAt > ch.lastUpdatedAt) ch.lastUpdatedAt = updatedAt;
      if (!historyEntriesByChannel.has(ch.channelId)) historyEntriesByChannel.set(ch.channelId, []);
      historyEntriesByChannel.get(ch.channelId).push({
        id: item.id,
        botKey,
        botName: botNames[botKey] || botKey,
        channelId: String(item.channelId),
        channelName: item.channelName || ch.channelName,
        title: item.title || "Previous conversation",
        updatedAt,
        isCurrent: sessionsByBot[botKey]?.[ch.channelId] === item.id,
      });
    }
  }

  for (const [channelId, list] of recentByChannel.entries()) {
    if (!list.length) continue;
    const latest = list[list.length - 1];
    const ch = ensureChannel(channelId, latest.channelName);
    if (latest.bot) ch.bots.add(latest.bot);
    const ts = latest.finishedAt || latest.startedAt || 0;
    if (ts > ch.lastUpdatedAt) ch.lastUpdatedAt = ts;
  }

  for (const turn of activeTurns) {
    const ch = ensureChannel(turn.channelId, turn.channelName);
    if (turn.bot) ch.bots.add(turn.bot);
    ch.liveCount += 1;
    if ((turn.startedAt || 0) > ch.lastUpdatedAt) ch.lastUpdatedAt = turn.startedAt;
  }

  const channelList = [...channels.values()]
    .map((ch) => ({
      channelId: ch.channelId,
      channelName: ch.channelName,
      bots: [...ch.bots].sort().map((key) => ({ key, name: botNames[key] || key })),
      activeSessions: ch.activeSessions,
      contextByBot: ch.contextByBot,
      historyCount: ch.historyCount,
      lastUpdatedAt: ch.lastUpdatedAt,
      liveCount: ch.liveCount,
    }))
    .sort((a, b) => (b.liveCount - a.liveCount) || (b.lastUpdatedAt - a.lastUpdatedAt) || a.channelName.localeCompare(b.channelName));

  return { botNames, channelList, historyEntriesByChannel };
}

function loadMarkdownScript() {
  const file = path.join(__dirname, "web-ui-markdown.js");
  return fs.readFileSync(file, "utf8").replace(/<\/script/gi, "<\\/script");
}

function renderHtmlPage({ botKey, botName, providerId }) {
  const markdownScript = loadMarkdownScript();
  const safeTitle = `${botName || botKey || "Bot"} · Read-Only Web UI`;
  const bootMeta = JSON.stringify({ botKey, botName, providerId }).replace(/</g, "\\u003c");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${safeTitle.replace(/[<>&"]/g, "")}</title>
<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/katex@0.18.9/dist/katex.min.css" crossorigin="anonymous">
<script defer src="https://cdn.jsdelivr.net/npm/katex@0.18.9/dist/katex.min.js" crossorigin="anonymous"><\/script>
<style>
  :root {
    --bg: #0f1117;
    --panel: #161922;
    --panel-2: #1d212d;
    --border: #2a3040;
    --text: #e6e9f0;
    --muted: #9aa3b2;
    --accent: #6ea8fe;
    --live: #3dd68c;
    --warn: #f5b971;
    --err: #f87171;
    --code-bg: #11131a;
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; height: 100%; background: var(--bg); color: var(--text);
    font: 14px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
  .app { display: grid; grid-template-columns: 300px 1fr; height: 100%; }
  .sidebar { border-right: 1px solid var(--border); background: var(--panel); display: flex; flex-direction: column; min-height: 0; }
  .side-head { padding: 14px 16px; border-bottom: 1px solid var(--border); display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  .brand { font-weight: 700; font-size: 15px; display: flex; align-items: center; gap: 8px; min-width: 0; }
  .badge { font-size: 11px; padding: 2px 7px; border-radius: 999px; border: 1px solid var(--border); color: var(--muted); background: var(--panel-2); white-space: nowrap; }
  .badge.live { color: var(--live); border-color: rgba(61, 214, 140, .35); }
  .badge.warn { color: var(--warn); border-color: rgba(245, 185, 113, .35); }
  .badge.err { color: var(--err); border-color: rgba(248, 113, 113, .35); }
  .search-wrap { padding: 10px 12px; border-bottom: 1px solid var(--border); }
  .search { width: 100%; background: var(--bg); color: var(--text); border: 1px solid var(--border); border-radius: 8px; padding: 7px 10px; font-size: 13px; }
  .channel-list { overflow-y: auto; flex: 1; padding: 6px; }
  .ch-item { width: 100%; text-align: left; background: transparent; color: inherit; border: 1px solid transparent;
    border-radius: 8px; padding: 9px 10px; cursor: pointer; display: grid; gap: 4px; margin-bottom: 4px; }
  .ch-item:hover { background: var(--panel-2); }
  .ch-item.active { background: var(--panel-2); border-color: var(--accent); }
  .ch-top { display: flex; align-items: center; justify-content: space-between; gap: 6px; font-weight: 600; }
  .ch-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .ch-sub { font-size: 12px; color: var(--muted); display: flex; gap: 6px; flex-wrap: wrap; align-items: center; }
  .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--live); display: inline-block; animation: pulse 1.4s infinite; }
  @keyframes pulse { 0%, 100% { opacity: 1; } 50% { opacity: .35; } }
  .main { display: flex; flex-direction: column; min-width: 0; min-height: 0; }
  .main-head { padding: 14px 20px; border-bottom: 1px solid var(--border); background: var(--panel);
    display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
  .menu-btn { display: none; background: var(--panel-2); color: var(--text); border: 1px solid var(--border); border-radius: 6px; padding: 5px 9px; cursor: pointer; }
  .content { flex: 1; overflow-y: auto; padding: 18px 22px; display: flex; flex-direction: column; gap: 18px; }
  .section-title { font-size: 12px; font-weight: 700; text-transform: uppercase; letter-spacing: .06em; color: var(--muted); margin: 0 0 8px; }
  .card { background: var(--panel); border: 1px solid var(--border); border-radius: 10px; padding: 14px 16px; }
  .card.live-card { border-color: rgba(61, 214, 140, .45); }
  .card.err-card { border-color: rgba(248, 113, 113, .45); }
  .card-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; margin-bottom: 10px; }
  .prompt-box { background: var(--panel-2); border-left: 3px solid var(--accent); padding: 8px 12px; border-radius: 6px; margin-bottom: 10px; white-space: pre-wrap; overflow-wrap: anywhere; }
  details.thought { margin: 8px 0 12px; background: var(--code-bg); border: 1px solid var(--border); border-radius: 8px; padding: 6px 10px; }
  details.thought summary { cursor: pointer; color: var(--muted); font-size: 12px; font-weight: 600; }
  .thought-body { margin-top: 8px; color: var(--muted); font-size: 13px; white-space: pre-wrap; overflow-wrap: anywhere; }
  .md-body { overflow-wrap: anywhere; }
  .md-body h1, .md-body h2, .md-body h3, .md-body h4 { margin: 14px 0 8px; line-height: 1.3; }
  .md-body p { margin: 8px 0; }
  .md-body ul, .md-body ol { margin: 8px 0; padding-left: 22px; }
  .md-body blockquote { margin: 8px 0; padding: 6px 12px; border-left: 3px solid var(--border); color: var(--muted); background: rgba(255,255,255,.02); }
  .md-body a { color: var(--accent); }
  .md-body code { background: var(--code-bg); padding: 1px 5px; border-radius: 4px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12.5px; }
  .code-wrap { margin: 10px 0; border: 1px solid var(--border); border-radius: 8px; overflow: hidden; background: var(--code-bg); }
  .code-head { display: flex; justify-content: space-between; align-items: center; padding: 5px 10px; border-bottom: 1px solid var(--border); font-size: 11px; color: var(--muted); background: rgba(255,255,255,.02); }
  .copy-btn { background: var(--panel-2); color: var(--text); border: 1px solid var(--border); border-radius: 5px; padding: 2px 8px; font-size: 11px; cursor: pointer; }
  .code-wrap pre { margin: 0; padding: 10px 12px; overflow-x: auto; }
  .code-wrap pre code { background: transparent; padding: 0; }
  .table-scroll { overflow-x: auto; max-width: 100%; margin: 10px 0; border: 1px solid var(--border); border-radius: 8px; }
  .table-scroll table { width: 100%; border-collapse: collapse; font-size: 13px; }
  .table-scroll th, .table-scroll td { padding: 8px 11px; border-bottom: 1px solid var(--border); vertical-align: top; }
  .table-scroll th { background: var(--panel-2); font-weight: 600; text-align: left; }
  .table-scroll tbody tr:last-child td { border-bottom: 0; }
  .math-block { overflow-x: auto; padding: 8px 0; text-align: center; }
  .math-frac { display: inline-flex; flex-direction: column; align-items: center; vertical-align: middle; margin: 0 2px; font-size: .9em; }
  .math-num { border-bottom: 1px solid currentColor; padding: 0 3px; }
  .math-den { padding: 0 3px; }
  .math-rad { border-top: 1px solid currentColor; padding: 0 2px; }
  .history-grid { display: grid; gap: 8px; }
  .history-row { display: flex; align-items: baseline; justify-content: space-between; gap: 10px; padding: 9px 11px; border: 1px solid var(--border); border-radius: 8px; background: var(--panel-2); }
  .history-title { font-weight: 500; overflow-wrap: anywhere; }
  .empty { color: var(--muted); font-size: 13px; padding: 12px 0; }
  @media (max-width: 820px) {
    .app { grid-template-columns: 1fr; }
    .sidebar { display: none; position: fixed; inset: 0 auto 0 0; width: 84vw; max-width: 320px; z-index: 20; }
    .sidebar.open { display: flex; }
    .menu-btn { display: inline-block; }
  }
</style>
</head>
<body>
<div class="app">
  <aside class="sidebar" id="sidebar">
    <div class="side-head">
      <div class="brand"><span id="bot-name">Bot</span><span class="badge" id="ro-badge">Read-only</span></div>
      <span class="badge" id="sse-status">Connecting</span>
    </div>
    <div class="search-wrap"><input class="search" id="channel-search" type="search" placeholder="Filter channels…"></div>
    <div class="channel-list" id="channel-list"></div>
  </aside>
  <main class="main">
    <header class="main-head">
      <div style="display:flex;align-items:center;gap:10px;min-width:0;">
        <button class="menu-btn" id="menu-btn" type="button">Channels</button>
        <div>
          <div style="font-weight:700;font-size:16px;" id="active-channel-title">Select a channel</div>
          <div style="font-size:12px;color:var(--muted);" id="active-channel-meta"></div>
        </div>
      </div>
      <div id="active-context-badges" style="display:flex;gap:6px;flex-wrap:wrap;"></div>
    </header>
    <div class="content" id="main-content">
      <div class="empty">Select a channel on the left to watch live turns via SSE and inspect past conversations from <code>state/*.history.json</code>.</div>
    </div>
  </main>
</div>
<script>${markdownScript}<\/script>
<script>
(() => {
  const META = ${bootMeta};
  const { escapeHtml, renderMarkdown, renderMathInElement } = window.WebUiMarkdown;
  const state = {
    channels: [],
    selectedChannelId: new URLSearchParams(location.search).get("channel") || "",
    channelData: null,
    liveTurns: new Map(),
    eventSource: null,
  };

  const botNameEl = document.getElementById("bot-name");
  const sseStatusEl = document.getElementById("sse-status");
  const channelListEl = document.getElementById("channel-list");
  const searchEl = document.getElementById("channel-search");
  const mainContentEl = document.getElementById("main-content");
  const titleEl = document.getElementById("active-channel-title");
  const metaEl = document.getElementById("active-channel-meta");
  const ctxBadgesEl = document.getElementById("active-context-badges");
  const sidebarEl = document.getElementById("sidebar");

  botNameEl.textContent = META.botName || META.botKey || "Bot";
  document.getElementById("menu-btn").addEventListener("click", () => sidebarEl.classList.toggle("open"));

  function fmtTime(ms) {
    if (!ms) return "";
    try { return new Date(ms).toLocaleString(); } catch { return ""; }
  }

  function renderChannelList() {
    const query = searchEl.value.trim().toLowerCase();
    const filtered = state.channels.filter((ch) =>
      !query || ch.channelName.toLowerCase().includes(query) || ch.channelId.includes(query)
    );
    if (!filtered.length) {
      channelListEl.innerHTML = '<div class="empty" style="padding:12px;">No matching channels.</div>';
      return;
    }
    channelListEl.innerHTML = filtered.map((ch) => {
      const active = ch.channelId === state.selectedChannelId ? " active" : "";
      const hasLive = ch.liveCount > 0 || [...state.liveTurns.values()].some((t) => t.channelId === ch.channelId && t.status === "running");
      const bots = (ch.bots || []).map((b) => escapeHtml(b.name)).join(", ");
      return '<button type="button" class="ch-item' + active + '" data-channel-id="' + escapeHtml(ch.channelId) + '">' +
        '<div class="ch-top"><span class="ch-name">' + (ch.channelName === "DM" ? "DM" : "#" + escapeHtml(ch.channelName)) + '</span>' +
        (hasLive ? '<span class="dot" title="Live turn"></span>' : '<span class="badge">' + ch.historyCount + '</span>') +
        '</div>' +
        '<div class="ch-sub"><span>' + (bots || "No history") + '</span><span>·</span><span>' + escapeHtml(ch.channelId) + '</span></div>' +
        '</button>';
    }).join("");
  }

  function renderTurnCard(turn, kind) {
    const isLive = turn.status === "running";
    const isErr = turn.status === "failed" || kind === "error";
    const cls = "card" + (isLive ? " live-card" : "") + (isErr ? " err-card" : "");
    const statusLabel = isLive ? (turn.toolStatus || "Thinking") : (turn.status || "completed");
    const badgeCls = isLive ? "badge live" : isErr ? "badge err" : "badge";
    const when = fmtTime(turn.finishedAt || turn.startedAt || turn.ts);
    const thoughtHtml = turn.thought
      ? '<details class="thought"' + (isLive ? " open" : "") + '><summary>Thought</summary><div class="thought-body">' + escapeHtml(turn.thought) + '</div></details>'
      : "";
    const requestHtml = turn.request
      ? '<div class="prompt-box">' + escapeHtml(turn.request) + '</div>'
      : "";
    const bodyText = isErr ? (turn.partialText || "") : (turn.text ?? turn.reply ?? "");
    const bodyHtml = bodyText ? '<div class="md-body">' + renderMarkdown(bodyText) + '</div>' : (isLive ? '<div class="empty">Waiting for response…</div>' : "");
    const errHtml = isErr && turn.errorDetail
      ? '<div class="prompt-box" style="border-left-color:var(--err);color:var(--err);margin-top:10px;">' + escapeHtml(turn.errorDetail) + '</div>'
      : "";
    return '<article class="' + cls + '" data-turn-id="' + escapeHtml(turn.turnId || "") + '">' +
      '<div class="card-head">' +
        '<div style="display:flex;align-items:center;gap:8px;"><strong>' + escapeHtml(turn.name || turn.bot || "Agent") + '</strong><span class="' + badgeCls + '">' + escapeHtml(statusLabel) + '</span></div>' +
        '<span style="font-size:12px;color:var(--muted);">' + escapeHtml(when) + '</span>' +
      '</div>' +
      requestHtml + thoughtHtml + bodyHtml + errHtml +
      '</article>';
  }

  function renderMain() {
    if (!state.selectedChannelId || !state.channelData) return;
    const data = state.channelData;
    titleEl.textContent = data.channelName === "DM" ? "DM" : "#" + (data.channelName || data.channelId);
    metaEl.textContent = "Channel ID: " + data.channelId;

    const ctxEntries = Object.entries(data.contextByBot || {});
    ctxBadgesEl.innerHTML = ctxEntries.map(([bot, ctx]) => {
      const pct = ctx.limit ? Math.round((ctx.used / ctx.limit) * 100) : null;
      return '<span class="badge' + (ctx.full ? " err" : "") + '">' + escapeHtml(bot) + (pct !== null ? " · " + pct + "% ctx" : "") + '</span>';
    }).join("");

    const liveForChannel = [...state.liveTurns.values()].filter((t) => t.channelId === state.selectedChannelId);
    const liveIds = new Set(liveForChannel.map((t) => t.turnId));
    const recentForChannel = (data.recentTurns || []).filter((t) => !liveIds.has(t.turnId));
    const archived = data.archivedTurns || [];
    const sessions = data.sessions || [];

    const streamCards = [
      ...archived.map((t) => renderTurnCard({ ...t, status: "archived" }, "archived")),
      ...recentForChannel.map((t) => renderTurnCard(t, t.status)),
      ...liveForChannel.map((t) => renderTurnCard(t, t.status)),
    ];

    const historyHtml = sessions.length
      ? '<div class="history-grid">' + sessions.map((s) =>
          '<div class="history-row">' +
            '<div><div class="history-title">' + escapeHtml(s.title) + '</div>' +
            '<div style="font-size:12px;color:var(--muted);">' + escapeHtml(s.botName || s.botKey) + ' · <code>' + escapeHtml(s.id) + '</code></div></div>' +
            '<div style="display:flex;gap:6px;align-items:center;white-space:nowrap;">' +
              (s.isCurrent ? '<span class="badge live">Current</span>' : "") +
              '<span style="font-size:12px;color:var(--muted);">' + escapeHtml(fmtTime(s.updatedAt)) + '</span>' +
            '</div>' +
          '</div>'
        ).join("") + '</div>'
      : '<div class="empty">No entries for this channel in <code>state/*.history.json</code> yet.</div>';

    mainContentEl.innerHTML =
      '<section><h2 class="section-title">Live &amp; Recent Turns</h2>' +
        (streamCards.length ? '<div style="display:grid;gap:12px;">' + streamCards.join("") + '</div>' : '<div class="empty">No live or archived turn output for this channel yet. Mention the bot in Discord to stream its reply here via SSE.</div>') +
      '</section>' +
      '<section><h2 class="section-title">Past Conversations (state/*.history.json)</h2>' + historyHtml + '</section>';

    renderMathInElement(mainContentEl);
  }

  mainContentEl.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-copy-code]");
    if (!btn) return;
    const pre = btn.closest(".code-wrap")?.querySelector("pre code");
    if (!pre || !navigator.clipboard) return;
    navigator.clipboard.writeText(pre.textContent || "").then(() => {
      btn.textContent = "Copied";
      setTimeout(() => { btn.textContent = "Copy"; }, 1200);
    }).catch(() => {});
  });

  channelListEl.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-channel-id]");
    if (!btn) return;
    selectChannel(btn.getAttribute("data-channel-id"));
    sidebarEl.classList.remove("open");
  });

  searchEl.addEventListener("input", renderChannelList);

  async function refreshState() {
    const res = await fetch("/api/state");
    if (!res.ok) return;
    const data = await res.json();
    state.channels = data.channels || [];
    if (!state.selectedChannelId && state.channels.length) {
      state.selectedChannelId = state.channels[0].channelId;
    }
    renderChannelList();
  }

  async function loadChannel(channelId) {
    if (!channelId) return;
    const res = await fetch("/api/channels/" + encodeURIComponent(channelId));
    if (!res.ok) return;
    state.channelData = await res.json();
    for (const live of state.channelData.liveTurns || []) {
      state.liveTurns.set(live.turnId, live);
    }
    renderMain();
  }

  function connectSse(channelId) {
    if (state.eventSource) { state.eventSource.close(); state.eventSource = null; }
    const url = channelId ? "/api/events?channelId=" + encodeURIComponent(channelId) : "/api/events";
    const es = new EventSource(url);
    state.eventSource = es;
    sseStatusEl.textContent = "Connecting";
    sseStatusEl.className = "badge warn";

    es.addEventListener("open", () => {
      sseStatusEl.textContent = "Live SSE";
      sseStatusEl.className = "badge live";
    });
    es.addEventListener("error", () => {
      sseStatusEl.textContent = "Reconnecting";
      sseStatusEl.className = "badge warn";
    });
    es.addEventListener("snapshot", (ev) => {
      const payload = JSON.parse(ev.data);
      for (const turn of payload.turns || []) state.liveTurns.set(turn.turnId, turn);
      renderChannelList();
      renderMain();
    });
    es.addEventListener("turn_start", (ev) => {
      const payload = JSON.parse(ev.data);
      state.liveTurns.set(payload.turnId, { ...payload, status: "running", toolStatus: "Thinking", thought: "", text: "" });
      void refreshState();
      renderMain();
    });
    es.addEventListener("thought", (ev) => {
      const payload = JSON.parse(ev.data);
      const t = state.liveTurns.get(payload.turnId);
      if (!t) return;
      t.thought = payload.text || "";
      if (payload.request) t.request = payload.request;
      renderMain();
    });
    es.addEventListener("tool_status", (ev) => {
      const payload = JSON.parse(ev.data);
      const t = state.liveTurns.get(payload.turnId);
      if (!t) return;
      t.toolStatus = payload.label || "";
      if (payload.request) t.request = payload.request;
      renderMain();
    });
    es.addEventListener("text", (ev) => {
      const payload = JSON.parse(ev.data);
      const t = state.liveTurns.get(payload.turnId);
      if (!t) return;
      t.text = payload.text || "";
      if (payload.request) t.request = payload.request;
      renderMain();
    });
    es.addEventListener("done", (ev) => {
      const payload = JSON.parse(ev.data);
      if (payload.skipped) {
        state.liveTurns.delete(payload.turnId);
      } else {
        const t = state.liveTurns.get(payload.turnId) || { ...payload };
        t.status = payload.aborted ? "aborted" : "completed";
        t.text = payload.text ?? t.text;
        t.finishedAt = payload.finishedAt || Date.now();
        state.liveTurns.set(payload.turnId, t);
      }
      void refreshState();
      void loadChannel(state.selectedChannelId);
      renderMain();
    });
    es.addEventListener("error_event", (ev) => {
      const payload = JSON.parse(ev.data);
      const t = state.liveTurns.get(payload.turnId) || { ...payload };
      t.status = "failed";
      t.errorDetail = payload.detail || payload.message || "Turn failed";
      t.partialText = payload.partialText || "";
      t.finishedAt = payload.finishedAt || Date.now();
      state.liveTurns.set(payload.turnId, t);
      void refreshState();
      void loadChannel(state.selectedChannelId);
      renderMain();
    });
  }

  async function selectChannel(channelId) {
    state.selectedChannelId = channelId;
    const url = new URL(location.href);
    url.searchParams.set("channel", channelId);
    history.replaceState(null, "", url.toString());
    renderChannelList();
    connectSse(channelId);
    await loadChannel(channelId);
  }

  (async () => {
    await refreshState();
    if (state.selectedChannelId) await selectChannel(state.selectedChannelId);
    else connectSse("");
    setInterval(() => { void refreshState(); }, 10000);
  })();
})();
<\/script>
</body>
</html>`;
}

function createWebUiServer({
  botKey = "",
  botName = "",
  providerId = "",
  stateDir,
  archiveDir = "",
  host = "127.0.0.1",
  port = 3100,
} = {}) {
  if (!isAllowedBindHost(host)) {
    throw new Error(`Refusing to bind Web UI to non-local/non-Tailscale host "${host}"`);
  }

  const activeTurns = new Map();
  const recentByChannel = new Map();
  const sseClients = new Set();
  let turnSeq = 0;

  function broadcast(eventName, payload) {
    const serialized = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const client of [...sseClients]) {
      if (client.channelId && String(client.channelId) !== String(payload.channelId || "")) continue;
      try {
        client.res.write(serialized);
      } catch {
        sseClients.delete(client);
      }
    }
  }

  function pushRecent(channelId, record) {
    const id = String(channelId);
    if (!recentByChannel.has(id)) recentByChannel.set(id, []);
    const list = recentByChannel.get(id);
    list.push(record);
    if (list.length > MAX_RECENT_PER_CHANNEL) list.splice(0, list.length - MAX_RECENT_PER_CHANNEL);
  }

  function attachTurn(events, { channelId, channelName = "", botKey: turnBotKey = botKey, name = botName, getRequest = () => "", hideText = () => false } = {}) {
    const chId = String(channelId);
    const turnId = `${turnBotKey || "bot"}-${Date.now()}-${++turnSeq}`;
    const snap = {
      turnId,
      channelId: chId,
      channelName: channelName || chId,
      bot: turnBotKey,
      name: name || turnBotKey || "Agent",
      request: String(getRequest() || ""),
      thought: "",
      toolStatus: "Thinking",
      text: "",
      sessionId: null,
      context: null,
      startedAt: Date.now(),
      status: "running",
    };
    activeTurns.set(turnId, snap);
    broadcast("turn_start", {
      turnId,
      channelId: chId,
      channelName: snap.channelName,
      bot: snap.bot,
      name: snap.name,
      request: snap.request,
      startedAt: snap.startedAt,
    });

    const syncReq = () => {
      const latestReq = String(getRequest() || "");
      if (latestReq) snap.request = latestReq;
    };

    const offs = [
      events.on("thought", ({ text } = {}) => {
        syncReq();
        snap.thought = String(text || "");
        broadcast("thought", { turnId, channelId: chId, bot: snap.bot, name: snap.name, request: snap.request, text: snap.thought });
      }),
      events.on("tool_status", ({ label } = {}) => {
        syncReq();
        snap.toolStatus = String(label || "");
        broadcast("tool_status", { turnId, channelId: chId, bot: snap.bot, name: snap.name, request: snap.request, label: snap.toolStatus });
      }),
      events.on("text", ({ text } = {}) => {
        if (hideText(text)) return;
        syncReq();
        snap.text = String(text || "");
        broadcast("text", { turnId, channelId: chId, bot: snap.bot, name: snap.name, request: snap.request, text: snap.text });
      }),
      events.on("session", ({ sessionId } = {}) => {
        snap.sessionId = sessionId || null;
        broadcast("session", { turnId, channelId: chId, bot: snap.bot, name: snap.name, sessionId: snap.sessionId });
      }),
      events.on("context", ({ usage } = {}) => {
        snap.context = usage || null;
        broadcast("context", { turnId, channelId: chId, bot: snap.bot, name: snap.name, usage: snap.context });
      }),
      events.on("done", ({ text, skipped, aborted } = {}) => {
        syncReq();
        activeTurns.delete(turnId);
        snap.status = aborted ? "aborted" : skipped ? "skipped" : "completed";
        if (typeof text === "string") snap.text = text;
        snap.finishedAt = Date.now();
        if (!skipped && (!aborted || snap.text)) pushRecent(chId, { ...snap });
        broadcast("done", {
          turnId,
          channelId: chId,
          bot: snap.bot,
          name: snap.name,
          request: snap.request,
          text: snap.text,
          thought: snap.thought,
          skipped: Boolean(skipped),
          aborted: Boolean(aborted),
          finishedAt: snap.finishedAt,
        });
        for (const off of offs) off();
      }),
      events.on("error", ({ error, aborted, name: errName } = {}) => {
        syncReq();
        activeTurns.delete(turnId);
        const raw = String(error?.message || error || "Unknown error");
        const overflow = isContextOverflow(error);
        const detail = overflow
          ? `⚠️ Full context: this conversation is over the model's context window, so every new message will fail until you start a New conversation (/panel) or Resume another one.\n${raw}`
          : raw;
        const rawPartial = typeof error?.partialText === "string" ? error.partialText.trim() : "";
        const partialText = rawPartial === "[[SKIP]]" ? "" : rawPartial;
        snap.status = aborted ? "aborted" : "failed";
        snap.errorDetail = detail;
        snap.partialText = partialText;
        snap.finishedAt = Date.now();
        if (!aborted) pushRecent(chId, { ...snap });
        broadcast("error_event", {
          turnId,
          channelId: chId,
          bot: snap.bot,
          name: errName || snap.name,
          request: snap.request,
          message: raw,
          detail,
          partialText,
          isContextOverflow: overflow,
          aborted: Boolean(aborted),
          finishedAt: snap.finishedAt,
        });
        for (const off of offs) off();
      }),
    ];
    return turnId;
  }

  const server = http.createServer((req, res) => {
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { "Content-Type": "application/json; charset=utf-8", Allow: "GET, HEAD" });
      res.end(JSON.stringify({ error: "Read-only Web UI: only GET/HEAD requests are allowed" }));
      return;
    }

    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    const sendJson = (status, body) => {
      const json = JSON.stringify(body);
      res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(req.method === "HEAD" ? undefined : json);
    };

    if (url.pathname === "/") {
      const html = renderHtmlPage({ botKey, botName, providerId });
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(req.method === "HEAD" ? undefined : html);
      return;
    }

    if (url.pathname === "/api/state") {
      const overview = readStateOverview(stateDir, {
        activeTurns: [...activeTurns.values()],
        recentByChannel,
        selfBotKey: botKey,
        selfBotName: botName,
      });
      sendJson(200, {
        bot: { key: botKey, name: botName, providerId },
        channels: overview.channelList,
      });
      return;
    }

    const channelMatch = url.pathname.match(/^\/api\/channels\/([^/]+)$/);
    if (channelMatch) {
      const channelId = decodeURIComponent(channelMatch[1]);
      const overview = readStateOverview(stateDir, {
        activeTurns: [...activeTurns.values()],
        recentByChannel,
        selfBotKey: botKey,
        selfBotName: botName,
      });
      const channelMeta = overview.channelList.find((c) => c.channelId === channelId);
      const sessions = (overview.historyEntriesByChannel.get(channelId) || [])
        .slice()
        .sort((a, b) => (b.updatedAt - a.updatedAt) || a.id.localeCompare(b.id));
      const liveTurns = [...activeTurns.values()].filter((t) => t.channelId === channelId);
      const recentTurns = recentByChannel.get(channelId) || [];
      const archivedTurns = readArchivedTurns(archiveDir, channelId);
      sendJson(200, {
        channelId,
        channelName: channelMeta?.channelName || channelId,
        bots: channelMeta?.bots || [],
        contextByBot: channelMeta?.contextByBot || {},
        sessions,
        liveTurns,
        recentTurns,
        archivedTurns,
      });
      return;
    }

    if (url.pathname === "/api/events") {
      const filterChannelId = url.searchParams.get("channelId") || "";
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      if (req.method === "HEAD") { res.end(); return; }
      const client = { res, channelId: filterChannelId };
      sseClients.add(client);
      const snapshotTurns = [...activeTurns.values()]
        .filter((t) => !filterChannelId || t.channelId === filterChannelId);
      res.write(`event: snapshot\ndata: ${JSON.stringify({ turns: snapshotTurns })}\n\n`);
      req.on("close", () => { sseClients.delete(client); });
      return;
    }

    sendJson(404, { error: "Not found" });
  });

  const keepalive = setInterval(() => {
    for (const client of [...sseClients]) {
      try { client.res.write(": keepalive\n\n"); }
      catch { sseClients.delete(client); }
    }
  }, SSE_KEEPALIVE_MS);
  keepalive.unref();

  let listeningAddress = null;

  return {
    attachTurn,
    get url() {
      if (!listeningAddress) return null;
      const addr = listeningAddress.address;
      const formattedHost = addr.includes(":") ? `[${addr}]` : addr;
      return `http://${formattedHost}:${listeningAddress.port}`;
    },
    get address() { return listeningAddress; },
    start() {
      return new Promise((resolve, reject) => {
        const onError = (err) => { reject(err); };
        server.once("error", onError);
        server.listen({ host, port }, () => {
          server.removeListener("error", onError);
          listeningAddress = server.address();
          resolve(listeningAddress);
        });
      });
    },
    close() {
      clearInterval(keepalive);
      for (const client of [...sseClients]) {
        try { client.res.end(); } catch {}
      }
      sseClients.clear();
      return new Promise((resolve) => {
        if (!server.listening) { resolve(); return; }
        server.close(() => resolve());
      });
    },
  };
}

module.exports = {
  isTailscaleIp,
  isLoopbackHost,
  isAllowedBindHost,
  detectTailscaleIp,
  defaultPortForBot,
  resolveWebUiConfig,
  readStateOverview,
  readArchivedTurns,
  createWebUiServer,
};
