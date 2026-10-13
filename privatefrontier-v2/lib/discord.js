// Discord sync (docs/discord/DESIGN.md §2). TokenBlox is the only engine: this module decides
// what the Discord announcements should look like and answers button presses; TokenBlox Bot
// only draws what it is given and reports back. Nothing here talks to Discord directly and
// nothing waits for Discord, so a Discord outage never blocks the website.
//
// How announcements stay in sync: each giveaway (and later each tournament) carries a
// `discord` block { channelId, messageId, hash, lease, ... }. The outbox renders the current
// message, compares its hash with the last one the bot confirmed, and hands out only what is
// missing or out of date. Many quick changes (50 entries in 10 seconds) become one edit.
// Posting uses a short lease so two bot processes can never post the same item twice, and a
// bot that crashed between posting and confirming finds its own message instead of reposting.
const crypto = require('crypto');
const { now, audit } = require('./store');

// The new TokenBlox server's #giveaways and #tournaments (both Discord Announcement Channels, which
// take the same posts, edits and buttons as text channels). A saved setting always wins.
const DEFAULT_CHANNELS = { giveaways: '1559509921131794512', tournaments: '1559462753742102618' };
// The old server's built-in channels. saveSettings always stored the defaults, so a saved setting
// equal to one of these is the old default, not an owner choice: it moves to the new one
// (moveOldDefaults, run by normalizeDb).
const OLD_DEFAULT_CHANNELS = { giveaways: '1558381352829591592', tournaments: '1558381305996124212' };
function moveOldDefaults(db) {
  const s = db.settings && db.settings.discord;
  if (!s || typeof s !== 'object') return false;
  const moved = {};
  if (s.giveawayChannelId === OLD_DEFAULT_CHANNELS.giveaways) { s.giveawayChannelId = DEFAULT_CHANNELS.giveaways; moved.giveawayChannelId = DEFAULT_CHANNELS.giveaways; }
  if (s.tournamentChannelId === OLD_DEFAULT_CHANNELS.tournaments) { s.tournamentChannelId = DEFAULT_CHANNELS.tournaments; moved.tournamentChannelId = DEFAULT_CHANNELS.tournaments; }
  if (!Object.keys(moved).length) return false;
  audit(db, { action: 'discord_default_channels_moved', targetType: 'platform', targetId: 'discord', before: OLD_DEFAULT_CHANNELS, after: moved, reason: 'The old server\'s default channels were replaced by the new server\'s.' });
  return true;
}
const MODES = ['off', 'test', 'live'];
const SNOWFLAKE = /^\d{15,25}$/;
const testMs = (name, dflt) => (process.env.NODE_ENV !== 'production' && /^\d+$/.test(process.env[name] || '') ? Number(process.env[name]) : dflt);
const LEASE_MS = testMs('PF_TEST_DISCORD_LEASE_MS', 60 * 1000);
// At most one edit per announcement every 10 s (tests may shorten it outside production).
const EDIT_GAP_MS = testMs('PF_TEST_DISCORD_EDIT_GAP_MS', 10 * 1000);
const KEEP_EDITING_MS = 14 * 86400000; // finished items keep their final edit for two weeks
const COLORS = { open: 0x2f7bff, ended: 0x26c281, cancelled: 0x8a8f98, warn: 0xf5a524, error: 0xe5484d, info: 0x2f7bff };

const siteUrl = (p = '/') => String(process.env.PUBLIC_URL || 'https://tokenblox.site').replace(/\/+$/, '') + p;
const ts = (iso, style = 'R') => { const t = Math.floor(Date.parse(iso || '') / 1000); return Number.isFinite(t) ? '<t:' + t + ':' + style + '>' : '—'; };
const clip = (text, max) => { const t = String(text || ''); return t.length > max ? t.slice(0, max - 1) + '…' : t; };
const hashOf = (msg) => crypto.createHash('sha256').update(JSON.stringify(msg)).digest('hex').slice(0, 24);

