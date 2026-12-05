const test = require('node:test');
const assert = require('node:assert/strict');
const { createTaskStore, queuePanel, controlComponents, panelView, formatElapsed, formatActiveWorkers } = require('../src/task-ui');

test('queued cancellations are scoped, and private queue panels only reveal the requester’s text', () => {
  const tasks = createTaskStore();
  const active = tasks.add('channel', 'user', 'First');
  active.status = 'running';
  const next = tasks.add('channel', 'user', 'Second');
  tasks.add('channel', 'other', 'Another user’s private prompt');
  const elsewhere = tasks.add('other-channel', 'user', 'Elsewhere');
  const panel = queuePanel(tasks, 'channel', 'user', 'Test Bot');
  assert.match(panel.content, /Running: \*\*1\*\* · Queued: \*\*2\*\*/);
  assert.ok(!panel.content.includes('private prompt'));
  assert.equal(panel.components[0].toJSON().components[0].options[0].value, next.id);
  tasks.cancelQueued('channel');
  assert.equal(active.status, 'running');
  assert.equal(next.status, 'cancelled');
  assert.equal(elsewhere.status, 'queued');
  tasks.finish(active);
  assert.equal(tasks.list('channel').length, 0);
  assert.ok(controlComponents()[0].toJSON().components.some((item) => item.label === 'Agent settings'));
});

test('formatElapsed and formatActiveWorkers group queued items, sort longest-first, and link guild channels', () => {
  assert.equal(formatElapsed(0), '0s');
  assert.equal(formatElapsed(42_900), '42s');
  assert.equal(formatElapsed(102_000), '1m 42s');
  assert.equal(formatElapsed(120_000), '2m');
  assert.equal(formatElapsed(3_900_000), '1h 5m');
  assert.equal(formatActiveWorkers([]), 'All agents idle.');

  const now = 1_000_000;
  const text = formatActiveWorkers([
    { botName: 'Claudebot', channelId: '222', guildId: 'g1', status: 'running', label: 'Thinking', startedAt: now - 18_000 },
    { botName: 'Geminibot', channelId: '111', guildId: 'g1', status: 'running', label: 'Running tools', startedAt: now - 102_000 },
    { botName: 'Geminibot', channelId: '111', guildId: 'g1', status: 'queued', label: 'Queued', queuedAt: now - 15_000 },
    { botName: 'Geminibot', channelId: '111', guildId: 'g1', status: 'queued', label: 'Queued', queuedAt: now - 5_000 },
    { botName: 'Claudebot', channelId: 'dm-1', guildId: null, status: 'queued', label: 'Queued', queuedAt: now - 12_000 },
  ], now);
  const lines = text.split('\n');
  assert.deepEqual(lines, [
    '🟢 **Geminibot** · <#111> — Running tools · 1m 42s (+2 queued)',
    '🟢 **Claudebot** · <#222> — Thinking · 18s',
    '⏳ **Claudebot** · DM — Queued · 12s',
  ]);

  const staticPanel = panelView('Geminibot', { ephemeral: false });
  assert.ok(!staticPanel.content.includes('**Active workers**'));
  const livePanel = panelView('Geminibot', { ephemeral: true, activeWorkers: [] });
  assert.match(livePanel.content, /\*\*Active workers\*\*\nAll agents idle\./);
});
