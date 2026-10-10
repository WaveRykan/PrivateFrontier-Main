// A tiny stand-in for the parts of discord.js the sync modules use: channels, messages
// (send, fetch, edit, delete) and button interactions. Nothing reaches Discord.
const BOT_ID = '700000000000000001';
let seq = 800000000000000000n;
const nextId = () => String(++seq);
const apiError = (code, message) => Object.assign(new Error(message), { code, status: code === 10008 || code === 10003 ? 404 : 403 });

function createMockDiscord() {
  const channels = new Map();
  const log = [];
  function toComponents(payload) {
    return (payload.components || []).map((r) => ({ components: (r.components || []).map((c) => ({ customId: c.custom_id || null, url: c.url || null, disabled: Boolean(c.disabled), label: c.label })) }));
  }
  function addChannel(id, extra = {}) {
    const msgs = new Map();
    const ch = {
      id, msgs, failSend: null, archived: false, deleted: false, ...extra,
      threads: {
        async create(opts) {
          if (ch.failThreads) throw ch.failThreads;
          const th = addChannel(nextId(), { parentId: id, name: opts.name, type: opts.type, invitable: opts.invitable, autoArchiveDuration: opts.autoArchiveDuration });
          log.push(['thread', id, th.id]);
          return th;
        }
      },
      members: Object.assign(new Set(), { async add(userId) { ch.memberIds.add(userId); } }),
      memberIds: new Set(),
      async setArchived(v) { ch.archived = Boolean(v); },
      async delete() { channels.delete(id); ch.deleted = true; log.push(['delete-channel', id]); },
      async send(payload) {
        if (ch.failSend) { const e = ch.failSend; ch.failSend = null; throw e; }
        const m = message(id, payload); msgs.set(m.id, m); log.push(['send', id, m.id]); return m;
      },
      messages: {
        async fetch(q) {
          if (typeof q === 'string') { const m = msgs.get(q); if (!m) throw apiError(10008, 'Unknown Message'); return m; }
          return new Map([...msgs].slice(-(q?.limit || 50)));
        }
      }
    };
    channels.set(id, ch);
    return ch;
  }
  function message(channelId, payload) {
    const m = {
      id: nextId(), channelId, author: { id: BOT_ID }, payload, components: toComponents(payload), embeds: payload.embeds || [], edits: 0,
      async edit(p) { if (!channels.get(channelId).msgs.has(m.id)) throw apiError(10008, 'Unknown Message'); m.payload = p; m.components = toComponents(p); m.embeds = p.embeds || []; m.edits++; log.push(['edit', channelId, m.id]); return m; },
      async delete() { channels.get(channelId).msgs.delete(m.id); log.push(['delete', channelId, m.id]); }
    };
    return m;
  }
  const client = {
    user: { id: BOT_ID },
    channels: { async fetch(id) { const ch = channels.get(id); if (!ch) throw apiError(10003, 'Unknown Channel'); return ch; } }
  };
  // A button press by a Discord user (only that user sees the reply).
  function press(customId, userId, { guildId = '600000000000000001', channelId = null } = {}) {
    const i = {
      customId, user: { id: userId }, guildId, channelId, values: [], deferred: null, reply: null,
      isButton: () => true, isStringSelectMenu: () => false,
      async deferReply(opts) { i.deferred = opts; },
      async editReply(p) { i.reply = p; }
    };
    return i;
  }
  const messagesIn = (id) => [...(channels.get(id)?.msgs.values() || [])];
  return { client, addChannel, channels, press, messagesIn, log, apiError, BOT_ID };
}
module.exports = { createMockDiscord };
