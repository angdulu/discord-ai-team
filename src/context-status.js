// Context-window usage per channel conversation, shared by all bots through state/<key>.context.json.
// Providers report { used, limit } through hooks.onContext; limit is null when the CLI does not say (agy).

const OVERFLOW_PATTERN = /prompt is too long|context[_ ]length[_ ]exceeded|exceeds? the (model'?s? )?(maximum )?context|context window|maximum context length|input token count|too many (input )?tokens|ran out of room/i;

function isContextOverflow(error) {
  return OVERFLOW_PATTERN.test(String(error?.message || error || ''));
}

function formatTokens(count) {
  if (count >= 1e6) return `${(count / 1e6).toFixed(count >= 1e7 ? 0 : 1)}M`;
  if (count >= 1e3) return `${Math.round(count / 1e3)}k`;
  return String(count);
}

function contextLine(entry) {
  if (!entry) return 'no turns yet';
  if (entry.full) return '🔴 **Full context**: start a New conversation';
  if (!Number.isFinite(entry.used)) return 'unknown';
  if (!entry.limit) return `${formatTokens(entry.used)} tokens (limit not reported)`;
  const percent = Math.min(100, Math.round((entry.used / entry.limit) * 100));
  const dot = percent >= 90 ? '🔴' : percent >= 70 ? '🟡' : '🟢';
  return `${dot} ${percent}% · ${formatTokens(entry.used)} / ${formatTokens(entry.limit)}`;
}

function formatAgo(at, now = Date.now()) {
  const minutes = Math.max(0, Math.round((now - at) / 60000));
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours}h ago` : `${Math.round(hours / 24)}d ago`;
}

// agents: [{ name, sessionId, entry }] where entry is this channel's context record (or undefined)
function statusText(agents, now = Date.now()) {
  if (!agents.length) return 'No running agents found.';
  const lines = agents.map(({ name, sessionId, entry, running }) => {
    const current = entry && sessionId && entry.sessionId === sessionId ? entry : null;
    const head = `**${name}**${running ? ' · 🟢 working' : ''}`;
    if (!sessionId) return `${head}\nConversation: new (no turns yet)`;
    const model = current?.modelId ? `Model: \`${current.modelId}\`\n` : '';
    const when = current?.at ? ` · ${formatAgo(current.at, now)}` : '';
    return `${head}\n${model}Context: ${contextLine(current)}${when}`;
  });
  return `**Status in this channel**\n\n${lines.join('\n\n')}`;
}

module.exports = { isContextOverflow, contextLine, statusText, formatTokens };
