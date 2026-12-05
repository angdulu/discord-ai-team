const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  parseThreadDelegations,
  resolveDelegationTarget,
  threadDelegationInstructions,
  resolveThreadModelPref,
  formatThreadCallback,
  recordDelegation,
  getDelegation,
  completeDelegation,
  consumeCallbackDelegation,
  deleteDelegation,
} = require("../src/thread-delegation");

test("parseThreadDelegations extracts one or more blocks and ignores fenced/inline code", () => {
  const input = [
    "Starting parallel checks.",
    "",
    "```md",
    "[[THREAD: Example in code | Geminibot]]",
    "Should not be parsed.",
    "[[/THREAD]]",
    "```",
    "",
    "[[THREAD: Review the release notes | Geminibot]]",
    "Goal: Review the first release notes draft.",
    "Files: docs/release-notes.md",
    "[[/THREAD]]",
    "",
    "[[THREAD: Check tests]]",
    "Goal: Run npm test and report failures.",
    "[[/THREAD]]",
  ].join("\n");

  const { cleanedText, delegations } = parseThreadDelegations(input);
  assert.equal(delegations.length, 2);
  assert.deepEqual(delegations[0], {
    title: "Review the release notes",
    target: "Geminibot",
    modelSpec: "",
    brief: "Goal: Review the first release notes draft.\nFiles: docs/release-notes.md",
  });
  assert.deepEqual(delegations[1], {
    title: "Check tests",
    target: "",
    modelSpec: "",
    brief: "Goal: Run npm test and report failures.",
  });
  assert.match(cleanedText, /Starting parallel checks\./);
  assert.match(cleanedText, /Example in code/);
  assert.doesNotMatch(cleanedText, /Review the release notes/);
  assert.doesNotMatch(cleanedText, /Check tests/);
});

test("resolveDelegationTarget matches self, peer alias, mention ID, and falls back to self", () => {
  const self = { id: "100", name: "Claudebot", displayName: "Claude", username: "claudebot", botKey: "claude" };
  const peers = [{ id: "200", name: "Geminibot", displayName: "Gemini", username: "geminibot", key: "gemini" }];

  assert.equal(resolveDelegationTarget("", { self, peers }).isSelf, true);
  assert.equal(resolveDelegationTarget("self", { self, peers }).isSelf, true);
  assert.equal(resolveDelegationTarget("@Claude", { self, peers }).isSelf, true);
  assert.equal(resolveDelegationTarget("<@100>", { self, peers }).isSelf, true);

  const byName = resolveDelegationTarget("Geminibot", { self, peers });
  assert.equal(byName.isSelf, false);
  assert.equal(byName.id, "200");

  const byMention = resolveDelegationTarget("<@200>", { self, peers });
  assert.equal(byMention.isSelf, false);
  assert.equal(byMention.id, "200");

  const unknown = resolveDelegationTarget("NonExistentBot", { self, peers });
  assert.equal(unknown.isSelf, true);
  assert.equal(unknown.id, "100");
});

