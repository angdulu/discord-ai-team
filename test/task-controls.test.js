const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const teamControl = require('../src/team-control');
const nativeWatchStops = teamControl.watchStops;
const nativePublishNew = teamControl.publishNewConversation;
const nativeTurnLock = teamControl.withChannelTurnLock;

const tick = () => new Promise(setImmediate);
function embedText(res) {
  const e = res?.embeds?.[0]?.toJSON?.() || {};
  return [e.title, e.description, ...(e.fields || []).map((f) => `${f.name}: ${f.value}`), e.footer?.text].filter(Boolean).join('\n');
}
async function until(check) {
  for (let i = 0; i < 100; i++) { if (check()) return; await tick(); }
  assert.ok(check(), 'expected asynchronous state');
}

function fakeChannel(id = 'channel') {
  return { id, sent: [], async sendTyping() {}, async send(payload) {
    const message = { ...(typeof payload === 'string' ? { content: payload } : payload), deleted: false,
      async edit(next) { Object.assign(this, next); return this; }, async delete() { this.deleted = true; } };
    this.sent.push(message);
    return message;
  } };
}

async function setup(t, runPrompt, { mockHistory = false, allowedChannelIds = [],
  botKey = 'test', providerId = 'codex', refreshWorkers, teamDirectory, initialSessions,
  settings, settingsWrite, registryFile,
  models = [{ key: 'test', label: 'Test', id: () => 'test' }],
  getUsage = async () => ({ plan: 'Test', sections: [] }) } = {}) {
  const discord = require('discord.js');
  class Client extends EventEmitter {
    constructor() {
      super();
      this.user = { id: 'bot', username: 'Test Bot' };
      this.channels = { cache: new Map() };
    }
    login() {}
  }
  const originalClient = discord.Client;
  discord.Client = Client;
  t.after(() => { discord.Client = originalClient; });
  t.mock.method(require('../src/cli-maintenance'), 'createCliMaintenance', () => ({
    run: (fn) => fn(), reserve: () => () => {}, wait: async () => {}, status: () => ({}), close() {},
  }));
  const file = require.resolve('../src/runner');
  delete require.cache[file];
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-controls-'));
  if (initialSessions) fs.writeFileSync(path.join(stateDir, `${botKey}.sessions.json`), JSON.stringify(initialSessions));
  if (settings) {
    t.mock.method(require('../src/agent-settings'), 'readSettings', () => settings);
    t.mock.method(require('../src/agent-settings'), 'updateSettings', async (change) =>
      settingsWrite ? settingsWrite(change, settings) : change(settings));
  }
  const directory = teamDirectory || path.join(stateDir, 'team');
  let teamWatch;
  t.mock.method(teamControl, 'watchStops', (stop, options) => {
    teamWatch = nativeWatchStops(stop, { ...options, directory });
    return teamWatch;
  });
  t.mock.method(teamControl, 'publishNewConversation', (channelId, details) => nativePublishNew(channelId, details, directory));
  t.mock.method(teamControl, 'withChannelTurnLock', (channelId, run) => nativeTurnLock(channelId, run, stateDir));
  if (mockHistory) t.mock.method(require('../src/session-history'), 'listResumableSessionsAsync', async ({ file, userId }) =>
    fs.existsSync(file) ? Object.values(JSON.parse(fs.readFileSync(file, 'utf8'))).filter((entry) => entry.ownerId === userId) : []);
  const stops = [];
  t.mock.method(require('../src/team-control'), 'publishStop', (channelId) => { stops.push(channelId); });
  delete require.cache[file];
  const client = require(file).startBot({ key: botKey, token: 'unused', name: 'Test Bot', defaultName: 'Test Bot',
    runPrompt, refreshWorkers, providerId, workdir: stateDir, permission: 'read-only',
    allowedChannelIds, allowedUserIds: ['user', 'other'], historyLimit: 0, stateDir,
    ...(registryFile ? { registryFile } : {}),
    models, getUsage,
  });
  const target = fakeChannel();
  const send = async (text, channel = target, { author = { id: 'user', username: 'User', bot: false }, mentioned = false,
    components = [], embeds = [], attachments = new Map() } = {}) => {
    await client.listeners('messageCreate')[0]({ id: 'message', channelId: channel.id, channel,
      author, guild: channel.guild || null, content: text, components, embeds,
      attachments, messageSnapshots: new Map(), createdTimestamp: Date.now(),
      mentions: { has: () => mentioned, users: new Map(mentioned ? [['bot', { id: 'bot', bot: true }]] : []), members: new Map() } });
    await tick();
  };
  const click = async (customId, { userId = 'user', channel = target, kind = 'button', value, values = [], commandName, message,
    guild = null, memberPermissions, onAcknowledge, fieldId } = {}) => {
    const interaction = { customId, commandName, user: { id: userId }, channelId: channel.id, channel,
      guild, guildId: guild?.id, memberPermissions, values, message, fields: { getTextInputValue: (id) => {
        if (fieldId && id !== fieldId) throw new Error('Unknown modal field');
        return value;
      } },
      isButton: () => kind === 'button', isModalSubmit: () => kind === 'modal',
      isStringSelectMenu: () => kind === 'select', isChatInputCommand: () => kind === 'command',
      isAutocomplete: () => false, isMessageContextMenuCommand: () => kind === 'context',
      isFromMessage: () => false,
      async reply(payload) { assert.ok(!this.deferred); this.response = payload; this.replied = true; },
      async deferReply(options) { this.deferred = true; this.deferOptions = options; onAcknowledge?.(this); },
      async deferUpdate() { this.deferred = true; onAcknowledge?.(this); },
      async editReply(payload) { this.response = payload; }, async followUp(payload) { this.response = payload; },
      async update(payload) { assert.ok(!this.deferred); this.response = payload; },
      async showModal(modal) { assert.ok(!this.deferred); this.modal = modal.toJSON(); },
    };
    await client.listeners('interactionCreate')[0](interaction);
    return interaction;
  };
  t.after(async () => {
    teamWatch.close();
    await click('control:stop');
    await tick();
    fs.rmSync(stateDir, { recursive: true, force: true });
    delete require.cache[file];
  });
  return { target, send, click, stateDir, stops, refreshTeam: () => teamWatch.refresh() };
}

function controls(message) {
  return (message.components || []).flatMap((row) => row.toJSON().components);
}

function serverChannel(id = '123456') {
  const channel = fakeChannel(id);
  channel.guild = { id: 'guild', roles: { everyone: { id: 'everyone' } }, members: {
    fetch: async (id) => ({ id, displayName: id, user: { username: id } }),
  } };
  channel.permissionsFor = () => ({ has: () => true });
  channel.messages = { fetch: async () => new Map() };
  return channel;
}

