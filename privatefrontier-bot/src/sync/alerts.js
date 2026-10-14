// Private tournament alerts inside the server (never DMs). The website decides which player
// gets which alert and what it says; this module only creates the player's private thread,
// posts the alerts it is given, deletes them when they expire (15 minutes) and reports back.
const PRIVATE_THREAD = 12; // ChannelType.PrivateThread
const ANNOUNCEMENT_CHANNEL = 5; // ChannelType.GuildAnnouncement: Discord allows no private threads there
const UNKNOWN_CHANNEL = 10003, UNKNOWN_MESSAGE = 10008;
const WEEK_MINUTES = 10080; // threads archive after a quiet week and reopen on the next alert

function createAlertSender({ client, api, log = console }) {
  const send = (path, body) => api.request(path, { method: 'POST', body: JSON.stringify(body || {}) });
  const info = (err) => ({ code: String(err?.code ?? err?.status ?? 'error'), message: String(err?.message || err).slice(0, 200) });
  const gone = (err) => [UNKNOWN_CHANNEL, UNKNOWN_MESSAGE].includes(Number(err?.code));
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  async function createThread(t) {
    let thread = null;
    try {
      const parent = await client.channels.fetch(t.parentChannelId);
      if (parent?.type === ANNOUNCEMENT_CHANNEL) throw Object.assign(new Error('The tournaments channel is an Announcement Channel, which cannot hold private threads: set a normal text channel as the Tournament alerts channel (Admin → Platform → Discord announcements).'), { code: 'announcement_channel' });
      if (!parent?.threads?.create) throw Object.assign(new Error('The alerts channel cannot hold private threads (it must be a normal text channel).'), { code: 'not_text' });
      thread = await parent.threads.create({ name: t.name, type: PRIVATE_THREAD, invitable: false, autoArchiveDuration: WEEK_MINUTES, reason: 'TokenBlox private tournament alerts' });
      await thread.members.add(t.discordUserId);
      const intro = t.moved
        ? 'Your TokenBlox alerts moved to the official tournament channel. You don\'t need to set anything up again.\nOnly you and TokenBlox staff can see this thread. Match-ready alerts, Roblox server links and deadline reminders appear here and mention you. Each alert disappears 15 minutes after it is sent.'
        : 'Only you and TokenBlox staff can see this thread.\nMatch-ready alerts, Roblox server links and deadline reminders appear here and mention you. Each alert disappears 15 minutes after it is sent.\nYou can always check your match with ⚔️ My Tournament Match.';
      await thread.send({ content: '<@' + t.discordUserId + '>', allowedMentions: { users: [t.discordUserId] }, embeds: [{ title: '🔔 Your private TokenBlox alerts', description: intro, color: 0x2f7bff }] });
    } catch (err) {
      log.error('[discord alerts] thread failed for', t.userId, err?.message || err);
      if (thread) await thread.delete().catch(() => {});
      await send('/api/bot/discord/threads/' + encodeURIComponent(t.userId) + '/failed', info(err)).catch(() => {});
      return { ok: false };
    }
    // Made: confirm it (a few tries, so one lost answer does not cost the thread). A refusal (the
    // website no longer wants it, e.g. alerts were turned off) or three unanswered tries remove
    // it, so the player never keeps a thread the website does not know about.
    for (let attempt = 1; ; attempt++) {
      try { await send('/api/bot/discord/threads/' + encodeURIComponent(t.userId) + '/created', { threadId: thread.id, parentId: t.parentChannelId }); return { ok: true, threadId: thread.id }; }
      catch (err) {
        if (err?.status === 409 || err?.status === 404 || attempt >= 3) {
          if (err?.status !== 409 && err?.status !== 404) log.error('[discord alerts] thread made but not confirmed; removing it so the website can ask again', t.userId, err?.message || err);
          await thread.delete('TokenBlox alert thread not needed').catch(() => {});
          return { ok: false };
        }
        await wait(250 * attempt);
      }
    }
  }
  async function deleteThread(d) {
    try {
      const thread = await client.channels.fetch(d.threadId);
      await thread.delete(d.reason || 'Player turned TokenBlox alerts off');
    } catch (err) { if (!gone(err)) { log.error('[discord alerts] could not delete thread', d.threadId, err?.message || err); return { ok: false }; } }
    await send('/api/bot/discord/threads/' + encodeURIComponent(d.userId) + '/deleted', { threadId: d.threadId }).catch(() => {});
    return { ok: true };
  }
  // Each alert carries its id in the embed footer ("… · dal_…"). If the website never heard that
  // an alert was sent (lost answer, crash, restart), the next try finds the bot's own copy in the
  // thread instead of posting a second one that would never be deleted.
  const carries = (m, id) => (m.embeds || m.payload?.embeds || []).some((e) => String(e?.footer?.text || e?.footer || '').endsWith(' · ' + id));
  async function findOwnAlert(thread, id) {
    const recent = await thread.messages.fetch({ limit: 50 }).catch(() => null);
    if (!recent) return null;
    const me = client.user?.id;
    for (const m of recent.values()) if ((!me || m.author?.id === me) && carries(m, id)) return m;
    return null;
  }
  async function sendAlert(a) {
    let msg = null;
    try {
      const thread = await client.channels.fetch(a.threadId);
      if (thread.archived && thread.setArchived) await thread.setArchived(false, 'New TokenBlox alert');
      msg = await findOwnAlert(thread, a.id) || await thread.send(a.message);
    } catch (err) {
      log.error('[discord alerts] alert failed', a.id, err?.message || err);
      await send('/api/bot/discord/alerts/' + encodeURIComponent(a.id) + '/failed', info(err)).catch(() => {});
      return { ok: false };
    }
    // Posted: confirm it (a few tries). Never report a failure for an alert that is in the thread.
    for (let attempt = 1; ; attempt++) {
      try { await send('/api/bot/discord/alerts/' + encodeURIComponent(a.id) + '/sent', { messageId: msg.id, deleteAt: a.deleteAt }); return { ok: true }; }
      catch (err) {
        if (attempt >= 3) { log.error('[discord alerts] posted but not confirmed yet', a.id, err?.message || err); return { ok: false, unconfirmed: true }; }
        await wait(250 * attempt);
      }
    }
  }
  async function deleteAlert(d) {
    try {
      const thread = await client.channels.fetch(d.threadId);
      const msg = await thread.messages.fetch(d.messageId);
      await msg.delete();
    } catch (err) { if (!gone(err)) { log.error('[discord alerts] could not delete alert', d.id, err?.message || err); return { ok: false }; } }
    await send('/api/bot/discord/alerts/' + encodeURIComponent(d.id) + '/deleted', {}).catch(() => {});
    return { ok: true };
  }
  async function run(box) {
    const done = { threads: 0, removed: 0, alerts: 0, deleted: 0 };
    if (!box || box.mode === 'off') return done;
    for (const t of box.threads || []) if ((await createThread(t)).ok) done.threads++;
    for (const d of box.threadDeletes || []) if ((await deleteThread(d)).ok) done.removed++;
    for (const a of box.alerts || []) if ((await sendAlert(a)).ok) done.alerts++;
    for (const d of box.alertDeletes || []) if ((await deleteAlert(d)).ok) done.deleted++;
    return done;
  }
  return { run, createThread, deleteThread, sendAlert, deleteAlert };
}
module.exports = { createAlertSender, PRIVATE_THREAD };
