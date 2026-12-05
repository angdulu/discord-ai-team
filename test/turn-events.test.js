const test = require('node:test');
const assert = require('node:assert/strict');
const { createTurnEvents, runTurnWithEvents, TURN_EVENTS } = require('../src/turn-events');
const { attachDiscordTurnRenderer, createDraft, createProgress } = require('../src/discord-output');

function recorder(events) {
  const log = [];
  for (const type of TURN_EVENTS) events.on(type, (payload) => log.push([type, payload]));
  return log;
}

test('runTurnWithEvents maps provider callbacks to turn events in order', async () => {
  const events = createTurnEvents();
  const log = recorder(events);
  const control = { steer() {} };
  let seenArgs;
  const runPrompt = async (prompt, sessionId, modelId, signal, images, onUpdate, onProgress, onSession, hooks) => {
    seenArgs = { prompt, sessionId, modelId, signal, images, hookNames: Object.keys(hooks).sort() };
    onProgress('Thinking');
    hooks.onCommentary('Looking at the repo');
    onSession('s-1');
    onProgress('Running commands');
    hooks.onControl(control);
    onUpdate('Hel');
    onUpdate('Hello');
    hooks.onContext({ used: 10, limit: 100 });
    return { text: 'Hello', sessionId: 's-1' };
  };
  const signal = new AbortController().signal;
  const result = await runTurnWithEvents(runPrompt, { prompt: 'hi', sessionId: 's-0', modelId: 'm', signal, images: ['a.png'] }, events);
  assert.deepEqual(result, { text: 'Hello', sessionId: 's-1' });
  // Only the hooks the runner passed before the refactor (no onDiagnostics etc.).
  assert.deepEqual(seenArgs, { prompt: 'hi', sessionId: 's-0', modelId: 'm', signal, images: ['a.png'], hookNames: ['onCommentary', 'onContext', 'onControl'] });
  assert.deepEqual(log, [
    ['tool_status', { label: 'Thinking' }],
    ['thought', { text: 'Looking at the repo' }],
    ['session', { sessionId: 's-1' }],
    ['tool_status', { label: 'Running commands' }],
    ['control', { control }],
    ['text', { text: 'Hel' }],
    ['text', { text: 'Hello' }],
    ['context', { usage: { used: 10, limit: 100 } }],
    ['done', { result: { text: 'Hello', sessionId: 's-1' }, text: 'Hello' }],
  ]);
});

test('string results report their text on done', async () => {
  const events = createTurnEvents();
  const log = recorder(events);
  await runTurnWithEvents(async () => 'plain', {}, events);
  assert.deepEqual(log, [['done', { result: 'plain', text: 'plain' }]]);
});

test('a failed run emits error with partial events and rethrows the same error', async () => {
  const events = createTurnEvents();
  const log = recorder(events);
  const failure = Object.assign(new Error('boom'), { partialText: 'Half' });
  await assert.rejects(runTurnWithEvents(async (p, s, m, sig, img, onUpdate) => {
    onUpdate('Half');
    throw failure;
  }, {}, events), (err) => err === failure);
  assert.deepEqual(log, [['text', { text: 'Half' }], ['error', { error: failure }]]);
});

test('listeners run synchronously in registration order and can unsubscribe', () => {
  const events = createTurnEvents();
  const calls = [];
  events.on('text', () => calls.push('first'));
  const off = events.on('text', () => calls.push('second'));
  events.emit('text', { text: 'a' });
  off();
  events.emit('text', { text: 'b' });
  assert.deepEqual(calls, ['first', 'second', 'first']);
  assert.throws(() => events.on('nope', () => {}), /Unknown turn event/);
});

test('a throwing listener propagates into the provider like the old inline callback', async () => {
  const events = createTurnEvents();
  events.on('text', () => { throw new Error('listener'); });
  await assert.rejects(runTurnWithEvents(async (p, s, m, sig, img, onUpdate) => { onUpdate('x'); return 'x'; }, {}, events), /listener/);
});