test('slow settings writes acknowledge first and leave panel commands responsive', async (t) => {
  let ack;
  let release;
  const settings = {};
  const ui = await setup(t, async () => ({ text: 'Done' }), { settings, settingsWrite: async (change, saved) => {
    assert.equal(ack?.deferred, true);
    await new Promise((resolve) => { release = resolve; });
    change(saved);
  } });
  const channel = serverChannel();
  const pending = ui.click('agent:participation-toggle:user', { channel, guild: channel.guild,
    memberPermissions: { has: () => true }, onAcknowledge: (interaction) => { ack = interaction; } });
  await until(() => release);
  const panel = await ui.click('', { kind: 'command', commandName: 'panel' });
  assert.equal(panel.deferred, true);
  assert.match(panel.response.content, /controls/);
  release();
  const result = await pending;
  assert.match(embedText(result.response), /Auto participation: \*\*ON\*\* \(all agents\)/);
});

test('Debate settings acknowledge before waiting for Discord member lookups', async (t) => {
  let ack;
  let release;
  const ui = await setup(t, async () => ({ text: 'Done' }), { settings: {} });
  const channel = serverChannel();
  channel.guild.members.fetch = async () => {
    assert.equal(ack?.deferred, true);
    return new Promise((resolve) => { release = () => resolve(null); });
  };
  const pending = ui.click('control:debate', { channel, guild: channel.guild,
    memberPermissions: { has: () => true }, onAcknowledge: (interaction) => { ack = interaction; } });
  await until(() => release);
  release();
  assert.match((await pending).response.content, /Debate settings/);
});

test('a settings failure replaces its deferred response with an error', async (t) => {
  t.mock.method(console, 'error', () => {});
  const ui = await setup(t, async () => ({ text: 'Done' }), { settings: {},
    settingsWrite: async () => { throw new Error('Settings write failed'); } });
  const channel = serverChannel();
  const result = await ui.click('agent:participation-toggle:user', { channel, guild: channel.guild,
    memberPermissions: { has: () => true } });
  assert.equal(result.deferred, true);
  assert.match(result.response.content, /Could not update settings: Settings write failed/);
});

test('automatic participation ignores bot panels, progress cards, quota embeds and limit notices', async (t) => {
  let calls = 0;
  const ui = await setup(t, async () => { calls++; return { text: 'Done' }; }, { settings: {
    guilds: { guild: { channels: { '123456': { autoParticipation: true } } } },
  } });
  const channel = serverChannel();
  channel.guild.members.fetch = async () => { throw new Error('Control messages must be ignored before Discord lookups'); };
  const author = { id: 'peer', bot: true };
  await ui.send('Bot controls', channel, { author, components: [{}] });
  await ui.send('Working', channel, { author, components: [{}] });
  await ui.send('', channel, { author, embeds: [{}] });
  await ui.send('Agent-to-agent limit (4) reached.', channel, { author });
  assert.equal(calls, 0);
});

test('New conversation resets every agent only in this channel, aborts work and preserves settings', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'shared-new-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const settings = { guilds: { guild: { channels: { '123456': {
    autoParticipation: true, debate: { enabled: false, maxTurns: 9 }, prompt: { text: 'Shared prompt' },
  } } } } };
  const beforeSettings = JSON.stringify(settings);
  const calls = [];
  let activeSignal;
  let complete;
  const initialSessions = { '123456': 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', elsewhere: 'keep' };
  const a = await setup(t, async (...args) => {
    calls.push(args);
    return { text: 'Fresh answer' };
  }, { settings, botKey: 'a', teamDirectory: directory, initialSessions });
  const b = await setup(t, (...args) => new Promise((resolve) => {
    activeSignal = args[3];
    complete = resolve;
    activeSignal.addEventListener('abort', () => resolve({ text: 'Aborted' }), { once: true });
  }), { settings, botKey: 'b', teamDirectory: directory, initialSessions });
  const channel = serverChannel();
  await b.send('Long task', channel);
  await until(() => activeSignal);
  await b.send('Queued task', channel);
  const reply = await a.click('control:new', { channel, guild: channel.guild });
  assert.match(reply.response.content, /all agents in this channel/);
  b.refreshTeam();
  assert.equal(activeSignal.aborted, true);
  complete({ text: 'Late answer' });
  await tick();
  assert.equal(channel.sent.some((message) => message.content === 'Late answer'), false);
  assert.equal(JSON.stringify(settings), beforeSettings);
  const aReset = JSON.parse(fs.readFileSync(path.join(a.stateDir, 'a.resets.json')))[channel.id];
  const bReset = JSON.parse(fs.readFileSync(path.join(b.stateDir, 'b.resets.json')))[channel.id];
  assert.equal(aReset.id, bReset.id);
  for (const [ui, key] of [[a, 'a'], [b, 'b']]) {
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(ui.stateDir, `${key}.sessions.json`))), { elsewhere: 'keep' });
    assert.ok(JSON.parse(fs.readFileSync(path.join(ui.stateDir, `${key}.history.json`)))[initialSessions[channel.id]]);
  }
  channel.messages.fetch = async () => new Map([['old', {
    createdTimestamp: aReset.at - 100, author: { id: 'user', username: 'User', bot: false },
    content: 'OLD CONTEXT MUST NOT RETURN', mentions: { users: new Map() },
  }]]);
  await new Promise((resolve) => setTimeout(resolve, 2));
  await a.send('New request', channel);
  await until(() => calls.length === 1);
  assert.equal(calls[0][1], undefined);
  assert.match(calls[0][0], /Shared prompt/);
  assert.doesNotMatch(calls[0][0], /OLD CONTEXT/);
});

test('saving and clearing a channel prompt updates the common value and removes old per-agent prompts', async (t) => {
  const settings = { guilds: { guild: { channels: { '123456': {
    agents: { test: { prompt: { text: 'Old test prompt' } }, peer: { prompt: { text: 'Old peer prompt' } } },
  } } } } };
  const ui = await setup(t, async () => ({ text: 'Done' }), { settings });
  const channel = serverChannel();
  const options = { channel, guild: channel.guild, memberPermissions: { has: () => true }, kind: 'modal' };
  const open = () => ui.click('agent:prompt-channel:user', { ...options, kind: 'button' });
  let modal = (await open()).modal;
  await ui.click(modal.custom_id, { ...options, value: 'Shared prompt', fieldId: modal.components[0].components[0].custom_id });
  const { promptSetting } = require('../src/agent-settings');
  for (const key of ['test', 'peer', 'new-agent']) {
    assert.equal(promptSetting(settings, 'guild', channel.id, key).channelText, 'Shared prompt');
  }
  const local = settings.guilds.guild.channels[channel.id];
  assert.equal(local.agents.peer.prompt, undefined);
  modal = (await open()).modal;
  await ui.click(modal.custom_id, { ...options, value: '', fieldId: modal.components[0].components[0].custom_id });
  assert.equal(promptSetting(settings, 'guild', channel.id, 'peer').channelText, '');
});

