// Turn event stream: the runner turns a provider CLI run into plain events so
// any client (the Discord renderer today, a web UI later) can listen.
//
//   thought      { text }      model commentary / reasoning shown above the status
//   tool_status  { label }     what the agent is doing ("Thinking", "Running commands")
//   text         { text }      the full reply text so far (not a delta)
//   session      { sessionId } CLI session/thread id became known
//   context      { usage }     context-window usage for the turn
//   control      { control }   provider steering handle (Codex steer)
//   error        { error }     the run threw (also rethrown to the caller)
//   done         { result, text } the run finished
//
// Listeners run synchronously in registration order, exactly where the old
// inline provider callbacks ran, so a listener throwing still propagates into
// the provider as before.
const TURN_EVENTS = ['thought', 'tool_status', 'text', 'session', 'context', 'control', 'error', 'done'];

function createTurnEvents() {
  const listeners = new Map();
  return {
    on(type, listener) {
      if (!TURN_EVENTS.includes(type)) throw new Error(`Unknown turn event: ${type}`);
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(listener);
      return () => {
        const list = listeners.get(type) || [];
        const index = list.indexOf(listener);
        if (index >= 0) list.splice(index, 1);
      };
    },
    emit(type, payload) {
      for (const listener of [...(listeners.get(type) || [])]) listener(payload);
    },
    async emitAsync(type, payload) {
      const results = [];
      for (const listener of [...(listeners.get(type) || [])]) results.push(listener(payload));
      await Promise.all(results);
    },
  };
}

// Run one provider turn (provider.run signature) and publish its callbacks as events.
async function runTurnWithEvents(runPrompt, { prompt, sessionId, modelId, signal, images }, events, { emitTerminal = true } = {}) {
  let result;
  try {
    result = await runPrompt(prompt, sessionId, modelId, signal, images,
      (text) => { events.emit('text', { text }); },
      (label) => { events.emit('tool_status', { label }); },
      (id) => { events.emit('session', { sessionId: id }); },
      {
        onContext: (usage) => { events.emit('context', { usage }); },
        onCommentary: (text) => { events.emit('thought', { text }); },
        onControl: (control) => { events.emit('control', { control }); },
      });
  } catch (error) {
    if (emitTerminal) events.emit('error', { error });
    throw error;
  }
  if (emitTerminal) events.emit('done', { result, text: typeof result === 'string' ? result : result?.text });
  return result;
}

module.exports = { TURN_EVENTS, createTurnEvents, runTurnWithEvents };