test("delegation state lifecycle: record, complete once, consume callback once, delete", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "delegations-test-"));
  const file = path.join(dir, "delegations.json");
  try {
    const rec = recordDelegation(file, "t-1", {
      parentChannelId: "c-parent",
      parentBotId: "100",
      parentBotKey: "claude",
      targetBotId: "200",
      title: "Audit tests",
      createdAt: 1000,
    });
    assert.equal(rec.status, "open");
    assert.equal(getDelegation(file, "t-1").parentChannelId, "c-parent");

    const done = completeDelegation(file, "t-1");
    assert.equal(done.status, "done");
    // Second completion returns null to prevent duplicate callbacks
    assert.equal(completeDelegation(file, "t-1"), null);

    const cbText = formatThreadCallback({
      threadId: "t-1",
      title: "Audit tests",
      summary: "All 208 tests pass.",
      parentBotId: "100",
      isSelf: false,
    });
    assert.match(cbText, /^<@100> 🧵 Thread <#t-1>/);

    const consumed = consumeCallbackDelegation(file, "c-parent", "100", cbText);
    assert.equal(consumed.threadId, "t-1");
    assert.equal(consumed.callbackConsumed, true);
    // Second consume returns null
    assert.equal(consumeCallbackDelegation(file, "c-parent", "100", cbText), null);

    deleteDelegation(file, "t-1");
    assert.equal(getDelegation(file, "t-1"), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("threadDelegationInstructions includes self and peers", () => {
  const text = threadDelegationInstructions({
    selfName: "Claudebot",
    peers: [{ displayName: "Geminibot" }],
  });
  assert.match(text, /\[\[THREAD:/);
  assert.match(text, /Claudebot/);
  assert.match(text, /Geminibot/);
});

const { EventEmitter } = require("node:events");
const { PermissionFlagsBits } = require("discord.js");
const teamControl = require("../src/team-control");

const tick = () => new Promise(setImmediate);
async function until(check) {
  for (let i = 0; i < 150; i++) {
    if (check()) return;
    await tick();
  }
  assert.ok(check(), "expected asynchronous condition to become true");
}

test("canDebate checks SendMessagesInThreads for threads and canDelegateThread requires CreatePublicThreads", () => {
  const { canDebate, canDelegateThread } = require("../src/runner");
  const makeChannel = ({ isThread = false, perms = [], hasCreate = true } = {}) => ({
    guild: { id: "g1" },
    isThread: () => isThread,
    threads: hasCreate ? { create: async () => ({}) } : undefined,
    permissionsFor: () => ({
      has: (required) => required.every((flag) => perms.includes(flag)),
    }),
  });

  const threadWithoutThreadSend = makeChannel({
    isThread: true,
    perms: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory],
  });
  assert.equal(canDebate(threadWithoutThreadSend, {}), false);

  const threadWithThreadSend = makeChannel({
    isThread: true,
    perms: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessagesInThreads, PermissionFlagsBits.ReadMessageHistory],
  });
  assert.equal(canDebate(threadWithThreadSend, {}), true);
  assert.equal(canDelegateThread(threadWithThreadSend, {}), false);

  const parentWithCreate = makeChannel({
    isThread: false,
    perms: [
      PermissionFlagsBits.ViewChannel,
      PermissionFlagsBits.SendMessages,
      PermissionFlagsBits.CreatePublicThreads,
      PermissionFlagsBits.SendMessagesInThreads,
    ],
  });
  assert.equal(canDelegateThread(parentWithCreate, {}), true);

  const parentWithoutCreate = makeChannel({
    isThread: false,
    perms: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.SendMessagesInThreads],
  });
  assert.equal(canDelegateThread(parentWithoutCreate, {}), false);
});

test("end-to-end self-delegation opens thread, runs task, and injects callback into parent session", async (t) => {
  const discord = require("discord.js");
  const originalClient = discord.Client;
  class MockClient extends EventEmitter {
    constructor() {
      super();
      this.user = { id: "bot-1", username: "Claudebot" };
      this.channels = { cache: new Map(), fetch: async (id) => this.channels.cache.get(id) || null };
    }
    login() {}
  }
  discord.Client = MockClient;
  t.after(() => { discord.Client = originalClient; });
  t.mock.method(require("../src/cli-maintenance"), "createCliMaintenance", () => ({
    run: (fn) => fn(), reserve: () => () => {}, wait: async () => {}, status: () => ({}), close() {},
  }));
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "thread-e2e-"));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const nativeWatchStops = teamControl.watchStops;
  const nativeTurnLock = teamControl.withChannelTurnLock;
  t.mock.method(teamControl, "watchStops", (stop, opts) => nativeWatchStops(stop, { ...opts, directory: path.join(stateDir, "team") }));
  t.mock.method(teamControl, "withChannelTurnLock", (channelId, run) => nativeTurnLock(channelId, run, stateDir));

  const promptsByChannel = [];
  const runPrompt = async (prompt, sessionId) => {
    promptsByChannel.push({ prompt, sessionId });
    if (promptsByChannel.length === 1) {
      return {
        text: "Opening a worker thread.\n\n[[THREAD: Audit parser | self]]\nGoal: Check parser edge cases.\n[[/THREAD]]",
        sessionId: "sess-parent",
      };
    }
    if (promptsByChannel.length === 2) {
      return { text: "Parser audit passed: 0 issues found.", sessionId: "sess-thread" };
    }
    return { text: "Got the thread result: parser audit is clean.", sessionId: "sess-parent" };
  };

  const runnerPath = require.resolve("../src/runner");
  delete require.cache[runnerPath];
  const client = require(runnerPath).startBot({
    key: "claude", token: "unused", name: "Claudebot", defaultName: "Claudebot",
    runPrompt, providerId: "claude", workdir: stateDir, permission: "full",
    allowedChannelIds: [], allowedUserIds: ["user-1"], historyLimit: 0, stateDir,
    models: [{ key: "m", label: "M", id: () => "m" }],
  });

  const allPerms = [
    PermissionFlagsBits.ViewChannel,
    PermissionFlagsBits.SendMessages,
    PermissionFlagsBits.ReadMessageHistory,
    PermissionFlagsBits.CreatePublicThreads,
    PermissionFlagsBits.SendMessagesInThreads,
  ];
  const guild = {
    id: "000000000000000004",
    roles: { everyone: { id: "everyone" } },
    members: {
      fetch: async (id) => ({ id, displayName: "Claudebot", user: { id, username: "Claudebot" } }),
    },
  };
  let createdThread = null;
  const parentChannel = {
    id: "000000000000000001",
    name: "coding",
    guild,
    isThread: () => false,
    sent: [],
    permissionsFor: () => ({ has: (req) => (Array.isArray(req) ? req.every((f) => allPerms.includes(f)) : allPerms.includes(req)) }),
    async sendTyping() {},
    messages: { fetch: async () => new Map() },
    async send(payload) {
      const msg = { id: `p-${this.sent.length + 1}`, createdTimestamp: Date.now(), ...(typeof payload === "string" ? { content: payload } : payload),
        async edit(next) { Object.assign(this, next); return this; }, async delete() {} };
      this.sent.push(msg);
      return msg;
    },
    threads: {
      async create({ name }) {
        createdThread = {
          id: "000000000000000002",
          name,
          parentId: "000000000000000001",
          guild,
          isThread: () => true,
          sent: [],
          permissionsFor: () => ({ has: (req) => (Array.isArray(req) ? req.every((f) => allPerms.includes(f)) : allPerms.includes(req)) }),
          async sendTyping() {},
          messages: { fetch: async () => new Map() },
          async send(payload) {
            const msg = { id: `t-${this.sent.length + 1}`, createdTimestamp: Date.now(), ...(typeof payload === "string" ? { content: payload } : payload),
              async edit(next) { Object.assign(this, next); return this; }, async delete() {} };
            this.sent.push(msg);
            return msg;
          },
        };
        client.channels.cache.set(createdThread.id, createdThread);
        return createdThread;
      },
    },
  };
  client.channels.cache.set(parentChannel.id, parentChannel);

  await client.listeners("messageCreate")[0]({
    id: "msg-1",
    channelId: parentChannel.id,
    channel: parentChannel,
    author: { id: "user-1", username: "Example User", bot: false },
    guild,
    content: "<@bot-1> audit the parser in a thread",
    components: [],
    embeds: [],
    attachments: new Map(),
    messageSnapshots: new Map(),
    createdTimestamp: Date.now(),
    mentions: { has: (u) => u?.id === "bot-1", users: new Map([["bot-1", client.user]]), members: new Map() },
  });

  await until(() => promptsByChannel.length === 3);
  await until(() => parentChannel.sent.some((m) => String(m.content || "").includes("Got the thread result")));

  assert.ok(createdThread, "thread should be created");
  assert.equal(createdThread.name, "Audit parser");
  assert.match(promptsByChannel[0].prompt, /\[\[THREAD:/);
  assert.equal(promptsByChannel[1].sessionId, undefined);
  assert.equal(promptsByChannel[2].sessionId, "sess-parent");
  assert.match(promptsByChannel[2].prompt, /Parser audit passed/);
  assert.ok(parentChannel.sent.some((m) => String(m.content || "").includes("🧵 Opened thread <#000000000000000002> — Audit parser (Claudebot · M)")));
  assert.ok(createdThread.sent.some((m) => Array.isArray(m.embeds) && String(m.embeds[0]?.description || "").includes("🤖 **Claudebot** · M")));
  assert.ok(parentChannel.sent.some((m) => String(m.content || "").includes("🧵 Thread <#000000000000000002> (Audit parser) finished.")));
});

test("parseThreadDelegations preserves briefs containing inline backticks", () => {
  const input = [
    "[[THREAD: Split runner events | Claudebot]]",
    "Goal: Refactor `src/runner.js` in the project checkout.",
    "Context: Separate the `thought`, `tool_status`, and `text` events.",
    "[[/THREAD]]",
    "",
    "I delegated the work to the thread above.",
  ].join("\n");
  const { cleanedText, delegations } = parseThreadDelegations(input);
  assert.equal(delegations.length, 1);
  assert.equal(delegations[0].title, "Split runner events");
  assert.equal(delegations[0].target, "Claudebot");
  assert.match(delegations[0].brief, /src\/runner\.js/);
  assert.equal(cleanedText, "I delegated the work to the thread above.");
});

test("parseThreadDelegations parses optional 3rd model/effort field", () => {
  const input = [
    "[[THREAD: Deep audit | Geminibot | hydrogen high]]",
    "Goal: Check edge cases.",
    "[[/THREAD]]",
  ].join("\n");
  const { delegations } = parseThreadDelegations(input);
  assert.equal(delegations.length, 1);
  assert.equal(delegations[0].target, "Geminibot");
  assert.equal(delegations[0].modelSpec, "hydrogen high");
});

test("resolveThreadModelPref inherits parent pref when empty and applies model/effort overrides", () => {
  const models = [
    { key: "opus", label: "Claude Opus 5.5", efforts: ["low", "medium", "high", "max"], defaultEffort: "medium", id: (e) => `opus-${e}` },
    { key: "sonnet", label: "Claude Sonnet 5.5", efforts: ["low", "medium", "high"], defaultEffort: "medium", id: (e) => `sonnet-${e}` },
  ];
  // Inherit parent channel preference when spec is empty
  assert.deepEqual(resolveThreadModelPref(models, "", { model: "sonnet", effort: "low" }), { model: "sonnet", effort: "low" });
  // Effort-only override keeps inherited model
  assert.deepEqual(resolveThreadModelPref(models, "high", { model: "sonnet", effort: "low" }), { model: "sonnet", effort: "high" });
  // Model + effort override
  assert.deepEqual(resolveThreadModelPref(models, "opus max", { model: "sonnet", effort: "low" }), { model: "opus", effort: "max" });
  // Model-only override clears old model effort so new model default applies
  assert.deepEqual(resolveThreadModelPref(models, "sonnet", { model: "opus", effort: "max" }), { model: "sonnet" });
});