test('prompt editors isolate channel values and never reuse another form identity', async (t) => {
  const settings = { guilds: { guild: { agents: { test: { prompt: { text: 'Server instructions' } } },
    channels: { '123456': { prompt: { text: 'Only in personal chat' } } } } } };
  const ui = await setup(t, async () => ({ text: 'Done' }), { settings });
  const first = serverChannel();
  first.name = 'personal';
  const second = serverChannel('234567');
  second.name = 'work';
  const options = (channel, extra = {}) => ({ channel, guild: channel.guild,
    memberPermissions: { has: () => true }, ...extra });
  const panel = await ui.click('control:settings', options(second));
  assert.match(embedText(panel.response), /Channel prompt \(all agents\): \(none\)/);
  assert.doesNotMatch(embedText(panel.response), /Only in personal chat/);
  const a = (await ui.click('agent:prompt-channel:user', options(first))).modal;
  const b = (await ui.click('agent:prompt-channel:user', options(second))).modal;
  const field = (modal) => modal.components[0].components[0];
  assert.equal(field(a).value, 'Only in personal chat');
  assert.equal(field(b).value, '');
  assert.notEqual(a.custom_id, b.custom_id);
  assert.notEqual(field(a).custom_id, field(b).custom_id);
  assert.match(b.title, /#work/);
  assert.ok(b.custom_id.length <= 100);
  const reopened = (await ui.click('agent:prompt-channel:user', options(second))).modal;
  assert.notEqual(reopened.custom_id, b.custom_id);
  assert.notEqual(field(reopened).custom_id, field(b).custom_id);
  const server = (await ui.click('agent:prompt-server:user', options(second))).modal;
  assert.equal(field(server).value, 'Server instructions');
  assert.notEqual(server.custom_id, b.custom_id);
  const wrongChannel = await ui.click(a.custom_id, options(second,
    { kind: 'modal', value: 'Wrong channel', fieldId: field(a).custom_id }));
  assert.match(wrongChannel.response.content, /original channel/);
  const wrongUser = await ui.click(b.custom_id, options(second,
    { kind: 'modal', userId: 'other', value: 'Wrong user', fieldId: field(b).custom_id }));
  assert.match(wrongUser.response.content, /own settings panel/);
  const outdated = await ui.click('agent:prompt-save:user:channel', options(second, { kind: 'modal', value: 'Old draft' }));
  assert.match(outdated.response.content, /outdated/);
  t.mock.method(console, 'error', () => {});
  const invalid = await ui.click(a.custom_id, options(first, { kind: 'modal', value: '', fieldId: 'old-field' }));
  assert.match(invalid.response.content, /Could not update settings/);
  assert.equal(settings.guilds.guild.channels['123456'].prompt.text, 'Only in personal chat');
  await ui.click(b.custom_id, options(second, { kind: 'modal', value: 'Work instructions', fieldId: field(b).custom_id }));
  assert.equal(settings.guilds.guild.channels['123456'].prompt.text, 'Only in personal chat');
  assert.equal(settings.guilds.guild.channels['234567'].prompt.text, 'Work instructions');
  assert.equal(settings.guilds.guild.agents.test.prompt.text, 'Server instructions');
  const savedServer = await ui.click(server.custom_id, options(second,
    { kind: 'modal', value: 'Updated server instructions', fieldId: field(server).custom_id }));
  assert.match(embedText(savedServer.response), /Server prompt: “Updated server instructions”/);
  assert.equal(settings.guilds.guild.channels['234567'].prompt.text, 'Work instructions');
});

test('auto participation is opt-in per channel, and SKIP produces no visible activity', async (t) => {
  const settings = {};
  const calls = [];
  let finish;
  const ui = await setup(t, (...args) => {
    calls.push(args);
    args[5]('[[SKIP]]');
    args[6]?.('Thinking');
    args[8].onCommentary('Deciding');
    return new Promise((resolve) => { finish = resolve; });
  }, { settings });
  const channel = serverChannel();
  let typing = 0;
  channel.sendTyping = async () => { typing++; };
  await ui.send('Unmentioned message', channel);
  assert.equal(calls.length, 0);
  const denied = await ui.click('agent:participation-toggle:user', { channel, guild: channel.guild });
  assert.match(denied.response.content, /Manage Server/);
  const enabled = await ui.click('agent:participation-toggle:user', {
    channel, guild: channel.guild, memberPermissions: { has: () => true },
  });
  assert.match(embedText(enabled.response), /Auto participation: \*\*ON\*\* \(all agents\)/);
  const saved = settings.guilds.guild.channels[channel.id];
  assert.equal(saved.autoParticipation, true);
  saved.agents = { test: { prompt: { text: 'Speak only when useful.' } } };
  await ui.send('Consider this', channel);
  await until(() => calls.length === 1);
  assert.match(calls[0][0], /Speak only when useful/);
  assert.match(calls[0][0], /return exactly \[\[SKIP\]\]/);
  await ui.send('Queued optional message', channel);
  await ui.send('Different channel', serverChannel('234567'));
  assert.equal(calls.length, 1);
  await ui.click('control:stop', { channel });
  calls[0][5]('Late text after cancellation');
  finish({ text: '[[SKIP]]' });
  await tick();
  await ui.send('Stop prevents automatic restart', channel);
  assert.equal(calls.length, 1);
  assert.deepEqual(channel.sent, []);
  assert.equal(typing, 0);
});

test('optional replies can skip silently and later publish a useful answer', async (t) => {
  const settings = { guilds: { guild: { channels: { '123456': {
    agents: { test: { autoParticipation: true } }, debate: { enabled: false },
  } } } } };
  let calls = 0;
  let update;
  let complete;
  const ui = await setup(t, async (...args) => {
    calls++;
    args[8].onCommentary('Hidden commentary');
    if (calls === 1) {
      for (const part of [' ', '[', '[[', '[[S', '[[SKIP', '[[SKIP]]']) args[5](part);
      return { text: ' [[SKIP]]\n' };
    }
    update = args[5];
    return new Promise((resolve) => { complete = resolve; });
  }, { settings });
  const channel = serverChannel();
  let typing = 0;
  channel.sendTyping = async () => { typing++; };
  await ui.send('No need to reply', channel);
  await until(() => calls === 1);
  await tick();
  assert.deepEqual(channel.sent, []);
  assert.equal(typing, 0);
  await ui.send('Something useful', channel);
  await until(() => update);
  assert.equal(typing, 0);
  update('Useful');
  assert.equal(typing, 1);
  update('Useful answer');
  assert.equal(typing, 1);
  await tick();
  const progress = channel.sent.find((message) => controls(message).some((item) => item.label === 'Stop'));
  assert.ok(progress);
  assert.match(progress.content, /Writing/);
  complete({ text: 'Useful answer' });
  await until(() => channel.sent.some((message) => message.content === 'Useful answer'));
  assert.equal(channel.sent.filter((message) => !message.deleted).length, 1);
  assert.equal(progress.deleted, true);
  update('Late provider event');
  assert.equal(typing, 1);
});

test('auto tool use shows the normal progress controls and can be stopped before any answer text', async (t) => {
  let stream;
  const ui = await setup(t, (...args) => new Promise((resolve) => {
    stream = { update: args[5], progress: args[6], signal: args[3] };
    args[8].onControl({ steer: async () => {} });
    args[6]('Thinking');
    args[8].onCommentary('Considering whether to participate');
    args[3].addEventListener('abort', () => resolve({ text: '' }), { once: true });
  }), { settings: { guilds: { guild: { channels: { '123456': {
    autoParticipation: true, debate: { enabled: true },
  } } } } } });
  const registryFile = require('../src/agent-registry').REGISTRY_FILE;
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (file, ...args) => file === registryFile
    ? JSON.stringify({ peer: { id: '345678', pid: process.pid, name: 'Peer' } }) : read(file, ...args));
  const channel = serverChannel();
  await ui.send('Check the files if useful', channel, { author: { id: '345678', bot: true } });
  await until(() => stream);
  assert.deepEqual(channel.sent, []);
  stream.progress('Running commands');
  await tick();
  const progress = channel.sent.find((message) => controls(message).some((item) => item.label === 'Stop'));
  assert.match(progress.content, /Running commands/);
  assert.deepEqual(controls(progress).map((item) => item.label), ['Stop', 'Stop all', 'Send update', 'Queue']);
  const denied = await ui.click(controls(progress)[0].custom_id, { channel, guild: channel.guild, userId: 'stranger' });
  assert.match(denied.response.content, /not allowed/);
  await ui.click(controls(progress)[0].custom_id, { channel, guild: channel.guild });
  assert.equal(stream.signal.aborted, true);
  await until(() => progress.deleted);
  stream.progress('Editing files');
  stream.update('Late answer');
  await tick();
  assert.equal(channel.sent.filter((message) => !message.deleted).length, 0);
});

