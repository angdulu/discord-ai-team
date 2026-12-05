const fs = require("fs");
const path = require("path");

const THREAD_BLOCK_RE = /\[\[THREAD:\s*([^\]]+?)\s*\]\]\r?\n([\s\S]*?)\[\[\/THREAD\]\]/g;
const MAX_THREAD_NAME = 100;
const MAX_CALLBACK_SUMMARY = 1400;

function splitCodeAndText(text) {
  return String(text || "").split(/(```[\s\S]*?(?:```|$))/g);
}

function parseHeader(rawHeader) {
  const parts = String(rawHeader || "").split("|");
  const title = (parts[0] || "").trim().replace(/\s+/g, " ").slice(0, MAX_THREAD_NAME);
  const target = (parts[1] || "").trim();
  const modelSpec = parts.slice(2).join("|").trim();
  return { title: title || "Delegated task", target, modelSpec };
}

function parseThreadDelegations(text) {
  const delegations = [];
  const parts = splitCodeAndText(text);
  const cleanedParts = parts.map((part) => {
    if (part.startsWith("`")) return part;
    return part.replace(THREAD_BLOCK_RE, (match, rawHeader, rawBrief) => {
      const brief = String(rawBrief || "").trim();
      if (!brief) return match;
      const { title, target, modelSpec } = parseHeader(rawHeader);
      delegations.push({ title, target, modelSpec, brief });
      return "";
    });
  });
  const cleanedText = cleanedParts
    .join("")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { cleanedText, delegations };
}

function normalizeAlias(value) {
  return String(value || "").trim().replace(/^@/, "").toLocaleLowerCase();
}

function resolveDelegationTarget(target, { self, peers = [] } = {}) {
  const raw = String(target || "").trim();
  if (!raw || /^(self|me)$/i.test(raw)) {
    return { ...self, isSelf: true };
  }
  const mentionMatch = raw.match(/^<@!?(\d+)>$/);
  if (mentionMatch) {
    const id = mentionMatch[1];
    if (self && String(self.id) === id) return { ...self, isSelf: true };
    const peer = peers.find((p) => String(p.id) === id);
    if (peer) return { ...peer, isSelf: false };
    return { ...self, isSelf: true };
  }
  const key = normalizeAlias(raw);
  const selfAliases = [self?.name, self?.displayName, self?.username, self?.botKey]
    .map(normalizeAlias)
    .filter(Boolean);
  if (selfAliases.includes(key)) {
    return { ...self, isSelf: true };
  }
  for (const peer of peers) {
    const aliases = [peer?.name, peer?.displayName, peer?.username, peer?.key]
      .map(normalizeAlias)
      .filter(Boolean);
    if (aliases.includes(key)) {
      return { ...peer, isSelf: false };
    }
  }
  return { ...self, isSelf: true };
}

function threadDelegationInstructions({ selfName, peers = [] } = {}) {
  const targets = [
    `${selfName || "self"} (self, default if omitted)`,
    ...peers.map((p) => p.displayName || p.name || p.username).filter(Boolean),
  ];
  return [
    "To delegate a self-contained task to a new Discord thread (keeping this channel clean and running in parallel), emit one or more blocks:",
    "[[THREAD: Short thread title | TargetAgent | optional model/effort]]",
    "Goal, up to 3 lines of context, and relevant file paths (do not dump full history).",
    "[[/THREAD]]",
    `Available thread targets: ${targets.join(", ")}.`,
    "If model/effort is omitted, the thread inherits this channel\x27s model setting (or default). Example overrides: high, sonnet high, hydrogen low, flash.",
    "Only open a thread when delegating substantive isolated/parallel work or when asked; when the thread finishes, its summary is posted back here.",
  ].join("\n");
}

