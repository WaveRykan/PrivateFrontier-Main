// Private tournament alerts inside the server (never DMs). The website decides which player
// gets which alert and what it says; this module only creates the player's private thread,
// posts the alerts it is given, deletes them when they expire (15 minutes) and reports back.
const PRIVATE_THREAD = 12; // ChannelType.PrivateThread
const UNKNOWN_CHANNEL = 10003, UNKNOWN_MESSAGE = 10008;
const WEEK_MINUTES = 10080; // threads archive after a quiet week and reopen on the next alert

function createAlertSender({ client, api, log = console }) {
  const send = (path, body) => api.request(path, { method: 'POST', body: JSON.stringify(body || {}) });
  const info = (err) => ({ code: String(err?.code ?? err?.status ?? 'error'), message: String(err?.message || err).slice(0, 200) });
  const gone = (err) => [UNKNOWN_CHANNEL, UNKNOWN_MESSAGE].includes(Number(err?.code));

  async function createThread(t) {
    let thread = null;
    try {
      const parent = await client.channels.fetch(t.parentChannelId);
      if (!parent?.threads?.create) throw Object.assign(new Error('The alerts channel cannot hold private threads (it must be a normal text channel).'), { code: 'not_text' });
      thread = await parent.threads.create({ name: t.name, type: PRIVATE_THREAD, invitable: false, autoArchiveDuration: WEEK_MINUTES, reason: 'TokenBlox private tournament alerts' });
      await thread.members.add(t.discordUserId);
      await thread.send({ content: '<@' + t.discordUserId + '>', allowedMentions: { users: [t.discordUserId] }, embeds: [{ title: '🔔 Your private TokenBlox alerts', description: 'Only you and TokenBlox staff can see this thread.\nMatch-ready alerts, Roblox server links and deadline reminders appear here and mention you. Each alert disappears 15 minutes after it is sent.\nYou can always check your match with ⚔️ My Tournament Match.', color: 0x2f7bff }] });
      await send('/api/bot/discord/threads/' + encodeURIComponent(t.userId) + '/created', { threadId: thread.id, parentId: t.parentChannelId });
      return { ok: true, threadId: thread.id };
    } catch (err) {
      log.error('[discord alerts] thread failed for', t.userId, err?.message || err);
      if (thread) await thread.delete().catch(() => {});
      await send('/api/bot/discord/threads/' + encodeURIComponent(t.userId) + '/failed', info(err)).catch(() => {});
      return { ok: false };
    }
  }
  async function deleteThread(d) {
    try {
      const thread = await client.channels.fetch(d.threadId);
      await thread.delete('Player turned TokenBlox alerts off');
    } catch (err) { if (!gone(err)) { log.error('[discord alerts] could not delete thread', d.threadId, err?.message || err); return { ok: false }; } }
    await send('/api/bot/discord/threads/' + encodeURIComponent(d.userId) + '/deleted', {}).catch(() => {});
    return { ok: true };
  }
  async function sendAlert(a) {
    try {
      const thread = await client.channels.fetch(a.threadId);
      if (thread.archived && thread.setArchived) await thread.setArchived(false, 'New TokenBlox alert');
      const msg = await thread.send(a.message);
      await send('/api/bot/discord/alerts/' + encodeURIComponent(a.id) + '/sent', { messageId: msg.id, deleteAt: a.deleteAt });
      return { ok: true };
    } catch (err) {
      log.error('[discord alerts] alert failed', a.id, err?.message || err);
      await send('/api/bot/discord/alerts/' + encodeURIComponent(a.id) + '/failed', info(err)).catch(() => {});
      return { ok: false };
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