test('an auto task reports a tool failure through the normal error response', async (t) => {
  t.mock.method(console, 'error', () => {});
  const ui = await setup(t, async (...args) => {
    args[6]('Running commands');
    throw new Error('Command failed');
  }, { settings: { guilds: { guild: { channels: { '123456': {
    autoParticipation: true, debate: { enabled: false },
  } } } } } });
  const channel = serverChannel();
  await ui.send('Check the command', channel);
  await until(() => channel.sent.some((message) => message.content?.includes('Command failed')));
  const visible = channel.sent.filter((message) => !message.deleted);
  assert.equal(visible.length, 1);
  assert.match(visible[0].content, /Command failed/);
});

test('unmentioned peer replies obey Debate OFF, its turn limit, and the final limit check', async (t) => {
  const channel = serverChannel();
  const local = { agents: { test: { autoParticipation: true } }, debate: { enabled: false, maxTurns: 2 } };
  const settings = { guilds: { guild: { channels: { [channel.id]: local } } } };
  let calls = 0;
  const ui = await setup(t, async () => {
    calls++;
    if (calls === 1) return { text: '[[SKIP]]' };
    if (calls === 3) local.debate.enabled = false;
    return { text: 'Peer answer' };
  }, { settings });
  const registryFile = require('../src/agent-registry').REGISTRY_FILE;
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (file, ...args) => file === registryFile
    ? JSON.stringify({ peer: { id: '345678', pid: process.pid, name: 'Peer' } }) : read(file, ...args));
  const peer = { id: '345678', username: 'Peer', bot: true };
  await ui.send('No debate', channel, { author: peer });
  assert.deepEqual(channel.sent, []);
  local.debate.enabled = true;
  channel.messages.fetch = async () => new Map([
    ['a', { author: { id: 'bot', bot: true }, content: 'Previous answer' }],
    ['b', { author: { id: 'user', bot: false }, content: 'Question' }],
  ]);
  await ui.send('Limit reached', channel, { author: peer });
  assert.equal(calls, 0);
  assert.deepEqual(channel.sent, []);
  channel.messages.fetch = async () => new Map([['progress', {
    author: { id: 'another-agent', bot: true }, content: 'Running commands', components: [{}],
  }]]);
  await ui.send('Can skip', channel, { author: peer });
  await until(() => calls === 1);
  await tick();
  assert.deepEqual(channel.sent, []);
  await ui.send('Can answer', channel, { author: peer });
  await until(() => channel.sent.length === 1);
  assert.equal(channel.sent[0].content, 'Peer answer');
  await ui.send('Debate disabled while answering', channel, { author: peer });
  await until(() => calls === 3);
  await tick();
  assert.equal(channel.sent.length, 1);
});

test('channel model selections stay isolated in panels, saved preferences and prompt execution', async (t) => {
  const calls = [];
  const ui = await setup(t, async (prompt, session, model) => {
    calls.push(model);
    return { text: 'Done.' };
  }, { models: ['first', 'second'].map((key) => ({
    key, label: key, efforts: ['low', 'high'], id: (effort) => `${key}@${effort}`,
  })) });
  const other = fakeChannel('other-channel');
  await ui.click('test:model:0', { kind: 'select', values: ['second'] });
  await ui.click('test:effort:0', { kind: 'select', values: ['low'] });
  const otherPanel = await ui.click('control:model', { channel: other });
  assert.match(otherPanel.response.content, /\*\*first\*\* · high/);
  assert.match(otherPanel.response.content, /only to this channel/);
  await ui.click('test:effort:0', { kind: 'select', values: ['high'], channel: other });
  const selectedPanel = await ui.click('control:model');
  assert.match(selectedPanel.response.content, /\*\*second\*\* · low/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(ui.stateDir, 'test.prefs.json'), 'utf8')), {
    channel: { model: 'second', effort: 'low' },
    'other-channel': { model: 'first', effort: 'high' },
  });
  await ui.send('Use this channel model');
  await until(() => calls.length === 1);
  await ui.send('Use the other channel model', other);
  await until(() => calls.length === 2);
  assert.deepEqual(calls, ['second@low', 'first@high']);
});

test('streamed commentary appears once while the progress card keeps its controls', async (t) => {
  let stream;
  let complete;
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const ui = await setup(t, (...args) => new Promise((resolve) => {
    stream = { update: args[5], progress: args[6], commentary: args[8].onCommentary };
    complete = resolve;
    args[3].addEventListener('abort', () => resolve({ text: '' }), { once: true });
  }));
  await ui.send('Make the requested change');
  await until(() => stream);
  const commentary = 'I’ll update the requested setting.';
  stream.update(commentary);
  stream.commentary(commentary);
  now += 2100;
  stream.progress('Working');
  await tick();
  const visible = ui.target.sent.filter((message) => !message.deleted);
  assert.equal(visible.filter((message) => message.content.includes(commentary)).length, 1);
  const progress = visible.find((message) => controls(message).some((item) => item.label === 'Stop'));
  assert.match(progress.content, /Working/);
  assert.doesNotMatch(progress.content, /I’ll update/);
  assert.deepEqual(controls(progress).map((item) => item.label), ['Stop', 'Stop all', 'Queue']);
  complete({ text: 'Updated.' });
  await until(() => ui.target.sent.some((message) => message.content === 'Updated.'));
  assert.ok(progress.deleted);
  assert.equal(ui.target.sent.filter((message) => !message.deleted).length, 1);
});

