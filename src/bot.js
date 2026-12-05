// Usage: node src/bot.js <name>   — runs the bot configured in bots/<name>.env
const path = require('path');

const key = (process.argv[2] || '').trim().toLowerCase();
if (!/^[a-z0-9_-]+$/.test(key)) {
  console.error('usage: node src/bot.js <name>   (reads bots/<name>.env)');
  process.exit(1);
}
const envFile = path.join(__dirname, '..', 'bots', `${key}.env`);
const loaded = require('dotenv').config({ path: envFile, override: true });
if (loaded.error) {
  console.error(`can't read ${envFile}: copy one of bots/*.env.example to bots/${key}.env and fill it in`);
  process.exit(1);
}

const { startBot } = require('./runner');
const { resolveWebUiConfig } = require('./web-ui');
const { readSettings, idleTimeoutMs, maxWarmWorkers, permissionSetting, agentNameSetting } = require('./agent-settings');

function csv(name) {
  return (process.env[name] || '').split(',').map((s) => s.trim()).filter(Boolean);
}

function required(name) {
  const value = (process.env[name] || '').trim();
  if (!value) throw new Error(`${name} is not set in bots/${key}.env`);
  return value;
}

const PROVIDERS = {
  claude: 'claude', anthropic: 'claude',
  codex: 'codex', chatgpt: 'codex', openai: 'codex',
  gemini: 'gemini', antigravity: 'gemini', google: 'gemini',
};
const providerId = PROVIDERS[required('PROVIDER').toLowerCase()];
if (!providerId) throw new Error(`PROVIDER must be claude, codex or gemini (got "${process.env.PROVIDER}")`);

// read-only (default) | edit | full
const permission = (process.env.PERMISSIONS || 'read-only').trim().toLowerCase();
if (!['read-only', 'edit', 'full'].includes(permission)) {
  throw new Error(`PERMISSIONS must be read-only, edit or full (got "${permission}")`);
}

const provider = require(`./providers/${providerId}`)({
  workdir: required('WORKSPACE_DIR'), permission,
  getPermission: () => permissionSetting(readSettings(), key, permission).mode,
  getIdleTimeoutMs: () => idleTimeoutMs(readSettings(), key, providerId),
  getMaxWarmWorkers: () => maxWarmWorkers(readSettings(), key),
});

const webUi = resolveWebUiConfig(process.env, { botKey: key, providerId });
if (webUi.enabled && webUi.tailscaleFallback) {
  console.warn(`[${key}] WEB_UI_HOST=tailscale requested but no Tailscale IP was detected; binding to ${webUi.host}`);
}

startBot({
  key,
  token: required('DISCORD_BOT_TOKEN'),
  name: agentNameSetting(readSettings(), key, provider.defaultName).name,
  defaultName: provider.defaultName,
  runPrompt: provider.run,
  closeSession: provider.closeSession,
  refreshIdle: provider.refreshIdle,
  refreshWorkers: provider.refreshWorkers,
  refreshPermission: provider.refreshPermission,
  refreshCli: provider.refreshCli,
  validateCli: provider.validateCli,
  cliAutoUpdate: process.env.CLI_AUTO_UPDATE === 'true',
  providerId,
  workdir: required('WORKSPACE_DIR'),
  permission,
  models: provider.models,
  getModels: provider.getModels,
  getUsage: provider.usage,
  allowedChannelIds: csv('ALLOWED_CHANNEL_IDS'),
  allowedUserIds: csv('ALLOWED_USER_IDS'),
  historyLimit: Number(process.env.HISTORY_LIMIT) || 20,
  webUi,
});
