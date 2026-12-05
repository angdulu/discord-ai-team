const test = require('node:test');
const assert = require('node:assert/strict');
const { createTurnEvents, runTurnWithEvents, TURN_EVENTS } = require('../src/turn-events');
const crypto = require('crypto');
const { createDraft, createProgress, sendChunked, sendTurnError, attachDiscordTurnRenderer } = require('../src/discord-output');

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
  t.mock.method(crypto, 'randomBytes', (n) => Buffer.alloc(n, 0x42));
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


test('emitAsync awaits async listeners and runTurnWithEvents respects emitTerminal: false', async () => {
  const events = createTurnEvents();
  const order = [];
  events.on('done', async ({ text }) => {
    await new Promise((r) => setTimeout(r, 10));
    order.push(`async:${text}`);
  });
  events.on('done', ({ text }) => order.push(`sync:${text}`));
  await events.emitAsync('done', { text: 'ok' });
  assert.deepEqual(order, ['sync:ok', 'async:ok']);

  const deferred = createTurnEvents();
  const seen = [];
  for (const type of ['text', 'done', 'error']) deferred.on(type, (p) => seen.push([type, p]));
  const result = await runTurnWithEvents(
    async (p, s, m, sig, img, onUpdate) => { onUpdate('stream'); return 'final'; },
    {}, deferred, { emitTerminal: false },
  );
  assert.equal(result, 'final');
  await assert.rejects(runTurnWithEvents(
    async () => { throw new Error('boom'); },
    {}, deferred, { emitTerminal: false },
  ), /boom/);
  assert.deepEqual(seen, [['text', { text: 'stream' }]]);
});

async function playFinalTurn(t, { useDraft = true, allowedMentions, viaEvents = false }) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  let now = 2_000_000;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(crypto, 'randomBytes', (n) => Buffer.alloc(n, 0x42));
  const { channel, ops } = recordingChannel();
  const message = { channel };
  const progress = createProgress(channel, { getDraftText: () => draft?.preview || '' });
  const draft = useDraft ? createDraft(channel) : null;
  const events = createTurnEvents();
  if (viaEvents) {
    attachDiscordTurnRenderer(events, { message, name: 'Geminibot', getDraft: () => draft, getProgress: () => progress });
  }
  const tick = async (ms) => { now += ms; t.mock.timers.tick(ms); for (let i = 0; i < 5; i++) await new Promise(setImmediate); };
  await tick(0);
  if (viaEvents) events.emit('text', { text: 'Drafting' });
  else { draft?.update('Drafting'); progress.draftUpdated(); }
  await tick(2100);
  const finalText = `Intro\n\n\`\`\`js\n${'const a = 1;\n'.repeat(180)}\`\`\`\n\nDone.`;
  if (viaEvents) {
    await events.emitAsync('done', { result: finalText, text: finalText, allowedMentions, useDraft });
  } else {
    await progress.cancel();
    if (draft && useDraft) await draft.finish(message, finalText);
    else await sendChunked(message, finalText, undefined, allowedMentions);
  }
  await tick(0);
  return ops;
}

test('Discord final reply via done event is byte-identical to direct postReply', async (t) => {
  for (const scenario of [
    { useDraft: true, allowedMentions: undefined },
    { useDraft: false, allowedMentions: { users: ['peer-1'] } },
  ]) {
    const direct = await playFinalTurn(t, { ...scenario, viaEvents: false });
    t.mock.timers.reset();
    t.mock.reset();
    const viaEvents = await playFinalTurn(t, { ...scenario, viaEvents: true });
    assert.ok(direct.length >= 2);
    assert.deepEqual(viaEvents, direct);
    t.mock.timers.reset();
    t.mock.reset();
  }
});

async function playErrorTurn(t, { error, hasDraft = true, viaEvents = false }) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  let now = 3_000_000;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(crypto, 'randomBytes', (n) => Buffer.alloc(n, 0x42));
  const { channel, ops } = recordingChannel();
  const message = { channel };
  const progress = createProgress(channel, { getDraftText: () => draft?.preview || '' });
  const draft = hasDraft ? createDraft(channel) : null;
  const events = createTurnEvents();
  if (viaEvents) {
    attachDiscordTurnRenderer(events, { message, name: 'Claudebot', getDraft: () => draft, getProgress: () => progress });
  }
  const tick = async (ms) => { now += ms; t.mock.timers.tick(ms); for (let i = 0; i < 5; i++) await new Promise(setImmediate); };
  await tick(0);
  if (viaEvents) {
    await events.emitAsync('error', { error, name: 'Claudebot' });
  } else {
    await progress.cancel();
    await sendTurnError(message, 'Claudebot', error, draft);
  }
  await tick(0);
  return ops;
}

test('Discord turn error via error event is byte-identical to direct sendTurnError', async (t) => {
  const errPlain = new Error('CLI exited 1');
  const errPartial = Object.assign(new Error('prompt is too long'), { partialText: 'Partial answer' });
  for (const scenario of [
    { error: errPlain, hasDraft: true },
    { error: errPlain, hasDraft: false },
    { error: errPartial, hasDraft: true },
  ]) {
    const direct = await playErrorTurn(t, { ...scenario, viaEvents: false });
    t.mock.timers.reset();
    t.mock.reset();
    const viaEvents = await playErrorTurn(t, { ...scenario, viaEvents: true });
    assert.ok(direct.length >= 2);
    assert.deepEqual(viaEvents, direct);
    t.mock.timers.reset();
    t.mock.reset();
  }
});

test('Discord renderer ignores skipped and aborted terminal events', async () => {
  const { channel, ops } = recordingChannel();
  const events = createTurnEvents();
  attachDiscordTurnRenderer(events, { message: { channel }, name: 'Geminibot' });
  await events.emitAsync('done', { text: '', skipped: true });
  await events.emitAsync('done', { text: '', aborted: true });
  await events.emitAsync('error', { error: new Error('aborted'), aborted: true });
  assert.deepEqual(ops, []);
});