test('queued requests can be cancelled independently and stale task controls never stop the next request', async (t) => {
  const calls = [];
  const ui = await setup(t, (...args) => new Promise((resolve) => {
    calls.push({ args, resolve });
    args[8].onControl({ steer: async () => {} });
    args[3].addEventListener('abort', () => resolve({ text: 'Aborted answer', sessionId: 'session' }), { once: true });
  }));
  await ui.send('First request');
  await until(() => calls.length === 1);
  const progress = ui.target.sent.find((message) => controls(message).some((item) => item.label === 'Stop'));
  const stop = controls(progress).find((item) => item.label === 'Stop').custom_id;
  await ui.send('Cancel this request');
  await ui.send('Keep this request');
  const receipts = ui.target.sent.filter((message) => message.content.includes('Request queued'));
  assert.equal(receipts.length, 2);
  const cancel = controls(receipts[0]).find((item) => item.label === 'Cancel request').custom_id;
  const denied = await ui.click(cancel, { userId: 'other' });
  assert.match(denied.response.content, /Only the requester/);
  await ui.click(cancel);
  await ui.click(stop);
  await until(() => calls.length === 2);
  assert.match(calls[1].args[0], /Keep this request/);
  assert.ok(!ui.target.sent.some((message) => message.content === 'Aborted answer'));
  const stale = await ui.click(stop);
  assert.match(stale.response.content, /no longer active/);
  assert.equal(calls[1].args[3].aborted, false);
  calls[1].resolve({ text: 'Done', sessionId: 'session' });
  await until(() => ui.target.sent.some((message) => message.content === 'Done'));
  assert.deepEqual(controls(ui.target.sent.find((message) => message.content === 'Done')), []);
});

test('steering is tied to the active task and task cards no longer offer per-task alerts', async (t) => {
  let complete;
  let received;
  const ui = await setup(t, (...args) => new Promise((resolve) => {
    complete = resolve;
    args[8].onControl({ steer: async (text) => { received = text; } });
    args[3].addEventListener('abort', () => resolve({ text: '', sessionId: 'session' }), { once: true });
  }));
  await ui.send('Build a page');
  await until(() => complete);
  const progress = ui.target.sent.find((message) => controls(message).some((item) => item.label === 'Stop'));
  assert.deepEqual(controls(progress).map((item) => item.label), ['Stop', 'Stop all', 'Send update', 'Queue']);
  const id = controls(progress).find((item) => item.label === 'Stop').custom_id.split(':')[1];
  const wrongChannel = await ui.click(`task:${id}:steer`, { channel: fakeChannel('elsewhere') });
  assert.match(wrongChannel.response.content, /no longer active/);
  const open = await ui.click(`task:${id}:steer`);
  assert.equal(open.modal.title, 'Update the running task');
  await ui.click(open.modal.custom_id, { kind: 'modal', value: 'Use a mobile layout' });
  assert.equal(received, 'Use a mobile layout');
  const retired = await ui.click(`task:${id}:notify`);
  assert.match(retired.response.content, /Invalid task action/);
  complete({ text: 'Done', sessionId: 'session' });
  await until(() => ui.target.sent.some((message) => message.content === 'Done'));
  assert.ok(!ui.target.sent.some((message) => message.content.includes('finished your task')));
});

test('ordinary chat questions finish the turn and the next message resumes the saved session without injected instructions', async (t) => {
  const calls = [];
  const ui = await setup(t, async (...args) => {
    calls.push(args);
    return { sessionId: 'session', text: calls.length === 1 ? 'What design do you want?' : 'I kept it simple.' };
  });
  await ui.send('Ask about the design before building the page');
  await until(() => ui.target.sent.some((message) => message.content === 'What design do you want?'));
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'Ask about the design before building the page');
  assert.equal(calls[0][8].onQuestion, undefined);
  assert.equal(JSON.parse(fs.readFileSync(path.join(ui.stateDir, 'test.sessions.json'))).channel, 'session');
  assert.deepEqual(controls(ui.target.sent.find((message) => message.content === 'What design do you want?')), []);
  await ui.send('Keep it simple');
  await until(() => ui.target.sent.some((message) => message.content === 'I kept it simple.'));
  assert.equal(calls.length, 2);
  assert.equal(calls[1][1], 'session');
  assert.equal(calls[1][0], 'Keep it simple');
  const panel = await ui.click('', { kind: 'command', commandName: 'panel' });
  assert.match(panel.response.content, /Test Bot controls/);
  assert.equal(panel.response.flags, undefined);
  const model = await ui.click('control:model');
  assert.ok(model.deferred && model.response.components.length);
  const settings = await ui.click('control:settings');
  assert.match(embedText(settings.response), /Completion alerts: \*\*OFF\*\*/);
  assert.equal(controls(settings.response).length, 1);
});

test('saved completion alerts apply only to this user and channel, and only to long future tasks', async (t) => {
  const pending = [];
  const ui = await setup(t, (...args) => new Promise((resolve) => {
    pending.push(resolve);
    args[3].addEventListener('abort', () => resolve({ text: '', sessionId: 'session' }), { once: true });
  }));
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const settings = await ui.click('control:settings');
  const toggleId = controls(settings.response)[0].custom_id;
  const wrongUser = await ui.click(toggleId, { userId: 'other' });
  assert.match(wrongUser.response.content, /own settings panel/);
  const toggled = await ui.click(toggleId);
  assert.match(embedText(toggled.response), /Completion alerts: \*\*ON\*\*/);
  assert.equal(controls(toggled.response)[0].label, 'Alerts: ON');
  const preferences = JSON.parse(fs.readFileSync(path.join(ui.stateDir, 'test.notifications.json')));
  assert.deepEqual(preferences, { 'channel:user': true });
  await ui.send('Short task');
  pending[0]({ text: 'Short done.', sessionId: 'session' });
  await until(() => ui.target.sent.some((message) => message.content === 'Short done.'));
  assert.ok(!ui.target.sent.some((message) => message.content.includes('finished your task')));
  await ui.send('Long task');
  await until(() => pending.length === 2);
  now += 61000;
  pending[1]({ text: 'Long done.', sessionId: 'session' });
  await until(() => ui.target.sent.some((message) => message.content.includes('finished your task')));
  const alert = ui.target.sent.find((message) => message.content.includes('finished your task'));
  assert.deepEqual(alert.allowedMentions, { users: ['user'] });
  const otherSettings = await ui.click('control:settings', { userId: 'other' });
  assert.match(embedText(otherSettings.response), /Completion alerts: \*\*OFF\*\*/);
  const otherUser = await ui.click(controls(otherSettings.response)[0].custom_id, { userId: 'other' });
  assert.match(embedText(otherUser.response), /\*\*ON\*\*/);
  const elsewhere = await ui.click('control:settings', { channel: fakeChannel('elsewhere') });
  assert.match(embedText(elsewhere.response), /Completion alerts: \*\*OFF\*\*/);
});

