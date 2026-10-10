// Giveaway and tournament announcements. TokenBlox decides what every announcement says
// (lib/discord.js on the website); this module only posts or edits the message it is given
// and reports back. Nothing here needs discord.js itself, so tests can pass a mock client.
//
// Posting is protected against duplicates: the website hands out a short lease, only the
// lease holder can link its message, and after a crash (posted but not linked) the next
// attempt finds the bot's own message in the channel instead of posting a second one.

// Discord error codes we treat specially.
const UNKNOWN_MESSAGE = 10008;

function createAnnouncer({ client, api, log = console }) {
  const send = (path, body) => api.request(path, { method: 'POST', body: JSON.stringify(body || {}) });
  const base = (kind, id) => '/api/bot/discord/announce/' + encodeURIComponent(kind) + '/' + encodeURIComponent(id) + '/';
  const errInfo = (err) => ({ code: String(err?.code ?? err?.status ?? 'error'), message: String(err?.message || err).slice(0, 200), retryAfterMs: Number(err?.retryAfter || 0) || undefined });

  async function channel(id) {
    const ch = await client.channels.fetch(id);
    if (!ch || typeof ch.send !== 'function') { const e = new Error('Channel ' + id + ' is not a text channel the bot can post in.'); e.code = 'not_text'; throw e; }
    return ch;
  }
  // The bot's own message for this item, if an earlier attempt posted it without linking.
  async function findOwn(ch, id) {
    const recent = await ch.messages.fetch({ limit: 50 }).catch(() => null);
    if (!recent) return null;
    const me = client.user?.id;
    for (const m of recent.values()) {
      if (me && m.author?.id !== me) continue;
      const rows = m.components || [];
      const hit = rows.some((r) => (r.components || []).some((c) => String(c.customId || c.custom_id || '').endsWith(':' + id)));
      if (hit) return m;
    }
    return null;
  }

  async function post(p) {
    let msg = null;
    try {
      const ch = await channel(p.channelId);
      if (p.recover) {
        msg = await findOwn(ch, p.id);
        if (msg) await msg.edit(p.message);
      }
      if (!msg) msg = await ch.send(p.message);
    } catch (err) {
      log.error('[discord announce] post failed for', p.kind, p.id, err?.message || err);
      await send(base(p.kind, p.id) + 'failed', { stage: 'post', ...errInfo(err) }).catch(() => {});
      return { ok: false };
    }
    try {
      await send(base(p.kind, p.id) + 'link', { token: p.token, channelId: p.channelId, messageId: msg.id, hash: p.hash });
    } catch (err) {
      if (err?.status === 409) {
        // Someone else's copy is the announcement: remove ours.
        await msg.delete().catch(() => {});
        return { ok: false, duplicate: true };
      }
      // Network trouble: the message stays; the next attempt finds it (recover) and links it.
      log.error('[discord announce] link failed for', p.kind, p.id, err?.message || err);
      return { ok: false };
    }
    if (p.replace) {
      // Moving from the test channel to the live one: remove the old copy.
      const old = await client.channels.fetch(p.replace.channelId).catch(() => null);
      const oldMsg = old?.messages ? await old.messages.fetch(p.replace.messageId).catch(() => null) : null;
      if (oldMsg) await oldMsg.delete().catch(() => {});
    }
    return { ok: true, messageId: msg.id };
  }

  async function edit(e) {
    try {
      const ch = await channel(e.channelId);
      const msg = await ch.messages.fetch(e.messageId);
      await msg.edit(e.message);
    } catch (err) {
      if (Number(err?.code) === UNKNOWN_MESSAGE) {
        await send(base(e.kind, e.id) + 'missing', { messageId: e.messageId }).catch(() => {});
        return { ok: false, missing: true };
      }
      log.error('[discord announce] edit failed for', e.kind, e.id, err?.message || err);
      await send(base(e.kind, e.id) + 'failed', { stage: 'edit', ...errInfo(err) }).catch(() => {});
      return { ok: false };
    }
    await send(base(e.kind, e.id) + 'edited', { messageId: e.messageId, hash: e.hash, final: e.final }).catch(() => {});
    return { ok: true };
  }

  // One outbox round. Items run one after another: Discord allows 5 messages per 5 seconds
  // per channel and discord.js queues anything faster, so this never floods a channel.
  async function run(box) {
    if (!box || box.mode === 'off') return { posted: 0, edited: 0 };
    let posted = 0, edited = 0;
    for (const p of box.posts || []) if ((await post(p)).ok) posted++;
    for (const e of box.edits || []) if ((await edit(e)).ok) edited++;
    return { posted, edited };
  }

  return { run, post, edit };
}

module.exports = { createAnnouncer, UNKNOWN_MESSAGE };
