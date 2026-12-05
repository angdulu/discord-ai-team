const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { archiveTurn } = require('./archive');

// Hermes (~/.hermes/state.db) → conversation archive, so nexus-nightly sees Hermes chats too.
// Reads the DB read-only, appends one archive line per answered turn (request + final reply,
// same shape as src/archive.js), and keeps a cursor so a turn is never exported twice.
// Compression can re-insert old rows under new ids (same or child session); a fingerprint of
// lineage + request + reply catches those copies.

const SKIP_SOURCES = new Set(['subagent', 'cron', 'kanban', 'compute']);
// User rows Hermes injects itself: the agent's answer to them is not an answer to the workspace owner.
const BOUNDARY_KINDS = new Set(['hidden', 'async_delegation_complete', 'process_complete', 'skill_invocation']);
// Notices inside a turn that don't start a new one.
const NEUTRAL_KINDS = new Set(['auto_continue', 'model_switch', 'personality_switch']);
const STALE_MS = 12 * 60 * 60 * 1000; // an open turn this quiet is treated as finished
const MAX_FINGERPRINTS = 5000;

function loadSqlite() {
  const original = process.emitWarning;
  process.emitWarning = (warning, ...rest) => (/SQLite/.test(String(warning)) ? undefined : original.call(process, warning, ...rest));
  try { return require('node:sqlite'); } finally { process.emitWarning = original; }
}

function hasToolCalls(value) {
  if (!value) return false;
  try { const parsed = JSON.parse(value); return Array.isArray(parsed) ? parsed.length > 0 : Boolean(parsed); } catch { return true; }
}

function readCursor(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    return { watermark: Number(data.watermark) || 0, exportedIds: data.exportedIds || [], fingerprints: data.fingerprints || [] };
  } catch (error) {
    if (error.code !== 'ENOENT') throw new Error(`Unreadable Hermes export cursor ${file}: ${error.message}`);
    return { watermark: 0, exportedIds: [], fingerprints: [] };
  }
}

function writeCursor(file, cursor) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(cursor), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

// Groups rows (ordered by session, id) into turns: a real user row up to the next one.
function buildTurns(rows, sessions, nowMs) {
  const turns = [];
  let current = null;
  let currentSession = null;
  const close = () => { if (current) turns.push(current); current = null; };
  for (const row of rows) {
    if (row.session_id !== currentSession) { close(); currentSession = row.session_id; }
    if (row.role === 'user') {
      const kind = row.display_kind;
      if (kind && NEUTRAL_KINDS.has(kind)) continue;
      close();
      const text = typeof row.content === 'string' ? row.content.trim() : '';
      if (kind || row._compressed_summary || !text) { current = { dead: true, session: row.session_id, id: row.id }; continue; }
      current = { session: row.session_id, id: row.id, request: text, reply: null, replyAt: null, trailing: false, lastAt: row.timestamp };
      continue;
    }
    if (!current) continue; // rows of a turn that started before the cursor
    current.lastAt = row.timestamp;
    if (current.dead) continue;
    const text = typeof row.content === 'string' ? row.content.trim() : '';
    if (row.role === 'assistant' && !hasToolCalls(row.tool_calls) && text && !row.display_kind) {
      current.reply = text; current.replyAt = row.timestamp; current.trailing = false;
    } else {
      current.trailing = true; // tool call / tool result after the last text: still working
    }
  }
  close();
  // The last turn of each session stays open while the session is live and recent.
  const lastBySession = new Map();
  for (const turn of turns) lastBySession.set(turn.session, turn);
  for (const turn of turns) {
    const session = sessions.get(turn.session) || {};
    const isLast = lastBySession.get(turn.session) === turn;
    const live = isLast && session.ended_at == null && nowMs - (turn.lastAt || 0) * 1000 < STALE_MS;
    turn.open = live && (turn.dead ? false : (!turn.reply || turn.trailing));
  }
  return turns.sort((a, b) => a.id - b.id);
}

function lineageRoot(sessions, id) {
  const seen = new Set();
  let cursor = id;
  while (sessions.get(cursor)?.parent_session_id && !seen.has(cursor)) {
    seen.add(cursor);
    cursor = sessions.get(cursor).parent_session_id;
  }
  return cursor;
}