test('former question protocol is streamed and delivered as text without starting an answer wait', async (t) => {
  const calls = [];
  const output = '```discord-question\n{"questions":[{"question":"Which design?","options":["Minimal"]}]}\n```';
  const ui = await setup(t, async (...args) => {
    calls.push(args);
    const text = calls.length === 1 ? output : 'Done.';
    args[5](text);
    return { sessionId: 'session', text };
  });
  await ui.send('Show this protocol as text');
  await until(() => ui.target.sent.some((message) => message.content === output));
  assert.equal(calls.length, 1);
  assert.deepEqual(controls(ui.target.sent.find((message) => message.content === output)), []);
  assert.ok(!ui.target.sent.some((message) => message.content.includes('Question 1 of 1')));
  await ui.send('Continue');
  await until(() => ui.target.sent.some((message) => message.content === 'Done.'));
  assert.equal(calls.length, 2);
  assert.equal(calls[1][1], 'session');
});

test('Resume and Rename work from the panel, including modal ownership and channel checks', async (t) => {
  const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const ui = await setup(t, async () => ({ text: 'Saved.', sessionId: id }), { mockHistory: true });
  await ui.send('Project conversation');
  await until(() => ui.target.sent.some((message) => message.content === 'Saved.'));
  const rename = await ui.click('control:rename');
  const menu = rename.response.components[0].toJSON().components[0];
  assert.equal(menu.options[0].value, id);
  const open = await ui.click(menu.custom_id, { kind: 'select', values: [id] });
  assert.equal(open.modal.title, 'Rename conversation');
  const wrongUser = await ui.click(open.modal.custom_id, { kind: 'modal', userId: 'other', value: 'Wrong' });
  assert.match(wrongUser.response.content, /own Rename menu/);
  const wrongChannel = await ui.click(open.modal.custom_id, { kind: 'modal', channel: fakeChannel('elsewhere'), value: 'Wrong' });
  assert.match(wrongChannel.response.content, /original channel/);
  const renamed = await ui.click(open.modal.custom_id, { kind: 'modal', value: 'Updated project name' });
  assert.match(renamed.response.content, /Updated project name/);
  const resume = await ui.click('control:resume');
  const resumeMenu = resume.response.components[0].toJSON().components[0];
  assert.equal(resumeMenu.options[0].label, 'Updated project name');
  const resumed = await ui.click(resumeMenu.custom_id, { kind: 'select', values: [id] });
  assert.match(resumed.response.content, /Resuming/);
  await ui.click('control:new');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(ui.stateDir, 'test.sessions.json'))), {});
});

test('settings and debate are reachable without slash options and retain server-manager checks', async (t) => {
  const ui = await setup(t, async () => ({ text: 'Done.' }));
  const guild = { id: 'guild', members: { fetch: async () => null } };
  const channel = Object.assign(fakeChannel(), { guild });
  const permissions = { has: () => true };
  const embedText = (res) => {
    const e = res.embeds?.[0]?.toJSON?.() || {};
    return [e.title, e.description, ...(e.fields || []).map((f) => `${f.name}: ${f.value}`), e.footer?.text].filter(Boolean).join('\n');
  };
  const agent = await ui.click('control:settings', { guild, channel, memberPermissions: permissions });
  assert.match(embedText(agent.response), /Test Bot · #/);
  const debateId = controls(agent.response).find((item) => item.label === 'Debate').custom_id;
  const debate = await ui.click(debateId, { guild, channel, memberPermissions: permissions });
  assert.match(debate.response.content, /Debate settings/);
  const denied = await ui.click('control:debate', { guild, channel, memberPermissions: { has: () => false } });
  assert.match(denied.response.content, /Manage Server permission/);
});

test('regular users can change personal alerts without gaining administrative access', async (t) => {
  const embedText = (res) => {
    const e = res.embeds?.[0]?.toJSON?.() || {};
    return [e.title, e.description, ...(e.fields || []).map((f) => `${f.name}: ${f.value}`), e.footer?.text].filter(Boolean).join('\n');
  };
  const ui = await setup(t, async () => ({ text: 'Done.' }), { allowedChannelIds: ['channel'] });
  const guild = { id: 'guild' };
  const channel = Object.assign(fakeChannel(), { guild });
  const memberPermissions = { has: () => false };
  const options = { guild, channel, memberPermissions };
  const settings = await ui.click('control:settings', options);
  assert.equal(settings.deferOptions.flags, require('discord.js').MessageFlags.Ephemeral);
  assert.doesNotMatch(embedText(settings.response), /Workspace|Server prompt|File access|Discord token/);
  assert.deepEqual(controls(settings.response).map((item) => item.label), ['Alerts: OFF']);
  const toggled = await ui.click(controls(settings.response)[0].custom_id, options);
  assert.match(embedText(toggled.response), /Completion alerts: \*\*ON\*\*/);
  for (const action of ['tab-agent', 'tab-runtime', 'name-edit', 'prompt-server', 'idle-toggle', 'workers-set', 'history-set', 'permission-select']) {
    const denied = await ui.click(`agent:${action}:user`, { ...options, kind: action === 'permission-select' ? 'select' : 'button', values: ['full'] });
    assert.match(denied.response.content, /Manage Server permission/);
  }
  const blockedOptions = { ...options, channel: fakeChannel('blocked') };
  const blocked = await ui.click('control:settings', blockedOptions);
  assert.match(blocked.response.content, /not allowed/);
  const blockedToggle = await ui.click(controls(settings.response)[0].custom_id, blockedOptions);
  assert.match(blockedToggle.response.content, /not allowed/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(ui.stateDir, 'test.notifications.json'))), { 'channel:user': true });
});

test('a peer agent mention shows the running-task card with Stop and Stop all', async (t) => {
  const channel = serverChannel();
  const settings = { guilds: { guild: { channels: { [channel.id]: { debate: { enabled: true, maxTurns: 9 } } } } } };
  let activeSignal;
  const ui = await setup(t, (...args) => new Promise((resolve) => {
    activeSignal = args[3];
    activeSignal.addEventListener('abort', () => resolve({ text: 'Stopped.' }), { once: true });
  }), { settings });
  const registryFile = require('../src/agent-registry').REGISTRY_FILE;
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (file, ...args) => file === registryFile
    ? JSON.stringify({ peer: { id: '345678', pid: process.pid, name: 'Peer' } }) : read(file, ...args));
  await ui.send('Please check this', channel, { author: { id: '345678', username: 'Peer', bot: true }, mentioned: true });
  await until(() => activeSignal);
  await until(() => channel.sent.some((message) => controls(message).length));
  const progress = channel.sent.find((message) => controls(message).length);
  const labels = controls(progress).map((item) => item.label);
  assert.ok(labels.includes('Stop') && labels.includes('Stop all'), labels.join(', '));
  await ui.click(controls(progress).find((item) => item.label === 'Stop').custom_id, { channel });
  assert.equal(activeSignal.aborted, true);
});

