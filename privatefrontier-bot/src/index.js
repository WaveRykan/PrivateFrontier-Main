'use strict';

require('dotenv').config();
const crypto = require('crypto');

const {
  ActivityType,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  Client,
  EmbedBuilder,
  GatewayIntentBits,
  ModalBuilder,
  OverwriteType,
  PermissionFlagsBits,
  REST,
  Routes,
  SlashCommandBuilder,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle
} = require('discord.js');

const { loadState, saveState, guildConfig, getWarnings, addWarning, clearWarnings, createCase, findCase, addCaseNote, addModerationAction, getModerationHistory } = require('./storage');
const tickets = require('./tickets');
// What the bot already posted for the website, kept across restarts (src/tickets.js sentLog).
const sentLog = tickets.sentLog(process.env.TOKENBLOX_BOT_DATA_DIR || require('path').join(__dirname, '..', 'data'));

const TOKEN = process.env.DISCORD_TOKEN;
const CLIENT_ID = process.env.DISCORD_CLIENT_ID;
const GUILD_ID = process.env.DISCORD_GUILD_ID || '';
const WEBSITE_URL = (process.env.PRIVATEFRONTIER_URL || 'http://localhost:3000').replace(/\/$/, '');
const API_URL = (process.env.PRIVATEFRONTIER_API_URL || WEBSITE_URL).replace(/\/$/, '');
const BOT_API_KEY = process.env.BOT_API_KEY || '';
const BOT_OWNER_ID = process.env.BOT_OWNER_ID || '';
const ENABLE_MESSAGE_CONTENT = /^true$/i.test(process.env.DISCORD_MESSAGE_CONTENT_INTENT || '');
// Queue rooms: a new ticket waits here as a card (Claim / On hold / Close) until staff claim it.
// Matchmaking: Opponent Not Marking, Opponent Cheating, Match Issue, Settings / Rule Issue.
// Tournament: Tournament Issue. System: Bug Report, Payment / Withdrawal, General Support, Account Issue.
const TICKET_QUEUE_ROOMS = {
  matchmaking: process.env.TICKET_ROOM_MATCHMAKING || '1557704728857546873',
  tournament: process.env.TICKET_ROOM_TOURNAMENT || '1557732263108812910',
  system: process.env.TICKET_ROOM_SYSTEM || '1557734705636442173'
};
// The reopen review room: /setup set reopen_channel, else this variable, else (old behaviour) the
// bot makes #reopen-requests itself the first time one is needed.
const TICKET_REOPEN_ROOM = process.env.TICKET_ROOM_REOPEN || '';

if (!TOKEN || !CLIENT_ID) {
  console.error('Missing DISCORD_TOKEN or DISCORD_CLIENT_ID. Copy .env.example to .env and fill them in.');
  process.exit(1);
}

const COLORS = {
  red: 0xed334b,
  navy: 0x102445,
  green: 0x46d98b,
  yellow: 0xf2c75c,
  gold: 0xffc400
};

function money(cents = 0) {
  const value = Number(cents || 0) / 100;
  const digits = Number.isInteger(value) ? 0 : Math.abs(value * 10 - Math.round(value * 10)) < 1e-9 ? 1 : 2;
  return value.toFixed(digits) + ' Token' + (Math.abs(value) === 1 ? '' : 's');
}

function embed(title, description = '', color = COLORS.red) {
  return new EmbedBuilder()
    .setColor(color)
    .setTitle(title)
    .setDescription(description)
    .setFooter({ text: 'TokenBlox • Private competitive hub' })
    .setTimestamp();
}

function errorEmbed(message) {
  return embed('Could not complete that', message, COLORS.red);
}

async function websiteAttachmentFiles(attachments = []) {
  const files = [];
  let total = 0;
  for (const attachment of attachments.slice(0, 5)) {
    const attachmentId = String(attachment?.id || '');
    if (!/^att_[a-f0-9]+$/i.test(attachmentId)) continue;
    try {
      const response = await fetch(API_URL + '/api/bot/support-attachments/' + encodeURIComponent(attachmentId), {
        headers: { authorization: 'Bearer ' + BOT_API_KEY }
      });
      if (!response.ok) continue;
      const arrayBuffer = await response.arrayBuffer();
      const buffer = Buffer.from(arrayBuffer);
      total += buffer.length;
      if (total > 15 * 1024 * 1024) break;
      files.push({
        attachment: buffer,
        name: String(attachment.name || 'attachment').replace(/[\\/]/g, '_').slice(0, 120)
      });
    } catch {
      // The website link remains available if Discord file upload is temporarily unavailable.
    }
  }
  return files;
}

function absoluteWebsiteAttachmentUrl(value = '') {
  try { return new URL(String(value || ''), WEBSITE_URL + '/').toString(); }
  catch { return ''; }
}

function websiteButton(url = WEBSITE_URL, label = 'Open TokenBlox') {
  if (!/^https?:\/\//i.test(url)) return null;
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setLabel(label)
      .setStyle(ButtonStyle.Link)
      .setURL(url)
  );
}

class PlatformApi {
  get enabled() {
    return Boolean(API_URL && BOT_API_KEY);
  }