// ---------------- owner settings ----------------
function settings(db) {
  const s = (db.settings && db.settings.discord) || {};
  return {
    mode: MODES.includes(s.mode) ? s.mode : 'off',
    testChannelId: SNOWFLAKE.test(String(s.testChannelId || '')) ? String(s.testChannelId) : '',
    giveawayChannelId: SNOWFLAKE.test(String(s.giveawayChannelId || '')) ? String(s.giveawayChannelId) : DEFAULT_CHANNELS.giveaways,
    tournamentChannelId: SNOWFLAKE.test(String(s.tournamentChannelId || '')) ? String(s.tournamentChannelId) : DEFAULT_CHANNELS.tournaments,
    // Where players' private tournament alert threads live in Live mode. Discord has no private
    // threads in Announcement Channels, so with an announcement tournaments channel this must be a
    // normal text channel; empty = the tournaments channel (as before).
    alertChannelId: SNOWFLAKE.test(String(s.alertChannelId || '')) ? String(s.alertChannelId) : '',
    changedAt: s.changedAt || null, changedBy: s.changedBy || null
  };
}
function saveSettings(db, owner, body) {
  if (!require('./roles').isOwner(owner)) return { error: 'Only the owner can change the Discord settings.' };
  const mode = String(body.mode || 'off');
  if (!MODES.includes(mode)) return { error: 'Choose Off, Test channel or Live.' };
  const ids = {};
  for (const k of ['testChannelId', 'giveawayChannelId', 'tournamentChannelId', 'alertChannelId']) {
    const v = String(body[k] || '').trim();
    if (v && !SNOWFLAKE.test(v)) return { error: 'Channel IDs are long numbers (right-click the channel in Discord → Copy Channel ID).' };
    ids[k] = v;
  }
  if (mode === 'test' && !ids.testChannelId) return { error: 'Enter the private test channel ID first.' };
  const before = settings(db);
  db.settings.discord = { mode, testChannelId: ids.testChannelId, giveawayChannelId: ids.giveawayChannelId || DEFAULT_CHANNELS.giveaways, tournamentChannelId: ids.tournamentChannelId || DEFAULT_CHANNELS.tournaments, alertChannelId: ids.alertChannelId, changedAt: now(), changedBy: owner.id };
  audit(db, { actorUserId: owner.id, action: 'discord_settings_updated', targetType: 'platform', targetId: 'discord', before, after: settings(db) });
  return { ok: true };
}
// Where an announcement of this kind goes right now ('' = not posted).
function channelFor(db, kind) {
  const s = settings(db);
  if (s.mode === 'off') return '';
  if (s.mode === 'test') return s.testChannelId;
  return kind === 'tournament' ? s.tournamentChannelId : s.giveawayChannelId;
}

// ---------------- message builders (plain Discord API JSON) ----------------
const button = (label, customId, { style = 1, emoji = null, disabled = false } = {}) => ({ type: 2, style, label, custom_id: customId, ...(emoji ? { emoji: { name: emoji } } : {}), disabled: Boolean(disabled) });
const linkButton = (label, url, emoji = null) => ({ type: 2, style: 5, label, url, ...(emoji ? { emoji: { name: emoji } } : {}) });
const row = (...components) => ({ type: 1, components: components.filter(Boolean) });
// A private (ephemeral) reply. The bot adds the ephemeral flag.
function reply(title, lines, { color = COLORS.info, buttons = [], selects = null } = {}) {
  const components = [];
  if (selects) components.push(row(selects));
  if (buttons.length) components.push(row(...buttons));
  return { embeds: [{ title: clip(title, 256), description: clip(lines.filter((l) => l !== null && l !== undefined).join('\n'), 4000), color }], components };
}
const nameOf = (db, uid) => { const u = (db.users || []).find((x) => x.id === uid); return u ? '@' + (u.username || 'player') : '@player'; };

