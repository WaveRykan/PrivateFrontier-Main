'use strict';
// A fake Discord server (guild) for driving the real src/index.js in tests, built on the channel
// and message stand-ins of mock-discord.js. It adds what the ticket code uses: a guild with roles,
// members and the bot's own permissions, text rooms with names and permission overwrites,
// channel creation, message events and button / menu / modal interactions. Payloads made with
// discord.js builders are turned into plain JSON (as Discord would receive them), which also runs
// the builders' own validation. Nothing reaches Discord.
const { PermissionFlagsBits } = require('discord.js');
const { createMockDiscord } = require('./mock-discord');

const BIT_NAMES = ['ViewChannel', 'SendMessages', 'ReadMessageHistory', 'EmbedLinks', 'AttachFiles', 'ManageChannels'];
const bitsToNames = (bits) => BIT_NAMES.filter((n) => (BigInt(bits || 0n) & PermissionFlagsBits[n]) === PermissionFlagsBits[n]);

// What Discord would receive: builders serialised (and validated), files kept apart.
function plain(payload) {
  if (payload && typeof payload.toJSON === 'function') return { ...payload.toJSON(), files: [] }; // a builder itself (a modal)
  const { files, ...rest } = payload || {};
  const out = JSON.parse(JSON.stringify(rest));
  out.files = (files || []).map((f) => ({ name: f.name, data: Buffer.isBuffer(f.attachment) ? f.attachment : null }));
  return out;
}
// Every visible text of a reply or message (content, embed titles, descriptions and fields).
function textOf(p) {
  if (!p) return '';
  const parts = [p.content || ''];
  for (const e of p.embeds || []) parts.push(e.title || '', e.description || '', ...(e.fields || []).map((f) => f.name + ': ' + f.value));
  return parts.join('\n');
}
const buttonsOf = (p) => (p?.components || []).flatMap((r) => r.components || []).map((c) => ({ customId: c.custom_id || null, label: c.label, disabled: Boolean(c.disabled) }));

