// Discord transport for agent turns: chunking, draft previews, progress cards,
// typing and rate-limit-aware edits. The runner emits turn events
// (thought / tool_status / text / error / done, see turn-events.js) and this
// module turns them into Discord messages.
const { markdownChunks, codeCopyChunks } = require('./markdown-chunks');
const { isContextOverflow } = require('./context-status');

const MAX_CHUNK = 1900;
const TYPING_REFRESH_MS = 8000;
const DRAFT_REFRESH_MS = 2000;

// local file links ([note](file:///Users/you/...)) are useless in Discord and leak paths; keep the label
function cleanReply(text) {
  return text
    .replace(/\[\[([^\]]+)\]\]\(file:\/\/[^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\(file:\/\/[^)]*\)/g, '$1')
    .replace(/file:\/\/\/?\S*\/([^/\s)]+)/g, '$1');
}

// Leave headroom below Discord's 2000-character limit, including fence repairs.
function replyChunks(text, limit = MAX_CHUNK) {
  return markdownChunks(cleanReply(text), limit);
}

async function sendChunked(message, text, draft, allowedMentions, components = []) {
  const chunks = codeCopyChunks(cleanReply(text), MAX_CHUNK);
  for (const [index, chunk] of chunks.entries()) {
    const controls = index === chunks.length - 1 ? components : [];
    if (index === 0 && draft) {
      try {
        await draft.edit({ content: chunk, components: controls, allowedMentions: { parse: [] } });
      } catch {
        await draft.delete().catch(() => {});
        await message.channel.send({ content: chunk, components: controls, allowedMentions });
      }
    } else {
      await message.channel.send({ content: chunk, components: controls, allowedMentions });
    }
  }
}

async function sendTurnError(message, name, error, draft) {
  const raw = String(error.message || error).slice(0, 1800);
  const detail = isContextOverflow(error)
    ? `⚠️ Full context: this conversation is over the model's context window, so every new message will fail until you start a **New conversation** (/panel) or Resume another one.\n${raw}`
    : raw;
  const text = typeof error.partialText === 'string' ? error.partialText.trim() : '';
  const partial = text === '[[SKIP]]' ? '' : text;
  if (partial) {
    const reply = `${partial}\n\n⚠️ [${name}] Response interrupted; the text above may be incomplete.\n${detail}`;
    if (draft) await draft.finish(message, reply, { parse: [] });
    else await sendChunked(message, reply, undefined, { parse: [] });
  } else {
    if (draft) await draft.cancel();
    await message.channel.send(`[${name}] Error: ${detail}`);
  }
}

function startTyping(channel) {
  let active = true;
  let sending = false;
  async function refresh() {
    if (!active || sending) return;
    sending = true;
    try {
      await channel.sendTyping();
    } catch {
      // ignore typing indicator failures
    } finally {
      sending = false;
    }
  }
  void refresh();
  const timer = setInterval(refresh, TYPING_REFRESH_MS);
  return () => {
    active = false;
    clearInterval(timer);
  };
}