function giveawayMessage(db, g) {
  const G = require('./giveaways');
  const type = G.typeOf(g), open = g.status === 'open';
  const status = open ? '🟢 Open' : g.status === 'cancelled' ? '⛔ Cancelled' : '🏁 Ended';
  const fields = [
    { name: 'Prize', value: clip(G.prizeText(g) + (type === 'giftcard' || type === 'cash' ? ' · $' + (g.prizeCents / 100).toFixed(2) + ' value' : '') + (g.winnerCount > 1 ? ' each' : ''), 1024), inline: true },
    { name: 'Prize type', value: G.PRIZE_LABEL[type], inline: true },
    { name: 'Number of winners', value: String(g.winnerCount), inline: true },
    { name: 'Participants', value: String(g.entrantIds.length), inline: true },
    { name: 'Started', value: ts(g.createdAt, 'f'), inline: true },
    { name: open ? 'Ends' : 'Ended', value: open ? ts(g.endsAt, 'R') + ' (' + ts(g.endsAt, 'f') + ')' : ts(g.endedAt || g.endsAt, 'f'), inline: true },
    { name: 'Who can enter', value: g.vipOnly ? '👑 VIP members only' : 'Everyone', inline: true },
    { name: 'Status', value: status, inline: true }
  ];
  if (type === 'bonus') fields.push({ name: 'About Bonus Tokens', value: 'Promotional Tokens: they cannot be withdrawn or cashed out.', inline: false });
  if (open) fields.push({ name: 'Checked at the draw', value: G.drawRuleText(g), inline: false });
  if (G.LOCATION_CHECKED.has(type) && open) fields.push({ name: 'How to enter', value: 'Press Participate. This prize is limited by country: TokenBlox uses the location verified on your recent TokenBlox visits. If it is missing or out of date, you finish the entry on TokenBlox.', inline: false });
  if (g.status === 'ended') {
    const unpaid = new Set(g.unpaidWinnerIds || []), late = new Set(g.latePaidIds || []);
    const winners = g.winnerIds.map((uid) => nameOf(db, uid) + (unpaid.has(uid) && !late.has(uid) ? ' (prize pending)' : '')).join(', ');
    fields.push({ name: g.winnerIds.length === 1 ? 'Winner' : 'Winners', value: clip(winners || 'Nobody entered.', 1024), inline: false });
    fields.push({ name: 'Prize status', value: !g.winnerIds.length ? 'Nothing to deliver.' : g.winnerIds.every((uid) => !unpaid.has(uid) || late.has(uid)) ? (type === 'giftcard' ? '✅ Delivered privately on TokenBlox' : '✅ Paid') : '⏳ Being delivered', inline: false });
  }
  const title = (type === 'giftcard' ? '🎉 $' + (g.prizeCents / 100).toFixed(0) + ' Gift Card Giveaway! · ' : '🎉 ') + g.title;
  return {
    embeds: [{ title: clip(title, 256), description: clip(g.description || '', 2000) || undefined, color: open ? COLORS.open : g.status === 'cancelled' ? COLORS.cancelled : COLORS.ended, fields, footer: { text: 'TokenBlox giveaway · ' + g.id } }],
    components: [row(button(open ? 'Participate' : g.status === 'cancelled' ? 'Cancelled' : 'Ended', 'tbx:gw:enter:' + g.id, { style: 3, emoji: '🎉', disabled: !open }), linkButton('View on TokenBlox', siteUrl('/giveaways#' + g.id)))]
  };
}

// ---------------- the outbox ----------------
// Kinds the outbox knows. Tournaments are added in the tournament phase.
const KINDS = {
  giveaway: {
    list: (db) => db.giveaways || [],
    // Posted only while open (open ones that exist when Discord is switched on are posted too).
    postable: (g, nowMs) => g.status === 'open' && !g.deletedAt && nowMs < Date.parse(g.endsAt),
    editable: (g, nowMs) => g.status === 'open' || nowMs - Date.parse(g.endedAt || g.endsAt || 0) < KEEP_EDITING_MS,
    message: giveawayMessage,
    final: (g) => g.status !== 'open'
  },
  tournament: {
    list: (db) => db.tournaments || [],
    // Posted from registration until the end; tournaments that exist when Discord is switched
    // on are posted too while they are still upcoming or live.
    postable: (t) => !t.deletedAt && ['open', 'full', 'checkin', 'running'].includes(String(t.status)),
    editable: (t, nowMs) => !['completed', 'cancelled'].includes(String(t.status)) || nowMs - Date.parse(t.completedAt || t.cancelledAt || t.updatedAt || 0) < KEEP_EDITING_MS,
    message: (db, t) => require('./discordTournaments').tournamentMessage(db, t),
    final: (t) => ['completed', 'cancelled'].includes(String(t.status))
  }
};
const find = (db, kind, itemId) => (KINDS[kind] ? KINDS[kind].list(db).find((x) => x.id === itemId) : null) || null;

