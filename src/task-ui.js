const { randomUUID } = require('crypto');
const { ActionRowBuilder, ButtonBuilder, ButtonStyle, StringSelectMenuBuilder,
  ModalBuilder, TextInputBuilder, TextInputStyle } = require('discord.js');

function button(id, label, style = ButtonStyle.Secondary) {
  return new ButtonBuilder().setCustomId(id).setLabel(label).setStyle(style);
}

function formatElapsed(ms) {
  const totalSeconds = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours) return minutes ? `${hours}h ${minutes}m` : `${hours}h`;
  return seconds ? `${minutes}m ${seconds}s` : `${minutes}m`;
}

function formatChannelLabel(item) {
  if (!item.guildId) return 'DM';
  if (/^\d+$/.test(String(item.channelId || ''))) return `<#${item.channelId}>`;
  return `#${item.channelName || item.channelId || 'channel'}`;
}

function formatActiveWorkers(entries, now = Date.now()) {
  if (!Array.isArray(entries) || !entries.length) return 'All agents idle.';
  const groups = new Map();
  for (const item of entries) {
    if (!item || !['running', 'queued'].includes(item.status)) continue;
    const botName = item.botName || 'Agent';
    const key = `${botName}:${item.channelId || ''}`;
    let group = groups.get(key);
    if (!group) {
      group = { botName, channelId: item.channelId, guildId: item.guildId, channelName: item.channelName, running: null, queuedCount: 0, earliestQueuedAt: null };
      groups.set(key, group);
    }
    if (item.status === 'running') {
      if (!group.running || (item.startedAt || 0) < (group.running.startedAt || 0)) group.running = item;
    } else {
      group.queuedCount++;
      const at = item.queuedAt || now;
      if (group.earliestQueuedAt === null || at < group.earliestQueuedAt) group.earliestQueuedAt = at;
    }
  }
  const rows = [...groups.values()].sort((a, b) => {
    if (Boolean(a.running) !== Boolean(b.running)) return a.running ? -1 : 1;
    const aAt = a.running ? (a.running.startedAt || now) : (a.earliestQueuedAt || now);
    const bAt = b.running ? (b.running.startedAt || now) : (b.earliestQueuedAt || now);
    return aAt - bAt;
  });
  if (!rows.length) return 'All agents idle.';
  const maxRows = 15;
  const lines = rows.slice(0, maxRows).map((group) => {
    const where = formatChannelLabel(group);
    if (group.running) {
      const label = group.running.label || 'Thinking';
      const elapsed = formatElapsed(now - (group.running.startedAt || now));
      const extra = group.queuedCount ? ` (+${group.queuedCount} queued)` : '';
      return `🟢 **${group.botName}** · ${where} — ${label} · ${elapsed}${extra}`;
    }
    const elapsed = formatElapsed(now - (group.earliestQueuedAt || now));
    const queuedLabel = group.queuedCount > 1 ? `${group.queuedCount} queued` : 'Queued';
    return `⏳ **${group.botName}** · ${where} — ${queuedLabel} · ${elapsed}`;
  });
  if (rows.length > maxRows) lines.push(`…and ${rows.length - maxRows} more`);
  return lines.join('\n');
}

function controlComponents({ ephemeral = false } = {}) {
  return [new ActionRowBuilder().addComponents(
    button('control:settings', 'Agent settings'), button('control:model', 'Model'),
    button('control:usage', 'Usage'),
  ), new ActionRowBuilder().addComponents(
    button('control:new', 'New conversation'), button('control:resume', 'Resume'),
    button('control:rename', 'Rename'),
  ), new ActionRowBuilder().addComponents(
    button('control:status', 'Status'), button('control:refresh-panel', 'Refresh'),
    ...(ephemeral ? [button('control:post-panel', 'Post')] : []),
  )];
}

function statusComponents() {
  return [new ActionRowBuilder().addComponents(
    button('control:status', 'Refresh'), button('control:refresh-panel', 'Panel'),
  )];
}

