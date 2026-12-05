// Claude via Claude Code in print mode (`claude -p`), signed in with `claude` → /login
const path = require('path');
const { createStreamWorker } = require('../stream-worker');
const { usage } = require('./claude-usage');

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

// Use the account default in new channels; family aliases remain explicit choices.
// Claude Code takes effort separately, so the runner's modelId is "<alias>@<effort>"
const MODELS = [
  { key: 'default', label: 'Account default (name unavailable)', alias: 'default', efforts: EFFORTS },
  { key: 'sonnet', label: 'Claude Sonnet', alias: 'sonnet', efforts: EFFORTS },
  { key: 'opus', label: 'Claude Opus', alias: 'opus', efforts: EFFORTS },
  { key: 'fable', label: 'Claude Fable', alias: 'fable', efforts: EFFORTS },
  { key: 'haiku', label: 'Claude Haiku', alias: 'haiku', efforts: null },
].map((m) => ({ ...m, defaultEffort: 'medium', id: (e) => (e ? `${m.alias}@${e}` : m.alias) }));

function modelsFromCatalog(catalog) {
  if (!Array.isArray(catalog?.models)) throw new Error('unexpected Claude model catalog');
  const usedKeys = new Set();
  const models = catalog.models.filter((entry) => typeof entry.value === 'string').map((entry) => {
    const existing = MODELS.find((model) => !usedKeys.has(model.key)
      && (model.alias === entry.value || (!catalog.models.some((choice) => choice.value === model.alias)
        && entry.resolvedModel?.startsWith(`claude-${model.alias}-`)))
      && entry.value !== 'default');
    const key = existing?.key || entry.value;
    usedKeys.add(key);
    const efforts = entry.supportsEffort !== false && entry.supportedEffortLevels?.length
      ? entry.supportedEffortLevels : null;
    const resolvedName = entry.resolvedModel && (catalog.models.find((choice) => choice.value !== 'default'
      && choice.resolvedModel === entry.resolvedModel)?.displayName || entry.resolvedModel);
    return {
      key,
      label: entry.value === 'default'
        ? resolvedName ? `${resolvedName} (account default)` : 'Account default (name unavailable)'
        : entry.displayName || entry.value,
      efforts,
      defaultEffort: efforts?.includes('medium') ? 'medium' : efforts?.includes('high') ? 'high' : efforts?.[0],
      id: (effort) => effort ? `${entry.value}@${effort}` : entry.value,
      displayId: (effort) => effort ? `${entry.resolvedModel || entry.value}@${effort}` : entry.resolvedModel || entry.value,
    };
  });
  if (!models.length) throw new Error('Claude returned no selectable models');
  const defaultIndex = models.findIndex((model) => model.key === MODELS[0].key);
  if (defaultIndex > 0) models.unshift(...models.splice(defaultIndex, 1));
  return models;
}

// read-only: anything needing approval is denied in print mode, and file-writing tools and the shell are blocked outright
// (the shell too, since allow rules in the user's Claude settings could otherwise let commands write files)
// edit: file edits auto-approved (other commands still denied) · full: every permission check skipped
const PERMISSION_ARGS = {
  'read-only': ['--permission-mode', 'default', '--disallowedTools', 'Edit,Write,NotebookEdit,Bash'],
  edit: ['--permission-mode', 'acceptEdits'],
  full: ['--dangerously-skip-permissions'],
};