function outbox(db, nowMs = Date.now()) {
  const posts = [], edits = [];
  let changed = false;
  for (const [kind, k] of Object.entries(KINDS)) {
    const channelId = channelFor(db, kind);
    if (!channelId) continue;
    for (const item of k.list(db)) {
      const d = item.discord || null;
      if (d && d.retryAt && Date.parse(d.retryAt) > nowMs) continue;
      const linkedHere = d && d.messageId && d.channelId === channelId;
      if (!linkedHere) {
        if (!k.postable(item, nowMs) || posts.length >= 10) continue;
        if (d && d.lease && Date.parse(d.lease.until) > nowMs) continue;
        const message = k.message(db, item);
        const attempts = (d?.lease?.attempts || 0) + 1;
        const lease = { token: crypto.randomBytes(12).toString('hex'), until: new Date(nowMs + LEASE_MS).toISOString(), attempts, channelId };
        item.discord = { ...(d || {}), lease };
        changed = true;
        posts.push({ kind, id: item.id, channelId, token: lease.token, recover: attempts > 1, message, hash: hashOf(message), replace: d && d.messageId && d.channelId !== channelId ? { channelId: d.channelId, messageId: d.messageId } : null });
        continue;
      }
      if (!k.editable(item, nowMs) || edits.length >= 20) continue;
      const message = k.message(db, item), hash = hashOf(message);
      if (hash === d.hash) continue;
      // Debounce: participant counts etc. wait for the 10 s gap; a status change goes at once.
      const statusChanged = Boolean(k.final(item)) !== Boolean(d.final);
      if (!statusChanged && d.editedAt && nowMs - Date.parse(d.editedAt) < EDIT_GAP_MS) continue;
      edits.push({ kind, id: item.id, channelId, messageId: d.messageId, message, hash, final: Boolean(k.final(item)) });
    }
  }
  // Private alert threads and alerts (lib/discordTournaments.js).
  const part = require('./discordTournaments').outboxPart(db, nowMs);
  return { mode: settings(db).mode, posts, edits, threads: part.threads, threadDeletes: part.threadDeletes, alerts: part.alerts, alertDeletes: part.alertDeletes, changed: changed || part.changed };
}

