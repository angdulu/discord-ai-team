const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { createTurnEvents } = require('../src/turn-events');
const teamControl = require('../src/team-control');
const {
  isTailscaleIp,
  isAllowedBindHost,
  resolveWebUiConfig,
  createWebUiServer,
} = require('../src/web-ui');

function httpGet(url, method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

function openSse(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      res.setEncoding('utf8');
      let buffer = '';
      const events = [];
      const waiters = [];
      const flush = () => {
        while (true) {
          const idx = buffer.indexOf('\n\n');
          if (idx < 0) break;
          const block = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          if (!block.trim() || block.startsWith(':')) continue;
          let event = 'message';
          const dataLines = [];
          for (const line of block.split('\n')) {
            if (line.startsWith('event:')) event = line.slice(6).trim();
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
          }
          events.push({ event, data: dataLines.length ? JSON.parse(dataLines.join('\n')) : null });
        }
        for (let i = waiters.length - 1; i >= 0; i--) {
          if (waiters[i].pred(events)) {
            waiters[i].resolve(events);
            waiters.splice(i, 1);
          }
        }
      };
      res.on('data', (chunk) => { buffer += chunk; flush(); });
      resolve({
        events,
        waitFor(pred, timeoutMs = 2000) {
          if (pred(events)) return Promise.resolve(events);
          return new Promise((resWait, rejWait) => {
            const timer = setTimeout(() => rejWait(new Error('SSE timeout')), timeoutMs);
            waiters.push({
              pred,
              resolve(ev) { clearTimeout(timer); resWait(ev); },
            });
          });
        },
        close() { req.destroy(); res.destroy(); },
      });
    });
    req.on('error', reject);
  });
}

test('Tailscale/localhost bind policy and env toggle', () => {
  assert.equal(isTailscaleIp('100.64.0.1'), true);
  assert.equal(isTailscaleIp('100.127.255.254'), true);
  assert.equal(isTailscaleIp('100.63.255.254'), false);
  assert.equal(isTailscaleIp('100.128.0.1'), false);
  assert.equal(isAllowedBindHost('127.0.0.1'), true);
  assert.equal(isAllowedBindHost('localhost'), true);
  assert.equal(isAllowedBindHost('0.0.0.0'), false);
  assert.equal(isAllowedBindHost('192.168.1.50'), false);

  const disabled = resolveWebUiConfig({}, { botKey: 'gemini', providerId: 'gemini' });
  assert.equal(disabled.enabled, false);

  const enabledDefault = resolveWebUiConfig({ WEB_UI_ENABLED: 'true' }, { botKey: 'gemini', providerId: 'gemini' });
  assert.equal(enabledDefault.enabled, true);
  assert.equal(enabledDefault.host, '127.0.0.1');
  assert.equal(enabledDefault.port, 3102);

  const tailscaleAuto = resolveWebUiConfig(
    { WEB_UI_ENABLED: 'true', WEB_UI_HOST: 'tailscale', WEB_UI_PORT: '4100' },
    {
      botKey: 'claude',
      providerId: 'claude',
      interfaces: { utun14: [{ address: '100.64.0.42', family: 'IPv4', internal: false }] },
    },
  );
  assert.equal(tailscaleAuto.host, '100.64.0.42');
  assert.equal(tailscaleAuto.port, 4100);

  assert.throws(() => resolveWebUiConfig({ WEB_UI_ENABLED: 'true', WEB_UI_HOST: '0.0.0.0' }), /Refusing to bind/);
  assert.throws(() => createWebUiServer({ host: '0.0.0.0', stateDir: os.tmpdir() }), /Refusing to bind/);
});

