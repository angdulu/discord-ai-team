const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { exportHermesTurns } = require('../src/hermes-export');

const T0 = Date.parse('2026-12-05T10:00:00Z') / 1000;
const NOW = new Date('2026-12-05T12:00:00Z');

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-export-'));
  const dbPath = path.join(dir, 'state.db');
  const db = new DatabaseSync(dbPath);
  db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT NOT NULL, parent_session_id TEXT, ended_at REAL, title TEXT, started_at REAL);
    CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT,
      tool_calls TEXT, display_kind TEXT, _compressed_summary INTEGER NOT NULL DEFAULT 0, timestamp REAL NOT NULL);`);
  let t = T0;
  const api = {
    dir, dbPath, archiveDir: path.join(dir, 'archive'), cursorFile: path.join(dir, 'state', 'hermes-export.json'),
    session(id, source = 'tui', extra = {}) {
      db.prepare('INSERT INTO sessions (id, source, parent_session_id, ended_at) VALUES (?, ?, ?, ?)')
        .run(id, source, extra.parent ?? null, extra.ended ?? null);
    },
    msg(session, role, content, extra = {}) {
      t += 1;
      db.prepare('INSERT INTO messages (session_id, role, content, tool_calls, display_kind, _compressed_summary, timestamp) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(session, role, content ?? null, extra.tools ? JSON.stringify(extra.tools) : null, extra.kind ?? null, extra.summary ? 1 : 0, extra.at ?? t);
    },
    end(session) { db.prepare('UPDATE sessions SET ended_at = ? WHERE id = ?').run(t, session); },
    run(now = NOW) { return exportHermesTurns({ dbPath, archiveDir: api.archiveDir, cursorFile: api.cursorFile, now, log: () => {} }); },
    lines() {
      const file = path.join(api.archiveDir, '2026-12.jsonl');
      return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
    },
  };
  return api;
}

test('exports an answered turn once, in the archive line format', async () => {
  const h = setup();
  h.session('s1');
  h.msg('s1', 'user', 'A question');
  h.msg('s1', 'assistant', 'let me look', { tools: [{ id: 'c1' }] });
  h.msg('s1', 'tool', 'tool output');
  h.msg('s1', 'assistant', 'Final answer');
  assert.deepEqual(await h.run(), { exported: 1, skipped: 0, pending: 0 });
  assert.deepEqual(await h.run(), { exported: 0, skipped: 0, pending: 0 });
  const lines = h.lines();
  assert.equal(lines.length, 1);
  assert.deepEqual(lines[0], {
    ts: new Date((T0 + 4) * 1000).toISOString(), bot: 'hermes', name: 'Hermes', channelId: 'hermes:s1', channel: 'Hermes',
    author: 'example-user', authorIsBot: false, source: 'tui', request: 'A question', reply: 'Final answer',
  });
});

test('skips tool-only, empty, system and subagent turns', async () => {
  const h = setup();
  h.session('s1');
  h.session('sub', 'subagent', { parent: 's1' });
  h.msg('s1', 'user', '[System: model changed]', { kind: 'model_switch' });
  h.msg('s1', 'user', 'tool only');
  h.msg('s1', 'assistant', '', { tools: [{ id: 'c1' }] });
  h.msg('s1', 'tool', 'out');
  h.msg('s1', 'user', 'background finished', { kind: 'async_delegation_complete' });
  h.msg('s1', 'assistant', 'reply to a system row');
  h.msg('sub', 'user', 'child task');
  h.msg('sub', 'assistant', 'child answer');
  h.msg('s1', 'user', 'real');
  h.msg('s1', 'assistant', 'answer');
  const result = await h.run();
  assert.equal(result.exported, 1);
  assert.deepEqual(h.lines().map((l) => [l.request, l.reply]), [['real', 'answer']]);
});

test('a turn still running is exported later, and a later turn in another session is not repeated', async () => {
  const h = setup();
  h.session('a'); h.session('b');
  h.msg('a', 'user', 'slow');
  h.msg('a', 'assistant', '', { tools: [{ id: 'c1' }] });
  h.msg('b', 'user', 'fast');
  h.msg('b', 'assistant', 'fast answer');
  assert.deepEqual(await h.run(), { exported: 1, skipped: 0, pending: 1 });
  h.msg('a', 'tool', 'out');
  h.msg('a', 'assistant', 'slow answer');
  assert.deepEqual(await h.run(), { exported: 1, skipped: 0, pending: 0 });
  assert.deepEqual(await h.run(), { exported: 0, skipped: 0, pending: 0 });
  assert.deepEqual(h.lines().map((l) => l.request), ['fast', 'slow']);
});

test('compression copies (child session or re-inserted rows) are not exported again', async () => {
  const h = setup();
  h.session('p');
  h.msg('p', 'user', 'q1'); h.msg('p', 'assistant', 'a1');
  assert.equal((await h.run()).exported, 1);
  h.end('p');
  h.session('c', 'tui', { parent: 'p' });
  h.msg('c', 'user', 'summary of earlier turns', { summary: true });
  h.msg('c', 'assistant', 'ok');
  h.msg('c', 'user', 'q1'); h.msg('c', 'assistant', 'a1'); // carried tail
  h.msg('c', 'user', 'q2'); h.msg('c', 'assistant', 'a2');
  assert.deepEqual(await h.run(), { exported: 1, skipped: 2, pending: 0 });
  assert.deepEqual(h.lines().map((l) => l.request), ['q1', 'q2']);
});

test('an unanswered turn left open goes stale instead of blocking the cursor forever', async () => {
  const h = setup();
  h.session('s');
  h.msg('s', 'user', 'never answered', { at: T0 });
  assert.equal((await h.run()).pending, 1);
  const later = new Date(NOW.getTime() + 24 * 3600 * 1000);
  assert.deepEqual(await h.run(later), { exported: 0, skipped: 1, pending: 0 });
  assert.ok(JSON.parse(fs.readFileSync(h.cursorFile, 'utf8')).watermark >= 1);
});

test('missing database is a no-op', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-export-'));
  const result = await exportHermesTurns({ dbPath: path.join(dir, 'none.db'), archiveDir: dir, cursorFile: path.join(dir, 'c.json') });
  assert.equal(result.missing, true);
});