// The bot posted an announcement. Only the holder of the current lease may link it; any
// other copy is a duplicate and the bot deletes it.
function linked(db, kind, itemId, { token, channelId, messageId, hash }) {
  const item = find(db, kind, itemId);
  if (!item) return { status: 404, error: 'Not found.' };
  const d = item.discord || {};
  if (!SNOWFLAKE.test(String(messageId || '')) || !SNOWFLAKE.test(String(channelId || ''))) return { status: 400, error: 'Bad message or channel id.' };
  if (d.messageId === String(messageId)) return { ok: true, already: true };
  if (!d.lease || d.lease.token !== String(token || '') || d.lease.channelId !== String(channelId)) return { status: 409, duplicate: true, error: 'Another announcement is already linked; delete this one.' };
  item.discord = { channelId: String(channelId), messageId: String(messageId), hash: String(hash || ''), final: Boolean(KINDS[kind].final(item)), postedAt: now(), editedAt: now(), failures: 0, retryAt: null, lastError: null, history: [...(d.history || []), ...(d.messageId ? [{ channelId: d.channelId, messageId: d.messageId, replacedAt: now() }] : [])].slice(-5) };
  return { ok: true };
}
function edited(db, kind, itemId, { messageId, hash, final }) {
  const item = find(db, kind, itemId), d = item?.discord;
  if (!item || !d || d.messageId !== String(messageId || '')) return { status: 409, error: 'That message is no longer the announcement.' };
  d.hash = String(hash || ''); d.final = Boolean(final); d.editedAt = now(); d.failures = 0; d.retryAt = null; d.lastError = null;
  return { ok: true };
}
// Discord says the message is gone (deleted by hand). Forget it; an open item is posted again.
function missing(db, kind, itemId, { messageId }) {
  const item = find(db, kind, itemId), d = item?.discord;
  if (!item || !d || d.messageId !== String(messageId || '')) return { ok: true, stale: true };
  item.discord = { history: [...(d.history || []), { channelId: d.channelId, messageId: d.messageId, missingAt: now() }].slice(-5), missingAt: now() };
  return { ok: true };
}
// A post or edit failed (missing permission, rate limit, Discord down). Back off: 5 s, 10 s,
// 20 s … up to 10 minutes. The owner sees the last error in Admin → Platform → Discord.
function failed(db, kind, itemId, { stage, code, message, retryAfterMs }) {
  const item = find(db, kind, itemId);
  if (!item) return { status: 404, error: 'Not found.' };
  const d = item.discord = { ...(item.discord || {}) };
  d.failures = (d.failures || 0) + 1;
  const wait = Math.max(Number(retryAfterMs) || 0, Math.min(600000, 5000 * 2 ** Math.min(d.failures - 1, 7)));
  d.retryAt = new Date(Date.now() + wait).toISOString();
  d.lastError = { stage: String(stage || '').slice(0, 10), code: String(code || '').slice(0, 20), message: clip(message, 200), at: now() };
  if (stage === 'post') delete d.lease;
  return { ok: true, retryAt: d.retryAt };
}
// Summary for the owner's Discord panel.
function status(db, nowMs = Date.now()) {
  const out = [];
  for (const [kind, k] of Object.entries(KINDS)) {
    for (const item of k.list(db)) {
      const d = item.discord;
      if (!d && !(k.postable(item, nowMs))) continue;
      if (!d && channelFor(db, kind) === '') continue;
      out.push({ kind, id: item.id, title: item.title, linked: Boolean(d?.messageId), channelId: d?.channelId || null, messageId: d?.messageId || null, lastError: d?.lastError || null, retryAt: d?.retryAt || null, waiting: !d?.messageId });
    }
  }
  return out.slice(-30);
}