test('read-only web UI serves history from state/*.history.json, rejects writes, and streams live SSE turns >2000 chars', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'web-ui-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateDir = path.join(dir, 'state');
  const archiveDir = path.join(dir, 'archive');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(archiveDir, { recursive: true });

  fs.writeFileSync(path.join(stateDir, 'agents.json'), JSON.stringify({
    claude: { name: 'Claudebot', providerId: 'claude' },
    gemini: { name: 'Geminibot', providerId: 'gemini' },
  }));
  fs.writeFileSync(path.join(stateDir, 'claude.sessions.json'), JSON.stringify({ 'ch-1': '11111111-1111-1111-1111-111111111111' }));
  fs.writeFileSync(path.join(stateDir, 'claude.history.json'), JSON.stringify({
    '11111111-1111-1111-1111-111111111111': {
      id: '11111111-1111-1111-1111-111111111111',
      ownerId: 'user-1',
      channelId: 'ch-1',
      channelName: 'research',
      title: 'Analyze quadratic tables',
      updatedAt: 1794000000000,
    },
  }));
  fs.writeFileSync(path.join(stateDir, 'gemini.history.json'), JSON.stringify({
    '22222222-2222-2222-2222-222222222222': {
      id: '22222222-2222-2222-2222-222222222222',
      ownerId: 'user-1',
      channelId: 'ch-2',
      channelName: 'DM',
      title: 'Private notes',
      updatedAt: 1793000000000,
    },
  }));
  fs.writeFileSync(path.join(archiveDir, '2026-12.jsonl'), JSON.stringify({
    ts: '2026-12-05T10:00:00.000Z',
    bot: 'claude',
    name: 'Claudebot',
    channelId: 'ch-1',
    channel: 'research',
    author: 'Example User',
    authorIsBot: false,
    request: 'Earlier question',
    reply: '| A | B |\n| --- | --- |\n| 1 | $x^2$ |',
  }) + '\n');

  const webUi = createWebUiServer({
    botKey: 'gemini',
    botName: 'Geminibot',
    providerId: 'gemini',
    stateDir,
    archiveDir,
    host: '127.0.0.1',
    port: 0,
  });
  await webUi.start();
  t.after(() => webUi.close());

  const page = await httpGet(`${webUi.url}/`);
  assert.equal(page.status, 200);
  assert.match(page.headers['content-type'], /text\/html/);
  assert.match(page.body, /WebUiMarkdown/);
  assert.match(page.body, /EventSource/);

  const postRes = await httpGet(`${webUi.url}/api/state`, 'POST');
  assert.equal(postRes.status, 405);

  const stateRes = await httpGet(`${webUi.url}/api/state`);
  assert.equal(stateRes.status, 200);
  const stateBody = JSON.parse(stateRes.body);
  assert.equal(stateBody.channels.length, 2);
  assert.equal(stateBody.channels[0].channelId, 'ch-1');
  assert.equal(stateBody.channels[0].channelName, 'research');

  const chRes = await httpGet(`${webUi.url}/api/channels/ch-1`);
  const chBody = JSON.parse(chRes.body);
  assert.equal(chBody.sessions.length, 1);
  assert.equal(chBody.sessions[0].isCurrent, true);
  assert.equal(chBody.sessions[0].title, 'Analyze quadratic tables');
  assert.equal(chBody.archivedTurns.length, 1);

  const sse = await openSse(`${webUi.url}/api/events?channelId=ch-1`);
  t.after(() => sse.close());
  await sse.waitFor((evs) => evs.some((e) => e.event === 'snapshot'));

  const events = createTurnEvents();
  webUi.attachTurn(events, { channelId: 'ch-1', channelName: 'research', getRequest: () => 'Show long table' });
  events.emit('thought', { text: 'Formatting table' });
  events.emit('tool_status', { label: 'Writing' });
  const longReply = 'Heading\n\n| Col |\n| --- |\n' + 'x'.repeat(2500);
  events.emit('text', { text: longReply });
  events.emit('done', { result: longReply, text: longReply });

  const otherEvents = createTurnEvents();
  webUi.attachTurn(otherEvents, { channelId: 'ch-2', channelName: 'DM', getRequest: () => 'Other channel' });
  otherEvents.emit('text', { text: 'Should be filtered out' });
  otherEvents.emit('done', { text: 'Should be filtered out' });

  await sse.waitFor((evs) => evs.some((e) => e.event === 'done'));
  assert.ok(!sse.events.some((e) => e.data?.channelId === 'ch-2'));
  const textEv = sse.events.find((e) => e.event === 'text');
  assert.equal(textEv.data.text.length, longReply.length);
  const doneEv = sse.events.find((e) => e.event === 'done');
  assert.equal(doneEv.data.text.length, longReply.length);

  const errEvents = createTurnEvents();
  webUi.attachTurn(errEvents, { channelId: 'ch-1', channelName: 'research', getRequest: () => 'Overflow test' });
  errEvents.emit('text', { text: 'Partial before failure' });

  const sseMid = await openSse(`${webUi.url}/api/events?channelId=ch-1`);
  t.after(() => sseMid.close());
  await sseMid.waitFor((evs) => evs.some((e) => e.event === 'snapshot' && e.data.turns.length === 1));
  assert.equal(sseMid.events[0].data.turns[0].text, 'Partial before failure');

  errEvents.emit('error', {
    error: Object.assign(new Error('prompt is too long'), { partialText: 'Partial before failure' }),
    name: 'Geminibot',
  });
  await sseMid.waitFor((evs) => evs.some((e) => e.event === 'error_event'));
  const errEv = sseMid.events.find((e) => e.event === 'error_event');
  assert.equal(errEv.data.isContextOverflow, true);
  assert.equal(errEv.data.partialText, 'Partial before failure');
});