function panelView(name, { ephemeral = false, activeWorkers } = {}) {
  const hint = ephemeral ? 'Use **Post** to keep a panel in this channel.' : 'Pin this message to keep the panel handy.';
  const statusBlock = activeWorkers !== undefined ? `\n\n**Active workers**\n${formatActiveWorkers(activeWorkers)}` : '';
  return { content: `**${name} controls**\nManage this agent and conversations here. ${hint}${statusBlock}`,
    components: controlComponents({ ephemeral }), allowedMentions: { parse: [] } };
}

function usageComponents({ ephemeral = true } = {}) {
  return [new ActionRowBuilder().addComponents(
    button('control:usage', 'Refresh'),
    button('control:usage-all', 'All usage'),
    button('control:refresh-panel', 'Panel'),
    ...(ephemeral ? [button('control:post-usage', 'Post')] : []),
  )];
}

function usageAllComponents({ ephemeral = true } = {}) {
  return [new ActionRowBuilder().addComponents(
    button('control:usage-all-refresh', 'Refresh'),
    button('control:usage', 'Usage'),
    button('control:refresh-panel', 'Panel'),
    ...(ephemeral ? [button('control:post-usage-all', 'Post')] : []),
  )];
}

function taskComponents(task, canSteer = false) {
  const buttons = [button(`task:${task.id}:stop`, 'Stop', ButtonStyle.Danger),
    button('control:stop-all', 'Stop all', ButtonStyle.Danger)];
  if (canSteer) buttons.push(button(`task:${task.id}:steer`, 'Send update', ButtonStyle.Primary));
  buttons.push(button('control:queue', 'Queue'));
  return [new ActionRowBuilder().addComponents(buttons)];
}

function inputModal(id, title, label) {
  return new ModalBuilder().setCustomId(id).setTitle(title).addComponents(
    new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('value')
      .setLabel(label).setStyle(TextInputStyle.Paragraph).setRequired(true).setMaxLength(4000)));
}

function createTaskStore() {
  const tasks = new Map();
  return {
    add(channelId, userId, text, notify = false) {
      const task = { id: randomUUID(), channelId, userId, text, notify, status: 'queued', queuedAt: Date.now() };
      tasks.set(task.id, task);
      return task;
    },
    get: (id) => tasks.get(id),
    list: (channelId) => [...tasks.values()].filter((task) => task.channelId === channelId && task.status !== 'cancelled'),
    all: () => [...tasks.values()].filter((task) => task.status === 'running' || task.status === 'queued'),
    finish(task) { tasks.delete(task.id); },
    cancelQueued(channelId) {
      for (const task of tasks.values()) {
        if (task.channelId === channelId && task.status === 'queued') task.status = 'cancelled';
      }
    },
  };
}

function queuePanel(tasks, channelId, userId, name) {
  const list = tasks.list(channelId);
  const active = list.filter((task) => task.status === 'running').length;
  const queued = list.filter((task) => task.status === 'queued');
  const mine = queued.filter((task) => task.userId === userId);
  const rows = [new ActionRowBuilder().addComponents(button('control:queue', 'Refresh'))];
  if (mine.length) rows.unshift(new ActionRowBuilder().addComponents(
    new StringSelectMenuBuilder().setCustomId('control:cancel-queued').setPlaceholder('Cancel one of your queued requests')
      .addOptions(mine.slice(0, 25).map((task) => ({
        label: task.text.replace(/\s+/g, ' ').slice(0, 100) || 'Attachment request', value: task.id,
      })))));
  return {
    content: `**${name} queue**\nRunning: **${active}** · Queued: **${queued.length}**\n` +
      (queued.length ? queued.slice(0, 10).map((task, index) =>
        `${index + 1}. ${task.userId === userId ? task.text.replace(/\s+/g, ' ').slice(0, 100) || 'Attachment request' : 'Another user’s request'}`).join('\n') : 'No requests waiting.'),
    components: rows, allowedMentions: { parse: [] },
  };
}

module.exports = { controlComponents, panelView, formatElapsed, formatActiveWorkers, statusComponents, usageComponents, usageAllComponents, taskComponents, inputModal, createTaskStore, queuePanel };