function createGuild({ id, ownerId, roleIds = [] }) {
  const discord = createMockDiscord();
  const BOT_ID = discord.BOT_ID;
  const log = [];
  const members = new Map(); // userId → { roles: Set, manageGuild, name }
  const banned = new Map(); // userId → reason (Discord server bans)
  const guild = {
    id, ownerId, name: 'TokenBlox Test',
    botLacksManageChannels: false,
    botLacksBanMembers: false,
    banned,
    // Ban list reads and unbans, as discord.js' GuildBanManager / GuildMemberManager answer them.
    bans: {
      async fetch(q) {
        if (guild.botLacksBanMembers) throw discord.apiError(50013, 'Missing Permissions');
        const uid = String(q?.user ?? q);
        if (!banned.has(uid)) throw discord.apiError(10026, 'Unknown Ban');
        return { user: { id: uid, tag: 'user' + uid.slice(-4) }, reason: banned.get(uid) };
      }
    },
    roles: { everyone: { id }, cache: new Map([[id, { id }], ...roleIds.map((r) => [r, { id: r }])]) },
    members: {
      me: { id: BOT_ID, permissions: { has: (bit) => !(guild.botLacksManageChannels && bit === PermissionFlagsBits.ManageChannels) } },
      async fetchMe() { return guild.members.me; },
      async fetch(uid) { if (!members.has(String(uid))) throw discord.apiError(10007, 'Unknown Member'); return { id: String(uid), bannable: true }; },
      async ban(uid, { reason = '' } = {}) { if (guild.botLacksBanMembers) throw discord.apiError(50013, 'Missing Permissions'); banned.set(String(uid), reason); members.delete(String(uid)); log.push(['ban', String(uid)]); },
      async unban(uid) {
        if (guild.botLacksBanMembers) throw discord.apiError(50013, 'Missing Permissions');
        if (!banned.has(String(uid))) throw discord.apiError(10026, 'Unknown Ban');
        banned.delete(String(uid)); log.push(['unban', String(uid)]);
        return { id: String(uid) };
      }
    },
    channels: {
      fetch: (cid) => discord.client.channels.fetch(cid),
      async create(opts) {
        if (guild.failCreate) { const e = guild.failCreate; guild.failCreate = null; throw e; }
        const ch = textRoom(nextRoomId(), { name: opts.name, parentId: opts.parent || null, topic: opts.topic || '' });
        for (const ow of opts.permissionOverwrites || []) ch.permissionOverwrites.cache.set(String(ow.id), { id: String(ow.id), type: ow.type, allow: new Set(bitsToNames(ow.allow)), deny: new Set(bitsToNames(ow.deny)) });
        log.push(['create-channel', ch.id, ch.name]);
        return ch;
      }
    }
  };
  let roomSeq = 0;
  const nextRoomId = () => String(720000000000000000n + BigInt(++roomSeq));

  function textRoom(cid, { name, parentId = null, topic = '' } = {}) {
    const ch = discord.addChannel(cid, { name, parentId, topic, type: 0, guildId: id });
    ch.isTextBased = () => true;
    ch.isThread = () => false;
    ch.botBlocked = false;
    // For @everyone: whether its overwrite here hides the room. For anyone else: the bot's access.
    ch.permissionsFor = (target) => (String(target?.id ?? target) === String(id)
      ? { has: (bit) => bit !== PermissionFlagsBits.ViewChannel || !ch.permissionOverwrites.cache.get(String(id))?.deny.has('ViewChannel') }
      : { has: () => !ch.botBlocked });
    ch.setName = async (n) => { ch.name = n; log.push(['rename', cid, n]); return ch; };
    const cache = new Map();
    ch.permissionOverwrites = {
      cache,
      async edit(target, perms, opts = {}) {
        const key = String(target);
        const cur = cache.get(key) || { id: key, type: opts.type, allow: new Set(), deny: new Set() };
        for (const [k, v] of Object.entries(perms)) {
          cur.allow.delete(k); cur.deny.delete(k);
          if (v === true) cur.allow.add(k); else if (v === false) cur.deny.add(k);
        }
        cache.set(key, cur);
        log.push(['overwrite', cid, key]);
      },
      async delete(target) { cache.delete(String(target)); log.push(['overwrite-delete', cid, String(target)]); }
    };
    ch.messages.delete = async (mid) => { ch.msgs.delete(String(mid)); };
    // Builders → JSON for every message the bot sends or edits.
    const rawSend = ch.send;
    ch.send = async (payload) => {
      const m = await rawSend(plain(payload));
      m.files = m.payload.files;
      const rawEdit = m.edit;
      m.edit = (p) => rawEdit(plain(p));
      return m;
    };
    return ch;
  }

  function member(userId, { roles = [], manageGuild = false, name = null } = {}) {
    members.set(String(userId), { roles: new Set(roles), manageGuild, name: name || 'user' + String(userId).slice(-4) });
  }

  // Simplified Discord permission resolution for one room: @everyone, then roles (deny, then
  // allow), then the member's own entry. The server owner sees everything.
  function can(room, userId, perm = 'ViewChannel') {
    if (String(userId) === String(ownerId)) return true;
    const ow = room.permissionOverwrites.cache;
    let allowed = true; // @everyone can see channels by default in this server
    const every = ow.get(String(id));
    if (every?.deny.has(perm)) allowed = false;
    if (every?.allow.has(perm)) allowed = true;
    const roles = [...(members.get(String(userId))?.roles || [])];
    if (roles.some((r) => ow.get(r)?.deny.has(perm))) allowed = false;
    if (roles.some((r) => ow.get(r)?.allow.has(perm))) allowed = true;
    const own = ow.get(String(userId));
    if (own?.deny.has(perm)) allowed = false;
    if (own?.allow.has(perm)) allowed = true;
    return allowed;
  }

  const dms = [];
  const users = {
    async fetch(userId) {
      const m = members.get(String(userId));
      return { id: String(userId), username: m?.name || 'user' + String(userId).slice(-4), globalName: null, avatar: null, async send(p) { dms.push({ to: String(userId), payload: plain(p) }); } };
    }
  };

  let seq = 0;
  // A button press, menu choice or modal submit by a member, in a room (and on a message).
  // kind 'command' is a slash command: customId is the command name, `sub` its subcommand and
  // `options` its values (channels and roles as objects with an id).
  function interaction(kind, customId, userId, { channel = null, message = null, values = [], fields = {}, sub = null, options = {} } = {}) {
    const m = members.get(String(userId)) || { roles: new Set(), manageGuild: false, name: 'user' + String(userId).slice(-4) };
    const i = {
      id: 'ix' + (++seq), customId, guildId: id, guild, channel, channelId: channel?.id || null, message, values,
      user: { id: String(userId), username: m.name, globalName: null, bot: false },
      member: { roles: { cache: m.roles }, displayName: m.name },
      memberPermissions: { has: (bit) => Boolean(m.manageGuild && bit === PermissionFlagsBits.ManageGuild) },
      deferred: false, replied: false, replies: [], modal: null,
      inGuild: () => true,
      isButton: () => kind === 'button', isStringSelectMenu: () => kind === 'select', isModalSubmit: () => kind === 'modal',
      isChatInputCommand: () => kind === 'command', isAutocomplete: () => false, isRepliable: () => true,
      commandName: kind === 'command' ? customId : undefined,
      options: { getSubcommand: () => sub, getChannel: (k) => options[k] || null, getRole: (k) => options[k] || null, getString: (k) => (options[k] ?? null), getUser: (k) => options[k] || null, getInteger: (k) => (options[k] ?? null) },
      fields: { getTextInputValue: (k) => { if (!(k in fields)) throw new Error('no field ' + k); return String(fields[k]); } },
      async reply(p) { i.replied = true; i.replies.push(plain(p)); },
      async deferReply() { i.deferred = true; },
      async editReply(p) { i.replies.push(plain(p)); },
      async deferUpdate() { i.deferred = true; },
      async update(p) { i.replied = true; i.replies.push(plain(p)); },
      async followUp(p) { i.replies.push(plain(p)); },
      async showModal(modal) { i.replied = true; i.modal = plain(modal); },
      last() { return i.replies[i.replies.length - 1] || null; },
      text() { return textOf(i.last()); }
    };
    return i;
  }

  let msgSeq = 0;
  // A message a member writes in a room (the shape the messageCreate handler reads).
  function userMessage(room, userId, content, attachments = []) {
    const m = members.get(String(userId));
    return {
      id: String(730000000000000000n + BigInt(++msgSeq)), content, guild,
      channel: room, channelId: room.id,
      author: { id: String(userId), bot: false, username: m?.name || 'user', globalName: null },
      member: { displayName: m?.name || 'user' },
      attachments: new Map(attachments.map((a) => [a.id, a]))
    };
  }

  return { discord, guild, BOT_ID, textRoom, member, can, users, dms, interaction, userMessage, log, messagesIn: discord.messagesIn, channels: discord.channels, apiError: discord.apiError };
}

module.exports = { createGuild, plain, textOf, buttonsOf };