  async request(path, options = {}) {
    if (!this.enabled) {
      const err = new Error('Website integration is not connected yet.');
      err.code = 'API_NOT_CONFIGURED';
      throw err;
    }

    const response = await fetch(API_URL + path, {
      ...options,
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${BOT_API_KEY}`,
        ...(options.headers || {})
      }
    });

    const raw = await response.text();
    let body = {};
    if (raw) {
      try { body = JSON.parse(raw); }
      catch { body = { message: raw }; }
    }

    if (!response.ok) {
      const err = new Error(body.message || `Website API error ${response.status}`);
      err.status = response.status;
      throw err;
    }

    return body;
  }

  link(discordId, code) {
    return this.request('/api/bot/link', {
      method: 'POST',
      body: JSON.stringify({ discordId, code })
    });
  }

  unlink(discordId) {
    return this.request('/api/bot/unlink', {
      method: 'POST',
      body: JSON.stringify({ discordId })
    });
  }

  profile(discordId, username = '') {
    const q = new URLSearchParams();
    if (discordId) q.set('discordId', discordId);
    if (username) q.set('username', username);
    return this.request(`/api/bot/profile?${q.toString()}`);
  }

  me(discordId) {
    return this.request(`/api/bot/me?discordId=${encodeURIComponent(discordId)}`);
  }

  leaderboard(metric) {
    return this.request(`/api/bot/leaderboard?metric=${encodeURIComponent(metric)}`);
  }

  matches(mode, region) {
    const q = new URLSearchParams();
    if (mode) q.set('mode', mode);
    if (region) q.set('region', region);
    return this.request(`/api/bot/matches?${q.toString()}`);
  }

  match(id) {
    return this.request(`/api/bot/matches/${encodeURIComponent(id)}`);
  }

  tournaments() {
    return this.request('/api/bot/tournaments');
  }

  supportCreate(payload) {
    return this.request('/api/bot/support/create', {
      method: 'POST',
      body: JSON.stringify(payload)
    });
  }

  supportOutbox() {
    return this.request('/api/bot/support/outbox');
  }

  supportLink(requestId, channelId, staffMessageId) {
    return this.request('/api/bot/support/' + encodeURIComponent(requestId) + '/link', {
      method: 'POST',
      body: JSON.stringify({ channelId, staffMessageId })
    });
  }

  supportByChannel(channelId) {
    return this.request('/api/bot/support/channel/' + encodeURIComponent(channelId));
  }

  // Retried while the website is restarting or busy (no answer, 429, 502, 503, 504): up to 6
  // tries over about a minute. The website stores each Discord message once (discordMessageId),
  // so a retry after a lost answer never doubles it.
  async supportMessage(requestId, payload) {
    const waits = [1000, 3000, 7000, 15000, 30000];
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.request('/api/bot/support/' + encodeURIComponent(requestId) + '/messages', {
          method: 'POST',
          body: JSON.stringify(payload)
        });
      } catch (err) {
        const retryable = err.code !== 'API_NOT_CONFIGURED' && (!err.status || [429, 502, 503, 504].includes(err.status));
        if (!retryable || attempt >= waits.length) throw err;
        await new Promise(resolve => setTimeout(resolve, waits[attempt]));
      }
    }
  }

  supportDelivered(messageId) {
    return this.request('/api/bot/support/messages/' + encodeURIComponent(messageId) + '/delivered', {
      method: 'POST',
      body: '{}'
    });
  }

  notificationOutbox() {
    return this.request('/api/bot/notifications/outbox');
  }

  notificationDm(notificationId, ok, reason = '') {
    return this.request('/api/bot/notifications/' + encodeURIComponent(notificationId) + '/dm', {
      method: 'POST',
      body: JSON.stringify({ ok, reason })
    });
  }

  discordSyncList() {
    return this.request('/api/bot/users/discord-sync');
  }

  discordSyncReport(users) {
    return this.request('/api/bot/users/discord-sync', {
      method: 'POST',
      body: JSON.stringify({ users })
    });
  }

  supportChannelMissing(requestId, channelId) {
    return this.request('/api/bot/support/' + encodeURIComponent(requestId) + '/channel-missing', {
      method: 'POST',
      body: JSON.stringify({ channelId })
    });
  }

  supportClaim(requestId, discordId, takeover = false) {
    return this.request('/api/bot/support/' + encodeURIComponent(requestId) + '/claim', {
      method: 'POST',
      body: JSON.stringify({ discordId, takeover })
    });
  }

  supportById(requestId) {
    return this.request('/api/bot/support/by-id/' + encodeURIComponent(requestId));
  }

  supportQueueLink(requestId, channelId, messageId) {
    return this.request('/api/bot/support/' + encodeURIComponent(requestId) + '/queue-link', {
      method: 'POST',
      body: JSON.stringify({ channelId, messageId })
    });
  }

  supportQueueDone(requestId, version, removed) {
    return this.request('/api/bot/support/' + encodeURIComponent(requestId) + '/queue-done', {
      method: 'POST',
      body: JSON.stringify({ version, removed: Boolean(removed) })
    });
  }

  supportHold(requestId, discordId, hold) {
    return this.request('/api/bot/support/' + encodeURIComponent(requestId) + '/hold', {
      method: 'POST',
      body: JSON.stringify({ discordId, hold: Boolean(hold) })
    });
  }

  supportCloseUnclaimed(requestId, discordId, reason) {
    return this.request('/api/bot/support/' + encodeURIComponent(requestId) + '/close-unclaimed', {
      method: 'POST',
      body: JSON.stringify({ discordId, reason })
    });
  }

  supportStatus(requestId, status, metadata = {}) {
    return this.request('/api/bot/support/' + encodeURIComponent(requestId) + '/status', {
      method: 'POST',
      body: JSON.stringify({ status, ...metadata })
    });
  }

  supportStateDelivered(requestId, version) {
    return this.request('/api/bot/support/' + encodeURIComponent(requestId) + '/state-delivered', {
      method: 'POST',
      body: JSON.stringify({ version })
    });
  }

  supportEmergencyWarning(requestId, discordId) {
    return this.request('/api/bot/support/' + encodeURIComponent(requestId) + '/emergency-warning', {
      method: 'POST',
      body: JSON.stringify({ discordId })
    });
  }

  supportReopenRequest(requestId, payload) {
    return this.request('/api/bot/support/' + encodeURIComponent(requestId) + '/reopen-request', {
      method: 'POST',
      body: JSON.stringify(payload)
    });
  }

  supportReopenReviewDone(requestId) {
    return this.request('/api/bot/support/' + encodeURIComponent(requestId) + '/reopen-review-done', { method: 'POST', body: '{}' });
  }

  supportReopenReviewLink(requestId, channelId, messageId) {
    return this.request('/api/bot/support/' + encodeURIComponent(requestId) + '/reopen-review-link', {
      method: 'POST',
      body: JSON.stringify({ channelId, messageId })
    });
  }

  supportReopenDecision(requestId, decision, reviewerDiscordId, note = '') {
    return this.request('/api/bot/support/' + encodeURIComponent(requestId) + '/reopen-decision', {
      method: 'POST',
      body: JSON.stringify({ decision, reviewerDiscordId, note })
    });
  }

  // Ban appeals (website lib/appeals.js).
  appealOutbox() {
    return this.request('/api/bot/appeals/outbox');
  }

  appealCreate(payload) {
    return this.request('/api/bot/appeals/create', { method: 'POST', body: JSON.stringify(payload) });
  }

  appealAction(appealId, action, payload = {}) {
    return this.request('/api/bot/appeals/' + encodeURIComponent(appealId) + '/' + action, { method: 'POST', body: JSON.stringify(payload) });
  }
}

const api = new PlatformApi();
const { createAnnouncer } = require('./sync/announcements');
const { createInteractions } = require('./sync/interactions');
const { createAlertSender } = require('./sync/alerts');
let alertSender = null;
const tbxButtons = createInteractions({ api });
let announcer = null; // created once the Discord client exists
const cooldowns = new Map();
const pendingTicketOpens = new Map();
const supportSyncFailureNotices = new Set();

function nowIso() { return new Date().toISOString(); }

function truncate(text, max = 1000) {
  const value = String(text || '');
  return value.length > max ? value.slice(0, max - 1) + '…' : value;
}

const TICKET_CATEGORIES = {
  not_marking: {
    label: 'Opponent Not Marking',
    description: 'Opponent is not marking the match as a win or loss.',
    emoji: '📝',
    matchLink: 'required',
    evidence: 'optional',
    detailLabel: 'What happened?',
    detailPlaceholder: 'Explain what result should be marked and what the opponent is doing.'
  },
  cheating: {
    label: 'Opponent Cheating',
    description: 'Report suspected cheating, exploits or unfair assistance.',
    emoji: '🎯',
    matchLink: 'required',
    evidence: 'optional',
    detailLabel: 'Cheating details',
    detailPlaceholder: 'Explain what happened and what staff should review.'
  },
  rules: {
    label: 'Settings / Rule Issue',
    description: 'Questions or disputes about match settings or rules.',
    emoji: '⚙️',
    matchLink: 'required',
    evidence: 'optional',
    detailLabel: 'The issue',
    detailPlaceholder: 'Explain the settings or rule issue clearly.'
  },
  bugs: {
    label: 'Bug Report',
    description: 'Report a bug with TokenBlox or the match flow.',
    emoji: '🐞',
    matchLink: 'optional',
    evidence: 'optional',
    detailLabel: 'Bug',
    detailPlaceholder: 'Explain what happened, what you expected, and how to reproduce it.'
  },
  payment: {
    label: 'Payment / Withdrawal',
    description: 'Token purchases, gift cards, withdrawals, refunds and payment problems.',
    emoji: '💰',
    matchLink: 'none',
    evidence: 'optional',
    detailLabel: 'Query',
    detailPlaceholder: 'Explain the problem. Include your order or withdrawal ID.'
  },
  match_issue: {
    label: 'Match Issue',
    description: 'Any other problem tied to a specific match.',
    emoji: '⚔️',
    matchLink: 'required',
    evidence: 'optional',
    detailLabel: 'Match issue',
    detailPlaceholder: 'Explain the problem and what staff should check.'
  },
  tournament: {
    label: 'Tournament Issue',
    description: 'Questions or problems involving a tournament.',
    emoji: '🏆',
    matchLink: 'none',
    evidence: 'optional',
    detailLabel: 'Tournament issue',
    detailPlaceholder: 'Explain the tournament problem clearly.'
  },
  account: {
    label: 'Account Issue',
    description: 'Login, profile, access or account-related problems.',
    emoji: '👤',
    matchLink: 'none',
    evidence: 'optional',
    detailLabel: 'Account issue',
    detailPlaceholder: 'Explain the account problem. Never send your password or recovery codes.'
  },
  general: {
    label: 'General Support',
    description: 'Anything that does not fit another category.',
    emoji: '💬',
    matchLink: 'optional',
    evidence: 'optional',
    detailLabel: 'How can we help?',
    detailPlaceholder: 'Explain what you need help with.'
  }
};

function getModalValue(interaction, id) {
  try { return interaction.fields.getTextInputValue(id).trim(); }
  catch { return ''; }
}

// A TokenBlox match link: this site's own address and /matches/mat_… (src/tickets.js).
function validMatchLink(value) {
  return tickets.validMatchLink(value, WEBSITE_URL);
}

function validStreamableLink(value) {
  if (!value) return true;
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase();
    return ['streamable.com', 'www.streamable.com'].includes(host) && /^\/(?:e\/)?[A-Za-z0-9_-]+\/?$/.test(url.pathname);
  } catch {
    return false;
  }
}

function ticketPanelEmbed() {
  return embed(
    'TokenBlox Support',
    'Choose the category that best describes your issue. TokenBlox Bot will ask only for the information staff need.\n\nMatch-related issues require the **TokenBlox match link**. Video evidence must use **Streamable**.',
    COLORS.navy
  );
}

function ticketPanelRow() {
  const menu = new StringSelectMenuBuilder()
    .setCustomId('ticket:new')
    .setPlaceholder('Select your issue')
    .addOptions(Object.entries(TICKET_CATEGORIES).map(([value, item]) => ({
      label: item.label,
      description: item.description,
      value,
      emoji: item.emoji
    })));
  return new ActionRowBuilder().addComponents(menu);
}

function buildTicketModal(categoryKey) {
  const category = TICKET_CATEGORIES[categoryKey];
  if (!category) return null;
  const modal = new ModalBuilder()
    .setCustomId('ticket:submit:' + categoryKey)
    .setTitle('TokenBlox • ' + category.label);

  if (category.matchLink !== 'none') {
    const matchLink = new TextInputBuilder()
      .setCustomId('match_link')
      .setLabel('Match Link')
      .setStyle(TextInputStyle.Short)
      .setPlaceholder('Paste the TokenBlox match link')
      .setRequired(category.matchLink === 'required')
      .setMaxLength(500);
    modal.addComponents(new ActionRowBuilder().addComponents(matchLink));
  }

  if (category.evidence !== 'none') {
    const evidence = new TextInputBuilder()
      .setCustomId('evidence_link')
      .setLabel('Evidence Link')
      .setStyle(TextInputStyle.Short)
      .setPlaceholder('Optional Streamable link')
      .setRequired(category.evidence === 'required')
      .setMaxLength(500);
    modal.addComponents(new ActionRowBuilder().addComponents(evidence));
  }

  const details = new TextInputBuilder()
    .setCustomId('details')
    .setLabel(category.detailLabel)
    .setStyle(TextInputStyle.Paragraph)
    .setPlaceholder(category.detailPlaceholder)
    .setRequired(true)
    .setMaxLength(3500);
  modal.addComponents(new ActionRowBuilder().addComponents(details));

  return modal;
}

function recordModeration(state, interaction, targetUserId, type, reason = '', extra = {}) {
  return addModerationAction(state, {
    id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    guildId: interaction.guildId,
    targetUserId,
    moderatorId: interaction.user.id,
    type,
    reason: truncate(reason, 1000),
    createdAt: nowIso(),
    ...extra
  });
}

function isOwner(interaction) {
  return Boolean(
    (BOT_OWNER_ID && interaction.user.id === BOT_OWNER_ID) ||
    (interaction.guild && interaction.guild.ownerId === interaction.user.id)
  );
}

function hasStaffAccess(interaction, config) {
  if (!interaction.inGuild()) return false;
  if (isOwner(interaction)) return true;
  if (interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) return true;
  if (config?.staffRoleId && interaction.member?.roles?.cache?.has(config.staffRoleId)) return true;
  if (config?.higherUpsRoleId && interaction.member?.roles?.cache?.has(config.higherUpsRoleId)) return true;
  return false;
}

function hasHigherUpsAccess(interaction, config) {
  if (!interaction.inGuild()) return false;
  if (isOwner(interaction)) return true;
  if (interaction.guild?.ownerId === interaction.user.id) return true;
  if (config?.higherUpsRoleId && interaction.member?.roles?.cache?.has(config.higherUpsRoleId)) return true;
  return false;
}

function cooldownHit(key, ms) {
  const last = cooldowns.get(key) || 0;
  const wait = last + ms - Date.now();
  if (wait > 0) return wait;
  cooldowns.set(key, Date.now());
  return 0;
}

async function safeReply(interaction, payload) {
  if (interaction.deferred || interaction.replied) return interaction.editReply(payload).catch(() => {});
  return interaction.reply(payload).catch(() => {});
}

async function createConfirmedTicket(interaction, pending) {
  const category = TICKET_CATEGORIES[pending.categoryKey];
  if (!category) return safeReply(interaction, { content: 'That ticket category is no longer available.', embeds: [], components: [] });

  const wait = cooldownHit('ticket:' + pending.guildId + ':' + pending.userId, 15000);
  if (wait > 0) {
    return safeReply(interaction, {
      content: 'Please wait ' + Math.ceil(wait / 1000) + ' seconds before opening another ticket.',
      embeds: [],
      components: []
    });
  }

  const state = loadState();
  const config = guildConfig(state, pending.guildId);
  // With the website connected, tickets wait in the three queue rooms; the support channel from
  // /setup is only needed for the offline fallback (local cases).
  if (!api.enabled && !config.supportChannelId) {
    return safeReply(interaction, {
      embeds: [embed('Support is not configured', 'A server manager needs to run /setup set and choose a support channel.', COLORS.yellow)],
      components: []
    });
  }

  if (api.enabled) {
    try {
      const synced = await api.supportCreate({
        discordId: pending.userId,
        discordUsername: pending.discordUsername,
        guildId: pending.guildId,
        category: pending.categoryKey,
        matchLink: pending.matchLink || '',
        evidenceUrl: pending.evidenceUrl || '',
        details: pending.details,
        requestKey: pending.requestKey || ''
      });

      await syncSupportOutbox().catch(() => {});
      const syncedId = synced.request?.id || 'ticket';

      await sendGuildLog(interaction.guild, config, embed(
        'Synced support ticket opened',
        '**' + syncedId + '** • ' + category.label + '\nSubmitted by <@' + pending.userId + '>',
        COLORS.navy
      ));

      return safeReply(interaction, {
        content: '',
        embeds: [embed(
          'Ticket opened',
          '**' + syncedId + '** is in the staff queue. When a staff member claims it, a private room opens with only you and them. Nobody claimed it in 30 minutes? It closes and you can open a new one.',
          COLORS.green
        )],
        components: []
      });
    } catch (err) {
      return safeReply(interaction, {
        content: '',
        embeds: [errorEmbed(err.message || 'The website support sync could not create this ticket.')],
        components: []
      });
    }
  }

  const record = createCase(state, {
    guildId: pending.guildId,
    userId: pending.userId,
    type: 'support',
    category: pending.categoryKey,
    categoryLabel: category.label,
    subject: category.label,
    matchLink: pending.matchLink || null,
    evidenceUrl: pending.evidenceUrl || null,
    details: truncate(pending.details, 3500)
  });

  const sent = await sendCaseToStaff(interaction.guild, config, record);
  if (!sent) {
    return safeReply(interaction, {
      content: '',
      embeds: [errorEmbed('I could not send this ticket to the staff support channel. Check the configured channel and bot permissions.')],
      components: []
    });
  }

  saveState(state);
  await sendGuildLog(interaction.guild, config, embed(
    'Support ticket opened',
    '**' + record.id + '** • ' + category.label + '\nSubmitted by <@' + pending.userId + '>',
    COLORS.navy
  ));

  return safeReply(interaction, {
    content: '',
    embeds: [embed('Ticket opened', 'Your ticket is **' + record.id + '**. Staff can now review it.', COLORS.green)],
    components: []
  });
}

function caseEmbed(record) {
  const e = embed(record.type === 'report' ? `Player Report ${record.id}` : `Support Case ${record.id}`, record.details || 'No details provided.')
    .addFields(
      { name: 'Subject', value: truncate(record.subject || 'No subject', 200), inline: false },
      ...(record.categoryLabel ? [{ name: 'Category', value: record.categoryLabel, inline: true }] : []),
      { name: 'Submitted by', value: `<@${record.userId}>`, inline: true },
      { name: 'Target', value: record.targetUserId ? `<@${record.targetUserId}>` : 'None', inline: true },
      { name: 'Status', value: String(record.status || 'open').toUpperCase(), inline: true },
      { name: 'Claimed by', value: record.claimedBy ? `<@${record.claimedBy}>` : 'Unclaimed', inline: true }
    );
  if (record.matchLink) e.addFields({ name: 'Match Link', value: '[Open match](' + record.matchLink + ')', inline: false });
  if (record.evidenceUrl) e.addFields({ name: 'Evidence', value: '[Open evidence](' + record.evidenceUrl + ')', inline: false });
  if (record.closeReason) e.addFields({ name: 'Close reason', value: truncate(record.closeReason, 500), inline: false });
  return e;
}

function caseRow(caseId, closed = false) {
  if (closed) {
    return new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`case:reopen:${caseId}`).setLabel('Reopen').setStyle(ButtonStyle.Secondary)
    );
  }
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`case:claim:${caseId}`).setLabel('Claim').setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId(`case:close:${caseId}`).setLabel('Close').setStyle(ButtonStyle.Danger)
  );
}

async function sendGuildLog(guild, config, logEmbed) {
  if (!config?.logsChannelId) return;
  const channel = await guild.channels.fetch(config.logsChannelId).catch(() => null);
  if (channel?.isTextBased()) await channel.send({ embeds: [logEmbed] }).catch(() => {});
}

async function sendCaseToStaff(guild, config, record) {
  if (!config?.supportChannelId) return null;
  const channel = await guild.channels.fetch(config.supportChannelId).catch(() => null);
  if (!channel?.isTextBased()) return null;
  const message = await channel.send({ embeds: [caseEmbed(record)], components: [caseRow(record.id)] }).catch(() => null);
  if (message) {
    record.staffMessageId = message.id;
    record.staffChannelId = channel.id;
  }
  return message;
}

async function updateCaseMessage(guild, record) {
  if (!record.staffChannelId || !record.staffMessageId) return;
  const channel = await guild.channels.fetch(record.staffChannelId).catch(() => null);
  if (!channel?.isTextBased()) return;
  const message = await channel.messages.fetch(record.staffMessageId).catch(() => null);
  if (!message) return;
  await message.edit({ embeds: [caseEmbed(record)], components: [caseRow(record.id, record.status === 'closed')] }).catch(() => {});
}

function supportStatusLabel(ticket) {
  const status = String(ticket.status || 'open').toLowerCase();
  if (status === 'resolved' || status === 'closed') return 'RESOLVED';
  if (status === 'escalated') return 'EMERGENCY ESCALATED';
  return 'OPEN';
}

function syncedSupportEmbed(ticket) {
  const e = embed(
    ticket.categoryLabel || 'TokenBlox Support',
    truncate(ticket.details || 'No details provided.', 3500),
    ticket.status === 'escalated' ? COLORS.red : ticket.vip ? COLORS.gold : COLORS.navy
  ).addFields(
    ...(ticket.vip ? [{ name: 'Priority', value: '♛ VIP · handle this ticket first', inline: false }] : []),
    { name: 'Ticket', value: ticket.id, inline: true },
    { name: 'Player', value: ticket.discordUserId ? '<@' + ticket.discordUserId + '>' : '@' + (ticket.username || 'Unknown'), inline: true },
    { name: 'Status', value: supportStatusLabel(ticket), inline: true },
    { name: 'Claimed by', value: ticket.claimedByDiscordId ? '<@' + ticket.claimedByDiscordId + '>' : 'Unclaimed', inline: true }
  );

  if (ticket.matchId) e.addFields({ name: 'Match', value: '[Open match](' + WEBSITE_URL + '/matches/' + ticket.matchId + ')', inline: false });
  if (ticket.evidenceUrl) e.addFields({ name: 'Streamable evidence', value: '[Open video](' + ticket.evidenceUrl + ')', inline: false });
  if (ticket.resolvedAt) e.addFields({ name: 'Resolved', value: '<t:' + Math.floor(new Date(ticket.resolvedAt).getTime() / 1000) + ':R>', inline: true });
  if (ticket.resolutionCategory) e.addFields({ name: 'Resolution', value: truncate(ticket.resolutionCategory, 100), inline: true });
  if (ticket.resolutionReason) e.addFields({ name: 'Resolution reason', value: truncate(ticket.resolutionReason, 900), inline: false });
  if (ticket.emergencyEscalatedAt) e.addFields({ name: 'Emergency escalation', value: '<t:' + Math.floor(new Date(ticket.emergencyEscalatedAt).getTime() / 1000) + ':R>', inline: true });
  e.addFields({ name: 'Website chat', value: '[Open synced conversation](' + WEBSITE_URL + '/support/' + ticket.id + ')', inline: false });
  return e;
}

function syncedTicketActionRow(ticket) {
  const status = String(ticket.status || 'open').toLowerCase();

  if (status === 'open') {
    const claimed = Boolean(ticket.claimedByDiscordId);
    return new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId('syncticket:claim:' + ticket.id)
        .setLabel(claimed ? 'Take Over' : 'Claim Ticket')
        .setStyle(ButtonStyle.Primary)
        .setDisabled(false),
      new ButtonBuilder()
        .setCustomId('syncticket:resolve:' + ticket.id)
        .setLabel('Resolve Ticket')
        .setStyle(ButtonStyle.Success)
    );
  }

  if (status === 'resolved' || status === 'closed') {
    const resolvedAt = new Date(ticket.resolvedAt || 0).getTime();
    const emergencyAvailable = Number.isFinite(resolvedAt) && resolvedAt > 0 && Date.now() <= resolvedAt + 30000;
    const reopenPending = ticket.reopenRequest?.status === 'pending';
    return new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId('syncticket:emergency:' + ticket.id)
        .setLabel(emergencyAvailable ? 'Emergency Escalation' : 'Emergency Window Expired')
        .setStyle(ButtonStyle.Danger)
        .setDisabled(!emergencyAvailable),
      new ButtonBuilder()
        .setCustomId('syncticket:reopen:' + ticket.id)
        .setLabel(reopenPending ? 'Reopen Request Pending' : 'Request Reopen')
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(reopenPending)
    );
  }

  if (status === 'escalated') {
    const claimed = Boolean(ticket.claimedByDiscordId);
    const warned = Boolean(ticket.emergencyMisuseWarningAt);
    return new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId('syncticket:escalated:' + ticket.id)
        .setLabel('Emergency Escalated')
        .setStyle(ButtonStyle.Danger)
        .setDisabled(true),
      new ButtonBuilder()
        .setCustomId('syncticket:claim:' + ticket.id)
        .setLabel(claimed ? 'Take Over' : 'Claim Ticket')
        .setStyle(ButtonStyle.Primary)
        .setDisabled(false),
      new ButtonBuilder()
        .setCustomId('syncticket:resolve:' + ticket.id)
        .setLabel('Resolve Ticket')
        .setStyle(ButtonStyle.Success),
      new ButtonBuilder()
        .setCustomId('syncticket:misusewarn:' + ticket.id)
        .setLabel(warned ? 'Misuse Warning Issued' : 'Warn Emergency Misuse')
        .setStyle(ButtonStyle.Danger)
        .setDisabled(warned)
    );
  }

  return null;
}

function ticketRoomPermissionOverwrites(guild, supportHub, config, ticket) {
  const overwrites = [];
  const allow = PermissionFlagsBits.ViewChannel |
    PermissionFlagsBits.SendMessages |
    PermissionFlagsBits.ReadMessageHistory |
    PermissionFlagsBits.EmbedLinks |
    PermissionFlagsBits.AttachFiles;
  const denyView = PermissionFlagsBits.ViewChannel;
  const seen = new Set();
  const add = (id, type, allowBits = allow, denyBits = 0n) => {
    if (!id || seen.has(String(id))) return;
    seen.add(String(id));
    overwrites.push({ id, type, allow: allowBits, deny: denyBits });
  };

  // Keep every synced ticket private by default. Do not clone arbitrary
  // overwrites from the support hub because managed/integration roles can make
  // channel creation fail on some Discord configurations.
  // Only the player and the staff member who claimed the ticket (no staff roles). Higher-ups are
  // added only when the player uses Emergency Escalation.
  add(guild.roles.everyone.id, OverwriteType.Role, 0n, denyView);
  add(guild.members.me?.id, OverwriteType.Member);
  add(guild.ownerId, OverwriteType.Member);
  if (/^\d{10,30}$/.test(String(ticket.claimedByDiscordId || ''))) add(String(ticket.claimedByDiscordId), OverwriteType.Member);
  if (String(ticket.status || '') === 'escalated' && config.higherUpsRoleId && guild.roles.cache.has(config.higherUpsRoleId)) add(config.higherUpsRoleId, OverwriteType.Role);
  add(ticket.discordUserId, OverwriteType.Member);

  return overwrites;
}

// Keeps a ticket room's members to the player and the current claimer (plus higher-ups while
// escalated): a takeover or unclaim removes the previous staff member, and staff roles are never
// given access.
async function syncTicketRoomMembers(room, guild, config, ticket) {
  if (!room?.permissionOverwrites?.cache) return;
  const keep = new Set([guild.roles.everyone.id, guild.members.me?.id, guild.ownerId, String(ticket.discordUserId || '')].filter(Boolean));
  const claimer = String(ticket.claimedByDiscordId || '');
  if (/^\d{10,30}$/.test(claimer)) keep.add(claimer);
  const escalated = String(ticket.status || '') === 'escalated';
  if (escalated && config.higherUpsRoleId) keep.add(config.higherUpsRoleId);
  for (const ow of [...room.permissionOverwrites.cache.values()]) {
    if (!keep.has(ow.id)) await room.permissionOverwrites.delete(ow.id, 'TokenBlox ticket: only the player and the claiming staff member').catch(() => {});
  }
  if (/^\d{10,30}$/.test(claimer)) {
    await room.permissionOverwrites.edit(claimer, { ViewChannel: true, SendMessages: true, ReadMessageHistory: true, EmbedLinks: true, AttachFiles: true }).catch(() => {});
  }
}

// True when @everyone can open this channel (a public channel). Ticket cards, reopen reviews and
// ban appeal reviews are never posted in one.
function visibleToEveryone(channel, guild) {
  try { return Boolean(channel?.permissionsFor?.(guild.roles.everyone)?.has(PermissionFlagsBits.ViewChannel)); } catch { return false; }
}

async function ticketQueueRoom(guild, config, group) {
  const id = TICKET_QUEUE_ROOMS[group] || TICKET_QUEUE_ROOMS.system;
  const room = id ? await guild.channels.fetch(id).catch(() => null) : null;
  if (room?.isTextBased?.()) return room;
  // Fall back to the configured support channel so tickets are never lost, but never to a public
  // channel (players would see every ticket card).
  const hub = config.supportChannelId ? await guild.channels.fetch(config.supportChannelId).catch(() => null) : null;
  if (!hub?.isTextBased?.()) return null;
  if (visibleToEveryone(hub, guild)) {
    console.error('[support queue] queue room ' + id + ' not found, and the support channel is public: not posting ticket cards there. Check TICKET_ROOM_* and /setup set.');
    return null;
  }
  return hub;
}

function queueCardEmbed(ticket) {
  const e = embed(
    (ticket.vip ? '♛ VIP · ' : '') + (ticket.categoryLabel || 'Support ticket'),
    truncate(ticket.details || 'No details provided.', 3000),
    ticket.onHoldAt ? COLORS.yellow : ticket.vip ? COLORS.gold : COLORS.navy
  ).addFields(
    { name: 'Ticket', value: ticket.id, inline: true },
    { name: 'Player', value: ticket.discordUserId ? '<@' + ticket.discordUserId + '>' : '@' + (ticket.username || 'Unknown'), inline: true },
    { name: 'Status', value: ticket.onHoldAt ? 'ON HOLD · stays open until claimed' : 'WAITING FOR A CLAIM', inline: true }
  );
  if (ticket.closesAt && !ticket.onHoldAt) e.addFields({ name: 'Closes', value: '<t:' + Math.floor(Date.parse(ticket.closesAt) / 1000) + ':R> if nobody claims it', inline: false });
  if (ticket.matchId) e.addFields({ name: 'Match', value: '[Open match](' + WEBSITE_URL + '/matches/' + ticket.matchId + ')', inline: true });
  if (ticket.evidenceUrl) e.addFields({ name: 'Streamable evidence', value: '[Open video](' + ticket.evidenceUrl + ')', inline: true });
  e.addFields({ name: 'Website', value: '[Open ticket](' + WEBSITE_URL + '/support/' + ticket.id + ')', inline: false });
  return e;
}

function queueCardRow(ticket) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('ticketq:claim:' + ticket.id).setLabel('Claim Ticket').setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId('ticketq:hold:' + ticket.id).setLabel(ticket.onHoldAt ? 'Remove Hold' : 'On Hold').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('ticketq:close:' + ticket.id).setLabel('Close Without Claiming').setStyle(ButtonStyle.Danger)
  );
}

async function postQueueCard(ticket) {
  const guildId = ticket.guildId || GUILD_ID;
  const guild = client.guilds.cache.get(guildId) || await client.guilds.fetch(guildId).catch(() => null);
  if (!guild) return false;
  // A card posted before a restart whose link never reached the website: link that card again
  // instead of posting a second one.
  const earlier = sentLog.get('cards', ticket.id);
  if (earlier) {
    try {
      await api.supportQueueLink(ticket.id, earlier.channelId, earlier.messageId);
      sentLog.forget('cards', ticket.id);
      return true;
    } catch (err) {
      if (![400, 404].includes(Number(err?.status))) return false; // no answer or the website is busy: try again on the next poll
      const old = await guild.channels.fetch(earlier.channelId).catch(() => null);
      if (old?.isTextBased?.()) await old.messages.delete(earlier.messageId).catch(() => {});
      sentLog.forget('cards', ticket.id);
    }
  }
  const config = guildConfig(loadState(), guild.id);
  const room = await ticketQueueRoom(guild, config, ticket.group);
  if (!room) { console.error('[support queue] no queue room for group', ticket.group); return false; }
  const card = await room.send({ embeds: [queueCardEmbed(ticket)], components: [queueCardRow(ticket)], allowedMentions: { parse: [] } }).catch((err) => {
    console.error('[support queue] could not post the card for', ticket.id, err?.message || err);
    return null;
  });
  if (!card) return false;
  try { sentLog.remember('cards', ticket.id, { channelId: room.id, messageId: card.id }); } catch {}
  await api.supportQueueLink(ticket.id, room.id, card.id)
    .then(() => { try { sentLog.forget('cards', ticket.id); } catch {} })
    .catch(async (err) => {
      // No answer or the website is busy: the card stays and is linked again on the next poll
      // (above). Only a refusal (the ticket is gone) removes it.
      if (![400, 404].includes(Number(err?.status))) return;
      await card.delete().catch(() => {});
      try { sentLog.forget('cards', ticket.id); } catch {}
    });
  return true;
}

// Owner decision (October 2026): the three ticket queue rooms are for staff only. On start (and
// after /setup set) the bot sets @everyone (no view), the staff and higher-ups roles from /setup,
// and itself; every other permission on those rooms stays as it is. Without a staff role in
// /setup nothing changes. The reopen review and ban appeal review rooms get the same treatment.
async function lockQueueRooms() {
  const guild = client.guilds.cache.get(GUILD_ID) || await client.guilds.fetch(GUILD_ID).catch(() => null);
  if (!guild) return;
  const config = guildConfig(loadState(), guild.id);
  if (!config.staffRoleId) { console.log('[support queue] not locking the queue rooms: run /setup set with the staff role first.'); return; }
  const overwrites = tickets.queueRoomOverwrites({ everyoneId: guild.roles.everyone?.id || guild.id, staffRoleId: config.staffRoleId, higherUpsRoleId: config.higherUpsRoleId, botId: client.user?.id });
  // The chosen reopen review and ban appeal review rooms are staff only in the same way.
  const staffRooms = [...Object.values(TICKET_QUEUE_ROOMS), config.reopenChannelId || TICKET_REOPEN_ROOM, config.appealReviewChannelId].filter(Boolean);
  for (const roomId of new Set(staffRooms)) {
    const room = await guild.channels.fetch(roomId).catch(() => null);
    if (!room?.permissionOverwrites) { console.error('[support queue] queue room', roomId, 'not found'); continue; }
    for (const [id, perms, kind] of overwrites) {
      await room.permissionOverwrites.edit(id, perms, { type: kind === 'member' ? OverwriteType.Member : OverwriteType.Role, reason: 'TokenBlox ticket queue rooms are staff only' })
        .catch((err) => console.error('[support queue] could not set permissions on', roomId, err?.message || err));
    }
  }
}

async function updateQueueCard(item) {
  const ticket = item.request || {};
  const guild = client.guilds.cache.get(ticket.guildId || GUILD_ID) || await client.guilds.fetch(ticket.guildId || GUILD_ID).catch(() => null);
  if (!guild) return;
  const room = ticket.discordQueueChannelId ? await guild.channels.fetch(ticket.discordQueueChannelId).catch(() => null) : null;
  const card = room?.isTextBased?.() ? await room.messages.fetch(ticket.discordQueueMessageId).catch(() => null) : null;
  if (item.remove) {
    if (card) await card.delete().catch(() => {});
  } else if (card) {
    await card.edit({ embeds: [queueCardEmbed(ticket)], components: [queueCardRow(ticket)] }).catch(() => {});
  }
  // A card that no longer exists is forgotten so a fresh one can be posted while still queued.
  await api.supportQueueDone(ticket.id, item.version || 0, item.remove || !card).catch(() => {});
}

// Claiming from a queue card: the card disappears and a private room opens with only the player
// and the staff member who claimed it.
async function claimFromQueue(interaction, ticketId) {
  await api.supportClaim(ticketId, interaction.user.id, false);
  let { request } = await api.supportById(ticketId);
  if (!request.discordChannelId) await ensureSyncedSupportRoom(request);
  request = (await api.supportById(ticketId)).request;
  if (request.discordChannelId) {
    const room = await interaction.guild.channels.fetch(request.discordChannelId).catch(() => null);
    if (room) await syncTicketRoomMembers(room, interaction.guild, guildConfig(loadState(), interaction.guildId), request);
  }
  await interaction.message?.delete().catch(() => {});
  await api.supportQueueDone(ticketId, request.discordQueueVersion || 0, true).catch(() => {});
  return request;
}

async function sendSupportSyncFailureNotice(supportHub, ticket, reason) {
  if (!supportHub?.isTextBased?.() || supportSyncFailureNotices.has(ticket.id)) return;
  supportSyncFailureNotices.add(ticket.id);
  const detail = truncate(String(reason || 'Unknown Discord channel creation error'), 700);
  await supportHub.send({
    embeds: [embed(
      'Support sync needs attention',
      '**' + ticket.id + '** was created on the website, but TokenBlox Bot could not create its private Discord ticket room.\n\n' +
      '**Reason:** ' + detail + '\n\n' +
      'Check that TokenBlox Bot can **View Channel**, **Manage Channels**, **Send Messages**, **Embed Links**, **Attach Files**, and that its bot role is above any staff roles used for ticket permissions. The bot will keep retrying automatically.\n\n' +
      '[Open website ticket](' + WEBSITE_URL + '/support/' + ticket.id + ')',
      COLORS.yellow
    )]
  }).catch(() => {});
}

async function refreshSyncedSupportMessage(room, ticket) {
  if (!room?.isTextBased() || !ticket?.discordStaffMessageId) return;
  const message = await room.messages.fetch(ticket.discordStaffMessageId).catch(() => null);
  if (!message) return;
  const row = syncedTicketActionRow(ticket);
  await message.edit({
    embeds: [syncedSupportEmbed(ticket)],
    components: row ? [row] : []
  }).catch(() => {});
}

function scheduleEmergencyExpiry(room, ticket) {
  const resolvedAt = new Date(ticket?.resolvedAt || 0).getTime();
  if (!Number.isFinite(resolvedAt) || resolvedAt <= 0) return;
  const delay = resolvedAt + 30500 - Date.now();
  if (delay <= 0 || delay > 31000) return;

  setTimeout(async () => {
    try {
      const lookup = await api.supportByChannel(room.id);
      if (String(lookup.request?.status || '') !== 'resolved') return;
      await refreshSyncedSupportMessage(room, lookup.request);
    } catch {}
  }, delay);
}

async function setTicketOwnerSendPermission(room, discordUserId, canSend) {
  if (!room || !discordUserId || !room.permissionOverwrites?.edit) return;
  await room.permissionOverwrites.edit(discordUserId, {
    ViewChannel: true,
    ReadMessageHistory: true,
    SendMessages: canSend,
    EmbedLinks: true,
    AttachFiles: true
  }).catch(() => {});
}

async function grantHigherUpsAccess(room, guild, config) {
  if (config.higherUpsRoleId && room.permissionOverwrites?.edit) {
    await room.permissionOverwrites.edit(config.higherUpsRoleId, {
      ViewChannel: true,
      SendMessages: true,
      ReadMessageHistory: true,
      EmbedLinks: true,
      AttachFiles: true
    }).catch(() => {});
    return '<@&' + config.higherUpsRoleId + '>';
  }
  return '<@' + guild.ownerId + '>';
}

function reopenReviewEmbed(ticket) {
  const reopen = ticket.reopenRequest || {};
  const e = embed(
    'Reopen Request • ' + (ticket.categoryLabel || 'Support'),
    'A resolved ticket has been submitted for review. **Do not reopen it automatically** — review the explanation first.',
    COLORS.yellow
  ).addFields(
    { name: 'Ticket', value: ticket.id, inline: true },
    { name: 'Player', value: ticket.discordUserId ? '<@' + ticket.discordUserId + '>' : '@' + (ticket.username || 'Unknown'), inline: true },
    { name: 'Current status', value: String(ticket.status || 'resolved').toUpperCase(), inline: true },
    { name: 'Why should it be reopened?', value: truncate(reopen.reason || 'No reason provided.', 1000), inline: false },
    { name: 'What changed since resolution?', value: truncate(reopen.whatChanged || 'No update provided.', 1000), inline: false }
  );
  if (reopen.evidenceUrl) e.addFields({ name: 'New Streamable evidence', value: '[Open video](' + reopen.evidenceUrl + ')', inline: false });
  if (ticket.discordChannelId) e.addFields({ name: 'Original Discord ticket', value: '<#' + ticket.discordChannelId + '>', inline: false });
  e.addFields({ name: 'Website ticket', value: '[Open ticket](' + WEBSITE_URL + '/support/' + ticket.id + ')', inline: false });
  return e;
}

function reopenReviewRow(ticketId, disabled = false) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId('reopenreview:approve:' + ticketId)
      .setLabel('Approve Reopen')
      .setStyle(ButtonStyle.Success)
      .setDisabled(disabled),
    new ButtonBuilder()
      .setCustomId('reopenreview:deny:' + ticketId)
      .setLabel('Deny Reopen')
      .setStyle(ButtonStyle.Danger)
      .setDisabled(disabled)
  );
}

function reviewRoomOverwrites(guild, config) {
  const overwrites = [{
    id: guild.roles.everyone.id,
    type: OverwriteType.Role,
    deny: PermissionFlagsBits.ViewChannel,
    allow: 0n
  }];
  const allow = PermissionFlagsBits.ViewChannel |
    PermissionFlagsBits.SendMessages |
    PermissionFlagsBits.ReadMessageHistory |
    PermissionFlagsBits.EmbedLinks |
    PermissionFlagsBits.AttachFiles;

  if (guild.members.me?.id) overwrites.push({ id: guild.members.me.id, type: OverwriteType.Member, allow, deny: 0n });
  if (guild.ownerId) overwrites.push({ id: guild.ownerId, type: OverwriteType.Member, allow, deny: 0n });
  if (config.staffRoleId) overwrites.push({ id: config.staffRoleId, type: OverwriteType.Role, allow, deny: 0n });
  if (config.higherUpsRoleId && config.higherUpsRoleId !== config.staffRoleId) {
    overwrites.push({ id: config.higherUpsRoleId, type: OverwriteType.Role, allow, deny: 0n });
  }
  return overwrites;
}

async function ensureReopenRequestsRoom(guild, config) {
  // A room chosen by staff (/setup set reopen_channel, or TICKET_ROOM_REOPEN) is always used, and
  // when it cannot be found nothing is created: the request waits for the next poll.
  const chosen = config.reopenChannelId || TICKET_REOPEN_ROOM;
  if (chosen) {
    const room = await guild.channels.fetch(chosen).catch(() => null);
    if (room?.type === ChannelType.GuildText && !visibleToEveryone(room, guild)) return room;
    console.error('[support sync] reopen review room ' + chosen + (room ? ' is visible to everyone' : ' not found or not a text channel') + '; check /setup set reopen_channel and the staff role.');
    return null;
  }
  if (config.reopenRequestsChannelId) {
    const existing = await guild.channels.fetch(config.reopenRequestsChannelId).catch(() => null);
    if (existing?.type === ChannelType.GuildText) return existing;
    config.reopenRequestsChannelId = null;
  }

  const supportHub = config.supportChannelId
    ? await guild.channels.fetch(config.supportChannelId).catch(() => null)
    : null;

  const room = await guild.channels.create({
    name: 'reopen-requests',
    type: ChannelType.GuildText,
    parent: supportHub?.parentId || undefined,
    topic: 'TokenBlox resolved-ticket reopen requests awaiting staff review',
    permissionOverwrites: reviewRoomOverwrites(guild, config),
    reason: 'TokenBlox reopen request review room'
  }).catch((err) => {
    console.error('[support sync] reopen-requests room creation failed:', err.message || err);
    return null;
  });

  if (!room) return null;
  config.reopenRequestsChannelId = room.id;
  const state = loadState();
  guildConfig(state, guild.id).reopenRequestsChannelId = room.id;
  saveState(state);

  await room.send({
    embeds: [embed(
      'Reopen request review',
      'Resolved tickets that ask to be reopened will appear here. Review the player\'s reason and new information before choosing **Approve Reopen** or **Deny Reopen**.',
      COLORS.navy
    )]
  }).catch(() => {});

  return room;
}

// One room per ticket: a claim from a queue card and the background sync never both create one.
const roomsInProgress = new Set();
async function ensureSyncedSupportRoom(ticket) {
  if (!ticket?.id || roomsInProgress.has(ticket.id)) return false;
  roomsInProgress.add(ticket.id);
  try { return await createSyncedSupportRoom(ticket); } finally { roomsInProgress.delete(ticket.id); }
}

async function createSyncedSupportRoom(ticket) {
  const guildId = ticket.guildId || GUILD_ID;
  const guild = client.guilds.cache.get(guildId) || await client.guilds.fetch(guildId).catch(() => null);
  if (!guild) {
    console.error('[support sync] guild unavailable for ticket', ticket.id, guildId || '(missing)');
    return false;
  }

  const state = loadState();
  const config = guildConfig(state, guild.id);
  // The private room is made next to the ticket's queue room (or the support channel).
  const supportHub = await ticketQueueRoom(guild, config, ticket.group);
  if (!supportHub) {
    console.error('[support sync] no queue room or support channel for guild', guild.id);
    return false;
  }

  const me = guild.members.me || await guild.members.fetchMe().catch(() => null);
  const hubPermissions = me ? supportHub.permissionsFor(me) : null;
  if (!me || !hubPermissions?.has(PermissionFlagsBits.ViewChannel) || !hubPermissions?.has(PermissionFlagsBits.SendMessages) || !me.permissions.has(PermissionFlagsBits.ManageChannels)) {
    const reason = 'TokenBlox Bot is missing View Channel, Send Messages, or Manage Channels.';
    console.error('[support sync] ' + reason);
    await sendSupportSyncFailureNotice(supportHub, ticket, reason);
    return false;
  }

  if (!ticket.discordUserId || !/^\d{10,30}$/.test(String(ticket.discordUserId))) {
    const reason = 'The website ticket has no valid Discord user ID to grant access.';
    console.error('[support sync]', ticket.id, reason);
    await sendSupportSyncFailureNotice(supportHub, ticket, reason);
    return false;
  }

  const playerName = String(ticket.username || 'player')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 16) || 'player';
  const shortId = String(ticket.id || 'ticket').replace(/^sup_/, '').slice(0, 8).toLowerCase();
  // VIP priority support: the room name says so, and the website lists VIP tickets first.
  const roomName = ('ticket-' + (ticket.vip ? 'vip-' : '') + playerName + '-' + shortId).slice(0, 100);

  let creationError = '';
  const room = await guild.channels.create({
    name: roomName,
    type: ChannelType.GuildText,
    parent: supportHub.parentId || undefined,
    topic: ('TokenBlox synced support • ' + ticket.id + ' • ' + (ticket.categoryLabel || 'Support')).slice(0, 1024),
    permissionOverwrites: ticketRoomPermissionOverwrites(guild, supportHub, config, ticket),
    reason: 'TokenBlox synced support ticket'
  }).catch((err) => {
    creationError = err?.message || String(err);
    console.error('[support sync] ticket room creation failed:', creationError);
    return null;
  });

  if (!room) {
    await sendSupportSyncFailureNotice(supportHub, ticket, creationError || 'Discord rejected private ticket room creation.');
    return false;
  }

  const row = syncedTicketActionRow(ticket);
  const staffMessage = await room.send({
    content: ticket.discordUserId ? '<@' + ticket.discordUserId + '>' : undefined,
    embeds: [syncedSupportEmbed(ticket)],
    components: row ? [row] : [],
    allowedMentions: ticket.discordUserId ? { users: [ticket.discordUserId], roles: [] } : { parse: [] }
  }).catch((err) => {
    creationError = err?.message || String(err);
    console.error('[support sync] initial ticket message failed:', creationError);
    return null;
  });

  if (!staffMessage) {
    await sendSupportSyncFailureNotice(supportHub, ticket, creationError || 'Private ticket room was created but TokenBlox Bot could not post inside it.');
    await room.delete('TokenBlox ticket setup failed').catch(() => {});
    return false;
  }

  try {
    await api.supportLink(ticket.id, room.id, staffMessage.id);
  } catch (err) {
    await sendSupportSyncFailureNotice(supportHub, ticket, 'Discord room was created, but linking it back to the website failed: ' + (err.message || err));
    await room.delete('TokenBlox ticket could not be linked to the website').catch(() => {});
    throw err;
  }

  supportSyncFailureNotices.delete(ticket.id);
  await room.send({
    embeds: [embed(
      'Private support room',
      'This room is synced with the TokenBlox website. Only the ticket owner' + (/^\d{10,30}$/.test(String(ticket.claimedByDiscordId || '')) ? ' and <@' + ticket.claimedByDiscordId + '>' : '') + ' can see it. Use **Resolve Ticket** only when the issue is genuinely solved, and write why.',
      COLORS.navy
    )]
  }).catch(() => {});

  return true;
}

// Website messages already posted to Discord whose "delivered" acknowledgement has not
// reached the website yet. If the ack fails, the next poll retries only the ack instead
// of posting the same reply into the ticket room a second time.
const postedWebsiteMessages = new Map();
const POSTED_MESSAGE_MEMORY = 2000;

function rememberPostedMessage(messageId) {
  postedWebsiteMessages.set(messageId, Date.now());
  if (postedWebsiteMessages.size > POSTED_MESSAGE_MEMORY) {
    postedWebsiteMessages.delete(postedWebsiteMessages.keys().next().value);
  }
  // Also on disk, so a restart before the acknowledgement does not post it again.
  try { sentLog.remember('messages', messageId); } catch (err) { console.error('[support sync] could not record a posted reply', err?.message || err); }
}
function alreadyPosted(messageId) {
  if (postedWebsiteMessages.has(messageId)) return true;
  try { return Boolean(sentLog.get('messages', messageId)); } catch { return false; }
}
function postedAcknowledged(messageId) {
  postedWebsiteMessages.delete(messageId);
  try { sentLog.forget('messages', messageId); } catch {}
}

// Discord error 10003 = Unknown Channel: the room was deleted, so the website should
// forget the link and let the outbox create a new room. Other errors are transient.
async function fetchTicketRoom(guild, requestId, channelId) {
  let missing = false;
  const room = await guild.channels.fetch(channelId).catch((err) => {
    if (err?.code === 10003) missing = true;
    return null;
  });
  if (missing) {
    console.warn('[support sync] ticket room is gone, asking the website to relink:', requestId, channelId);
    await api.supportChannelMissing(requestId, channelId).catch((err) => console.error('[support sync] could not report missing room for', requestId, err?.message || err));
  }
  return room;
}

// Players cannot edit their Discord username on the website: the bot looks up accounts the
// website has not checked for a few hours and reports their current Discord names.
let nameSyncBusy = false;
async function syncDiscordNames() {
  if (!api.enabled || nameSyncBusy) return;
  nameSyncBusy = true;
  try {
    const list = await api.discordSyncList();
    const report = [];
    for (const item of list.users || []) {
      try {
        const user = await client.users.fetch(item.discordId, { force: true });
        report.push({ discordId: item.discordId, username: user.username, globalName: user.globalName || null, avatar: user.avatar || null });
      } catch {
        report.push({ discordId: item.discordId });
      }
    }
    if (report.length) await api.discordSyncReport(report);
  } catch {
    // Website unreachable: try again on the next tick.
  } finally {
    nameSyncBusy = false;
  }
}

// Important website notifications are also sent as Discord DMs. Players who closed their
// DMs are reported back once, so the website stops offering that notification.
// A DM that went out is written down (sent.json) before the website is told, so a lost
// "delivered" answer (website restarting or busy) is only repeated, never the DM itself. A
// passing Discord error (outage, rate limit) is tried again on the next poll, up to
// DM_SEND_TRIES times within the website's offer window; only a closed DM or an unknown
// account stops it at once (bug audit, October 2026).
const DM_SEND_TRIES = 5;
const DM_PERMANENT = { 50007: 'dms_closed', 10013: 'unknown_user' };
const dmFailures = new Map();
let dmSyncBusy = false;
async function syncNotificationDms() {
  if (!api.enabled || dmSyncBusy) return;
  dmSyncBusy = true;
  try {
    const outbox = await api.notificationOutbox();
    for (const item of outbox.notifications || []) {
      let sent = false;
      try { sent = Boolean(sentLog.get('dms', item.id)); } catch {}
      if (!sent) {
        try {
          const user = await client.users.fetch(item.discordUserId);
          const link = /^https?:\/\//i.test(WEBSITE_URL) ? WEBSITE_URL + (item.href || '/notifications') : '';
          await user.send({
            embeds: [embed(truncate(item.title || 'TokenBlox', 240), truncate(item.message || '', 1800) || 'Open TokenBlox for details.', COLORS.navy)],
            components: link ? [websiteButton(link, 'Open on TokenBlox')].filter(Boolean) : []
          });
        } catch (err) {
          const tries = (dmFailures.get(item.id) || 0) + 1;
          const permanent = DM_PERMANENT[err?.code];
          if (permanent || tries >= DM_SEND_TRIES) {
            dmFailures.delete(item.id);
            await api.notificationDm(item.id, false, permanent || String(err?.message || 'send failed').slice(0, 100)).catch(() => {});
          } else {
            dmFailures.set(item.id, tries);
            if (dmFailures.size > 1000) dmFailures.delete(dmFailures.keys().next().value);
            console.warn('[notification dm] will retry', item.id, err?.code || '', String(err?.message || err).slice(0, 120));
          }
          continue;
        }
        dmFailures.delete(item.id);
        try { sentLog.remember('dms', item.id); } catch (err) { console.error('[notification dm] could not record a sent DM', err?.message || err); }
      }
      await api.notificationDm(item.id, true).then(() => { try { sentLog.forget('dms', item.id); } catch {} }).catch(() => {});
    }
  } catch (err) {
    // Website unreachable: try again on the next tick.
  } finally {
    dmSyncBusy = false;
  }
}

let supportSyncBusy = false;
async function syncSupportOutbox() {
  if (!api.enabled || supportSyncBusy) return;
  supportSyncBusy = true;
  try {
    const outbox = await api.supportOutbox();
    // Giveaway / tournament announcements ride on the same poll (no extra polling loop).
    if (outbox.discord && outbox.discord.mode !== 'off') {
      announcer = announcer || createAnnouncer({ client, api });
      await announcer.run(outbox.discord).catch((err) => console.error('[discord announce] round failed', err?.message || err));
      alertSender = alertSender || createAlertSender({ client, api });
      await alertSender.run(outbox.discord).catch((err) => console.error('[discord alerts] round failed', err?.message || err));
    }

    for (const ticket of outbox.queue || []) {
      await postQueueCard(ticket).catch((err) => console.error('[support queue] card failed for', ticket.id, err?.message || err));
    }
    for (const item of outbox.queueUpdates || []) {
      await updateQueueCard(item).catch((err) => console.error('[support queue] card update failed for', item.request?.id, err?.message || err));
    }

    for (const ticket of outbox.tickets || []) {
      await ensureSyncedSupportRoom(ticket).catch((err) => {
        console.error('[support sync] ticket sync failed for', ticket.id, err?.message || err);
        return false;
      });
    }

    for (const item of outbox.messages || []) {
      const msg = item.message || {};
      if (msg.id && alreadyPosted(msg.id)) {
        await api.supportDelivered(msg.id).then(() => postedAcknowledged(msg.id)).catch(() => {});
        continue;
      }
      const guild = client.guilds.cache.get(GUILD_ID) || await client.guilds.fetch(GUILD_ID).catch(() => null);
      if (!guild) continue;
      const channelId = item.channelId || item.threadId;
      const room = await fetchTicketRoom(guild, item.requestId, channelId);
      if (!room?.isTextBased()) continue;
      const title = (msg.authorRole === 'staff' ? 'Website staff reply' : 'Website player reply') + ' • ' + (msg.authorName || 'Unknown');
      const links = (msg.attachments || []).map(a => {
        const href = absoluteWebsiteAttachmentUrl(a.url);
        return href ? '[' + truncate(a.name || 'Attachment', 80) + '](' + href + ')' : '';
      }).filter(Boolean);
      const description = [truncate(msg.content || '', 1700), links.length ? '**Attachments**\n' + links.join('\n') : ''].filter(Boolean).join('\n\n') || 'Attachment';
      const files = await websiteAttachmentFiles(msg.attachments || []);
      const sent = await room.send({
        embeds: [embed(title, description, msg.authorRole === 'staff' ? COLORS.navy : COLORS.red)],
        files
      }).catch((err) => {
        console.error('[support sync] could not post website reply', msg.id, 'to', channelId, err?.message || err);
        return null;
      });
      if (sent) {
        rememberPostedMessage(msg.id);
        await api.supportDelivered(msg.id).then(() => postedAcknowledged(msg.id)).catch(() => {});
      }
    }

    for (const item of outbox.updates || []) {
      const request = item.request || {};
      const guild = client.guilds.cache.get(request.guildId || GUILD_ID) || await client.guilds.fetch(request.guildId || GUILD_ID).catch(() => null);
      if (!guild) continue;
      const room = await fetchTicketRoom(guild, request.id, request.discordChannelId);
      if (!room?.isTextBased()) continue;

      const state = loadState();
      const config = guildConfig(state, guild.id);
      const status = String(request.status || 'open').toLowerCase();
      const baseName = String(room.name || 'ticket').replace(/^(ticket|resolved|closed|emergency)-/, '');
      await syncTicketRoomMembers(room, guild, config, request);

      if (status === 'resolved' || status === 'closed') {
        // Resolved: the room is closed (read-only for the player) and renamed closed-…
        await setTicketOwnerSendPermission(room, request.discordUserId, false);
        await room.setName(('closed-' + baseName).slice(0, 100), 'TokenBlox ticket state sync').catch(() => {});
        await refreshSyncedSupportMessage(room, request);
        scheduleEmergencyExpiry(room, request);
      } else if (status === 'escalated') {
        await setTicketOwnerSendPermission(room, request.discordUserId, true);
        const higherUpsMention = await grantHigherUpsAccess(room, guild, config);
        await room.setName(('emergency-' + baseName).slice(0, 100), 'TokenBlox ticket state sync').catch(() => {});
        await refreshSyncedSupportMessage(room, request);
        if (Number(item.version || 0) > Number(request.discordStateDeliveredVersion || 0)) {
          await room.send({
            content: higherUpsMention,
            embeds: [embed('Emergency Escalation', 'The ticket owner escalated this resolved ticket from the website. Higher-level review is required.', COLORS.red)],
            allowedMentions: config.higherUpsRoleId ? { roles: [config.higherUpsRoleId], users: [] } : { roles: [], users: [guild.ownerId] }
          }).catch(() => {});
        }
      } else {
        await setTicketOwnerSendPermission(room, request.discordUserId, true);
        await room.setName(('ticket-' + baseName).slice(0, 100), 'TokenBlox ticket state sync').catch(() => {});
        await refreshSyncedSupportMessage(room, request);
      }

      await api.supportStateDelivered(request.id, item.version).catch(() => {});
    }

    // Reopen requests decided on the website: mark their Discord review card as decided.
    for (const item of outbox.reopenReviewUpdates || []) {
      const request = item.request || {};
      const review = request.reopenRequest || {};
      const guild = client.guilds.cache.get(request.guildId || GUILD_ID) || await client.guilds.fetch(request.guildId || GUILD_ID).catch(() => null);
      if (!guild) continue;
      const reviewRoom = review.discordReviewChannelId ? await guild.channels.fetch(review.discordReviewChannelId).catch(() => null) : null;
      const reviewMessage = reviewRoom?.isTextBased() && review.discordReviewMessageId ? await reviewRoom.messages.fetch(review.discordReviewMessageId).catch(() => null) : null;
      if (reviewMessage) {
        const updated = reopenReviewEmbed(request).addFields({
          name: 'Decision',
          value: (item.decision === 'approved' ? '✅ APPROVED' : '❌ DENIED') + ' on the website by ' + truncate(item.reviewer || 'staff', 80) + (item.note ? '\n' + truncate(item.note, 900) : ''),
          inline: false
        });
        const edited = await reviewMessage.edit({ embeds: [updated], components: [reopenReviewRow(request.id, true)] }).catch(() => null);
        if (!edited) continue;
      }
      await api.supportReopenReviewDone(request.id).catch(() => {});
    }

    for (const item of outbox.reopenRequests || []) {
      const request = item.request || {};
      const guild = client.guilds.cache.get(request.guildId || GUILD_ID) || await client.guilds.fetch(request.guildId || GUILD_ID).catch(() => null);
      if (!guild) continue;
      const state = loadState();
      const config = guildConfig(state, guild.id);
      const reviewRoom = await ensureReopenRequestsRoom(guild, config);
      if (!reviewRoom) continue;

      const reviewMessage = await reviewRoom.send({
        embeds: [reopenReviewEmbed(request)],
        components: [reopenReviewRow(request.id)]
      }).catch(() => null);
      if (!reviewMessage) continue;

      await api.supportReopenReviewLink(request.id, reviewRoom.id, reviewMessage.id).catch(async () => {
        await reviewMessage.delete().catch(() => {});
      });
    }
  } catch (err) {
    if (err.code !== 'API_NOT_CONFIGURED') console.error('[support sync]', err.message || err);
  } finally {
    supportSyncBusy = false;
  }
}

// ---------------- Ban appeals (website lib/appeals.js) ----------------
// The website decides. The bot posts each appeal as a review card in the appeal review room
// (/setup set appeal_review_channel, else the system ticket room; never a public channel), checks
// Discord bans, unbans after an approval, copies each appeal's log to the logs channel and tells
// the person the result by DM when Discord allows it.
const APPEAL_COLORS = { pending: COLORS.yellow, approved: COLORS.green, rejected: COLORS.red, closed: COLORS.navy };

async function appealReviewRoom(guild, config) {
  const room = config.appealReviewChannelId
    ? await guild.channels.fetch(config.appealReviewChannelId).catch(() => null)
    : await ticketQueueRoom(guild, config, 'system');
  if (!room?.isTextBased?.()) { console.error('[appeals] no appeal review room: run /setup set appeal_review_channel.'); return null; }
  if (visibleToEveryone(room, guild)) { console.error('[appeals] the appeal review room is visible to everyone: not posting appeals there.'); return null; }
  return room;
}

function appealCardEmbed(a) {
  const e = embed('Ban appeal · ' + (a.kindLabel || a.kind), truncate(a.statement || 'No statement.', 3000), APPEAL_COLORS[a.status] || COLORS.navy).addFields(
    { name: 'Appeal', value: a.id, inline: true },
    { name: 'Discord user', value: '<@' + a.discordUserId + '> · ' + a.discordUserId + (a.discordUsername ? '\n@' + truncate(a.discordUsername, 40) : ''), inline: true },
    { name: 'Status', value: String(a.status || 'pending').toUpperCase(), inline: true },
    { name: 'TokenBlox account', value: a.username ? '[@' + truncate(a.username, 40) + '](' + WEBSITE_URL + '/admin/players?q=' + encodeURIComponent(a.username) + ')' : 'None', inline: true }
  );
  if (a.kind === 'discord') {
    const d = a.discordBan;
    e.addFields({ name: 'Discord ban', value: !d ? 'Checking…' : d.error ? 'Could not check: ' + truncate(d.error, 200) : d.banned ? 'Banned' + (d.reason ? ' · ' + truncate(d.reason, 300) : '') : 'Not banned', inline: true });
  } else if (a.websiteBan) {
    e.addFields({ name: 'Account', value: (a.websiteBan.type === 'blocked' ? 'Blocked' : 'Suspended') + (a.websiteBan.reason ? ' · ' + truncate(a.websiteBan.reason, 300) : ''), inline: true });
  }
  if (a.extra) e.addFields({ name: 'Extra', value: truncate(a.extra, 1000), inline: false });
  if (a.decision) e.addFields({ name: 'Decision', value: String(a.status || '').toUpperCase() + ' by ' + truncate(a.decision.byName || 'staff', 80) + (a.decision.byDiscordId ? ' (<@' + a.decision.byDiscordId + '>)' : '') + '\n' + truncate(a.decision.reason || '', 900), inline: false });
  if (a.unban) e.addFields({ name: 'Unban', value: a.unban.state + (a.unban.error ? ' · ' + truncate(a.unban.error, 200) : ''), inline: true });
  e.addFields({ name: 'Website', value: '[Open Ban appeals](' + WEBSITE_URL + '/admin/ban-appeals#' + a.id + ')', inline: false });
  return e;
}

function appealCardRow(a) {
  const closed = a.status !== 'pending';
  const notConfirmed = a.kind === 'discord' && a.discordBan?.banned !== true;
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('appealreview:approve:' + a.id).setLabel('Approve Appeal').setStyle(ButtonStyle.Success).setDisabled(closed || notConfirmed),
    new ButtonBuilder().setCustomId('appealreview:reject:' + a.id).setLabel('Reject Appeal').setStyle(ButtonStyle.Danger).setDisabled(closed)
  );
}

function appealPanelEmbed() {
  return embed(
    'TokenBlox Ban Appeals',
    'Is your **TokenBlox account** blocked or suspended? Press **Appeal Account Ban** and explain why it should be lifted. Staff review every appeal by hand and always give a reason.\n\n' +
    'Banned from this Discord server? You cannot see this channel then: appeal at **' + WEBSITE_URL + '/appeal** (sign in with Discord there; it works while you are banned).',
    COLORS.navy
  );
}

function appealPanelRow() {
  const row = new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('appeal:new').setLabel('Appeal Account Ban').setStyle(ButtonStyle.Primary));
  if (/^https?:\/\//.test(WEBSITE_URL)) row.addComponents(new ButtonBuilder().setURL(WEBSITE_URL + '/appeal').setLabel('Appeal page').setStyle(ButtonStyle.Link));
  return row;
}

const APPEAL_LOG_TITLES = { submitted: 'Ban appeal submitted', ban_checked: 'Ban appeal: Discord ban checked', approved: 'Ban appeal approved', rejected: 'Ban appeal rejected', closed: 'Ban appeal closed', unbanned: 'Ban appeal: user unbanned', unban_failed: 'Ban appeal: unban failed' };

let appealSyncBusy = false;
async function syncAppeals() {
  if (appealSyncBusy) return;
  appealSyncBusy = true;
  try {
    const { items = [] } = await api.appealOutbox();
    if (!items.length) return;
    const guild = client.guilds.cache.get(GUILD_ID) || await client.guilds.fetch(GUILD_ID).catch(() => null);
    if (!guild) return;
    const config = guildConfig(loadState(), guild.id);
    for (const item of items) {
      const a = item.appeal || {};
      try {
        if (item.needsCheck) {
          const ban = await guild.bans.fetch({ user: a.discordUserId, force: true }).catch((err) => err);
          if (ban instanceof Error) {
            if (Number(ban.code) === 10026) await api.appealAction(a.id, 'ban-check', { banned: false });
            else await api.appealAction(a.id, 'ban-check', { error: truncate(ban.message || 'Discord refused', 200) });
          } else {
            // Who banned them, from the bot's own /ban records, so that moderator never decides the
            // appeal (the website checks it). Only the latest record counts, and only when it is a
            // ban: after an unban the moderator is unknown (bans made outside /ban are unknown too).
            const records = (loadState().moderationActions || []).filter((x) => ['ban', 'unban'].includes(x.type) && x.guildId === guild.id && String(x.targetUserId) === String(a.discordUserId));
            const last = records[records.length - 1];
            await api.appealAction(a.id, 'ban-check', { banned: true, reason: ban?.reason || '', bannedByDiscordId: last?.type === 'ban' ? (last.moderatorId || '') : '' });
          }
        }
        if (item.needsUnban) {
          const reason = 'Ban appeal ' + a.id + ' approved by ' + (a.decision?.byName || 'staff');
          const done = await guild.members.unban(a.discordUserId, truncate(reason, 400)).then(() => null).catch((err) => err);
          if (!done) {
            // Recorded like /unban, so a later ban check never names the old moderator.
            const state = loadState();
            addModerationAction(state, { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), guildId: guild.id, targetUserId: a.discordUserId, moderatorId: a.decision?.byDiscordId || null, type: 'unban', reason: truncate(reason, 1000), createdAt: nowIso() });
            try { saveState(state); } catch (err) { console.error('[appeals] could not record the unban', err?.message || err); }
            await api.appealAction(a.id, 'unban-result', { ok: true });
          }
          else if (Number(done.code) === 10026) await api.appealAction(a.id, 'unban-result', { notBanned: true });
          else await api.appealAction(a.id, 'unban-result', { error: truncate(done.message || 'Discord refused', 200) });
        }
        const report = {};
        if (item.needsCard) {
          const room = await appealReviewRoom(guild, config);
          const payload = { embeds: [appealCardEmbed(a)], components: [appealCardRow(a)], allowedMentions: { parse: [] } };
          if (a.discord?.messageId) {
            const ch = await guild.channels.fetch(a.discord.channelId).catch(() => null);
            const msg = ch?.isTextBased?.() ? await ch.messages.fetch(a.discord.messageId).catch(() => null) : null;
            if (msg) { if (await msg.edit(payload).catch(() => null)) report.version = a.discord.version; }
            else report.version = a.discord.version; // the card was deleted by hand: nothing to edit
          } else if (room) {
            // A card posted before a restart whose link never reached the website is linked again.
            const earlier = sentLog.get('appeals', a.id);
            let card = earlier ? await room.messages.fetch(earlier.messageId).catch(() => null) : null;
            if (!card) card = await room.send(payload).catch((err) => { console.error('[appeals] could not post', a.id, err?.message || err); return null; });
            if (card) {
              try { sentLog.remember('appeals', a.id, { channelId: room.id, messageId: card.id }); } catch {}
              const linked = await api.appealAction(a.id, 'link', { channelId: room.id, messageId: card.id }).then(() => true).catch(async (err) => {
                if (Number(err?.status) === 409) await card.delete().catch(() => {});
                return false;
              });
              if (linked) { try { sentLog.forget('appeals', a.id); } catch {} report.version = a.discord?.version || 0; }
            }
          }
        }
        if (item.newLog?.length) {
          for (const line of item.newLog) {
            await sendGuildLog(guild, config, embed(
              APPEAL_LOG_TITLES[line.action] || 'Ban appeal update',
              '**' + a.id + '** · <@' + a.discordUserId + '> (' + a.discordUserId + ') · ' + (a.kindLabel || a.kind) + (line.by ? '\nBy: ' + truncate(line.by, 200) : '') + (line.note ? '\n' + truncate(line.note, 900) : ''),
              line.action === 'approved' || line.action === 'unbanned' ? COLORS.green : line.action === 'rejected' || line.action === 'unban_failed' ? COLORS.red : COLORS.navy
            ));
          }
          report.loggedThrough = item.logCount;
        }
        if (item.needsDm) {
          const user = await client.users.fetch(a.discordUserId).catch(() => null);
          const text = a.status === 'approved'
            ? 'Your ban appeal **' + a.id + '** was **approved**.' + (a.kind === 'discord' ? ' You can join the TokenBlox Discord server again.' : ' You can sign in to TokenBlox again.')
            : a.status === 'rejected' ? 'Your ban appeal **' + a.id + '** was **rejected**.' : 'Your ban appeal **' + a.id + '** was closed.';
          await user?.send({ embeds: [embed('TokenBlox ban appeal', text + (a.decision?.reason ? '\n\n**Reason:** ' + truncate(a.decision.reason, 900) : '') + '\n\nDetails: ' + WEBSITE_URL + '/appeal', APPEAL_COLORS[a.status] || COLORS.navy)] }).catch(() => {});
          report.notified = true; // a closed DM is fine: the appeal page shows the result too
        }
        if (Object.keys(report).length) await api.appealAction(a.id, 'delivered', report).catch(() => {});
      } catch (err) {
        console.error('[appeals]', a.id, err?.message || err);
      }
    }
  } catch (err) {
    if (err.code !== 'API_NOT_CONFIGURED') console.error('[appeals]', err.message || err);
  } finally {
    appealSyncBusy = false;
  }
}

const builders = [
  new SlashCommandBuilder()
    .setName('help')
    .setDescription('Show TokenBlox bot commands'),

  new SlashCommandBuilder()
    .setName('status')
    .setDescription('Check the TokenBlox bot status'),

  new SlashCommandBuilder()
    .setName('website')
    .setDescription('Open TokenBlox'),

  new SlashCommandBuilder()
    .setName('profile')
    .setDescription('Inspect a TokenBlox player')
    .addStringOption(o =>
      o.setName('username').setDescription('Leave blank to inspect yourself').setRequired(false)
    ),

  new SlashCommandBuilder()
    .setName('balance')
    .setDescription('View your TokenBlox balance'),

  new SlashCommandBuilder()
    .setName('leaderboard')
    .setDescription('View a TokenBlox leaderboard')
    .addStringOption(o =>
      o.setName('category')
        .setDescription('Leaderboard category')
        .setRequired(false)
        .addChoices(
          { name: 'Most earned', value: 'earned' },
          { name: 'Most profit', value: 'profit' },
          { name: 'Most wins', value: 'wins' }
        )
    ),

  new SlashCommandBuilder()
    .setName('matches')
    .setDescription('Browse open TokenBlox matches')
    .addStringOption(o =>
      o.setName('mode')
        .setDescription('Match mode')
        .setRequired(false)
        .addChoices(
          { name: '1v1', value: '1v1' },
          { name: '2v2', value: '2v2' }
        )
    )
    .addStringOption(o =>
      o.setName('region')
        .setDescription('Region')
        .setRequired(false)
        .addChoices(
          { name: 'EU', value: 'EU' },
          { name: 'NA', value: 'NA' },
          { name: 'ME', value: 'ME' }
        )
    ),

  new SlashCommandBuilder()
    .setName('match')
    .setDescription('Inspect a match')
    .addStringOption(o =>
      o.setName('id').setDescription('TokenBlox match ID').setRequired(true)
    ),

  new SlashCommandBuilder()
    .setName('tournaments')
    .setDescription('View current TokenBlox tournaments'),

  new SlashCommandBuilder()
    .setName('rules')
    .setDescription('Show TokenBlox community rules'),

  new SlashCommandBuilder()
    .setName('botinfo')
    .setDescription('Show TokenBlox Bot information'),

  new SlashCommandBuilder()
    .setName('permissions')
    .setDescription('Check which TokenBlox Bot permissions are missing'),

  new SlashCommandBuilder()
    .setName('userinfo')
    .setDescription('Inspect a Discord member')
    .addUserOption(o => o.setName('user').setDescription('Member to inspect').setRequired(false)),

  new SlashCommandBuilder()
    .setName('ticketpanel')
    .setDescription('Post the TokenBlox support category panel')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .addChannelOption(o =>
      o.setName('channel').setDescription('Channel for the support panel').addChannelTypes(ChannelType.GuildText).setRequired(false)
    ),

  new SlashCommandBuilder()
    .setName('support')
    .setDescription('Open a TokenBlox support request'),

  new SlashCommandBuilder()
    .setName('report')
    .setDescription('Report a Discord user to TokenBlox staff')
    .addUserOption(o => o.setName('user').setDescription('User to report').setRequired(true))
    .addStringOption(o => o.setName('reason').setDescription('Short reason').setRequired(true).setMaxLength(500)),

  new SlashCommandBuilder()
    .setName('case')
    .setDescription('Look up a support or report case')
    .addStringOption(o => o.setName('id').setDescription('Case ID, for example PF-00001').setRequired(true)),

  new SlashCommandBuilder()
    .setName('cases')
    .setDescription('List support and report cases')
    .addStringOption(o => o.setName('status').setDescription('Case status').setRequired(false).addChoices(
      { name: 'Open', value: 'open' },
      { name: 'Closed', value: 'closed' },
      { name: 'All', value: 'all' }
    ))
    .addUserOption(o => o.setName('user').setDescription('Filter by submitter').setRequired(false)),

  new SlashCommandBuilder()
    .setName('case_note')
    .setDescription('Add a private staff note to a case')
    .addStringOption(o => o.setName('id').setDescription('Case ID').setRequired(true))
    .addStringOption(o => o.setName('note').setDescription('Private staff note').setRequired(true).setMaxLength(1000)),

  new SlashCommandBuilder()
    .setName('case_reply')
    .setDescription('Send a case update to the submitter')
    .addStringOption(o => o.setName('id').setDescription('Case ID').setRequired(true))
    .addStringOption(o => o.setName('message').setDescription('Message to send').setRequired(true).setMaxLength(1500)),

  new SlashCommandBuilder()
    .setName('modhistory')
    .setDescription('View stored moderation history for a member')
    .addUserOption(o => o.setName('user').setDescription('Member').setRequired(true)),

  new SlashCommandBuilder()
    .setName('matchpost')
    .setDescription('Post a formatted TokenBlox match announcement')
    .addStringOption(o => o.setName('mode').setDescription('Match mode').setRequired(true).addChoices(
      { name: '1v1', value: '1v1' },
      { name: '2v2', value: '2v2' }
    ))
    .addStringOption(o => o.setName('region').setDescription('Region').setRequired(true).addChoices(
      { name: 'EU', value: 'EU' },
      { name: 'NA', value: 'NA' },
      { name: 'ME', value: 'ME' }
    ))
    .addStringOption(o => o.setName('entry').setDescription('Entry amount or Free').setRequired(true).setMaxLength(50))
    .addStringOption(o => o.setName('details').setDescription('Optional match details').setRequired(false).setMaxLength(1000))
    .addChannelOption(o => o.setName('channel').setDescription('Optional target channel').addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement).setRequired(false)),

  new SlashCommandBuilder()
    .setName('tournamentpost')
    .setDescription('Post a formatted TokenBlox tournament announcement')
    .addStringOption(o => o.setName('title').setDescription('Tournament title').setRequired(true).setMaxLength(120))
    .addStringOption(o => o.setName('mode').setDescription('Mode').setRequired(true).addChoices(
      { name: '1v1', value: '1v1' },
      { name: '2v2', value: '2v2' }
    ))
    .addStringOption(o => o.setName('region').setDescription('Region').setRequired(true).addChoices(
      { name: 'EU', value: 'EU' },
      { name: 'NA', value: 'NA' },
      { name: 'ME', value: 'ME' }
    ))
    .addStringOption(o => o.setName('prize').setDescription('Prize description').setRequired(true).setMaxLength(80))
    .addIntegerOption(o => o.setName('slots').setDescription('Maximum entrants or teams').setRequired(true).setMinValue(2).setMaxValue(512))
    .addStringOption(o => o.setName('start').setDescription('Start time text').setRequired(false).setMaxLength(100))
    .addChannelOption(o => o.setName('channel').setDescription('Optional target channel').addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement).setRequired(false)),

  new SlashCommandBuilder()
    .setName('setup')
    .setDescription('Configure TokenBlox Bot for this server')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .addSubcommand(s => s.setName('view').setDescription('View current bot configuration'))
    .addSubcommand(s => s.setName('set').setDescription('Set bot channels and support roles')
      .addChannelOption(o => o.setName('support_channel').setDescription('Channel used as the support hub').addChannelTypes(ChannelType.GuildText).setRequired(false))
      .addChannelOption(o => o.setName('logs_channel').setDescription('Channel for moderation logs').addChannelTypes(ChannelType.GuildText).setRequired(false))
      .addChannelOption(o => o.setName('announcements_channel').setDescription('Default announcement channel').addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement).setRequired(false))
      .addRoleOption(o => o.setName('staff_role').setDescription('Role allowed to handle normal support tickets').setRequired(false))
      .addRoleOption(o => o.setName('higher_ups_role').setDescription('Role notified for emergency ticket escalations').setRequired(false))
      .addChannelOption(o => o.setName('reopen_channel').setDescription('Staff-only room for ticket reopen requests').addChannelTypes(ChannelType.GuildText).setRequired(false))
      .addChannelOption(o => o.setName('appeal_review_channel').setDescription('Staff-only room for ban appeal reviews').addChannelTypes(ChannelType.GuildText).setRequired(false))),

  new SlashCommandBuilder()
    .setName('appealpanel')
    .setDescription('Post the TokenBlox ban appeal panel')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .addChannelOption(o => o.setName('channel').setDescription('Channel for the appeal panel').addChannelTypes(ChannelType.GuildText).setRequired(false)),

  new SlashCommandBuilder()
    .setName('warn')
    .setDescription('Warn a server member')
    .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers)
    .addUserOption(o => o.setName('user').setDescription('Member to warn').setRequired(true))
    .addStringOption(o => o.setName('reason').setDescription('Reason').setRequired(true).setMaxLength(1000)),

  new SlashCommandBuilder()
    .setName('warnings')
    .setDescription('View warnings for a member')
    .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers)
    .addUserOption(o => o.setName('user').setDescription('Member').setRequired(true)),

  new SlashCommandBuilder()
    .setName('clearwarnings')
    .setDescription('Clear all warnings for a member')
    .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers)
    .addUserOption(o => o.setName('user').setDescription('Member').setRequired(true)),

  new SlashCommandBuilder()
    .setName('timeout')
    .setDescription('Timeout a member')
    .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers)
    .addUserOption(o => o.setName('user').setDescription('Member').setRequired(true))
    .addIntegerOption(o => o.setName('minutes').setDescription('1 to 40320 minutes').setMinValue(1).setMaxValue(40320).setRequired(true))
    .addStringOption(o => o.setName('reason').setDescription('Reason').setRequired(false).setMaxLength(1000)),

  new SlashCommandBuilder()
    .setName('untimeout')
    .setDescription('Remove a member timeout')
    .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers)
    .addUserOption(o => o.setName('user').setDescription('Member').setRequired(true)),

  new SlashCommandBuilder()
    .setName('kick')
    .setDescription('Kick a member')
    .setDefaultMemberPermissions(PermissionFlagsBits.KickMembers)
    .addUserOption(o => o.setName('user').setDescription('Member').setRequired(true))
    .addStringOption(o => o.setName('reason').setDescription('Reason').setRequired(false).setMaxLength(1000)),

  new SlashCommandBuilder()
    .setName('ban')
    .setDescription('Ban a member')
    .setDefaultMemberPermissions(PermissionFlagsBits.BanMembers)
    .addUserOption(o => o.setName('user').setDescription('Member').setRequired(true))
    .addStringOption(o => o.setName('reason').setDescription('Reason').setRequired(false).setMaxLength(1000)),

  new SlashCommandBuilder()
    .setName('unban')
    .setDescription('Unban a user by Discord user ID')
    .setDefaultMemberPermissions(PermissionFlagsBits.BanMembers)
    .addStringOption(o => o.setName('user_id').setDescription('Discord user ID').setRequired(true))
    .addStringOption(o => o.setName('reason').setDescription('Reason').setRequired(false).setMaxLength(1000)),

  new SlashCommandBuilder()
    .setName('purge')
    .setDescription('Delete recent messages')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages)
    .addIntegerOption(o => o.setName('amount').setDescription('1 to 100 messages').setMinValue(1).setMaxValue(100).setRequired(true)),

  new SlashCommandBuilder()
    .setName('maintenance')
    .setDescription('Enable or disable TokenBlox Bot maintenance mode')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .addBooleanOption(o => o.setName('enabled').setDescription('Maintenance mode state').setRequired(true))
    .addStringOption(o => o.setName('reason').setDescription('Reason shown to users').setRequired(false).setMaxLength(500)),


  new SlashCommandBuilder()
    .setName('announce')
    .setDescription('Post a TokenBlox announcement')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .addStringOption(o =>
      o.setName('title').setDescription('Announcement title').setRequired(true).setMaxLength(256)
    )
    .addStringOption(o =>
      o.setName('message').setDescription('Announcement message').setRequired(true).setMaxLength(3500)
    )
    .addChannelOption(o =>
      o.setName('channel').setDescription('Optional target channel').addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement).setRequired(false)
    )
];

const commands = builders.map(x => x.toJSON());

async function platformReply(interaction, fn) {
  try {
    return await fn();
  } catch (err) {
    if (err.code === 'API_NOT_CONFIGURED') {
      await interaction.editReply({
        embeds: [embed(
          'Website connection comes next',
          'The Discord bot is running, but account, match and leaderboard commands still need the TokenBlox website API. We will connect that when website development resumes.',
          COLORS.navy
        )]
      });
      return null;
    }

    await interaction.editReply({ embeds: [errorEmbed(err.message || 'Unknown error')] });
    return null;
  }
}

function profileEmbed(p) {
  const wins = Number(p.wins || 0);
  const losses = Number(p.losses || 0);
  const total = wins + losses;
  const winRate = total ? Math.round((wins / total) * 100) : 0;

  return embed(`@${p.username || 'Unknown'}`, p.tagline || 'TokenBlox competitor')
    .addFields(
      { name: 'Record', value: `${wins}W · ${losses}L`, inline: true },
      { name: 'Win rate', value: `${winRate}%`, inline: true },
      { name: 'Streak', value: String(p.streak || 0), inline: true },
      { name: 'Earned', value: money(p.earnedCents), inline: true },
      { name: 'Profit', value: money(p.profitCents), inline: true },
      { name: 'Rank', value: p.rank ? `#${p.rank}` : 'Unranked', inline: true }
    );
}

function matchEmbed(m) {
  const creator = m.creator?.username ? `@${m.creator.username}` : 'Unknown';
  const joiner = m.joiner?.username ? `@${m.joiner.username}` : 'Open seat';

  return embed(`${m.mode || 'Match'} • ${m.region || 'Region'}`, `${creator} **vs** ${joiner}`)
    .addFields(
      { name: 'Status', value: String(m.status || 'unknown').toUpperCase(), inline: true },
      { name: 'Entry', value: money(m.entryCents), inline: true },
      { name: 'Winner receives', value: money(m.prizeCents || m.projectedPrizeCents), inline: true }
    );
}

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    ...(ENABLE_MESSAGE_CONTENT ? [GatewayIntentBits.MessageContent] : [])
  ]
});