function createDraft(channel, getComponents = () => [], signal) {
  let message;
  let latest = '';
  let inFlight;
  let dirty = false;
  let timer;
  let lastCompletedAt = 0;
  let closed = false;
  let cancelled = false;
  let finalized = false;
  let resolveCancelled;
  const cancellation = new Promise((resolve) => { resolveCancelled = resolve; });

  async function discard(target) {
    try { await target.delete(); } catch { /* Already removed or unavailable. */ }
  }

  function schedule() {
    if (closed || inFlight || !dirty || !latest) return;
    const remaining = DRAFT_REFRESH_MS - (Date.now() - lastCompletedAt);
    if (remaining <= 0) flush();
    else if (!timer) timer = setTimeout(flush, remaining);
  }

  function flush() {
    clearTimeout(timer);
    timer = null;
    if (closed || inFlight || !dirty || !latest) return;
    dirty = false;
    const preview = replyChunks(latest, MAX_CHUNK - 2)[0];
    const separator = /(?:^|\n)`{3,}[ \t]*$/.test(preview) ? '\n' : ' ';
    const content = `${preview}${separator}…`;
    // A slow Discord request owns the only in-flight slot. Updates meanwhile
    // replace latest; they never append promises containing stale snapshots.
    inFlight = Promise.resolve().then(async () => {
      if (cancelled) return;
      const payload = { content, components: getComponents(), allowedMentions: { parse: [] } };
      if (message) await message.edit(payload);
      else {
        const created = await channel.send(payload);
        if (cancelled) void discard(created);
        else message = created;
      }
    }).catch(() => {}).finally(() => {
      inFlight = null;
      lastCompletedAt = Date.now();
      schedule();
    });
  }

  function cancel() {
    if (finalized || cancelled) return;
    cancelled = true;
    closed = true;
    dirty = false;
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
    resolveCancelled();
    // Do not block Stop or final-answer publishing on a rate-limited edit or
    // delete. A creation that finishes later is discarded in flush above.
    if (message) void discard(message);
    message = null;
  }

  signal?.addEventListener('abort', cancel, { once: true });
  if (signal?.aborted) cancel();

  return {
    get preview() { return closed ? '' : latest.slice(0, MAX_CHUNK - 4); },
    update(text) {
      if (closed) return;
      latest = cleanReply(text).trim();
      if (!latest) return;
      dirty = true;
      schedule();
    },
    async finish(request, text, allowedMentions, components = []) {
      closed = true;
      dirty = false;
      clearTimeout(timer);
      // Await at most the active preview, so it cannot overwrite the final
      // reply. Stop can interrupt this wait even after the CLI has completed.
      await Promise.race([inFlight || Promise.resolve(), cancellation]);
      if (cancelled) return;
      await sendChunked(request, text, message, allowedMentions, components);
      finalized = true;
      signal?.removeEventListener('abort', cancel);
    },
    async cancel() { cancel(); },
  };
}

function createProgress(channel, { getComponents, getQueueCount, getDraftText, signal, initialLabel = 'Thinking' } = {}) {
  const draft = createDraft(channel, getComponents, signal);
  let label = initialLabel;
  let commentary = '';
  let shownCommentary = '';
  const visibleCommentary = () => commentary && !(getDraftText?.() || '').includes(commentary) ? commentary : '';
  let since = Date.now();
  const refresh = () => {
    const seconds = Math.floor((Date.now() - since) / 1000);
    const status = seconds ? `${label} · ${seconds}s` : label;
    const queued = getQueueCount?.() || 0;
    shownCommentary = visibleCommentary();
    draft.update(`${shownCommentary ? `${shownCommentary}\n\n` : ''}${status}${queued ? ` · ${queued} queued` : ''}`);
  };
  refresh();
  const timer = setInterval(refresh, 5000);
  return {
    update(next) {
      if (!next || next === label) return;
      label = next;
      since = Date.now();
      refresh();
    },
    commentary(text) {
      commentary = cleanReply(String(text)).trim().slice(0, 1000);
      refresh();
    },
    draftUpdated() {
      if (shownCommentary !== visibleCommentary()) refresh();
    },
    refresh,
    async cancel() {
      clearInterval(timer);
      await draft.cancel();
    },
  };
}

// Discord listener for one turn's events. Getters are used because the draft and
// progress card are created lazily (optional replies commit only once they speak).
// Register it after the runner's own bookkeeping listeners so the call order
// matches the pre-refactor inline callbacks exactly.
function attachDiscordTurnRenderer(events, { message = null, name = '', getDraft = () => null, getProgress = () => null, hideText = () => false } = {}) {
  const offs = [
    events.on('text', ({ text }) => {
      if (hideText(text)) return;
      getDraft()?.update(text);
      getProgress()?.draftUpdated();
    }),
    events.on('tool_status', ({ label }) => { getProgress()?.update(label); }),
    events.on('thought', ({ text }) => { getProgress()?.commentary(text); }),
    events.on('control', () => { getProgress()?.refresh(); }),
    events.on('done', async ({ text, allowedMentions, useDraft, skipped, aborted } = {}) => {
      if (skipped || aborted || !message) return;
      const progress = getProgress();
      const draft = getDraft();
      if (progress) await progress.cancel();
      if (draft && useDraft) await draft.finish(message, text);
      else await sendChunked(message, text, undefined, allowedMentions);
    }),
    events.on('error', async ({ error, aborted, name: errorName } = {}) => {
      if (aborted || !message) return;
      const progress = getProgress();
      const draft = getDraft();
      if (progress) await progress.cancel();
      await sendTurnError(message, errorName || name, error, draft);
    }),
  ];
  return () => { for (const off of offs) off(); };
}

module.exports = {
  MAX_CHUNK, cleanReply, replyChunks, sendChunked, sendTurnError, startTyping, createDraft, createProgress,
  attachDiscordTurnRenderer,
};