test('Stop all on the running-task card clears pending requests and publishes a team stop', async (t) => {
  let calls = 0;
  let activeSignal;
  const ui = await setup(t, (...args) => new Promise((resolve) => {
    calls++;
    activeSignal = args[3];
    activeSignal.addEventListener('abort', () => resolve({ text: 'Stopped.' }), { once: true });
  }));
  await ui.send('Active');
  await ui.send('Queued');
  const progress = ui.target.sent.find((message) => controls(message).some((item) => item.label === 'Stop all'));
  await ui.click(controls(progress).find((item) => item.label === 'Stop all').custom_id);
  assert.equal(activeSignal.aborted, true);
  assert.deepEqual(ui.stops, ['channel']);
  await tick();
  assert.equal(calls, 1);
  const queue = await ui.click('control:queue');
  assert.match(queue.response.content, /Queued: \*\*0\*\*/);
});

test('Usage opens All usage in the same private view without invoking live providers in the test', async (t) => {
  const ui = await setup(t, async () => ({ text: 'Done.' }));
  const registryFile = require('../src/agent-registry').REGISTRY_FILE;
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (file, ...args) => file === registryFile
    ? JSON.stringify({ test: { id: 'bot', pid: process.pid, providerId: 'codex', name: 'Test Bot' } }) : read(file, ...args));
  const providerFile = require.resolve('../src/providers/codex');
  const original = require(providerFile);
  let calls = 0;
  require.cache[providerFile].exports = () => ({ usage: async () => {
    calls++;
    return { plan: 'Test plan', sections: [{ name: 'Limits', buckets: [{ label: '5h', left: 80 }] }] };
  } });
  t.after(() => { require.cache[providerFile].exports = original; });
  const usage = await ui.click('control:usage');
  assert.equal(usage.response.embeds[0].toJSON().title, 'Test Bot · Plan usage');
  const privateMessage = { flags: { has: () => true } };
  const all = await ui.click(controls(usage.response).find((item) => item.label === 'All usage').custom_id,
    { message: privateMessage });
  assert.equal(all.deferred, true);
  assert.equal(all.replied, undefined);
  assert.equal(calls, 1);
  assert.equal(all.response.embeds[0].toJSON().title, 'Test Bot · Plan usage');
  assert.deepEqual(controls(all.response).map((item) => item.label), ['Refresh', 'Usage', 'Panel', 'Post']);
  const postedUsageAll = await ui.click('control:post-usage-all', { message: { ...privateMessage, embeds: all.response.embeds } });
  assert.equal(postedUsageAll.response.content, 'Posted to this channel.');
  assert.equal(ui.target.sent.length, 1);
  assert.deepEqual(controls(ui.target.sent[0]).map((item) => item.label), ['Refresh', 'Usage', 'Panel']);
  const publicMessage = { flags: { has: () => false } };
  const refreshed = await ui.click('control:usage-all-refresh', { message: publicMessage });
  assert.equal(refreshed.deferred, true);
  assert.equal(calls, 2);
  assert.deepEqual(controls(refreshed.response).map((item) => item.label), ['Refresh', 'Usage', 'Panel']);
  const denied = await ui.click('control:usage-all-refresh', { message: publicMessage, userId: 'stranger' });
  assert.match(denied.response.content, /not allowed/);
  const publicBack = await ui.click('control:usage', { message: publicMessage });
  assert.equal(publicBack.response.embeds[0].toJSON().title, 'Test Bot · Plan usage');
  assert.deepEqual(controls(publicBack.response).map((item) => item.label), ['Refresh', 'All usage', 'Panel']);
});

test('All usage remains accessible when this agent’s usage cannot be read', async (t) => {
  const ui = await setup(t, async () => ({ text: 'Done.' }), {
    getUsage: async () => { throw new Error('Usage unavailable'); },
  });
  const usage = await ui.click('control:usage');
  assert.match(usage.response.content, /Could not read usage: Usage unavailable/);
  assert.deepEqual(usage.response.embeds, []);
  assert.ok(controls(usage.response).some((item) => item.custom_id === 'control:usage-all'));
});

test('panel opens ephemerally with Post and posts a persistent channel panel without Dismiss', async (t) => {
  const { MessageFlags } = require('discord.js');
  const ui = await setup(t, async () => ({ text: 'Done.' }));
  const opened = await ui.click('', { kind: 'command', commandName: 'panel' });
  assert.equal(opened.deferOptions.flags, MessageFlags.Ephemeral);
  assert.match(opened.response.content, /Use \*\*Post\*\*/);
  assert.deepEqual(controls(opened.response).map((item) => item.label),
    ['Agent settings', 'Model', 'Usage', 'New conversation', 'Resume', 'Rename', 'Status', 'Refresh', 'Post']);
  const legacyMenu = await ui.click('', { kind: 'context', commandName: 'Panel' });
  assert.equal(legacyMenu.deferOptions.flags, MessageFlags.Ephemeral);

  const posted = await ui.click('control:post-panel', { message: { flags: { has: () => true } } });
  assert.equal(posted.response.content, 'Posted to this channel.');
  assert.equal(ui.target.sent.length, 1);
  const publicPanel = ui.target.sent[0];
  assert.match(publicPanel.content, /Pin this message/);
  assert.deepEqual(controls(publicPanel).map((item) => item.label),
    ['Agent settings', 'Model', 'Usage', 'New conversation', 'Resume', 'Rename', 'Status', 'Refresh']);
  for (const label of ['Queue', 'Stop', 'Stop all', 'Post panel to channel', 'Refresh panel', 'Completion alerts', 'Debate settings', 'All usage', 'Dismiss']) {
    assert.ok(!controls(publicPanel).some((item) => item.label === label));
  }

  const refreshedPublic = await ui.click('control:refresh-panel', { message: { flags: { has: () => false } } });
  assert.ok(!controls(refreshedPublic.response).some((item) => item.label === 'Dismiss' || item.label === 'Post'));
  const refreshedEphemeral = await ui.click('control:refresh-panel', { message: { flags: { has: () => true } } });
  assert.ok(controls(refreshedEphemeral.response).some((item) => item.label === 'Post'));
});

test('ephemeral Usage can post a persistent public usage card that stays public on refresh', async (t) => {
  const { MessageFlags } = require('discord.js');
  const ui = await setup(t, async () => ({ text: 'Done.' }));
  const usage = await ui.click('control:usage');
  assert.equal(usage.deferOptions.flags, MessageFlags.Ephemeral);
  assert.deepEqual(controls(usage.response).map((item) => item.label), ['Refresh', 'All usage', 'Panel', 'Post']);
  const posted = await ui.click('control:post-usage', { message: { flags: { has: () => true }, embeds: usage.response.embeds } });
  assert.equal(posted.response.content, 'Posted to this channel.');
  assert.equal(ui.target.sent.length, 1);
  const publicUsage = ui.target.sent[0];
  assert.deepEqual(controls(publicUsage).map((item) => item.label), ['Refresh', 'All usage', 'Panel']);
  const refreshed = await ui.click('control:usage', { message: { ...publicUsage, flags: { has: () => false } } });
  assert.deepEqual(controls(refreshed.response).map((item) => item.label), ['Refresh', 'All usage', 'Panel']);
});