client.once('clientReady', () => {
  console.log(`TokenBlox bot logged in as ${client.user.tag}`);
  if (!ENABLE_MESSAGE_CONTENT) console.log('[support sync] Discord -> website live chat is paused until DISCORD_MESSAGE_CONTENT_INTENT=true and the portal intent is enabled.');
  const state = loadState();
  const maintenance = Boolean(state.maintenance?.enabled);
  client.user.setPresence({
    activities: [{ name: maintenance ? 'Maintenance' : 'TokenBlox matches', type: maintenance ? ActivityType.Watching : ActivityType.Competing }],
    status: maintenance ? 'idle' : 'online'
  });
  lockQueueRooms().catch((err) => console.error('[support queue]', err?.message || err));
  syncSupportOutbox().catch(() => {});
  setInterval(() => syncSupportOutbox().catch(() => {}), 3000);
  setInterval(() => syncAppeals().catch(() => {}), 5000);
  setInterval(() => syncNotificationDms().catch(() => {}), 5000);
  syncDiscordNames().catch(() => {});
  setInterval(() => syncDiscordNames().catch(() => {}), 10 * 60000);
});

client.on('messageCreate', async message => {
  if (!api.enabled || message.author.bot || !message.guild || !message.channel?.isTextBased()) return;

  // Only ticket conversations sync; ordinary channels (#general and the rest) never do (src/tickets.js).
  if (!tickets.isTicketConversation({ isText: message.channel.type === ChannelType.GuildText, isThread: Boolean(message.channel.isThread?.()), name: message.channel.name })) return;

  const content = String(message.content || '').trim();
  const attachments = [...message.attachments.values()].slice(0, 5).map(a => ({
    id: a.id,
    name: a.name || 'Discord attachment',
    mime: a.contentType || '',
    size: Number(a.size || 0),
    url: a.url
  }));
  if (!content && !attachments.length) return;

  try {
    const lookup = await api.supportByChannel(message.channel.id);
    const request = lookup.request;
    if (!request || !['open', 'escalated'].includes(String(request.status || '').toLowerCase())) return;

    const authorRole = request.discordUserId && request.discordUserId === message.author.id ? 'user' : 'staff';
    await api.supportMessage(request.id, {
      discordMessageId: message.id,
      authorDiscordId: message.author.id,
      authorName: message.member?.displayName || message.author.globalName || message.author.username,
      authorRole,
      content,
      attachments
    });
  } catch (err) {
    if (err.status !== 404 && err.code !== 'API_NOT_CONFIGURED') {
      console.error('[support discord->website]', err.message || err);
    }
  }
});