function resolveThreadModelPref(models, spec, fallbackPref = {}) {
  const base = fallbackPref && typeof fallbackPref === "object" ? { ...fallbackPref } : {};
  if (!Array.isArray(models) || !models.length) return base;
  const raw = String(spec || "").trim();
  if (!raw) return base;

  const allEfforts = new Set();
  for (const m of models) {
    if (Array.isArray(m.efforts)) {
      for (const e of m.efforts) allEfforts.add(String(e).toLocaleLowerCase());
    }
  }
  const tokens = raw.split(/[\s/,]+/).filter(Boolean);
  let requestedEffort = null;
  const modelTokens = [];
  for (const tok of tokens) {
    const low = tok.toLocaleLowerCase();
    if (!requestedEffort && allEfforts.has(low)) {
      requestedEffort = low;
    } else {
      modelTokens.push(low);
    }
  }

  let matchedModel = null;
  const query = modelTokens.join(" ").trim();
  if (query) {
    matchedModel = models.find((m) =>
      String(m.key || "").toLocaleLowerCase() === query ||
      String(m.label || "").toLocaleLowerCase() === query
    );
    if (!matchedModel) {
      matchedModel = models.find((m) => {
        const hay = `${m.key || ""} ${m.label || ""}`.toLocaleLowerCase();
        return modelTokens.every((t) => hay.includes(t));
      });
    }
  }

  const next = { ...base };
  if (matchedModel) {
    next.model = matchedModel.key;
    if (base.model !== matchedModel.key && !requestedEffort) {
      delete next.effort;
    }
  }
  const activeModel = models.find((m) => m.key === next.model) || models[0];
  if (requestedEffort && Array.isArray(activeModel?.efforts)) {
    const exact = activeModel.efforts.find((e) => String(e).toLocaleLowerCase() === requestedEffort);
    if (exact) next.effort = exact;
  }
  return next;
}

function truncateSummary(text, maxChars = MAX_CALLBACK_SUMMARY) {
  const trimmed = String(text || "").trim();
  if (!trimmed) return "(empty summary)";
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars - 1).trimEnd()}…`;
}

function formatThreadCallback({ threadId, title, summary, parentBotId, isSelf = false }) {
  const safeTitle = String(title || "Delegated task").slice(0, MAX_THREAD_NAME);
  if (isSelf) {
    return `🧵 Thread <#${threadId}> (${safeTitle}) finished.`;
  }
  const body = truncateSummary(summary);
  return `<@${parentBotId}> 🧵 Thread <#${threadId}> (${safeTitle}) finished:\n\n${body}`;
}

function readDelegations(file) {
  try {
    const raw = fs.readFileSync(file, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writeDelegationsAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 8)}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
}

function updateDelegations(file, mutator) {
  const data = readDelegations(file);
  const result = mutator(data);
  writeDelegationsAtomic(file, data);
  return result;
}

function recordDelegation(file, threadId, entry) {
  return updateDelegations(file, (data) => {
    data[threadId] = {
      status: "open",
      createdAt: Date.now(),
      ...entry,
      threadId,
    };
    return data[threadId];
  });
}

function getDelegation(file, threadId) {
  const data = readDelegations(file);
  return data[threadId] || null;
}

function completeDelegation(file, threadId, patch = {}) {
  return updateDelegations(file, (data) => {
    const current = data[threadId];
    if (!current || current.status !== "open") return null;
    data[threadId] = {
      ...current,
      ...patch,
      status: "done",
      completedAt: Date.now(),
    };
    return data[threadId];
  });
}

function consumeCallbackDelegation(file, parentChannelId, parentBotId, messageContent) {
  const text = String(messageContent || "");
  if (!text) return null;
  return updateDelegations(file, (data) => {
    for (const [threadId, entry] of Object.entries(data)) {
      if (!entry || entry.status !== "done" || entry.callbackConsumed) continue;
      if (entry.parentChannelId !== parentChannelId) continue;
      if (entry.parentBotId !== parentBotId) continue;
      if (text.includes(`<#${threadId}>`)) {
        data[threadId] = { ...entry, callbackConsumed: true, callbackConsumedAt: Date.now() };
        return data[threadId];
      }
    }
    return null;
  });
}

function deleteDelegation(file, threadId) {
  updateDelegations(file, (data) => {
    delete data[threadId];
  });
}

module.exports = {
  parseThreadDelegations,
  resolveDelegationTarget,
  threadDelegationInstructions,
  resolveThreadModelPref,
  formatThreadCallback,
  truncateSummary,
  readDelegations,
  recordDelegation,
  getDelegation,
  completeDelegation,
  consumeCallbackDelegation,
  deleteDelegation,
};