test('startBot streams live turn events and terminal done/error to embedded Web UI', async (t) => {
  const discord = require('discord.js');
  const originalClient = discord.Client;
  class MockClient extends EventEmitter {
    constructor() {
      super();
      this.user = { id: 'bot-1', username: 'Geminibot' };
      this.guilds = { cache: new Map() };
      this.channels = { cache: new Map(), fetch: async (id) => this.channels.cache.get(id) || null };
    }
    login() {}
  }
  discord.Client = MockClient;
  t.after(() => { discord.Client = originalClient; });

  t.mock.method(require('../src/cli-maintenance'), 'createCliMaintenance', () => ({
    run: (fn) => fn(), reserve: () => () => {}, wait: async () => {}, status: () => ({}), close() {},
  }));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-webui-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateDir = path.join(dir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  const registryFile = path.join(stateDir, 'agents.json');
  const nativeWatchStops = teamControl.watchStops;
  const nativeTurnLock = teamControl.withChannelTurnLock;
  t.mock.method(teamControl, 'watchStops', (stop, opts) => nativeWatchStops(stop, { ...opts, directory: path.join(stateDir, 'team') }));
  t.mock.method(teamControl, 'withChannelTurnLock', (channelId, run) => nativeTurnLock(channelId, run, stateDir));

  let mode = 'success';
  const longAnswer = 'Result\n\n| Item | Value |\n| --- | --- |\n| $\\alpha$ | ' + 'z'.repeat(2300) + ' |';

  const runnerPath = require.resolve('../src/runner');
  delete require.cache[runnerPath];
  const client = require(runnerPath).startBot({
    key: 'gemini',
    token: 'unused',
    name: 'Geminibot',
    defaultName: 'Geminibot',
    providerId: 'gemini',
    workdir: dir,
    permission: 'read-only',
    allowedChannelIds: [],
    allowedUserIds: ['user-1'],
    historyLimit: 0,
    stateDir,
    registryFile,
    webUi: { enabled: true, host: '127.0.0.1', port: 0 },
    async runPrompt(_prompt, _sid, _mid, _sig, _img, onUpdate, onProgress, onSession, opts) {
      onSession('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa');
      opts?.onCommentary?.('Checking formula');
      onProgress('Writing');
      onUpdate('Partial...');
      if (mode === 'error') {
        throw Object.assign(new Error('boom'), { partialText: 'Partial...' });
      }
      onUpdate(longAnswer);
      return { text: longAnswer, sessionId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' };
    },
  });
  t.after(() => client.webUi.close());
  await client.webUiReady;

  const guild = { id: 'guild-1', name: 'Nexus', roles: { everyone: { id: 'everyone' } }, members: { cache: new Map(), fetch: async () => null } };
  const channel = {
    id: 'chan-99',
    name: 'math-lab',
    guild,
    sent: [],
    isThread: () => false,
    permissionsFor: () => ({ has: () => true }),
    async sendTyping() {},
    messages: { fetch: async () => new Map() },
    async send(payload) {
      const msg = {
        id: `m-${this.sent.length + 1}`,
        createdTimestamp: Date.now(),
        ...(typeof payload === 'string' ? { content: payload } : payload),
        async edit(next) { Object.assign(this, next); return this; },
        async delete() {},
      };
      this.sent.push(msg);
      return msg;
    },
  };
  client.channels.cache.set(channel.id, channel);

  const sse = await openSse(`${client.webUi.url}/api/events?channelId=chan-99`);
  t.after(() => sse.close());
  await sse.waitFor((evs) => evs.some((e) => e.event === 'snapshot'));

  const onMessage = client.listeners('messageCreate')[0];
  await onMessage({
    id: 'msg-1',
    channelId: 'chan-99',
    channel,
    author: { id: 'user-1', username: 'Example User', bot: false },
    guild,
    content: '<@bot-1> compute table',
    components: [],
    embeds: [],
    attachments: new Map(),
    messageSnapshots: new Map(),
    createdTimestamp: Date.now(),
    mentions: { has: (u) => u?.id === 'bot-1', users: new Map([['bot-1', client.user]]), members: new Map() },
  });

  await sse.waitFor((evs) => evs.some((e) => e.event === 'done'));
  const doneEv = sse.events.find((e) => e.event === 'done');
  assert.equal(doneEv.data.text, longAnswer);
  assert.ok(doneEv.data.text.length > 2000);
  assert.ok(channel.sent.some((m) => String(m.content || '').includes('Result')));

  const chJson = JSON.parse((await httpGet(`${client.webUi.url}/api/channels/chan-99`)).body);
  assert.equal(chJson.sessions.length, 1);
  assert.equal(chJson.sessions[0].title, '@Geminibot (you) compute table');
  assert.equal(chJson.recentTurns.length, 1);

  mode = 'error';
  await onMessage({
    id: 'msg-2',
    channelId: 'chan-99',
    channel,
    author: { id: 'user-1', username: 'Example User', bot: false },
    guild,
    content: '<@bot-1> trigger error',
    components: [],
    embeds: [],
    attachments: new Map(),
    messageSnapshots: new Map(),
    createdTimestamp: Date.now(),
    mentions: { has: (u) => u?.id === 'bot-1', users: new Map([['bot-1', client.user]]), members: new Map() },
  });

  await sse.waitFor((evs) => evs.some((e) => e.event === 'error_event'));
  const errEv = sse.events.find((e) => e.event === 'error_event');
  assert.equal(errEv.data.partialText, 'Partial...');
  assert.match(errEv.data.detail, /boom/);
  assert.ok(channel.sent.some((m) => String(m.content || '').includes('Response interrupted')));
});