client.on('interactionCreate', async interaction => {
  try {
    if (tbxButtons.isTbx(interaction)) return await tbxButtons.handle(interaction);
    if (interaction.isButton() && interaction.customId.startsWith('ticketopen:')) {
      const [, action, token] = interaction.customId.split(':');
      const pending = pendingTicketOpens.get(token);

      if (!pending || pending.userId !== interaction.user.id || pending.guildId !== interaction.guildId || pending.expiresAt <= Date.now()) {
        if (pending) pendingTicketOpens.delete(token);
        return safeReply(interaction, {
          content: 'This ticket confirmation expired. Please open the support form again.',
          embeds: [],
          components: [],
          ephemeral: true
        });
      }

      if (action === 'no') {
        pendingTicketOpens.delete(token);
        return interaction.update({
          embeds: [embed('Ticket cancelled', 'No ticket was opened. You can review your information and try again whenever you are ready.', COLORS.navy)],
          components: []
        });
      }

      if (action === 'yes') {
        pendingTicketOpens.delete(token);
        await interaction.deferUpdate();
        return createConfirmedTicket(interaction, pending);
      }
    }

    // Queue cards: Claim (opens a private room with the player and you), On Hold (keeps the
    // ticket open past the 30-minute timer), Close Without Claiming (reason required).
    if (interaction.isButton() && interaction.customId.startsWith('ticketq:')) {
      if (!interaction.inGuild()) return safeReply(interaction, { content: 'This ticket action only works inside the server.', ephemeral: true });
      const [, action, ticketId] = interaction.customId.split(':');
      const config = guildConfig(loadState(), interaction.guildId);
      if (!hasStaffAccess(interaction, config)) return safeReply(interaction, { content: 'Only support staff can handle queued tickets.', ephemeral: true });
      const wait = cooldownHit('ticketq:' + interaction.user.id, 2000);
      if (wait > 0) return safeReply(interaction, { content: 'One moment, please try again in ' + Math.ceil(wait / 1000) + 's.', ephemeral: true });
      let request;
      try { request = (await api.supportById(ticketId)).request; } catch { return safeReply(interaction, { content: 'I could not load this ticket. Please try again.', ephemeral: true }); }
      if (String(request.status || '') !== 'open' || request.claimedByDiscordId) {
        await interaction.message?.delete().catch(() => {});
        return safeReply(interaction, { content: 'This ticket was already claimed or closed.', ephemeral: true });
      }
      if (action === 'claim') {
        await interaction.deferReply({ ephemeral: true });
        try {
          const claimed = await claimFromQueue(interaction, ticketId);
          await sendGuildLog(interaction.guild, config, embed('Support ticket claimed', '**' + ticketId + '** was claimed by <@' + interaction.user.id + '>.', COLORS.navy));
          return interaction.editReply({ content: 'You claimed **' + ticketId + '**.' + (claimed.discordChannelId ? ' Private room: <#' + claimed.discordChannelId + '>' : ' The private room is being created.') });
        } catch (err) {
          return interaction.editReply({ content: err.message || 'I could not claim this ticket.' });
        }
      }
      if (action === 'hold') {
        await interaction.deferReply({ ephemeral: true });
        try {
          const updated = (await api.supportHold(ticketId, interaction.user.id, !request.onHoldAt)).request;
          await interaction.message?.edit({ embeds: [queueCardEmbed(updated)], components: [queueCardRow(updated)] }).catch(() => {});
          await api.supportQueueDone(ticketId, updated.discordQueueVersion || 0, false).catch(() => {});
          return interaction.editReply({ content: updated.onHoldAt ? 'Ticket put on hold. It stays open until someone claims it.' : 'Hold removed. The 30-minute timer starts again.' });
        } catch (err) {
          return interaction.editReply({ content: err.message || 'I could not change the hold.' });
        }
      }
      if (action === 'close') {
        const modal = new ModalBuilder().setCustomId('ticketq:closeform:' + ticketId).setTitle('Close without claiming');
        const reason = new TextInputBuilder().setCustomId('close_reason').setLabel('Why are you closing it? The player sees this.').setStyle(TextInputStyle.Paragraph).setRequired(true).setMinLength(8).setMaxLength(1500);
        modal.addComponents(new ActionRowBuilder().addComponents(reason));
        return interaction.showModal(modal);
      }
      return safeReply(interaction, { content: 'Unknown ticket action.', ephemeral: true });
    }

    if (interaction.isModalSubmit() && interaction.customId.startsWith('ticketq:closeform:')) {
      if (!interaction.inGuild()) return safeReply(interaction, { content: 'This action only works inside the server.', ephemeral: true });
      const ticketId = interaction.customId.split(':')[2];
      const config = guildConfig(loadState(), interaction.guildId);
      if (!hasStaffAccess(interaction, config)) return safeReply(interaction, { content: 'Support staff access required.', ephemeral: true });
      const reason = getModalValue(interaction, 'close_reason').trim();
      if (reason.length < 8) return safeReply(interaction, { content: 'Write a clear reason (at least 8 characters).', ephemeral: true });
      await interaction.deferReply({ ephemeral: true });
      try {
        const closed = (await api.supportCloseUnclaimed(ticketId, interaction.user.id, reason)).request;
        await interaction.message?.delete().catch(() => {});
        await api.supportQueueDone(ticketId, closed.discordQueueVersion || 0, true).catch(() => {});
        await sendGuildLog(interaction.guild, config, embed('Support ticket closed without claim', '**' + ticketId + '** was closed by <@' + interaction.user.id + '>.\n**Reason:** ' + truncate(reason, 900), COLORS.yellow));
        return interaction.editReply({ content: 'Closed **' + ticketId + '**. The player was told why.' });
      } catch (err) {
        return interaction.editReply({ content: err.message || 'I could not close this ticket.' });
      }
    }

    if (interaction.isButton() && interaction.customId.startsWith('syncticket:')) {
      if (!interaction.inGuild()) return safeReply(interaction, { content: 'This ticket action only works inside the server.', ephemeral: true });

      const parts = interaction.customId.split(':');
      const action = parts[1];
      const requestId = parts[2];
      const state = loadState();
      const config = guildConfig(state, interaction.guildId);

      let lookup;
      try {
        lookup = await api.supportByChannel(interaction.channelId);
      } catch (err) {
        return safeReply(interaction, { content: 'I could not load this synced ticket. Please try again.', ephemeral: true });
      }

      let request = lookup.request;
      if (!request || request.id !== requestId) return safeReply(interaction, { content: 'This ticket action is no longer valid.', ephemeral: true });

      const isTicketOwner = request.discordUserId === interaction.user.id;
      const isStaff = hasStaffAccess(interaction, config);
      const isHigherUp = hasHigherUpsAccess(interaction, config);
      const status = String(request.status || 'open').toLowerCase();

      if (action === 'claim') {
        if (!isStaff) return safeReply(interaction, { content: 'Only support staff can claim tickets.', ephemeral: true });
        if (status !== 'open' && status !== 'escalated') return safeReply(interaction, { content: 'Resolved tickets cannot be claimed.', ephemeral: true });
        const takeover = Boolean(request.claimedByDiscordId && request.claimedByDiscordId !== interaction.user.id);
        if (takeover && !isHigherUp) {
          return safeReply(interaction, { content: 'This ticket is already claimed by <@' + request.claimedByDiscordId + '>. Only higher-ups can take it over.', ephemeral: true });
        }
        if (request.claimedByDiscordId === interaction.user.id) {
          return safeReply(interaction, { content: 'You already own this ticket claim.', ephemeral: true });
        }

        await interaction.deferReply({ ephemeral: true });
        try {
          await api.supportClaim(request.id, interaction.user.id, takeover);
          request = (await api.supportByChannel(interaction.channelId)).request;
          await syncTicketRoomMembers(interaction.channel, interaction.guild, config, request);
          await refreshSyncedSupportMessage(interaction.channel, request);
          await api.supportStateDelivered(request.id, request.discordStateVersion || 0).catch(() => {});
          await sendGuildLog(interaction.guild, config, embed(
            'Support ticket claimed',
            '**' + request.id + '** was claimed by <@' + interaction.user.id + '>.',
            COLORS.navy
          ));
          return interaction.editReply({ content: takeover ? 'You took over **' + request.id + '**.' : 'You claimed **' + request.id + '**.' });
        } catch (err) {
          return interaction.editReply({ content: err.message || 'I could not claim this ticket.' });
        }
      }

      if (action === 'resolve') {
        if (!isTicketOwner && !isStaff) return safeReply(interaction, { content: 'Only the ticket owner or support staff can resolve this ticket.', ephemeral: true });
        if (status !== 'open' && status !== 'escalated') return safeReply(interaction, { content: 'This ticket is already resolved.', ephemeral: true });

        if (isStaff) {
          const modal = new ModalBuilder()
            .setCustomId('syncticket:resolveform:' + request.id)
            .setTitle('Resolve Support Ticket');
          const category = new TextInputBuilder()
            .setCustomId('resolution_category')
            .setLabel('Resolution category')
            .setStyle(TextInputStyle.Short)
            .setPlaceholder('Solved / Refunded / Rule Explained / Other')
            .setRequired(true)
            .setMinLength(3)
            .setMaxLength(60);
          const reason = new TextInputBuilder()
            .setCustomId('resolution_reason')
            .setLabel('Why is this ticket resolved?')
            .setStyle(TextInputStyle.Paragraph)
            .setPlaceholder('Explain what solved the issue and what action was taken.')
            .setRequired(true)
            .setMinLength(8)
            .setMaxLength(1500);
          modal.addComponents(
            new ActionRowBuilder().addComponents(category),
            new ActionRowBuilder().addComponents(reason)
          );
          return interaction.showModal(modal);
        }

        const row = new ActionRowBuilder().addComponents(
          new ButtonBuilder().setCustomId('syncticket:resolveyes:' + request.id).setLabel('Yes, My Issue Is Resolved').setStyle(ButtonStyle.Success),
          new ButtonBuilder().setCustomId('syncticket:cancel:' + request.id).setLabel('Cancel').setStyle(ButtonStyle.Secondary)
        );

        return interaction.reply({
          embeds: [embed(
            'Confirm your issue is resolved?',
            'Only resolve this ticket if your issue is genuinely solved. Once resolved, the ticket is locked. You have a 30-second Emergency Escalation window for a serious unresolved problem.',
            COLORS.yellow
          )],
          components: [row],
          ephemeral: true
        });
      }

      if (action === 'resolveyes') {
        if (!isTicketOwner && !isStaff) return safeReply(interaction, { content: 'Only the ticket owner or support staff can resolve this ticket.', ephemeral: true });
        if (status !== 'open' && status !== 'escalated') return safeReply(interaction, { content: 'This ticket is already resolved.', ephemeral: true });

        await interaction.deferUpdate();
        try {
          await api.supportStatus(request.id, 'resolved', {
            actorDiscordId: interaction.user.id,
            actorRole: 'user'
          });
          request = (await api.supportByChannel(interaction.channelId)).request;

          await setTicketOwnerSendPermission(interaction.channel, request.discordUserId, false);
          const baseName = String(interaction.channel.name || 'ticket').replace(/^(ticket|resolved|closed|emergency)-/, '');
          await interaction.channel.setName(('resolved-' + baseName).slice(0, 100), 'TokenBlox ticket resolved').catch(() => {});
          await refreshSyncedSupportMessage(interaction.channel, request);
          await api.supportStateDelivered(request.id, request.discordStateVersion || 0).catch(() => {});
          scheduleEmergencyExpiry(interaction.channel, request);

          await interaction.channel.send({
            embeds: [embed(
              'Ticket resolved',
              'This ticket has been marked as resolved by <@' + interaction.user.id + '>.\n\nThe ticket owner has **30 seconds** to use **Emergency Escalation** if there is a serious unresolved problem. Do not use emergency escalation for ordinary follow-up or because someone tells you to.',
              COLORS.green
            )]
          }).catch(() => {});

          await sendGuildLog(interaction.guild, config, embed(
            'Support ticket resolved',
            '**' + request.id + '** was resolved by <@' + interaction.user.id + '>.',
            COLORS.green
          ));

          return interaction.editReply({
            embeds: [embed('Ticket resolved', 'The ticket is now resolved and locked. The 30-second emergency window has started.', COLORS.green)],
            components: []
          });
        } catch (err) {
          return interaction.editReply({ content: err.message || 'I could not resolve this ticket.', embeds: [], components: [] });
        }
      }

      if (action === 'reopen') {
        if (!isTicketOwner) return safeReply(interaction, { content: 'Only the ticket owner can request reopening.', ephemeral: true });
        if (!['resolved', 'closed'].includes(status)) return safeReply(interaction, { content: 'Only resolved tickets can request reopening.', ephemeral: true });
        if (request.reopenRequest?.status === 'pending') return safeReply(interaction, { content: 'A reopen request is already pending staff review.', ephemeral: true });

        const row = new ActionRowBuilder().addComponents(
          new ButtonBuilder().setCustomId('syncticket:reopencontinue:' + request.id).setLabel('Continue').setStyle(ButtonStyle.Primary),
          new ButtonBuilder().setCustomId('syncticket:cancel:' + request.id).setLabel('Cancel').setStyle(ButtonStyle.Secondary)
        );

        return interaction.reply({
          embeds: [embed(
            'Request to reopen this ticket?',
            'Reopening is **not automatic**. Staff will review your explanation first.\n\nOnly continue if the issue is still unresolved, came back after the ticket was resolved, or you have important new information that changes the situation.',
            COLORS.yellow
          )],
          components: [row],
          ephemeral: true
        });
      }

      if (action === 'reopencontinue') {
        if (!isTicketOwner) return safeReply(interaction, { content: 'Only the ticket owner can request reopening.', ephemeral: true });
        if (!['resolved', 'closed'].includes(status)) return safeReply(interaction, { content: 'Only resolved tickets can request reopening.', ephemeral: true });
        if (request.reopenRequest?.status === 'pending') return safeReply(interaction, { content: 'A reopen request is already pending staff review.', ephemeral: true });

        const modal = new ModalBuilder()
          .setCustomId('syncticket:reopensubmit:' + request.id)
          .setTitle('Request Ticket Reopen');

        const reason = new TextInputBuilder()
          .setCustomId('reopen_reason')
          .setLabel('Why should this ticket be reopened?')
          .setStyle(TextInputStyle.Paragraph)
          .setPlaceholder('Explain why the previous resolution no longer solves the issue.')
          .setRequired(true)
          .setMinLength(10)
          .setMaxLength(1500);

        const changed = new TextInputBuilder()
          .setCustomId('reopen_changed')
          .setLabel('What changed since it was resolved?')
          .setStyle(TextInputStyle.Paragraph)
          .setPlaceholder('Describe new information, a recurring problem, or what staff should review.')
          .setRequired(true)
          .setMinLength(5)
          .setMaxLength(1500);

        const evidence = new TextInputBuilder()
          .setCustomId('reopen_evidence')
          .setLabel('New Streamable evidence (optional)')
          .setStyle(TextInputStyle.Short)
          .setPlaceholder('https://streamable.com/your-video')
          .setRequired(false)
          .setMaxLength(500);

        modal.addComponents(
          new ActionRowBuilder().addComponents(reason),
          new ActionRowBuilder().addComponents(changed),
          new ActionRowBuilder().addComponents(evidence)
        );
        return interaction.showModal(modal);
      }

      if (action === 'emergency') {
        if (!isTicketOwner) return safeReply(interaction, { content: 'Emergency escalation is reserved for the ticket owner.', ephemeral: true });
        if (status !== 'resolved' && status !== 'closed') return safeReply(interaction, { content: 'Emergency escalation is only available immediately after a ticket is resolved.', ephemeral: true });

        const resolvedAt = new Date(request.resolvedAt || 0).getTime();
        const remaining = resolvedAt + 30000 - Date.now();
        if (!Number.isFinite(resolvedAt) || resolvedAt <= 0 || remaining <= 0) {
          await refreshSyncedSupportMessage(interaction.channel, request);
          return safeReply(interaction, { content: 'The 30-second emergency escalation window has expired.', ephemeral: true });
        }

        const row = new ActionRowBuilder().addComponents(
          new ButtonBuilder().setCustomId('syncticket:emergencyyes:' + request.id).setLabel('Escalate to Higher-Ups').setStyle(ButtonStyle.Danger),
          new ButtonBuilder().setCustomId('syncticket:cancel:' + request.id).setLabel('Cancel').setStyle(ButtonStyle.Secondary)
        );

        return interaction.reply({
          embeds: [embed(
            'Emergency escalation — read carefully',
            'Use this **only** when the ticket was resolved but a serious problem is still unresolved and needs higher-level review.\n\nMisusing emergency escalation, spamming it, or using it for something that is not genuinely urgent may result in a **warning or loss of support access**. Higher-ups will review the escalation.\n\nYou have ' + Math.max(1, Math.ceil(remaining / 1000)) + ' seconds left.',
            COLORS.red
          )],
          components: [row],
          ephemeral: true
        });
      }

      if (action === 'emergencyyes') {
        if (!isTicketOwner) return safeReply(interaction, { content: 'Emergency escalation is reserved for the ticket owner.', ephemeral: true });
        if (status !== 'resolved' && status !== 'closed') return safeReply(interaction, { content: 'This ticket cannot be emergency escalated in its current state.', ephemeral: true });

        const resolvedAt = new Date(request.resolvedAt || 0).getTime();
        if (!Number.isFinite(resolvedAt) || resolvedAt <= 0 || Date.now() > resolvedAt + 30000) {
          await refreshSyncedSupportMessage(interaction.channel, request);
          return safeReply(interaction, { content: 'The 30-second emergency escalation window has expired.', ephemeral: true });
        }

        await interaction.deferUpdate();
        try {
          await api.supportStatus(request.id, 'escalated', {
            actorDiscordId: interaction.user.id,
            actorRole: 'user'
          });
          request = (await api.supportByChannel(interaction.channelId)).request;

          await setTicketOwnerSendPermission(interaction.channel, request.discordUserId, true);
          const higherUpsMention = await grantHigherUpsAccess(interaction.channel, interaction.guild, config);
          const baseName = String(interaction.channel.name || 'ticket').replace(/^(ticket|resolved|closed|emergency)-/, '');
          await interaction.channel.setName(('emergency-' + baseName).slice(0, 100), 'TokenBlox emergency escalation').catch(() => {});
          await refreshSyncedSupportMessage(interaction.channel, request);
          await api.supportStateDelivered(request.id, request.discordStateVersion || 0).catch(() => {});

          await interaction.channel.send({
            content: higherUpsMention,
            embeds: [embed(
              'Emergency ticket escalation',
              'The ticket owner <@' + interaction.user.id + '> has requested higher-level review.\n\n**Ticket:** ' + request.id + '\nHigher-ups should review the conversation and decide the next action. Misuse can be handled with the normal warning system.',
              COLORS.red
            )],
            allowedMentions: config.higherUpsRoleId
              ? { roles: [config.higherUpsRoleId], users: [] }
              : { roles: [], users: [interaction.guild.ownerId] }
          }).catch(() => {});

          await sendGuildLog(interaction.guild, config, embed(
            'Emergency support escalation',
            '**' + request.id + '** was escalated by <@' + interaction.user.id + '> for higher-level review.',
            COLORS.red
          ));

          return interaction.editReply({
            embeds: [embed('Escalated to higher-ups', 'Your emergency escalation was sent for higher-level review. Please use this process only when genuinely necessary.', COLORS.red)],
            components: []
          });
        } catch (err) {
          return interaction.editReply({ content: err.message || 'I could not escalate this ticket.', embeds: [], components: [] });
        }
      }

      if (action === 'misusewarn') {
        if (!hasHigherUpsAccess(interaction, config)) {
          return safeReply(interaction, { content: 'Only the configured higher-ups role or server owner can issue an emergency misuse warning.', ephemeral: true });
        }
        if (status !== 'escalated') {
          return safeReply(interaction, { content: 'This action is only available on an emergency-escalated ticket.', ephemeral: true });
        }
        if (request.emergencyMisuseWarningAt) {
          return safeReply(interaction, { content: 'An emergency misuse warning has already been issued for this ticket.', ephemeral: true });
        }

        const row = new ActionRowBuilder().addComponents(
          new ButtonBuilder().setCustomId('syncticket:misusewarnyes:' + request.id).setLabel('Yes, Issue Warning').setStyle(ButtonStyle.Danger),
          new ButtonBuilder().setCustomId('syncticket:cancel:' + request.id).setLabel('Cancel').setStyle(ButtonStyle.Secondary)
        );

        return interaction.reply({
          embeds: [embed(
            'Issue an emergency misuse warning?',
            'Only issue this warning after reviewing the ticket and confirming that **Emergency Escalation was used without a genuine urgent reason**. This will add a formal warning to the ticket owner\'s moderation history.',
            COLORS.red
          )],
          components: [row],
          ephemeral: true
        });
      }

      if (action === 'misusewarnyes') {
        if (!hasHigherUpsAccess(interaction, config)) {
          return safeReply(interaction, { content: 'Only the configured higher-ups role or server owner can issue this warning.', ephemeral: true });
        }
        if (status !== 'escalated') {
          return safeReply(interaction, { content: 'This action is only available on an emergency-escalated ticket.', ephemeral: true });
        }
        if (request.emergencyMisuseWarningAt) {
          return safeReply(interaction, { content: 'An emergency misuse warning has already been issued for this ticket.', ephemeral: true });
        }

        await interaction.deferUpdate();
        try {
          await api.supportEmergencyWarning(request.id, interaction.user.id);
          const reason = 'Misuse of Emergency Escalation on support ticket ' + request.id;
          const list = addWarning(state, interaction.guildId, request.discordUserId, {
            id: Date.now().toString(36),
            reason,
            moderatorId: interaction.user.id,
            createdAt: nowIso()
          });
          addModerationAction(state, {
            id: Date.now().toString(36) + 'emg',
            guildId: interaction.guildId,
            targetUserId: request.discordUserId,
            moderatorId: interaction.user.id,
            type: 'warn',
            reason,
            createdAt: nowIso(),
            ticketId: request.id
          });
          saveState(state);

          request = (await api.supportByChannel(interaction.channelId)).request;
          await refreshSyncedSupportMessage(interaction.channel, request);
          await api.supportStateDelivered(request.id, request.discordStateVersion || 0).catch(() => {});

          const target = await client.users.fetch(request.discordUserId).catch(() => null);
          if (target) {
            await target.send({
              embeds: [embed(
                'TokenBlox warning',
                'You received a warning for misuse of **Emergency Escalation** on ticket **' + request.id + '**.\n\nEmergency escalation is reserved for serious unresolved issues that genuinely require higher-level review.\n\nWarning count: **' + list.length + '**',
                COLORS.yellow
              )]
            }).catch(() => {});
          }

          await interaction.channel.send({
            embeds: [embed(
              'Emergency misuse warning issued',
              '<@' + request.discordUserId + '> received a formal warning after higher-level review of this emergency escalation.',
              COLORS.yellow
            )]
          }).catch(() => {});

          await sendGuildLog(interaction.guild, config, embed(
            'Emergency misuse warning',
            '<@' + request.discordUserId + '> was warned by <@' + interaction.user.id + '> for misuse of Emergency Escalation on **' + request.id + '**.',
            COLORS.yellow
          ));

          return interaction.editReply({
            embeds: [embed('Warning issued', 'A formal warning was added to the ticket owner\'s moderation history.', COLORS.yellow)],
            components: []
          });
        } catch (err) {
          return interaction.editReply({ content: err.message || 'I could not issue the warning.', embeds: [], components: [] });
        }
      }

      if (action === 'cancel') {
        return interaction.update({
          embeds: [embed('Action cancelled', 'No changes were made to the ticket.', COLORS.navy)],
          components: []
        });
      }
    }

    // Ban appeals: the #ban-appeal panel (members whose TokenBlox account is blocked or suspended;
    // people banned from this server appeal on the website) and the staff review card.
    if (interaction.isButton() && interaction.customId === 'appeal:new') {
      const modal = new ModalBuilder().setCustomId('appeal:submit').setTitle('Appeal your TokenBlox account ban');
      modal.addComponents(
        new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('statement').setLabel('Why should the ban be lifted?').setStyle(TextInputStyle.Paragraph).setMinLength(30).setMaxLength(2000).setRequired(true)),
        new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('extra').setLabel('Anything else staff should know? (optional)').setStyle(TextInputStyle.Paragraph).setMaxLength(1000).setRequired(false))
      );
      return interaction.showModal(modal);
    }

    if (interaction.isModalSubmit() && interaction.customId === 'appeal:submit') {
      await interaction.deferReply({ ephemeral: true });
      try {
        const result = await api.appealCreate({
          discordUserId: interaction.user.id,
          discordUsername: interaction.user.username,
          kind: 'website',
          statement: getModalValue(interaction, 'statement'),
          extra: getModalValue(interaction, 'extra'),
          requestKey: 'discord:' + interaction.id
        });
        return interaction.editReply({ embeds: [embed('Appeal sent', 'Your appeal **' + result.appeal.id + '** is waiting for staff. You will get the decision and the reason by DM (keep DMs from this server open) and on ' + WEBSITE_URL + '/appeal.', COLORS.green)] });
      } catch (err) {
        return interaction.editReply({ embeds: [errorEmbed(err.message || 'I could not send your appeal.')] });
      }
    }

    if (interaction.isButton() && interaction.customId.startsWith('appealreview:')) {
      if (!interaction.inGuild()) return safeReply(interaction, { content: 'This action only works inside the server.', ephemeral: true });
      const [, action, appealId] = interaction.customId.split(':');
      const config = guildConfig(loadState(), interaction.guildId);
      if (!hasStaffAccess(interaction, config)) return safeReply(interaction, { content: 'Support staff access required.', ephemeral: true });
      if (!['approve', 'reject'].includes(action) || !/^apl_[a-f0-9]+$/.test(String(appealId || ''))) return safeReply(interaction, { content: 'Unknown appeal action.', ephemeral: true });
      const modal = new ModalBuilder()
        .setCustomId('appealreview:submit:' + (action === 'approve' ? 'approved' : 'rejected') + ':' + appealId)
        .setTitle(action === 'approve' ? 'Approve Ban Appeal' : 'Reject Ban Appeal');
      modal.addComponents(new ActionRowBuilder().addComponents(new TextInputBuilder()
        .setCustomId('reason')
        .setLabel(action === 'approve' ? 'Why are you approving it?' : 'Why are you rejecting it?')
        .setStyle(TextInputStyle.Paragraph)
        .setPlaceholder('Shown to the player and kept in the audit log.')
        .setRequired(true).setMinLength(5).setMaxLength(1000)));
      return interaction.showModal(modal);
    }

    if (interaction.isModalSubmit() && interaction.customId.startsWith('appealreview:submit:')) {
      if (!interaction.inGuild()) return safeReply(interaction, { content: 'This action only works inside the server.', ephemeral: true });
      const [, , decision, appealId] = interaction.customId.split(':');
      const config = guildConfig(loadState(), interaction.guildId);
      if (!hasStaffAccess(interaction, config)) return safeReply(interaction, { content: 'Support staff access required.', ephemeral: true });
      if (!['approved', 'rejected'].includes(decision)) return safeReply(interaction, { content: 'Invalid appeal decision.', ephemeral: true });
      await interaction.deferReply({ ephemeral: true });
      try {
        // The website checks the linked account's Suspend and ban permission.
        await api.appealAction(appealId, 'decide', { decision, reviewerDiscordId: interaction.user.id, reason: getModalValue(interaction, 'reason') });
        syncAppeals().catch(() => {});
        return interaction.editReply({ embeds: [embed(decision === 'approved' ? 'Appeal approved' : 'Appeal rejected', decision === 'approved' ? 'Saved. The ban is being lifted and the player is told the reason.' : 'Saved. The player is told the reason.', decision === 'approved' ? COLORS.green : COLORS.yellow)] });
      } catch (err) {
        return interaction.editReply({ embeds: [errorEmbed(err.message || 'I could not save this decision.')] });
      }
    }

    if (interaction.isButton() && interaction.customId.startsWith('reopenreview:')) {
      if (!interaction.inGuild()) return safeReply(interaction, { content: 'This action only works inside the server.', ephemeral: true });
      const [, action, requestId] = interaction.customId.split(':');
      const state = loadState();
      const config = guildConfig(state, interaction.guildId);
      if (!hasStaffAccess(interaction, config)) return safeReply(interaction, { content: 'Support staff access required.', ephemeral: true });
      if (!['approve', 'deny'].includes(action)) return safeReply(interaction, { content: 'Unknown reopen review action.', ephemeral: true });

      const modal = new ModalBuilder()
        .setCustomId('reopenreview:submit:' + (action === 'approve' ? 'approved' : 'denied') + ':' + requestId)
        .setTitle(action === 'approve' ? 'Approve Ticket Reopen' : 'Deny Ticket Reopen');

      const note = new TextInputBuilder()
        .setCustomId('review_note')
        .setLabel(action === 'approve' ? 'Review note (optional)' : 'Why are you denying this request?')
        .setStyle(TextInputStyle.Paragraph)
        .setPlaceholder(action === 'approve' ? 'Optional note for the player and support record.' : 'Explain why the ticket should stay resolved.')
        .setRequired(action === 'deny')
        .setMinLength(action === 'deny' ? 5 : 0)
        .setMaxLength(1000);

      modal.addComponents(new ActionRowBuilder().addComponents(note));
      return interaction.showModal(modal);
    }

    if (interaction.isButton() && interaction.customId.startsWith('case:')) {
      const parts = interaction.customId.split(':');
      const action = parts[1];
      const caseId = parts[2];
      if (!interaction.inGuild()) return safeReply(interaction, { content: 'This action only works in a server.', ephemeral: true });
      const state = loadState();
      const config = guildConfig(state, interaction.guildId);
      if (!hasStaffAccess(interaction, config)) return safeReply(interaction, { content: 'Staff access required.', ephemeral: true });
      const record = findCase(state, caseId);
      if (!record || record.guildId !== interaction.guildId) return safeReply(interaction, { content: 'Case not found.', ephemeral: true });

      if (action === 'claim') {
        if (record.status === 'closed') return safeReply(interaction, { content: 'This case is already closed.', ephemeral: true });
        record.claimedBy = interaction.user.id;
        record.claimedAt = nowIso();
      } else if (action === 'close') {
        record.status = 'closed';
        record.closedBy = interaction.user.id;
        record.closedAt = nowIso();
      } else if (action === 'reopen') {
        record.status = 'open';
        record.closedBy = null;
        record.closedAt = null;
      }
      saveState(state);
      await updateCaseMessage(interaction.guild, record);
      return safeReply(interaction, { content: record.id + ' updated.', ephemeral: true });
    }

    if (interaction.isStringSelectMenu() && interaction.customId === 'ticket:new') {
      if (!interaction.inGuild()) return safeReply(interaction, { content: 'Tickets must be opened inside the TokenBlox server.', ephemeral: true });
      const categoryKey = interaction.values[0];
      const modal = buildTicketModal(categoryKey);
      if (!modal) return safeReply(interaction, { content: 'That ticket category is unavailable.', ephemeral: true });
      return interaction.showModal(modal);
    }

    if (interaction.isModalSubmit() && interaction.customId.startsWith('syncticket:resolveform:')) {
      if (!interaction.inGuild()) return safeReply(interaction, { content: 'This action only works inside the server.', ephemeral: true });
      const requestId = interaction.customId.split(':')[2];
      const state = loadState();
      const config = guildConfig(state, interaction.guildId);
      if (!hasStaffAccess(interaction, config)) return safeReply(interaction, { content: 'Support staff access required.', ephemeral: true });

      let lookup;
      try {
        lookup = await api.supportByChannel(interaction.channelId);
      } catch {
        return safeReply(interaction, { content: 'I could not load this ticket. Please try again.', ephemeral: true });
      }
      let request = lookup.request;
      if (!request || request.id !== requestId || !['open', 'escalated'].includes(String(request.status || '').toLowerCase())) {
        return safeReply(interaction, { content: 'This ticket can no longer be resolved from this form.', ephemeral: true });
      }

      const resolutionCategory = getModalValue(interaction, 'resolution_category').trim();
      const resolutionReason = getModalValue(interaction, 'resolution_reason').trim();
      if (resolutionCategory.length < 3 || resolutionReason.length < 8) {
        return safeReply(interaction, { content: 'A resolution category and clear reason are required.', ephemeral: true });
      }

      await interaction.deferReply({ ephemeral: true });
      try {
        await api.supportStatus(request.id, 'resolved', {
          actorDiscordId: interaction.user.id,
          actorRole: 'staff',
          resolutionCategory,
          resolutionReason
        });
        request = (await api.supportByChannel(interaction.channelId)).request;

        await setTicketOwnerSendPermission(interaction.channel, request.discordUserId, false);
        const baseName = String(interaction.channel.name || 'ticket').replace(/^(ticket|resolved|closed|emergency)-/, '');
        await interaction.channel.setName(('closed-' + baseName).slice(0, 100), 'TokenBlox ticket resolved').catch(() => {});
        await refreshSyncedSupportMessage(interaction.channel, request);
        await api.supportStateDelivered(request.id, request.discordStateVersion || 0).catch(() => {});
        scheduleEmergencyExpiry(interaction.channel, request);

        await interaction.channel.send({
          embeds: [embed(
            'Ticket resolved • ' + truncate(resolutionCategory, 80),
            'Resolved by <@' + interaction.user.id + '>.\n\n**Reason:** ' + truncate(resolutionReason, 1200) + '\n\nThe ticket owner has **30 seconds** to use Emergency Escalation only for a serious unresolved problem.',
            COLORS.green
          )]
        }).catch(() => {});

        await sendGuildLog(interaction.guild, config, embed(
          'Support ticket resolved',
          '**' + request.id + '** was resolved by <@' + interaction.user.id + '>.\n**Category:** ' + truncate(resolutionCategory, 100) + '\n**Reason:** ' + truncate(resolutionReason, 1200),
          COLORS.green
        ));

        return interaction.editReply({ embeds: [embed('Ticket resolved', 'The resolution reason was recorded and synced to the website.', COLORS.green)] });
      } catch (err) {
        return interaction.editReply({ embeds: [errorEmbed(err.message || 'I could not resolve this ticket.')] });
      }
    }

    if (interaction.isModalSubmit() && interaction.customId.startsWith('reopenreview:submit:')) {
      if (!interaction.inGuild()) return safeReply(interaction, { content: 'This action only works inside the server.', ephemeral: true });
      const parts = interaction.customId.split(':');
      const decision = parts[2];
      const requestId = parts[3];
      const state = loadState();
      const config = guildConfig(state, interaction.guildId);
      if (!hasStaffAccess(interaction, config)) return safeReply(interaction, { content: 'Support staff access required.', ephemeral: true });
      if (!['approved', 'denied'].includes(decision)) return safeReply(interaction, { content: 'Invalid review decision.', ephemeral: true });

      const note = getModalValue(interaction, 'review_note');
      if (decision === 'denied' && note.length < 5) return safeReply(interaction, { content: 'Please include a short reason for denying the reopen request.', ephemeral: true });

      await interaction.deferReply({ ephemeral: true });
      try {
        const result = await api.supportReopenDecision(requestId, decision, interaction.user.id, note);
        const request = result.request;
        const originalRoom = request.discordChannelId
          ? await interaction.guild.channels.fetch(request.discordChannelId).catch(() => null)
          : null;

        if (originalRoom?.isTextBased()) {
          if (decision === 'approved') {
            // Approval unclaims the ticket: the previous claimer leaves the room (as when it is
            // approved on the website), and whoever claims it from the new queue card joins.
            await syncTicketRoomMembers(originalRoom, interaction.guild, config, request);
            await setTicketOwnerSendPermission(originalRoom, request.discordUserId, true);
            const baseName = String(originalRoom.name || 'ticket').replace(/^(ticket|resolved|closed|emergency)-/, '');
            await originalRoom.setName(('ticket-' + baseName).slice(0, 100), 'TokenBlox reopen request approved').catch(() => {});
            await refreshSyncedSupportMessage(originalRoom, request);
            await originalRoom.send({
              content: request.discordUserId ? '<@' + request.discordUserId + '>' : undefined,
              embeds: [embed(
                'Reopen request approved',
                'Staff approved this reopen request. The ticket is **open again** and the conversation can continue.' + (note ? '\n\n**Review note:** ' + truncate(note, 900) : ''),
                COLORS.green
              )]
            }).catch(() => {});
          } else {
            await refreshSyncedSupportMessage(originalRoom, request);
            await originalRoom.send({
              content: request.discordUserId ? '<@' + request.discordUserId + '>' : undefined,
              embeds: [embed(
                'Reopen request denied',
                'Staff reviewed the reopen request and the ticket will remain **resolved**.\n\n**Reason:** ' + truncate(note, 900),
                COLORS.yellow
              )]
            }).catch(() => {});
          }
          await api.supportStateDelivered(request.id, request.discordStateVersion || 0).catch(() => {});
        }

        const review = request.reopenRequest || {};
        const reviewRoom = review.discordReviewChannelId
          ? await interaction.guild.channels.fetch(review.discordReviewChannelId).catch(() => null)
          : interaction.channel;
        const reviewMessage = reviewRoom?.isTextBased() && review.discordReviewMessageId
          ? await reviewRoom.messages.fetch(review.discordReviewMessageId).catch(() => null)
          : null;
        if (reviewMessage) {
          const updated = reopenReviewEmbed(request).addFields({
            name: 'Decision',
            value: (decision === 'approved' ? '✅ APPROVED' : '❌ DENIED') + ' by <@' + interaction.user.id + '>' + (note ? '\n' + truncate(note, 900) : ''),
            inline: false
          });
          await reviewMessage.edit({ embeds: [updated], components: [reopenReviewRow(request.id, true)] }).catch(() => {});
        }

        await sendGuildLog(interaction.guild, config, embed(
          decision === 'approved' ? 'Reopen request approved' : 'Reopen request denied',
          '**' + request.id + '** was ' + decision + ' by <@' + interaction.user.id + '>.' + (note ? '\nNote: ' + truncate(note, 900) : ''),
          decision === 'approved' ? COLORS.green : COLORS.yellow
        ));

        return interaction.editReply({
          embeds: [embed(
            decision === 'approved' ? 'Ticket reopened' : 'Reopen request denied',
            decision === 'approved'
              ? 'The original ticket is open again.'
              : 'The original ticket remains resolved. The player has been informed.',
            decision === 'approved' ? COLORS.green : COLORS.yellow
          )]
        });
      } catch (err) {
        return interaction.editReply({ embeds: [errorEmbed(err.message || 'I could not review this reopen request.')] });
      }
    }

    if (interaction.isModalSubmit() && interaction.customId.startsWith('syncticket:reopensubmit:')) {
      if (!interaction.inGuild()) return safeReply(interaction, { content: 'This action only works inside the server.', ephemeral: true });
      const requestId = interaction.customId.split(':')[2];

      let lookup;
      try {
        lookup = await api.supportByChannel(interaction.channelId);
      } catch {
        return safeReply(interaction, { content: 'I could not load this ticket. Please try again.', ephemeral: true });
      }

      const request = lookup.request;
      if (!request || request.id !== requestId) return safeReply(interaction, { content: 'This reopen request is no longer valid.', ephemeral: true });
      if (request.discordUserId !== interaction.user.id) return safeReply(interaction, { content: 'Only the ticket owner can request reopening.', ephemeral: true });
      if (!['resolved', 'closed'].includes(String(request.status || '').toLowerCase())) return safeReply(interaction, { content: 'Only resolved tickets can request reopening.', ephemeral: true });
      if (request.reopenRequest?.status === 'pending') return safeReply(interaction, { content: 'A reopen request is already pending staff review.', ephemeral: true });

      const reason = getModalValue(interaction, 'reopen_reason');
      const whatChanged = getModalValue(interaction, 'reopen_changed');
      const evidenceUrl = getModalValue(interaction, 'reopen_evidence');

      if (evidenceUrl && !validStreamableLink(evidenceUrl)) {
        return safeReply(interaction, { content: 'New evidence must be a Streamable link, for example https://streamable.com/xxxxx.', ephemeral: true });
      }

      await interaction.deferReply({ ephemeral: true });
      try {
        const result = await api.supportReopenRequest(request.id, {
          requestedByDiscordId: interaction.user.id,
          reason,
          whatChanged,
          evidenceUrl
        });
        await refreshSyncedSupportMessage(interaction.channel, result.request);
        await api.supportStateDelivered(result.request.id, result.request.discordStateVersion || 0).catch(() => {});
        await syncSupportOutbox().catch(() => {});

        return interaction.editReply({
          embeds: [embed(
            'Reopen request submitted',
            'Your ticket was **not reopened yet**. Staff will review your explanation in the private **reopen-requests** room and either approve or deny the request.',
            COLORS.green
          )]
        });
      } catch (err) {
        return interaction.editReply({ embeds: [errorEmbed(err.message || 'I could not submit the reopen request.')] });
      }
    }

    if (interaction.isModalSubmit() && interaction.customId.startsWith('ticket:submit:')) {
      if (!interaction.inGuild()) return safeReply(interaction, { content: 'Tickets must be submitted inside the TokenBlox server.', ephemeral: true });

      const categoryKey = interaction.customId.split(':')[2];
      const category = TICKET_CATEGORIES[categoryKey];
      if (!category) return safeReply(interaction, { content: 'Unknown ticket category.', ephemeral: true });

      const state = loadState();
      const config = guildConfig(state, interaction.guildId);
      if (!api.enabled && !config.supportChannelId) return safeReply(interaction, {
        embeds: [embed('Support is not configured', 'A server manager needs to run /setup set and choose a support channel.', COLORS.yellow)],
        ephemeral: true
      });

      const matchLink = getModalValue(interaction, 'match_link');
      if (category.matchLink === 'required' && !matchLink) {
        return safeReply(interaction, { content: 'A TokenBlox match link is required for this ticket type.', ephemeral: true });
      }
      if (matchLink && !validMatchLink(matchLink)) {
        return safeReply(interaction, {
          content: 'That is not a TokenBlox match link. Paste the link of a TokenBlox match you played (' + WEBSITE_URL + '/matches/mat_…), from the Discord account you sign in to TokenBlox with.',
          ephemeral: true
        });
      }

      const evidenceUrl = getModalValue(interaction, 'evidence_link');
      if (evidenceUrl && !validStreamableLink(evidenceUrl)) {
        return safeReply(interaction, { content: 'Evidence must be a Streamable link, for example https://streamable.com/xxxxx.', ephemeral: true });
      }

      const details = getModalValue(interaction, 'details');
      const token = crypto.randomBytes(6).toString('hex');

      for (const [key, value] of pendingTicketOpens) {
        if (value.userId === interaction.user.id && value.guildId === interaction.guildId) pendingTicketOpens.delete(key);
        else if (value.expiresAt <= Date.now()) pendingTicketOpens.delete(key);
      }

      pendingTicketOpens.set(token, {
        requestKey: 'discord:' + token,
        userId: interaction.user.id,
        discordUsername: interaction.user.username,
        guildId: interaction.guildId,
        categoryKey,
        matchLink: matchLink || '',
        evidenceUrl: evidenceUrl || '',
        details,
        expiresAt: Date.now() + 120000
      });

      const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId('ticketopen:yes:' + token)
          .setLabel('Yes, Open Ticket')
          .setStyle(ButtonStyle.Success),
        new ButtonBuilder()
          .setCustomId('ticketopen:no:' + token)
          .setLabel('No, Cancel')
          .setStyle(ButtonStyle.Secondary)
      );

      return interaction.reply({
        embeds: [embed(
          'Open this support ticket?',
          '**' + category.label + '**\n\nPlease make sure the category, match link, evidence, and details are correct. If you continue, staff will be notified and a private ticket room will be created.',
          COLORS.yellow
        )],
        components: [row],
        ephemeral: true
      });
    }

    if (interaction.isModalSubmit() && interaction.customId === 'support:open') {
      if (!interaction.inGuild()) return safeReply(interaction, { content: 'Support cases must be submitted inside the server.', ephemeral: true });
      const wait = cooldownHit('support:' + interaction.guildId + ':' + interaction.user.id, 60000);
      if (wait > 0) return safeReply(interaction, { content: 'Please wait ' + Math.ceil(wait / 1000) + ' seconds before opening another case.', ephemeral: true });
      const state = loadState();
      const config = guildConfig(state, interaction.guildId);
      if (!config.supportChannelId) return safeReply(interaction, { embeds: [embed('Support is not configured', 'A server manager needs to run /setup set and choose a support channel.', COLORS.yellow)], ephemeral: true });
      const record = createCase(state, {
        guildId: interaction.guildId,
        userId: interaction.user.id,
        type: 'support',
        subject: truncate(interaction.fields.getTextInputValue('subject'), 100),
        details: truncate(interaction.fields.getTextInputValue('details'), 3500)
      });
      await sendCaseToStaff(interaction.guild, config, record);
      saveState(state);
      return safeReply(interaction, { embeds: [embed('Support case submitted', 'Your case is **' + record.id + '**. Staff can now review it.', COLORS.green)], ephemeral: true });
    }

    if (!interaction.isChatInputCommand()) return;
    if (!interaction.inGuild() && !['help','status','website','botinfo'].includes(interaction.commandName)) {
      return safeReply(interaction, { content: 'Use this command inside the TokenBlox Discord server.', ephemeral: true });
    }

    const state = loadState();
    const config = interaction.guildId ? guildConfig(state, interaction.guildId) : null;
    const maintenanceAllowed = ['status','help','botinfo','maintenance'].includes(interaction.commandName) || (interaction.inGuild() && hasStaffAccess(interaction, config));
    if (state.maintenance.enabled && !maintenanceAllowed) {
      return safeReply(interaction, { embeds: [embed('TokenBlox Bot maintenance', state.maintenance.reason || 'Some commands are temporarily unavailable.', COLORS.yellow)], ephemeral: true });
    }
    if (interaction.commandName === 'help') {
      const e = embed(
        'TokenBlox Bot',
        'TokenBlox tools inside Discord.'
      ).addFields(
        { name: 'Platform', value: '`/status` `/website` `/rules` `/botinfo` `/permissions` `/userinfo`' },
        { name: 'Account', value: '`/profile` `/balance` — website accounts are linked automatically by Discord login.' },
        { name: 'Competition', value: '`/matches` `/match` `/leaderboard` `/tournaments`' },
        { name: 'Support', value: '`/support` `/report` `/case`' },
        { name: 'Ticket panel', value: '`/ticketpanel` posts the category selector for players.' },
        { name: 'Ban appeal panel', value: '`/appealpanel` posts the ban appeal button (for #ban-appeal).' },
        { name: 'Staff cases', value: '`/cases` `/case_note` `/case_reply`' },
        { name: 'Competition staff', value: '`/matchpost` `/tournamentpost`' },
        { name: 'Moderation', value: '`/warn` `/warnings` `/clearwarnings` `/modhistory` `/timeout` `/untimeout` `/kick` `/ban` `/unban` `/purge`' },
        { name: 'Management', value: '`/setup` `/announce` `/maintenance`' }
      );
      const row = websiteButton();
      return interaction.reply({ embeds: [e], components: row ? [row] : [], ephemeral: true });
    }

    if (interaction.commandName === 'status') {
      const uptime = Math.floor(process.uptime());
      return interaction.reply({
        embeds: [embed('TokenBlox Bot Online', 'Gateway latency: **' + Math.max(0, Math.round(client.ws.ping)) + ' ms**\nUptime: **' + Math.floor(uptime / 60) + 'm ' + (uptime % 60) + 's**\nCommands: **' + commands.length + '**', COLORS.green)],
        ephemeral: true
      });
    }

    if (interaction.commandName === 'website') {
      const row = websiteButton();
      return interaction.reply({
        embeds: [embed('TokenBlox', 'Open the private competitive platform.')],
        components: row ? [row] : [],
        ephemeral: true
      });
    }

    if (interaction.commandName === 'rules') {
      return interaction.reply({
        embeds: [embed('TokenBlox Rules',
          '**1. Fair play** — no cheating, exploiting, collusion or account abuse.\n' +
          '**2. Match integrity** — never submit false results or fake evidence.\n' +
          '**3. Respect** — harassment, threats and targeted abuse are not allowed.\n' +
          '**4. Staff review** — disputes may be reviewed using available evidence.\n' +
          '**5. Private access** — access may be revoked for abuse.\n' +
          '**6. Security** — never share passwords, tokens or private credentials.')],
        ephemeral: true
      });
    }

    if (interaction.commandName === 'botinfo') {
      return interaction.reply({
        embeds: [embed('TokenBlox Bot',
          '**Version:** 9.0\n**Servers:** ' + client.guilds.cache.size +
          '\n**Commands:** ' + commands.length +
          '\n**Website integration:** ' + (api.enabled ? 'Connected' : 'Prepared / paused') +
          '\n**Persistent moderation:** Enabled')],
        ephemeral: true
      });
    }

    if (interaction.commandName === 'permissions') {
      const me = interaction.guild.members.me;
      const checks = [
        ['View Channels', PermissionFlagsBits.ViewChannel],
        ['Send Messages', PermissionFlagsBits.SendMessages],
        ['Embed Links', PermissionFlagsBits.EmbedLinks],
        ['Read Message History', PermissionFlagsBits.ReadMessageHistory],
        ['Manage Channels', PermissionFlagsBits.ManageChannels],
        ['Manage Roles', PermissionFlagsBits.ManageRoles],
        ['Manage Messages', PermissionFlagsBits.ManageMessages],
        ['Moderate Members', PermissionFlagsBits.ModerateMembers],
        ['Kick Members', PermissionFlagsBits.KickMembers],
        ['Ban Members', PermissionFlagsBits.BanMembers]
      ];
      const lines = checks.map(([name, flag]) => (me.permissions.has(flag) ? '✅ ' : '❌ ') + name);
      return interaction.reply({
        embeds: [embed('TokenBlox Bot Permissions', lines.join('\n') + '\n\nAdministrator is not required.', COLORS.navy)],
        ephemeral: true
      });
    }

    if (interaction.commandName === 'userinfo') {
      const target = interaction.options.getUser('user') || interaction.user;
      const member = await interaction.guild.members.fetch(target.id).catch(() => null);
      const info = embed(target.username, '<@' + target.id + '>', COLORS.navy)
        .setThumbnail(target.displayAvatarURL({ size: 256 }))
        .addFields(
          { name: 'User ID', value: target.id, inline: true },
          { name: 'Account created', value: '<t:' + Math.floor(target.createdTimestamp / 1000) + ':R>', inline: true },
          { name: 'Joined server', value: member?.joinedTimestamp ? '<t:' + Math.floor(member.joinedTimestamp / 1000) + ':R>' : 'Unknown', inline: true },
          { name: 'Roles', value: member ? String(Math.max(0, member.roles.cache.size - 1)) : 'Unknown', inline: true }
        );
      return interaction.reply({ embeds: [info], ephemeral: true });
    }

    if (interaction.commandName === 'ticketpanel') {
      if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
        return interaction.reply({ content: 'Manage Server permission required.', ephemeral: true });
      }
      const target = interaction.options.getChannel('channel') || interaction.channel;
      if (!target?.isTextBased()) return interaction.reply({ content: 'Choose a text channel for the ticket panel.', ephemeral: true });

      await target.send({
        embeds: [ticketPanelEmbed()],
        components: [ticketPanelRow()]
      });

      return interaction.reply({
        content: 'Support panel posted in <#' + target.id + '>.',
        ephemeral: true
      });
    }

    if (interaction.commandName === 'appealpanel') {
      if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) return interaction.reply({ content: 'Manage Server permission required.', ephemeral: true });
      const target = interaction.options.getChannel('channel') || interaction.channel;
      if (!target?.isTextBased()) return interaction.reply({ content: 'Choose a text channel for the appeal panel.', ephemeral: true });
      await target.send({ embeds: [appealPanelEmbed()], components: [appealPanelRow()] });
      return interaction.reply({ content: 'Ban appeal panel posted in <#' + target.id + '>.', ephemeral: true });
    }

    if (interaction.commandName === 'support') {
      return interaction.reply({
        embeds: [ticketPanelEmbed()],
        components: [ticketPanelRow()],
        ephemeral: true
      });
    }

    if (interaction.commandName === 'report') {
      const wait = cooldownHit('report:' + interaction.guildId + ':' + interaction.user.id, 60000);
      if (wait > 0) return interaction.reply({ content: 'Please wait ' + Math.ceil(wait / 1000) + ' seconds before sending another report.', ephemeral: true });
      if (!config.supportChannelId) return interaction.reply({ embeds: [embed('Reports are not configured', 'A server manager needs to run /setup set and choose a support channel.', COLORS.yellow)], ephemeral: true });
      const target = interaction.options.getUser('user', true);
      if (target.id === interaction.user.id) return interaction.reply({ content: 'You cannot report yourself.', ephemeral: true });
      const record = createCase(state, {
        guildId: interaction.guildId,
        userId: interaction.user.id,
        targetUserId: target.id,
        type: 'report',
        subject: 'Report: ' + target.username,
        details: truncate(interaction.options.getString('reason', true), 1000)
      });
      await sendCaseToStaff(interaction.guild, config, record);
      saveState(state);
      return interaction.reply({ embeds: [embed('Report submitted', 'Your report is **' + record.id + '**. Staff can now review it.', COLORS.green)], ephemeral: true });
    }

    if (interaction.commandName === 'case') {
      const record = findCase(state, interaction.options.getString('id', true).toUpperCase());
      if (!record || record.guildId !== interaction.guildId) return interaction.reply({ content: 'Case not found.', ephemeral: true });
      if (!hasStaffAccess(interaction, config) && record.userId !== interaction.user.id) return interaction.reply({ content: 'You can only inspect your own cases.', ephemeral: true });
      return interaction.reply({ embeds: [caseEmbed(record)], ephemeral: true });
    }

    if (interaction.commandName === 'cases') {
      if (!hasStaffAccess(interaction, config)) return interaction.reply({ content: 'Staff access required.', ephemeral: true });
      const status = interaction.options.getString('status') || 'open';
      const user = interaction.options.getUser('user');
      let list = (state.cases || []).filter(x => x.guildId === interaction.guildId);
      if (status !== 'all') list = list.filter(x => x.status === status);
      if (user) list = list.filter(x => x.userId === user.id);
      list = list.slice().reverse().slice(0, 15);
      const body = list.length
        ? list.map(x => '**' + x.id + '** • ' + x.type.toUpperCase() + ' • ' + x.status.toUpperCase() + '\n' +
          truncate(x.subject || x.details || 'No subject', 120) + ' • <@' + x.userId + '>' +
          (x.claimedBy ? ' • claimed by <@' + x.claimedBy + '>' : '')).join('\n\n')
        : 'No cases match those filters.';
      return interaction.reply({ embeds: [embed('TokenBlox Cases', body, COLORS.navy)], ephemeral: true });
    }

    if (interaction.commandName === 'case_note') {
      if (!hasStaffAccess(interaction, config)) return interaction.reply({ content: 'Staff access required.', ephemeral: true });
      const id = interaction.options.getString('id', true).toUpperCase();
      const note = interaction.options.getString('note', true);
      const record = findCase(state, id);
      if (!record || record.guildId !== interaction.guildId) return interaction.reply({ content: 'Case not found.', ephemeral: true });
      addCaseNote(state, id, { staffId: interaction.user.id, text: truncate(note, 1000), createdAt: nowIso(), visibleToUser: false });
      saveState(state);
      await updateCaseMessage(interaction.guild, record);
      return interaction.reply({ content: 'Private note added to **' + id + '**.', ephemeral: true });
    }

    if (interaction.commandName === 'case_reply') {
      if (!hasStaffAccess(interaction, config)) return interaction.reply({ content: 'Staff access required.', ephemeral: true });
      const id = interaction.options.getString('id', true).toUpperCase();
      const message = interaction.options.getString('message', true);
      const record = findCase(state, id);
      if (!record || record.guildId !== interaction.guildId) return interaction.reply({ content: 'Case not found.', ephemeral: true });
      const user = await client.users.fetch(record.userId).catch(() => null);
      if (!user) return interaction.reply({ content: 'I could not find the case submitter.', ephemeral: true });
      const sent = await user.send({
        embeds: [embed('TokenBlox case update • ' + id, truncate(message, 1500), COLORS.navy)]
      }).then(() => true).catch(() => false);
      addCaseNote(state, id, { staffId: interaction.user.id, text: truncate(message, 1500), createdAt: nowIso(), visibleToUser: true, delivery: sent ? 'sent' : 'failed' });
      saveState(state);
      await updateCaseMessage(interaction.guild, record);
      return interaction.reply({ content: sent ? 'Update sent to the submitter.' : 'Saved the update, but the user has DMs disabled.', ephemeral: true });
    }

    if (interaction.commandName === 'modhistory') {
      if (!hasStaffAccess(interaction, config)) return interaction.reply({ content: 'Staff access required.', ephemeral: true });
      const target = interaction.options.getUser('user', true);
      const history = getModerationHistory(state, interaction.guildId, target.id).slice(-15).reverse();
      const body = history.length
        ? history.map(a => '**' + String(a.type).toUpperCase() + '** • <t:' + Math.floor(new Date(a.createdAt).getTime() / 1000) + ':R>\n' +
          truncate(a.reason || 'No reason', 180) + ' • by <@' + a.moderatorId + '>').join('\n\n')
        : 'No stored moderation actions.';
      return interaction.reply({ embeds: [embed('Moderation History • ' + target.username, body, COLORS.yellow)], ephemeral: true });
    }

    if (interaction.commandName === 'matchpost') {
      if (!hasStaffAccess(interaction, config)) return interaction.reply({ content: 'Staff access required.', ephemeral: true });
      const configured = config?.announcementsChannelId
        ? await interaction.guild.channels.fetch(config.announcementsChannelId).catch(() => null)
        : null;
      const target = interaction.options.getChannel('channel') || configured || interaction.channel;
      if (!target?.isTextBased()) return interaction.reply({ content: 'No valid announcement channel is configured.', ephemeral: true });
      const mode = interaction.options.getString('mode', true);
      const region = interaction.options.getString('region', true);
      const entry = interaction.options.getString('entry', true);
      const details = interaction.options.getString('details') || 'A new TokenBlox match is available.';
      const e = embed('Match Available • ' + mode, truncate(details, 1000), COLORS.red)
        .addFields(
          { name: 'Mode', value: mode, inline: true },
          { name: 'Region', value: region, inline: true },
          { name: 'Entry', value: entry, inline: true }
        );
      const row = websiteButton(WEBSITE_URL + '/matches', 'View matches');
      await target.send({ embeds: [e], components: row ? [row] : [] });
      await sendGuildLog(interaction.guild, config, embed('Match announcement posted', '<@' + interaction.user.id + '> posted in <#' + target.id + '>.', COLORS.navy));
      return interaction.reply({ content: 'Match announcement posted in <#' + target.id + '>.', ephemeral: true });
    }

    if (interaction.commandName === 'tournamentpost') {
      if (!hasStaffAccess(interaction, config)) return interaction.reply({ content: 'Staff access required.', ephemeral: true });
      const configured = config?.announcementsChannelId
        ? await interaction.guild.channels.fetch(config.announcementsChannelId).catch(() => null)
        : null;
      const target = interaction.options.getChannel('channel') || configured || interaction.channel;
      if (!target?.isTextBased()) return interaction.reply({ content: 'No valid announcement channel is configured.', ephemeral: true });
      const title = interaction.options.getString('title', true);
      const mode = interaction.options.getString('mode', true);
      const region = interaction.options.getString('region', true);
      const prize = interaction.options.getString('prize', true);
      const slots = interaction.options.getInteger('slots', true);
      const start = interaction.options.getString('start') || 'To be announced';
      const e = embed(title, 'A TokenBlox tournament is open.', COLORS.red)
        .addFields(
          { name: 'Mode', value: mode, inline: true },
          { name: 'Region', value: region, inline: true },
          { name: 'Slots', value: String(slots), inline: true },
          { name: 'Prize', value: prize, inline: true },
          { name: 'Starts', value: start, inline: true }
        );
      const row = websiteButton(WEBSITE_URL + '/tournaments', 'View tournaments');
      await target.send({ embeds: [e], components: row ? [row] : [] });
      await sendGuildLog(interaction.guild, config, embed('Tournament announcement posted', '<@' + interaction.user.id + '> posted **' + truncate(title, 120) + '** in <#' + target.id + '>.', COLORS.navy));
      return interaction.reply({ content: 'Tournament announcement posted in <#' + target.id + '>.', ephemeral: true });
    }

    if (interaction.commandName === 'setup') {
      if (!interaction.memberPermissions.has(PermissionFlagsBits.ManageGuild)) return interaction.reply({ content: 'Manage Server permission required.', ephemeral: true });
      const sub = interaction.options.getSubcommand();
      if (sub === 'view') {
        return interaction.reply({
          embeds: [embed('TokenBlox Bot Setup',
            '**Support channel:** ' + (config.supportChannelId ? '<#' + config.supportChannelId + '>' : 'Not set') +
            '\n**Reopen review room:** ' + ((config.reopenChannelId || TICKET_REOPEN_ROOM) ? '<#' + (config.reopenChannelId || TICKET_REOPEN_ROOM) + '>' : config.reopenRequestsChannelId ? '<#' + config.reopenRequestsChannelId + '> (made by the bot)' : 'Created automatically when first needed') +
            '\n**Ban appeal review room:** ' + (config.appealReviewChannelId ? '<#' + config.appealReviewChannelId + '>' : 'The system ticket room') +
            '\n**Logs channel:** ' + (config.logsChannelId ? '<#' + config.logsChannelId + '>' : 'Not set') +
            '\n**Announcements:** ' + (config.announcementsChannelId ? '<#' + config.announcementsChannelId + '>' : 'Not set') +
            '\n**Staff role:** ' + (config.staffRoleId ? '<@&' + config.staffRoleId + '>' : 'Not set') +
            '\n**Higher-ups role:** ' + (config.higherUpsRoleId ? '<@&' + config.higherUpsRoleId + '>' : 'Server owner fallback'))],
          ephemeral: true
        });
      }
      await interaction.deferReply({ ephemeral: true });
      const support = interaction.options.getChannel('support_channel');
      const logs = interaction.options.getChannel('logs_channel');
      const announcements = interaction.options.getChannel('announcements_channel');
      const staffRole = interaction.options.getRole('staff_role');
      const higherUpsRole = interaction.options.getRole('higher_ups_role');
      if (support) config.supportChannelId = support.id;
      if (logs) config.logsChannelId = logs.id;
      if (announcements) config.announcementsChannelId = announcements.id;
      if (staffRole) config.staffRoleId = staffRole.id;
      if (higherUpsRole) config.higherUpsRoleId = higherUpsRole.id;
      const reopenRoom = interaction.options.getChannel('reopen_channel');
      const appealRoom = interaction.options.getChannel('appeal_review_channel');
      if (reopenRoom) config.reopenChannelId = reopenRoom.id;
      if (appealRoom) config.appealReviewChannelId = appealRoom.id;
      saveState(state, { setupGuildId: interaction.guildId });
      // Staff rooms are made staff only again (they need the staff role), then checked.
      await lockQueueRooms().catch((err) => console.error('[support queue]', err?.message || err));
      const warnings = [];
      for (const [label, cid] of [['Support channel', config.supportChannelId], ['Reopen review room', config.reopenChannelId], ['Ban appeal review room', config.appealReviewChannelId]]) {
        const ch = cid ? await interaction.guild.channels.fetch(cid).catch(() => null) : null;
        if (ch && visibleToEveryone(ch, interaction.guild)) warnings.push('⚠️ **' + label + '** <#' + cid + '> is visible to everyone. Use a staff-only channel' + (config.staffRoleId ? '.' : ' and set staff_role so the bot can lock it.'));
      }
      return interaction.editReply({ embeds: [embed('Setup updated', 'TokenBlox Bot server configuration has been saved.' + (warnings.length ? '\n\n' + warnings.join('\n') : ''), warnings.length ? COLORS.yellow : COLORS.green)] });
    }

    if (interaction.commandName === 'warn') {
      const target = interaction.options.getUser('user', true);
      const reason = interaction.options.getString('reason', true);
      if (target.bot) return interaction.reply({ content: 'Bots cannot receive staff warnings.', ephemeral: true });
      const list = addWarning(state, interaction.guildId, target.id, { id: Date.now().toString(36), reason: truncate(reason, 1000), moderatorId: interaction.user.id, createdAt: nowIso() });
      recordModeration(state, interaction, target.id, 'warn', reason);
      saveState(state);
      await target.send({ embeds: [embed('TokenBlox warning', 'Server: **' + interaction.guild.name + '**\nReason: ' + truncate(reason, 1000) + '\nWarning count: **' + list.length + '**', COLORS.yellow)] }).catch(() => {});
      await sendGuildLog(interaction.guild, config, embed('Member warned', '<@' + target.id + '> was warned by <@' + interaction.user.id + '>.\nReason: ' + truncate(reason, 1000), COLORS.yellow));
      return interaction.reply({ content: '<@' + target.id + '> now has ' + list.length + ' warning(s).', ephemeral: true });
    }

    if (interaction.commandName === 'warnings') {
      const target = interaction.options.getUser('user', true);
      const list = getWarnings(state, interaction.guildId, target.id);
      const body = list.length ? list.slice(-10).map((w, i) => '**' + (i + 1) + '.** ' + truncate(w.reason, 220) + ' — <@' + w.moderatorId + '>').join('\n') : 'No warnings.';
      return interaction.reply({ embeds: [embed('Warnings • ' + target.username, body, COLORS.yellow)], ephemeral: true });
    }

    if (interaction.commandName === 'clearwarnings') {
      const target = interaction.options.getUser('user', true);
      clearWarnings(state, interaction.guildId, target.id);
      recordModeration(state, interaction, target.id, 'clear_warnings', 'Warnings cleared');
      saveState(state);
      await sendGuildLog(interaction.guild, config, embed('Warnings cleared', '<@' + interaction.user.id + '> cleared warnings for <@' + target.id + '>.', COLORS.navy));
      return interaction.reply({ content: 'Cleared warnings for <@' + target.id + '>.', ephemeral: true });
    }

    if (interaction.commandName === 'timeout') {
      const target = interaction.options.getUser('user', true);
      const minutes = interaction.options.getInteger('minutes', true);
      const reason = interaction.options.getString('reason') || 'No reason provided';
      const member = await interaction.guild.members.fetch(target.id).catch(() => null);
      if (!member) return interaction.reply({ content: 'Member not found.', ephemeral: true });
      if (!member.moderatable) return interaction.reply({ content: 'I cannot timeout this member. Check role hierarchy and bot permissions.', ephemeral: true });
      await member.timeout(minutes * 60000, reason);
      recordModeration(state, interaction, target.id, 'timeout', reason, { minutes });
      saveState(state);
      await sendGuildLog(interaction.guild, config, embed('Member timed out', '<@' + target.id + '> • ' + minutes + ' minute(s)\nModerator: <@' + interaction.user.id + '>\nReason: ' + truncate(reason, 1000), COLORS.yellow));
      return interaction.reply({ content: '<@' + target.id + '> timed out for ' + minutes + ' minute(s).', ephemeral: true });
    }

    if (interaction.commandName === 'untimeout') {
      const target = interaction.options.getUser('user', true);
      const member = await interaction.guild.members.fetch(target.id).catch(() => null);
      if (!member) return interaction.reply({ content: 'Member not found.', ephemeral: true });
      if (!member.moderatable) return interaction.reply({ content: 'I cannot edit this member timeout. Check role hierarchy and bot permissions.', ephemeral: true });
      await member.timeout(null, 'Timeout removed by ' + interaction.user.tag);
      recordModeration(state, interaction, target.id, 'untimeout', 'Timeout removed');
      saveState(state);
      await sendGuildLog(interaction.guild, config, embed('Timeout removed', '<@' + target.id + '>\nModerator: <@' + interaction.user.id + '>', COLORS.green));
      return interaction.reply({ content: 'Removed timeout from <@' + target.id + '>.', ephemeral: true });
    }

    if (interaction.commandName === 'kick') {
      const target = interaction.options.getUser('user', true);
      const reason = interaction.options.getString('reason') || 'No reason provided';
      const member = await interaction.guild.members.fetch(target.id).catch(() => null);
      if (!member) return interaction.reply({ content: 'Member not found.', ephemeral: true });
      if (!member.kickable) return interaction.reply({ content: 'I cannot kick this member. Check role hierarchy and bot permissions.', ephemeral: true });
      recordModeration(state, interaction, target.id, 'kick', reason);
      saveState(state);
      await member.kick(reason);
      await sendGuildLog(interaction.guild, config, embed('Member kicked', target.tag + ' (' + target.id + ')\nModerator: <@' + interaction.user.id + '>\nReason: ' + truncate(reason, 1000), COLORS.yellow));
      return interaction.reply({ content: target.tag + ' was kicked.', ephemeral: true });
    }

    if (interaction.commandName === 'ban') {
      const target = interaction.options.getUser('user', true);
      const reason = interaction.options.getString('reason') || 'No reason provided';
      if (target.id === interaction.user.id) return interaction.reply({ content: 'You cannot ban yourself.', ephemeral: true });
      const member = await interaction.guild.members.fetch(target.id).catch(() => null);
      if (member && !member.bannable) return interaction.reply({ content: 'I cannot ban this member. Check role hierarchy and bot permissions.', ephemeral: true });
      // Discord only lets the bot DM people who share a server with it, so this goes out first.
      if (member) await target.send({ embeds: [embed('Banned from ' + truncate(interaction.guild.name, 80), 'Reason: ' + truncate(reason, 1000) + '\n\nYou can appeal at ' + WEBSITE_URL + '/appeal (sign in with Discord there).', COLORS.red)] }).catch(() => {});
      await interaction.guild.members.ban(target.id, { reason });
      recordModeration(state, interaction, target.id, 'ban', reason);
      saveState(state);
      await sendGuildLog(interaction.guild, config, embed('Member banned', target.tag + ' (' + target.id + ')\nModerator: <@' + interaction.user.id + '>\nReason: ' + truncate(reason, 1000), COLORS.yellow));
      return interaction.reply({ content: target.tag + ' was banned.', ephemeral: true });
    }

    if (interaction.commandName === 'unban') {
      const userId = interaction.options.getString('user_id', true).trim();
      const reason = interaction.options.getString('reason') || 'No reason provided';
      if (!/^\d{17,20}$/.test(userId)) return interaction.reply({ content: 'Enter a valid Discord user ID.', ephemeral: true });
      const existing = await interaction.guild.bans.fetch(userId).catch(() => null);
      if (!existing) return interaction.reply({ content: 'That user is not currently banned.', ephemeral: true });
      await interaction.guild.members.unban(userId, reason);
      recordModeration(state, interaction, userId, 'unban', reason);
      saveState(state);
      await sendGuildLog(interaction.guild, config, embed('User unbanned', existing.user.tag + ' (' + userId + ')\nModerator: <@' + interaction.user.id + '>\nReason: ' + truncate(reason, 1000), COLORS.green));
      return interaction.reply({ content: existing.user.tag + ' was unbanned.', ephemeral: true });
    }

    if (interaction.commandName === 'purge') {
      const amount = interaction.options.getInteger('amount', true);
      if (!interaction.channel?.bulkDelete) return interaction.reply({ content: 'This channel does not support bulk deletion.', ephemeral: true });
      const deleted = await interaction.channel.bulkDelete(amount, true).catch(() => null);
      if (!deleted) return interaction.reply({ content: 'I could not delete messages. Check Manage Messages permission.', ephemeral: true });
      return interaction.reply({ content: 'Deleted ' + deleted.size + ' recent message(s).', ephemeral: true });
    }

    if (interaction.commandName === 'maintenance') {
      if (!isOwner(interaction) && !interaction.memberPermissions.has(PermissionFlagsBits.ManageGuild)) return interaction.reply({ content: 'Manage Server permission required.', ephemeral: true });
      const enabled = interaction.options.getBoolean('enabled', true);
      state.maintenance.enabled = enabled;
      state.maintenance.reason = truncate(interaction.options.getString('reason') || '', 500);
      saveState(state);
      client.user.setPresence({
        activities: [{ name: enabled ? 'Maintenance' : 'TokenBlox matches', type: enabled ? ActivityType.Watching : ActivityType.Competing }],
        status: enabled ? 'idle' : 'online'
      });
      return interaction.reply({ embeds: [embed(enabled ? 'Maintenance enabled' : 'Maintenance disabled', enabled ? (state.maintenance.reason || 'TokenBlox Bot is temporarily limited.') : 'Normal commands are available again.', enabled ? COLORS.yellow : COLORS.green)], ephemeral: true });
    }

    if (interaction.commandName === 'announce') {
      const title = interaction.options.getString('title', true);
      const message = interaction.options.getString('message', true);
      const configured = config?.announcementsChannelId
        ? await interaction.guild.channels.fetch(config.announcementsChannelId).catch(() => null)
        : null;
      const target = interaction.options.getChannel('channel') || configured || interaction.channel;
      if (!target?.isTextBased()) return interaction.reply({ content: 'No valid announcement channel is configured.', ephemeral: true });
      await target.send({ embeds: [embed(title, message)] });
      await sendGuildLog(interaction.guild, config, embed('Announcement posted', '<@' + interaction.user.id + '> posted an announcement in <#' + target.id + '>.', COLORS.navy));
      return interaction.reply({ content: 'Announcement posted in <#' + target.id + '>.', ephemeral: true });
    }

    await interaction.deferReply({ ephemeral: true });

    if (interaction.commandName === 'profile') {
      const username = interaction.options.getString('username') || '';
      const result = await platformReply(
        interaction,
        () => api.profile(username ? '' : interaction.user.id, username)
      );
      if (!result) return;
      const profileUrl = result.profileUrl
        ? new URL(result.profileUrl, WEBSITE_URL).toString()
        : WEBSITE_URL;
      const row = websiteButton(profileUrl, 'Open profile');
      return interaction.editReply({
        embeds: [profileEmbed(result)],
        components: row ? [row] : []
      });
    }

    if (interaction.commandName === 'balance') {
      const result = await platformReply(interaction, () => api.me(interaction.user.id));
      if (!result) return;
      return interaction.editReply({
        embeds: [embed('Your balance', `**${money(result.balanceCents)}**\n\n@${result.username}`)]
      });
    }

    if (interaction.commandName === 'leaderboard') {
      const category = interaction.options.getString('category') || 'earned';
      const result = await platformReply(interaction, () => api.leaderboard(category));
      if (!result) return;

      const rows = Array.isArray(result.players) ? result.players.slice(0, 10) : [];
      const text = rows.length ? rows.map((p, i) => {
        const value = category === 'wins'
          ? `${p.wins || 0} wins`
          : money(category === 'profit' ? p.profitCents : p.earnedCents);
        return `**${i + 1}.** @${p.username} — **${value}**`;
      }).join('\n') : 'No ranked players yet.';

      return interaction.editReply({
        embeds: [embed('TokenBlox Leaderboard', text)]
      });
    }

    if (interaction.commandName === 'matches') {
      const mode = interaction.options.getString('mode') || '';
      const region = interaction.options.getString('region') || '';
      const result = await platformReply(interaction, () => api.matches(mode, region));
      if (!result) return;

      const matches = Array.isArray(result.matches) ? result.matches.slice(0, 8) : [];
      const text = matches.length ? matches.map(m => {
        const creator = m.creator?.username ? `@${m.creator.username}` : 'Unknown';
        return `**${m.mode} · ${m.region}** — ${money(m.entryCents)} entry — ${creator}\n\`${m.id}\``;
      }).join('\n\n') : 'No open matches fit those filters.';

      const row = websiteButton(`${WEBSITE_URL}/matches`, 'Browse matches');
      return interaction.editReply({
        embeds: [embed('Open Matches', text)],
        components: row ? [row] : []
      });
    }

    if (interaction.commandName === 'match') {
      const id = interaction.options.getString('id', true);
      const result = await platformReply(interaction, () => api.match(id));
      if (!result) return;
      const row = websiteButton(`${WEBSITE_URL}/matches/${encodeURIComponent(id)}`, 'Open match');
      return interaction.editReply({
        embeds: [matchEmbed(result)],
        components: row ? [row] : []
      });
    }

    if (interaction.commandName === 'tournaments') {
      const result = await platformReply(interaction, () => api.tournaments());
      if (!result) return;

      const tournaments = Array.isArray(result.tournaments) ? result.tournaments.slice(0, 8) : [];
      const text = tournaments.length ? tournaments.map(t =>
        `**${t.title}**\n${t.mode} · ${t.region} · ${t.joined || 0}/${t.maxPlayers || '?'} joined · ${t.prizeType === 'bonus' ? money(t.prizeCents).replace('Token', 'Bonus Token') : money(t.prizeCents)} prize`
      ).join('\n\n') : 'No tournaments are currently listed.';

      const row = websiteButton(`${WEBSITE_URL}/tournaments`, 'View tournaments');
      return interaction.editReply({
        embeds: [embed('Tournaments', text)],
        components: row ? [row] : []
      });
    }
  } catch (err) {
    console.error(err);
    const payload = { content: 'Something went wrong while running that command.', ephemeral: true };
    if (interaction.deferred || interaction.replied) {
      await interaction.editReply(payload).catch(() => {});
    } else {
      await interaction.reply(payload).catch(() => {});
    }
  }
});

async function registerCommands() {
  const rest = new REST({ version: '10' }).setToken(TOKEN);

  if (GUILD_ID) {
    await rest.put(Routes.applicationGuildCommands(CLIENT_ID, GUILD_ID), { body: commands });
    console.log(`Registered ${commands.length} commands in test server ${GUILD_ID}.`);
  } else {
    await rest.put(Routes.applicationCommands(CLIENT_ID), { body: commands });
    console.log(`Registered ${commands.length} global commands.`);
  }
}

process.on('SIGINT', () => {
  console.log('Shutting down TokenBlox Bot...');
  client.destroy();
  process.exit(0);
});

process.on('SIGTERM', () => {
  client.destroy();
  process.exit(0);
});

(async () => {
  await registerCommands();
  await client.login(TOKEN);
})().catch(err => {
  console.error(err);
  process.exit(1);
});
