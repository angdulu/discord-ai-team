const test = require('node:test');
const assert = require('node:assert/strict');
const { isContextOverflow, contextLine, statusText } = require('../src/context-status');

test('detects context overflow errors from each CLI', () => {
  assert.ok(isContextOverflow(new Error('Prompt is too long')));
  assert.ok(isContextOverflow(new Error('context_length_exceeded: Your input exceeds the context window of this model')));
  assert.ok(isContextOverflow(new Error('FAILED: The input token count (1200000) exceeds the maximum number of tokens allowed (1048576).')));
  assert.ok(!isContextOverflow(new Error('API error INTERNAL 500')));
  assert.ok(!isContextOverflow(new Error('turn inactivity timeout')));
});

test('formats context usage with and without a known limit', () => {
  assert.equal(contextLine({ used: 50000, limit: 200000 }), '🟢 25% · 50k / 200k');
  assert.equal(contextLine({ used: 950000, limit: 1000000 }), '🔴 95% · 950k / 1.0M');
  assert.equal(contextLine({ used: 12345, limit: null }), '12k tokens (limit not reported)');
  assert.match(contextLine({ full: true }), /Full context/);
});

test('status ignores context recorded for an older conversation', () => {
  const now = Date.now();
  const text = statusText([
    { name: 'Claudebot', sessionId: 'a', entry: { sessionId: 'a', modelId: 'opus', used: 1000, limit: 10000, at: now } },
    { name: 'Geminibot', sessionId: 'new', entry: { sessionId: 'old', used: 999, at: now } },
    { name: 'ChatGPTbot', sessionId: undefined, running: true },
  ], now);
  assert.match(text, /Claudebot\*\*\nModel: `opus`\nContext: 🟢 10% · 1k \/ 10k · just now/);
  assert.match(text, /Geminibot\*\*\nContext: no turns yet/);
  assert.match(text, /ChatGPTbot\*\* · 🟢 working\nConversation: new/);
});