test('Discord renderer forwards events to the lazily created draft and progress', () => {
  const events = createTurnEvents();
  const calls = [];
  let draft = null;
  let progress = null;
  attachDiscordTurnRenderer(events, {
    getDraft: () => draft,
    getProgress: () => progress,
    hideText: (text) => '[[SKIP]]'.startsWith(text.trim()),
  });
  events.emit('text', { text: 'before progress exists' }); // no draft yet: ignored
  draft = { update: (text) => calls.push(['draft.update', text]) };
  progress = {
    update: (label) => calls.push(['progress.update', label]),
    commentary: (text) => calls.push(['progress.commentary', text]),
    draftUpdated: () => calls.push(['progress.draftUpdated']),
    refresh: () => calls.push(['progress.refresh']),
  };
  events.emit('text', { text: '[[SK' });
  events.emit('text', { text: 'Answer' });
  events.emit('tool_status', { label: 'Running commands' });
  events.emit('thought', { text: 'Planning' });
  events.emit('control', { control: {} });
  events.emit('session', { sessionId: 's' });
  events.emit('done', { result: 'Answer', text: 'Answer' });
  assert.deepEqual(calls, [
    ['draft.update', 'Answer'],
    ['progress.draftUpdated'],
    ['progress.update', 'Running commands'],
    ['progress.commentary', 'Planning'],
    ['progress.refresh'],
  ]);
});

function recordingChannel() {
  const ops = [];
  let next = 0;
  const channel = {
    async send(payload) {
      const id = next++;
      ops.push(['send', id, JSON.stringify(payload)]);
      return {
        async edit(update) { ops.push(['edit', id, JSON.stringify(update)]); },
        async delete() { ops.push(['delete', id]); },
      };
    },
  };
  return { channel, ops };
}

async function playTurn(t, wire) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  let now = 1_000_000;
  t.mock.method(Date, 'now', () => now);
  const { channel, ops } = recordingChannel();
  const progress = createProgress(channel, { getDraftText: () => draft.preview });
  const draft = createDraft(channel);
  const callbacks = wire({ draft, progress });
  const tick = async (ms) => { now += ms; t.mock.timers.tick(ms); for (let i = 0; i < 5; i++) await new Promise(setImmediate); };
  await tick(0);
  callbacks.onProgress('Running commands');
  callbacks.onCommentary('Checking the tests first');
  await tick(2100);
  callbacks.onUpdate('Checking the tests first\n\nAll ');
  await tick(2100);
  callbacks.onUpdate('Checking the tests first\n\nAll 215 tests pass. ```js\nconst x = 1;');
  callbacks.onControl({});
  await tick(5100);
  callbacks.onUpdate('x'.repeat(2500));
  await tick(2100);
  await progress.cancel();
  await draft.finish({ channel }, `Final ${'y'.repeat(2100)}`);
  await tick(0);
  return ops;
}

test('Discord output via turn events is byte-identical to the former inline callbacks', async (t) => {
  const inline = await playTurn(t, ({ draft, progress }) => ({
    onUpdate: (text) => { draft.update(text); progress.draftUpdated(); },
    onProgress: (label) => progress.update(label),
    onCommentary: (text) => progress.commentary(text),
    onControl: () => progress.refresh(),
  }));
  t.mock.reset();
  const viaEvents = await playTurn(t, ({ draft, progress }) => {
    const events = createTurnEvents();
    attachDiscordTurnRenderer(events, { getDraft: () => draft, getProgress: () => progress });
    return {
      onUpdate: (text) => events.emit('text', { text }),
      onProgress: (label) => events.emit('tool_status', { label }),
      onCommentary: (text) => events.emit('thought', { text }),
      onControl: (control) => events.emit('control', { control }),
    };
  });
  assert.ok(inline.length >= 6, `expected a realistic op trace, got ${inline.length}`);
  assert.deepEqual(viaEvents, inline);
});