async function exportHermesTurns({
  dbPath = path.join(os.homedir(), '.hermes', 'state.db'),
  archiveDir,
  cursorFile,
  now = new Date(),
  log = console.log,
} = {}) {
  if (!archiveDir) throw new Error('archiveDir is required');
  if (!cursorFile) throw new Error('cursorFile is required');
  if (!fs.existsSync(dbPath)) return { exported: 0, skipped: 0, pending: 0, missing: true };
  const cursor = readCursor(cursorFile);
  const { DatabaseSync } = loadSqlite();
  const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 5000 });
  let rows, sessionRows;
  try {
    sessionRows = db.prepare('SELECT id, source, parent_session_id, ended_at, title FROM sessions').all();
    rows = db.prepare(`SELECT id, session_id, role, content, tool_calls, display_kind, _compressed_summary, timestamp
      FROM messages WHERE id > ? ORDER BY session_id, id`).all(cursor.watermark);
  } finally { db.close(); }
  const sessions = new Map(sessionRows.map((s) => [s.id, s]));
  rows = rows.filter((row) => !SKIP_SOURCES.has(sessions.get(row.session_id)?.source));

  const turns = buildTurns(rows, sessions, now.getTime());
  const exportedIds = new Set(cursor.exportedIds);
  const fingerprints = new Set(cursor.fingerprints);
  let exported = 0, skipped = 0, pending = 0;
  const save = () => {
    const firstOpen = turns.find((t) => t.open);
    const maxId = rows.reduce((max, row) => Math.max(max, row.id), cursor.watermark);
    const watermark = firstOpen ? Math.max(cursor.watermark, firstOpen.id - 1) : maxId;
    writeCursor(cursorFile, {
      version: 1,
      watermark,
      exportedIds: [...exportedIds].filter((id) => id > watermark).sort((a, b) => a - b),
      fingerprints: [...fingerprints].slice(-MAX_FINGERPRINTS),
      updatedAt: now.toISOString(),
    });
  };
  for (const turn of turns) {
    if (turn.open) { pending += 1; continue; }
    if (turn.dead || !turn.reply || exportedIds.has(turn.id)) { if (!exportedIds.has(turn.id)) skipped += 1; continue; }
    const fingerprint = crypto.createHash('sha256')
      .update(`${lineageRoot(sessions, turn.session)}\0${turn.request}\0${turn.reply}`).digest('hex').slice(0, 32);
    exportedIds.add(turn.id);
    if (fingerprints.has(fingerprint)) { skipped += 1; continue; }
    const session = sessions.get(turn.session) || {};
    const ok = await archiveTurn({
      bot: 'hermes', name: 'Hermes', channelId: `hermes:${turn.session}`, channel: 'Hermes',
      author: 'example-user', authorIsBot: false, source: session.source || null,
      request: turn.request, reply: turn.reply,
    }, { dir: archiveDir, now: new Date(turn.replyAt * 1000) });
    if (!ok) { exportedIds.delete(turn.id); throw new Error('archive write failed; cursor kept before this turn'); }
    fingerprints.add(fingerprint);
    exported += 1;
    save(); // after every line: a crash can repeat at most the one line in flight
  }
  save();
  if (exported || pending) log(`[hermes-export] exported ${exported}, skipped ${skipped}, pending ${pending}`);
  return { exported, skipped, pending };
}

module.exports = { exportHermesTurns, buildTurns };

if (require.main === module) {
  const configPath = process.env.NEXUS_SCHEDULE_CONFIG;
  if (!configPath) { console.error('Set NEXUS_SCHEDULE_CONFIG'); process.exit(1); }
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const stateDir = config.nightlyStateDir || path.join(path.dirname(config.stateDir), 'nexus-nightly');
  exportHermesTurns({
    dbPath: config.hermesDb, archiveDir: config.archiveDir, cursorFile: path.join(stateDir, 'hermes-export.json'),
  }).then((result) => console.log(JSON.stringify(result)))
    .catch((error) => { console.error(error.message); process.exitCode = 1; });
}