// ---------------- button presses ----------------
// The bot sends the authenticated Discord user ID from the interaction (never a username).
// Every answer is private (ephemeral) and built from the live database.
const GO_SITE = () => linkButton('Go to TokenBlox', siteUrl('/'));
const LINK_ROBLOX = () => linkButton('Link Roblox Account', siteUrl('/connections/roblox'), '🔗');
function noAccount() {
  return reply('TokenBlox Account Required', ['We couldn\'t find a TokenBlox account connected to your Discord.', 'Sign in to TokenBlox using this Discord account, connect your Roblox account, and return here to participate.'], { color: COLORS.warn, buttons: [GO_SITE()] });
}
function needsRoblox(what) {
  return reply('🔗 Roblox Verification Required', ['Your TokenBlox account was found, but your Roblox account hasn\'t been verified yet.', 'Please visit TokenBlox and link your Roblox account.', 'Once verified, you can ' + what + ' through the website or return here and click the button again.'], { color: COLORS.warn, buttons: [LINK_ROBLOX()] });
}
function giveawayInteract(db, user, g) {
  const G = require('./giveaways');
  const view = linkButton('View on TokenBlox', siteUrl('/giveaways#' + (g?.id || '')));
  if (!g || g.deletedAt) return reply('Giveaway not found', ['This giveaway no longer exists.'], { color: COLORS.error });
  if (!user) return noAccount();
  if (!require('./onboarding').robloxConnected(user)) return needsRoblox('participate');
  const r = G.enter(db, user, g, { via: 'discord' });
  if (r.ok) return { changed: true, ...reply('🎉 You\'re entered!', ['You\'ve successfully joined **' + g.title + '**!', 'Good luck! Winners will be announced when the giveaway ends.', G.drawRuleText(g)], { color: COLORS.ended, buttons: [view] }) };
  const answers = {
    already: ['✅ Already participating', ['You\'re already entered in **' + g.title + '**. Good luck!']],
    ended: ['⌛ Giveaway ended', ['**' + g.title + '** has already ended, so it can\'t take new entries.']],
    cancelled: ['⛔ Giveaway cancelled', ['**' + g.title + '** was cancelled by staff.']],
    vip: ['👑 VIP only', ['**' + g.title + '** is for VIP members. Get VIP on TokenBlox to enter VIP giveaways.']],
    restricted: ['Account restricted', ['Your TokenBlox account can\'t enter giveaways right now. Contact support if you think this is a mistake.']],
    staff: ['Staff can\'t enter', ['Staff accounts can\'t enter giveaways.']],
    website: ['📍 Complete your entry on TokenBlox', ['**' + g.title + '** is limited by country, and we couldn\'t confirm yours from Discord (' + ({ stale: 'your last verified TokenBlox visit is more than a day old', changed: 'your country changed recently', mismatch: 'your detected country differs from your country of residence' }[r.reason] || 'we have no verified location for you yet') + ').', 'Open TokenBlox, where your location is checked, and finish the entry there. You are **not** entered yet.']],
    country: ['🌍 Not available in your country', [r.error || 'This prize is not available where you are.']],
    closed: ['Not available', [r.error || 'This giveaway can\'t take entries right now.']],
    missing: ['Giveaway not found', ['This giveaway no longer exists.']]
  };
  const [title, lines] = answers[r.code] || ['Couldn\'t enter', [r.error || 'Please try again.']];
  const buttons = r.code === 'vip' ? [linkButton('Get VIP', siteUrl('/vip'), '👑'), view] : r.code === 'website' ? [linkButton('Complete Entry on TokenBlox', siteUrl('/giveaways#' + g.id), '📍')] : [view];
  return reply(title, lines, { color: r.code === 'already' ? COLORS.info : COLORS.warn, buttons });
}

// customId: tbx:<area>:<action>:<id>. Returns { status, body } for the bot API route.
function interact(db, { discordId, guildId, customId, values }) {
  const expectedGuild = process.env.DISCORD_GUILD_ID || '';
  if (!/^\d{10,30}$/.test(String(discordId || ''))) return { status: 400, body: { message: 'Bad Discord user id.' } };
  if (expectedGuild && String(guildId || '') !== expectedGuild) return { status: 403, body: { message: 'Wrong server.' } };
  const m = String(customId || '').match(/^tbx:([a-z]+):([a-z]+):([a-z]+_[a-f0-9]+)$/);
  if (!m) return { status: 400, body: { message: 'Unknown button.' } };
  const user = (db.users || []).find((u) => u.discordId === String(discordId)) || null;
  if (m[1] === 'gw' && m[2] === 'enter') {
    const g = (db.giveaways || []).find((x) => x.id === m[3]) || null;
    const out = giveawayInteract(db, user, g);
    const { changed, ...message } = out;
    return { status: 200, body: { reply: message }, changed: Boolean(changed) };
  }
  if (m[1] === 'tr' || m[1] === 'alerts') {
    const out = require('./discordTournaments').interact(db, user, m[1], m[2], m[3], Array.isArray(values) ? values.map(String).slice(0, 5) : []);
    if (out) return { status: 200, body: { reply: out.reply }, changed: Boolean(out.changed) };
  }
  return { status: 400, body: { message: 'Unknown button.' } };
}

module.exports = { DEFAULT_CHANNELS, OLD_DEFAULT_CHANNELS, moveOldDefaults, MODES, KINDS, settings, saveSettings, channelFor, giveawayMessage, outbox, linked, edited, missing, failed, status, interact, hashOf, reply, siteUrl };