module.exports = function claudeProvider({ workdir, permission, getPermission = () => permission, getIdleTimeoutMs = () => null,
  getMaxWarmWorkers = () => 8, mcpConfig = process.env.CLAUDE_MCP_CONFIG }) {
  const workers = new Map();

  async function getModels() {
    const worker = createStreamWorker('claude', ['-p', '--verbose', '--input-format', 'stream-json',
      '--output-format', 'stream-json', '--strict-mcp-config', ...PERMISSION_ARGS['read-only']], workdir);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20000);
    try {
      const catalog = await worker.request({ type: 'control_request', request_id: 'model-catalog',
        request: { subtype: 'initialize', hooks: {} } }, (event) => {
        if (event.type !== 'control_response' || event.response?.request_id !== 'model-catalog') return null;
        if (event.response.subtype !== 'success') throw new Error(event.response.error || 'Claude model discovery failed');
        return { done: true, value: event.response.response };
      }, controller.signal);
      return modelsFromCatalog(catalog);
    } finally {
      clearTimeout(timer);
      worker.close();
    }
  }

  function trimWorkers() {
    const limit = getMaxWarmWorkers();
    if (limit === null || limit === undefined) return;
    while (workers.size > limit) {
      const [oldId, oldEntry] = workers.entries().next().value;
      workers.delete(oldId);
      oldEntry.worker.close();
    }
  }
  function refreshIdle() {
    const timeout = getIdleTimeoutMs();
    for (const entry of workers.values()) entry.worker.setIdleTimeoutMs(timeout);
    trimWorkers();
  }
  function refreshPermission() {
    for (const entry of workers.values()) entry.worker.close();
    workers.clear();
  }
  const idleRefresh = setInterval(refreshIdle, 5000);
  idleRefresh.unref();

  function rememberWorker(sessionId, worker, modelId, mode) {
    workers.delete(sessionId);
    workers.set(sessionId, { worker, modelId, mode });
    trimWorkers();
  }

  function closeSession(sessionId) {
    const entry = workers.get(sessionId);
    if (!entry) return;
    workers.delete(sessionId);
    entry.worker.close();
  }

  function startWorker(sessionId, modelId, images, mode) {
    const [alias, effort] = (modelId || '').split('@');
    // Ignore ambient MCP configs (including Discord relays); opt in explicitly for full-access turns.
    const args = ['-p', '--verbose', '--input-format', 'stream-json', '--output-format', 'stream-json',
      '--include-partial-messages', '--strict-mcp-config', ...PERMISSION_ARGS[mode]];
    if (mode === 'full' && mcpConfig?.trim()) args.push('--mcp-config', path.resolve(workdir, mcpConfig.trim()));
    for (const dir of new Set(images.map((image) => path.dirname(image)))) args.push('--add-dir', dir);
    if (sessionId) args.push('--resume', sessionId);
    if (alias) args.push('--model', alias);
    if (effort) args.push('--effort', effort);
    let worker;
    worker = createStreamWorker('claude', args, workdir, () => {
      for (const [id, entry] of workers) if (entry.worker === worker) workers.delete(id);
    }, getIdleTimeoutMs());
    return worker;
  }

  async function run(prompt, sessionId, modelId, signal, images = [], onUpdate, onProgress, onSession, hooks = {}) {
    const mode = getPermission();
    let entry = sessionId && workers.get(sessionId);
    if (entry) workers.delete(sessionId);
    if (entry && (entry.modelId !== modelId || entry.mode !== mode || images.length)) {
      entry.worker.close();
      entry = null;
    }
    const worker = entry?.worker || startWorker(sessionId, modelId, images, mode);
    let partial = '';
    let activeSessionId = sessionId;
    let contextUsed;
    const out = await worker.request({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: prompt }] } }, (event) => {
      if (event.type === 'system' && event.subtype === 'init' && event.session_id) {
        activeSessionId = event.session_id;
        onSession?.(activeSessionId);
      }
      if (event.type === 'stream_event') {
        const block = event.event?.content_block;
        if (event.event?.type === 'message_start') {
          partial = '';
          onProgress?.('Thinking');
          const usage = event.event.message?.usage;
          if (usage) contextUsed = (usage.input_tokens || 0) + (usage.cache_read_input_tokens || 0) +
            (usage.cache_creation_input_tokens || 0);
        }
        if (event.event?.type === 'message_delta' && contextUsed !== undefined && event.event.usage?.output_tokens) {
          contextUsed += event.event.usage.output_tokens;
        }
        if (event.event?.type === 'content_block_delta' && event.event.delta?.type === 'text_delta') {
          partial += event.event.delta.text || '';
          onUpdate?.(partial);
        }
        if (event.event?.type === 'content_block_start' && block?.type === 'tool_use') {
          if (partial.trim()) hooks.onCommentary?.(partial);
          const name = block.name;
          onProgress?.(name === 'Bash' ? 'Running commands'
            : ['Read', 'Glob', 'Grep'].includes(name) ? 'Exploring files'
              : ['Edit', 'Write', 'NotebookEdit'].includes(name) ? 'Editing files'
                : ['WebSearch', 'WebFetch'].includes(name) ? 'Searching the web' : 'Using tools');
        }
      }
      if (event.type === 'user' && Array.isArray(event.message?.content) &&
          event.message.content.some((block) => block.type === 'tool_result')) {
        onProgress?.('Thinking');
      }
      return event.type === 'result' ? { done: true, value: event } : null;
    }, signal).catch((error) => {
      error.sessionId = activeSessionId;
      if (error.code === 'TURN_INACTIVITY_TIMEOUT') {
        error.message += '. The turn was stopped; completion is unconfirmed. ' +
          'Commands and file changes already made were not undone. ' +
          'Follow up in this channel to check the current state before continuing; the request was not automatically retried.';
      }
      throw error;
    });
    if (out.is_error) {
      worker.close();
      throw new Error(out.result || out.subtype || 'claude error');
    }
    if (contextUsed !== undefined) {
      const windows = Object.values(out.modelUsage || {}).map((m) => m?.contextWindow).filter(Number.isFinite);
      hooks.onContext?.({ used: contextUsed, limit: windows.length ? Math.max(...windows) : null });
    }
    let text = (out.result || '').trim();
    if (out.permission_denials && out.permission_denials.length) {
      const names = [...new Set(out.permission_denials.map((d) => d.tool_name))].join(', ');
      text += `${text ? '\n\n' : ''}⛔ Permission denied: ${names}`;
    }
    if (images.length) worker.close();
    else if (out.session_id) rememberWorker(out.session_id, worker, modelId, mode);
    return { text, sessionId: out.session_id };
  }

  return { defaultName: 'Claudebot', models: [...MODELS], getModels, validateCli: getModels,
    refreshCli: refreshPermission, run, usage, closeSession, refreshIdle, refreshWorkers: trimWorkers, refreshPermission };
};

module.exports.modelsFromCatalog = modelsFromCatalog;