test('Agent settings worker limit modal sets custom cap, unlimited, default, and rejects invalid values', async (t) => {
  let refreshed = 0;
  const settings = {};
  const ui = await setup(t, async () => ({ text: 'Done.' }), {
    providerId: 'gemini',
    settings,
    refreshWorkers: () => { refreshed++; },
  });
  const guild = { id: 'guild' };
  const channel = Object.assign(fakeChannel(), { guild });
  const options = { guild, channel, memberPermissions: { has: () => true } };

  const embedText = (res) => {
    const e = res.embeds?.[0]?.toJSON?.() || {};
    return [e.title, e.description, ...(e.fields || []).map((f) => `${f.name}: ${f.value}`), e.footer?.text].filter(Boolean).join('\n');
  };
  const panel = await ui.click('control:settings', options);
  assert.match(embedText(panel.response), /Workers: 8/);
  const runtimeTabBtn = controls(panel.response).find((c) => c.label === 'Runtime');
  const runtime = await ui.click(runtimeTabBtn.custom_id, options);
  assert.match(embedText(runtime.response), /Warm workers: \*\*8\*\* \(default\)/);
  const btn = controls(runtime.response).find((c) => c.label === 'Worker limit');
  assert.ok(btn);

  const modal = await ui.click(btn.custom_id, options);
  assert.equal(modal.modal.custom_id, 'agent:workers-save:user');

  // Set custom cap 12 (stays on Runtime tab)
  const saved12 = await ui.click('agent:workers-save:user', { ...options, kind: 'modal', value: '12' });
  assert.match(embedText(saved12.response), /Warm workers: \*\*12\*\* \(custom\)/);
  assert.equal(refreshed, 1);

  // Set unlimited (0)
  const savedUnlim = await ui.click('agent:workers-save:user', { ...options, kind: 'modal', value: '0' });
  assert.match(embedText(savedUnlim.response), /Warm workers: \*\*unlimited\*\* \(custom\)/);
  assert.equal(refreshed, 2);

  // Blank resets to default (8)
  const reset = await ui.click('agent:workers-save:user', { ...options, kind: 'modal', value: '' });
  assert.match(embedText(reset.response), /Warm workers: \*\*8\*\* \(default\)/);
  assert.equal(refreshed, 3);

  // Invalid rejected
  const bad = await ui.click('agent:workers-save:user', { ...options, kind: 'modal', value: '999' });
  assert.match(bad.response.content, /Enter 1–100/);
  assert.equal(refreshed, 3);
});

test('audio attachment shows Transcribing audio progress card with Stop and cancels cleanly', async (t) => {
  const transcribePath = require.resolve('../src/transcribe');
  const origTranscribe = require(transcribePath).transcribeAudio;
  let aborted = false;
  let started;
  const transcribeStarted = new Promise((r) => { started = r; });
  require(transcribePath).transcribeAudio = async (_audio, { signal }) => new Promise((_resolve, reject) => {
    started();
    signal.addEventListener('abort', () => {
      aborted = true;
      reject(new Error('Voice transcription failed: aborted'));
    }, { once: true });
  });
  t.after(() => { require(transcribePath).transcribeAudio = origTranscribe; });

  let runCalled = false;
  const ui = await setup(t, async () => { runCalled = true; return { text: 'Done.' }; });
  const audioAttachment = { id: 'a1', name: 'voice.ogg', contentType: 'audio/ogg', url: 'https://cdn.discordapp.com/attachments/1/2/voice.ogg', size: 100 };
  await ui.send('', ui.target, { attachments: new Map([['a1', audioAttachment]]) });
  await transcribeStarted;
  await until(() => ui.target.sent.some((m) => m.content.includes('Transcribing audio')));
  const progressMsg = ui.target.sent.find((m) => m.content.includes('Transcribing audio'));
  const stopBtn = controls(progressMsg).find((c) => c.label === 'Stop');
  assert.ok(stopBtn);
  await ui.click(stopBtn.custom_id);
  await tick();
  assert.equal(aborted, true);
  assert.equal(runCalled, false);
  assert.ok(!ui.target.sent.some((m) => m.content.includes('Error:')));
});

test('panel shows active workers across live bots, omits them on Post, and refreshes live state', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-active-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const registryFile = path.join(tmpDir, 'agents.json');
  fs.writeFileSync(registryFile, JSON.stringify({
    claude: {
      name: 'Claudebot', id: 'claude-id', providerId: 'claude', pid: process.pid,
      activeTasks: [{ channelId: '9876543210', guildId: 'g1', channelName: 'schedule', status: 'running', label: 'Thinking', startedAt: Date.now() - 25_000 }],
    },
    stale: {
      name: 'Deadbot', id: 'dead-id', providerId: 'codex', pid: 999999999,
      activeTasks: [{ channelId: '5555555555', guildId: 'g1', channelName: 'old', status: 'running', label: 'Thinking', startedAt: Date.now() - 90_000 }],
    },
  }));

  let finishFirst;
  let callCount = 0;
  const ui = await setup(t, async (_prompt, _session, _model, _signal, _images, _onChunk, onStatus) => {
    callCount++;
    if (callCount === 1) {
      onStatus('Running tools');
      await new Promise((resolve) => { finishFirst = resolve; });
    }
    return { text: 'Done.' };
  }, { registryFile });

  const guildChannel = Object.assign(fakeChannel('1234567890'), {
    name: 'coding',
    guild: { id: 'g1', roles: { everyone: 'everyone' }, members: { fetch: async () => null } },
    permissionsFor: () => ({ has: () => true }),
    messages: { fetch: async () => new Map() },
  });
  await ui.send('first task', guildChannel, { mentioned: true });
  await until(() => Boolean(finishFirst));
  await ui.send('second task', guildChannel, { mentioned: true });

  const opened = await ui.click('', { kind: 'command', commandName: 'panel' });
  assert.match(opened.response.content, /\*\*Active workers\*\*/);
  assert.match(opened.response.content, /🟢 \*\*Test Bot\*\* · <#1234567890> — Running tools · \d+s \(\+1 queued\)/);
  assert.match(opened.response.content, /🟢 \*\*Claudebot\*\* · <#9876543210> — Thinking · /);
  assert.ok(!opened.response.content.includes('Deadbot'));

  const posted = await ui.click('control:post-panel', { message: { flags: { has: () => true } } });
  assert.equal(posted.response.content, 'Posted to this channel.');
  const publicPanel = ui.target.sent[0];
  assert.ok(!publicPanel.content.includes('**Active workers**'));

  const refreshedPublic = await ui.click('control:refresh-panel', { message: { flags: { has: () => false } } });
  assert.match(refreshedPublic.response.content, /🟢 \*\*Test Bot\*\* · <#1234567890> — Running tools/);

  finishFirst();
  await until(() => callCount === 2);
  await until(() => guildChannel.sent.filter((m) => m.content === 'Done.').length >= 2);
  fs.writeFileSync(registryFile, JSON.stringify({
    claude: { name: 'Claudebot', id: 'claude-id', providerId: 'claude', pid: process.pid, activeTasks: [] },
  }));
  const idlePanel = await ui.click('control:refresh-panel', { message: { flags: { has: () => true } } });
  assert.match(idlePanel.response.content, /\*\*Active workers\*\*\nAll agents idle\./);
});
