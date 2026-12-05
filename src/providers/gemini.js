// Gemini via the Antigravity CLI (`agy -p`), signed in with Google on first run
const { execFile } = require('child_process');
const path = require('path');
const { createStreamWorker } = require('../stream-worker');
const { createGeminiDiagnostics } = require('../gemini-diagnostics');

// effort is baked into agy model ids (--effort conflicts with them), so the menu picks the id
const MODELS = [
  { key: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high', id: (e) => `gemini-4-hydrogen-${e}` },
  { key: 'g38f', label: 'Gemini 3.8 Flash', efforts: ['low', 'medium', 'high'], id: (e) => `gemini-3.8-flash-${e}` },
  { key: 'g37f', label: 'Gemini 3.7 Flash', efforts: ['low', 'medium', 'high'], id: (e) => `gemini-3.7-flash-${e}` },
  { key: 'g36f', label: 'Gemini 3.6 Flash', efforts: ['low', 'medium', 'high'], id: (e) => `gemini-3.6-flash-${e}` },
  { key: 'g31p', label: 'Gemini 3.1 Pro', efforts: ['low', 'high'], id: (e) => `gemini-3.1-pro-${e}` },
  { key: 'sonnet', label: 'Claude Sonnet 4.6', efforts: null, id: () => 'claude-sonnet-4-6' },
  { key: 'opus', label: 'Claude Opus 4.6', efforts: null, id: () => 'claude-opus-4-6-thinking' },
  { key: 'gptoss', label: 'GPT-OSS 120B', efforts: null, id: () => 'gpt-oss-120b-medium' },
];

function modelsFromList(output) {
  const groups = new Map();
  for (const line of output.replace(/\x1b\[[0-9;]*m/g, '').split('\n')) {
    const match = line.trim().match(/^([a-zA-Z0-9_.-]+)\t(.+)$/);
    if (!match) continue;
    const [, modelId, label] = match;
    const effortMatch = label.match(/ \((low|medium|high|xhigh|max|ultra)\)$/i);
    const effort = effortMatch?.[1].toLowerCase();
    const grouped = effort && modelId.endsWith(`-${effort}`);
    const base = grouped ? modelId.slice(0, -effort.length - 1) : modelId;
    if (!groups.has(base)) groups.set(base, []);
    groups.get(base).push({ modelId, label, effort: grouped ? effort : null });
  }
  if (!groups.size) throw new Error('agy models returned no selectable models');
  // The first model is the bot default; keep Hydrogen ahead of CLI listing order.
  const ordered = [...groups.entries()];
  const preferred = ordered.findIndex(([base]) => base === 'gemini-4-hydrogen');
  if (preferred > 0) ordered.unshift(...ordered.splice(preferred, 1));
  return ordered.map(([base, entries]) => {
    const existing = MODELS.find((model) => entries.some((entry) =>
      (model.efforts || [null]).some((effort) => model.id(effort) === entry.modelId)));
    const efforts = entries.length > 1 && entries.every((entry) => entry.effort)
      ? ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'].filter((effort) => entries.some((entry) => entry.effort === effort))
      : null;
    return {
      key: existing?.key || base,
      label: efforts ? entries[0].label.replace(/ \((low|medium|high|xhigh|max|ultra)\)$/i, '') : entries[0].label,
      efforts,
      defaultEffort: efforts?.includes('high') ? 'high' : efforts?.[0],
      id: (effort) => (entries.find((entry) => entry.effort === effort) || entries[0]).modelId,
    };
  });
}

function getModels(workdir) {
  return new Promise((resolve, reject) => {
    execFile('agy', ['models'], { cwd: workdir, timeout: 20000, maxBuffer: 1024 * 1024 }, (error, stdout) => {
      if (error) return reject(error);
      try { resolve(modelsFromList(stdout)); } catch (error) { reject(error); }
    });
  });
}

// read-only: agy denies every tool not allowed in ~/.gemini/antigravity-cli/settings.json
// edit: file edits auto-approved (shell still limited to that allowlist) · full: every tool auto-approved
const PERMISSION_ARGS = {
  'read-only': [],
  edit: ['--mode', 'accept-edits'],
  full: ['--dangerously-skip-permissions'],
};

// `agy -p /usage` answers from the quota service without starting the agent (costs no quota)
function usage() {
  return new Promise((resolve, reject) => {
    execFile('agy', ['-p', '/usage', '--output-format', 'json'], { timeout: 60 * 1000 }, (err, stdout, stderr) => {
      if (err) return reject(new Error(stderr || err.message));
      let groups;
      try {
        groups = JSON.parse(stdout).command.data.groups;
      } catch {
        return reject(new Error('unexpected /usage output'));
      }
      const sections = groups.map((g) => ({
        name: g.name,
        buckets: [...g.buckets]
          .sort((a, b) => (a.window === '5h' ? -1 : b.window === '5h' ? 1 : 0))
          .map((b) => ({ label: b.window === '5h' ? '5h' : 'Weekly', left: b.remaining_fraction * 100, resetsAt: b.reset_time })),
      }));
      resolve({ plan: 'Google AI (Antigravity)', sections, note: 'Live from agy /usage' });
    });
  });
}

// Gemini tends to open with shell commands (git status, ...); outside `full` most are blocked,
// and a blocked command often ends the turn with no answer
const TOOL_HINT = 'Read and search files with your file tools, not shell commands (most shell commands are blocked here).';
const RETRY_PROMPT = 'Your shell command was blocked. Do not run shell commands. Use your file tools to read what you need, then answer the original request.';

module.exports = function gemini({ workdir, permission, getPermission = () => permission,
  getIdleTimeoutMs = () => 5 * 60 * 1000, getMaxWarmWorkers = () => 8 }) {
  const workers = new Map();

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

  function startWorker(conversationId, modelId, images, mode) {
    const args = ['--input-format', 'stream-json', '--output-format', 'stream-json',
      '--add-dir', workdir, ...PERMISSION_ARGS[mode]];
    for (const dir of new Set(images.map((image) => path.dirname(image)))) args.push('--add-dir', dir);
    if (conversationId) args.push('--conversation', conversationId);
    if (modelId) args.push('--model', modelId);
    args.push('--print=');
    let worker;
    worker = createStreamWorker('agy', args, workdir, () => {
      for (const [id, entry] of workers) if (entry.worker === worker) workers.delete(id);
    }, getIdleTimeoutMs());
    return worker;
  }

  async function run(prompt, conversationId, modelId, signal, images = [], onUpdate, onProgress, onSession, hooks = {}) {
    const mode = getPermission();
    const hinted = mode === 'full' ? prompt : `${TOOL_HINT}\n\n${prompt}`;
    const first = await runOnce(hinted, conversationId, modelId, signal, images, onUpdate, onProgress, mode, onSession, hooks);
    if (first.text || !first.denied.length || !first.sessionId) return finish(first);
    // one automatic retry in the same conversation when a denial left no answer
    const second = await runOnce(RETRY_PROMPT, first.sessionId, modelId, signal, images, onUpdate, onProgress, mode, onSession, hooks);
    return finish({ ...second, denied: [...first.denied, ...second.denied] });
  }

  function finish({ text, denied, sessionId }) {
    const names = [...new Set(denied)].join(', ');
    return { text: text + (names ? `${text ? '\n\n' : ''}⛔ Permission denied: ${names}` : ''), sessionId };
  }

  async function runOnce(prompt, conversationId, modelId, signal, images, onUpdate, onProgress, mode, onSession, hooks) {
    let entry = conversationId && workers.get(conversationId);
    if (entry) workers.delete(conversationId);
    if (entry && (entry.modelId !== modelId || entry.mode !== mode || images.length)) {
      entry.worker.close();
      entry = null;
    }
    const worker = entry?.worker || startWorker(conversationId, modelId, images, mode);
    const diagnostics = createGeminiDiagnostics({ model: modelId, reused: Boolean(entry),
      resumed: Boolean(conversationId), promptChars: prompt.length });
    const report = (status) => {
      const details = diagnostics.finish(status);
      console.log(`[Geminibot] turn diagnostics: ${JSON.stringify(details)}`);
      hooks.onDiagnostics?.(details);
    };
    let partial = '';
    // Text since the last tool step. agy's result.response joins every
    // agent_response segment, so pre-tool briefings would leak into the reply.
    let segment = '';
    let sessionId = conversationId;
    let publishedSessionId;
    let userStepIndex;
    let lastStep;
    let out;
    try {
      out = await worker.request({ event: 'user', message: { content: prompt } }, (event) => {
        diagnostics.observe(event);
        if (event.event === 'step_update') {
          const step = event.step_update;
          if (step?.conversation_id) {
            sessionId = step.conversation_id;
            // The runner persists history synchronously. Publish early for
            // recovery, but don't rewrite it for every token/step update.
            if (sessionId !== publishedSessionId) {
              publishedSessionId = sessionId;
              onSession?.(sessionId);
            }
          }
          if (step?.step_type && !['agent_response', 'user_input'].includes(step.step_type) && segment.trim()) {
            hooks.onCommentary?.(segment);
            segment = '';
          }
          if (Number.isInteger(step?.step_index)) {
            if (step.step_type === 'user_input' &&
                (userStepIndex === undefined || step.step_index > userStepIndex)) {
              userStepIndex = step.step_index;
              partial = '';
              segment = '';
            }
            if (!lastStep || step.step_index >= lastStep.step_index) lastStep = step;
          }
          const toolName = step?.tool_name || step?.tool_info?.name;
          onProgress?.(step?.step_type === 'agent_response' || step?.state === 'DONE' ? 'Thinking'
            : toolName && /^[a-zA-Z0-9_.:-]{1,100}$/.test(toolName) ? `Running ${toolName}` : 'Working');
          if (step?.usage) {
            // Per-step usage: input_tokens excludes the cached prefix, so add it back for the window size.
            const u = step.usage;
            // agy reports no window size outside interactive /context, which shows 1.0M for Gemini models.
            const limit = !modelId || /^gemini/.test(modelId) ? 1048576 : null;
            hooks.onContext?.({ used: (u.input_tokens || 0) + (u.cache_read_tokens || 0) + (u.output_tokens || 0), limit });
          }
          if (step?.text_delta) {
            partial += step.text_delta;
            segment += step.text_delta;
            onUpdate?.(segment);
          }
        }
        return event.event === 'result' ? { done: true, value: event.result } : null;
      }, signal);
    } catch (error) {
      report(signal?.aborted ? 'ABORTED' : 'DISCONNECTED');
      error.partialText = partial.trim();
      error.sessionId = sessionId;
      throw error;
    }
    if (out.status && out.status !== 'SUCCESS') {
      // agy can report a previous API 500 or stream interruption after a turn finishes.
      // Require completion after this request's user step, not merely some text.
      const completedCurrentResponse = Number.isInteger(userStepIndex) &&
        lastStep?.step_index > userStepIndex && lastStep.step_type === 'agent_response' &&
        lastStep.state === 'DONE' && partial.trim() && (out.response || '').trim() === partial.trim();
      const recoverableError = /API error.*INTERNAL.*\b500\b/.test(out.error || '') ||
        (out.error || '').trim() === 'The stream was interrupted. Please continue the task you were working on.';
      if (out.status !== 'ERROR' || !recoverableError || !completedCurrentResponse) {
        report('ERROR');
        worker.close();
        throw Object.assign(new Error(`${out.status}: ${out.error || out.response || 'agy error'}`),
          { partialText: partial.trim(), sessionId: out.conversation_id || sessionId });
      }
      console.warn('[Geminibot] agy reported a stale error despite a completed current response; keeping the response.');
    }
    report(out.status === 'ERROR' ? 'RECOVERED' : 'SUCCESS');
    // Keep image turns warm for subsequent text questions. A new image turn
    // still reopens the worker above to authorize its new attachment directory.
    if (out.conversation_id) rememberWorker(out.conversation_id, worker, modelId, mode);
    const denied = (out.denied_actions || []).map((a) => a.action);
    const fullText = (out.response || '').trim();
    const finalSegment = segment.trim();
    const text = finalSegment && fullText.endsWith(finalSegment) ? finalSegment : fullText;
    return { text, denied, sessionId: out.conversation_id };
  }

  return { defaultName: 'Geminibot', models: [...MODELS], getModels: () => getModels(workdir),
    validateCli: () => getModels(workdir), refreshCli: refreshPermission,
    run, usage, closeSession, refreshIdle, refreshWorkers: trimWorkers, refreshPermission };
};

module.exports.modelsFromList = modelsFromList;
