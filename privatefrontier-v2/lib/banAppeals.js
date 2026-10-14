'use strict';
// Ban appeals (owner request, October 2026): the one ban appeal system (owner decision, October
// 2026), for Discord-server bans and blocked or suspended TokenBlox accounts. One record per appeal
// in db.banAppealCases (the older per-player user.banAppeals records are left as they were).
//
// Two kinds:
// - `discord`: a ban from the TokenBlox Discord server. The person cannot see the server any
//   more, so they appeal on the website (/appeal, signed in with Discord's `identify` only). The
//   website cannot see Discord bans: TokenBlox Bot checks the ban (`recordBanCheck`) and, after an
//   approval, unbans (`recordUnban`).
// - `website`: a blocked (`bannedAt`) or suspended TokenBlox account. Appealed on /appeal or from
//   the #ban-appeal panel in Discord.
// One open appeal per person and kind; after a rejection the same kind waits REAPPEAL_WAIT_MS.
//
// The website decides everything: staff with `suspend_ban` approve or reject with a reason, on
// Admin → Appeals → Ban appeals or with the review card's buttons in Discord (the bot only passes
// the staff member's Discord ID; `botStaff` checks the linked account). Nobody decides their own
// appeal, one of a player ranked at or above them, or the appeal of a ban or suspension they
// placed themselves; an account appeal is taken only while someone independent can review it.
// Approving an account appeal unblocks it (like Unblock account) or ends the suspension, bringing
// back a restriction or warning the suspension replaced; if the block changed since the appeal,
// the appeal closes as outdated and nothing is lifted. Banned players never get a session. Every
// step is written to the appeal's own log and to the audit log; the bot copies the log to the
// Discord logs channel.
const { id, now, audit, notify } = require('./store');
const roles = require('./roles');
const moderation = require('./moderation');
const shared = require('./appeals'); // blockOf, standingBefore

const KINDS = { discord: 'Discord server ban', website: 'TokenBlox account ban or suspension' };
const STATUSES = ['pending', 'approved', 'rejected', 'closed'];
const STATEMENT_MIN = 30;
const STATEMENT_MAX = 2000;
const EXTRA_MAX = 1000;
const REASON_MIN = 5;
const REASON_MAX = 1000;
const REAPPEAL_WAIT_MS = 7 * 86400000;       // after a rejection, per kind
const BAN_CHECK_RETRY_MS = 5 * 60000;        // the bot could not read the ban list
const UNBAN_RETRY_MS = 10 * 60000;           // the bot could not unban
const UNBAN_MAX_TRIES = 6;
const NOT_BANNED_WAIT_MS = 60 * 60000;     // a Discord appeal closed because no ban was found
const OUTBOX_MAX = 25;
const LOG_KEEP = 200;

const validDiscordId = (v) => /^\d{10,30}$/.test(String(v || ''));
const clean = (v, max) => String(v || '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, max);

function list(db) {
  if (!Array.isArray(db.banAppealCases)) db.banAppealCases = [];
  return db.banAppealCases;
}
function byId(db, appealId) { return list(db).find((a) => a.id === String(appealId || '')) || null; }
function ofDiscordUser(db, discordUserId) {
  return list(db).filter((a) => a.discordUserId === String(discordUserId || '')).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}
function accountOf(db, discordUserId) {
  return validDiscordId(discordUserId) ? (db.users || []).find((u) => u.discordId === String(discordUserId)) || null : null;
}
// What the website knows about the person's TokenBlox account (never Discord): the block or the
// suspension that has not ended (lib/appeals.js blockOf), with who placed it.
function websiteBan(user, nowMs = Date.now()) {
  const b = shared.blockOf(user, nowMs);
  if (!b) return null;
  return { type: b.kind === 'ban' ? 'blocked' : 'suspended', since: b.at || null, by: b.by || null, reason: b.reason || null, until: b.until || null };
}
// Someone with Suspend and ban who did not place this block and outranks the player.
// Staff who may review now: Suspend and ban, and not blocked or suspended themselves.
const activeReviewers = (db) => roles.staffWith(db, 'suspend_ban').filter((s) => !s.bannedAt && !shared.blockOf(s));
function independentReviewer(db, user, ban) {
  return activeReviewers(db).some((s) => s.id !== ban?.by && roles.canActOn(s, user));
}
// Website notice to the staff who can decide this appeal (not the one who placed the ban).
function tellReviewers(db, appeal) {
  const target = appeal.userId ? (db.users || []).find((u) => u.id === appeal.userId) : null;
  const who = '@' + (target?.username || appeal.discordUsername || appeal.discordUserId);
  for (const s of activeReviewers(db)) {
    if (s.id === appeal.userId || (s.discordId && s.discordId === appeal.discordUserId)) continue;
    if (target && !roles.canActOn(s, target)) continue;
    if (appeal.kind === 'website' && s.id === appeal.websiteBan?.by) continue;
    if (appeal.kind === 'discord' && s.discordId && s.discordId === appeal.discordBan?.bannedByDiscordId) continue;
    notify(db, s.id, 'moderation', appeal.kind === 'discord' ? 'Discord ban appeal' : 'Ban appeal', who + ' appealed their ' + (appeal.kind === 'discord' ? 'Discord server ban' : (appeal.websiteBan?.type === 'suspended' ? 'suspension' : 'block')) + '. Review it in Admin → Appeals → Ban appeals.', '/admin/ban-appeals#' + appeal.id);
  }
}

function addLog(appeal, action, { by = null, note = '' } = {}) {
  appeal.log = Array.isArray(appeal.log) ? appeal.log : [];
  appeal.log.push({ at: now(), action, by: by ? String(by).slice(0, 120) : null, note: note ? String(note).slice(0, REASON_MAX) : null });
  if (appeal.log.length > LOG_KEEP) appeal.log = appeal.log.slice(-LOG_KEEP);
  appeal.updatedAt = now();
  // The bot edits the review card and posts the new log lines when the version moves.
  appeal.discord = appeal.discord || {};
  appeal.discord.version = Number(appeal.discord.version || 0) + 1;
}

function staffLabel(user) { return user ? '@' + user.username + (user.discordId ? ' (' + user.discordId + ')' : '') : 'staff'; }

// Why this person cannot appeal now ('' = they can).
function createProblem(db, { discordUserId, kind }, nowMs = Date.now()) {
  if (!validDiscordId(discordUserId)) return 'Sign in with Discord to appeal.';
  if (!KINDS[kind]) return 'Choose what you are appealing.';
  const mine = ofDiscordUser(db, discordUserId);
  if (mine.some((a) => a.kind === kind && a.status === 'pending')) return 'You already have an appeal for this waiting for staff. You will be told when it is decided.';
  if (kind === 'website') {
    const account = accountOf(db, discordUserId), ban = websiteBan(account, nowMs);
    if (!ban) return 'Your TokenBlox account is not blocked or suspended, so there is nothing to appeal.';
    // Without anyone allowed to review it, an appeal would sit open for good.
    if (!independentReviewer(db, account, ban)) return 'No staff member can review this ' + (ban.type === 'blocked' ? 'block' : 'suspension') + ' independently, so it cannot be appealed here. Email us at the address in the Terms of Service.';
  }
  const lastNotBanned = kind === 'discord' ? mine.find((a) => a.kind === 'discord' && a.status === 'closed' && a.discordBan?.banned === false) : null;
  const notBannedWait = lastNotBanned ? Date.parse(lastNotBanned.decision?.at || lastNotBanned.updatedAt || 0) + NOT_BANNED_WAIT_MS - nowMs : 0;
  if (notBannedWait > 0) return 'No Discord server ban was found for your account. You can try again in ' + Math.ceil(notBannedWait / 60000) + ' minute' + (Math.ceil(notBannedWait / 60000) === 1 ? '' : 's') + '.';
  const lastRejected = mine.find((a) => a.kind === kind && a.status === 'rejected');
  const wait = lastRejected ? Date.parse(lastRejected.decision?.at || lastRejected.updatedAt || 0) + REAPPEAL_WAIT_MS - nowMs : 0;
  if (wait > 0) return 'Your last appeal was rejected. You can appeal again in ' + Math.ceil(wait / 86400000) + ' day' + (Math.ceil(wait / 86400000) === 1 ? '' : 's') + '.';
  return '';
}

function create(db, input = {}, nowMs = Date.now()) {
  const discordUserId = String(input.discordUserId || '');
  const kind = String(input.kind || '');
  const requestKey = clean(input.requestKey, 120);
  if (requestKey) {
    const same = list(db).find((a) => a.requestKey === requestKey && a.discordUserId === discordUserId);
    if (same) return { appeal: same, repeated: true };
  }
  const problem = createProblem(db, { discordUserId, kind }, nowMs);
  if (problem) return { error: problem };
  const statement = clean(input.statement, STATEMENT_MAX);
  if (statement.length < STATEMENT_MIN) return { error: 'Explain your appeal in at least ' + STATEMENT_MIN + ' characters.' };
  const extra = clean(input.extra, EXTRA_MAX);
  const account = accountOf(db, discordUserId);
  const appeal = {
    id: id('apl'),
    kind,
    status: 'pending',
    source: input.source === 'discord' ? 'discord' : 'website',
    discordUserId,
    discordUsername: clean(input.discordUsername, 40) || null,
    userId: account?.id || null,
    statement,
    extra: extra || null,
    requestKey: requestKey || null,
    websiteBan: websiteBan(account),
    discordBan: null,
    decision: null,
    unban: null,
    notifiedAt: null,
    discord: { version: 0, deliveredVersion: 0, loggedThrough: 0, channelId: null, messageId: null },
    log: [],
    createdAt: now(),
    updatedAt: now()
  };
  addLog(appeal, 'submitted', { by: '@' + (appeal.discordUsername || discordUserId), note: KINDS[kind] + ' · from the ' + appeal.source });
  list(db).push(appeal);
  audit(db, { actorUserId: account?.id || null, actorDiscordId: discordUserId, action: 'ban_appeal_submitted', targetType: 'ban_appeal', targetId: appeal.id, after: { kind, source: appeal.source, userId: appeal.userId } });
  if (kind === 'website') tellReviewers(db, appeal);
  return { appeal };
}

// Staff decision: approve or reject, always with a reason. `via` is 'website' or 'discord'.
function decideProblem(db, appeal, staff, decision) {
  if (!appeal) return 'Appeal not found.';
  if (appeal.status !== 'pending') return 'This appeal was already ' + appeal.status + '.';
  if (!['approved', 'rejected'].includes(decision)) return 'Choose approve or reject.';
  if (!staff || !roles.can(db, staff, 'suspend_ban')) return 'This needs the Suspend and ban permission.';
  if (shared.blockOf(staff)) return 'Your own account is blocked or suspended, so you cannot decide appeals.';
  if ((appeal.userId && appeal.userId === staff.id) || (staff.discordId && staff.discordId === appeal.discordUserId)) return 'You cannot decide your own appeal.';
  const target = appeal.userId ? (db.users || []).find((u) => u.id === appeal.userId) : null;
  if (target && !roles.canActOn(staff, target)) return 'You can only decide appeals of players ranked below you.';
  // The staff member who placed a ban or suspension never decides its appeal.
  if (appeal.kind === 'website' && appeal.websiteBan?.by && appeal.websiteBan.by === staff.id) return 'You ' + (appeal.websiteBan.type === 'suspended' ? 'suspended' : 'blocked') + ' this account, so another staff member decides the appeal.';
  if (appeal.kind === 'discord' && appeal.discordBan?.bannedByDiscordId && staff.discordId && appeal.discordBan.bannedByDiscordId === staff.discordId) return 'You banned this person from the Discord server, so another staff member decides the appeal.';
  if (appeal.kind === 'discord' && decision === 'approved' && appeal.discordBan?.banned !== true) return 'TokenBlox Bot has not confirmed the Discord ban yet. Try again in a minute.';
  return '';
}

function decide(db, appeal, staff, { decision, reason, via = 'website' } = {}) {
  const value = String(decision || '').toLowerCase();
  const why = clean(reason, REASON_MAX);
  const problem = decideProblem(db, appeal, staff, value);
  if (problem) return { error: problem };
  if (why.length < REASON_MIN) return { error: 'Give a reason of at least ' + REASON_MIN + ' characters.' };
  const target = appeal.userId ? (db.users || []).find((u) => u.id === appeal.userId) : null;
  // The block may have changed since the appeal was sent (it ended, or a new ban or suspension
  // replaced it): the appeal is closed as outdated and nothing is lifted.
  if (appeal.kind === 'website') {
    const current = websiteBan(target);
    if (!current || current.since !== appeal.websiteBan?.since || current.type !== appeal.websiteBan?.type) {
      appeal.status = 'closed';
      appeal.decision = { at: now(), byUserId: staff.id, byDiscordId: staff.discordId || null, byName: staff.username, reason: 'The ' + (appeal.websiteBan?.type === 'suspended' ? 'suspension' : 'block') + ' you appealed has ended or changed since you appealed, so nothing was lifted.' + (current ? ' You can appeal the current one.' : ''), via: via === 'discord' ? 'discord' : 'website', outdated: true, staffNote: why };
      addLog(appeal, 'closed', { by: staffLabel(staff), note: 'Outdated: the block changed since the appeal. ' + why });
      audit(db, { actorUserId: staff.id, actorDiscordId: staff.discordId || null, action: 'ban_appeal_outdated', targetType: 'ban_appeal', targetId: appeal.id, reason: why, after: { userId: appeal.userId } });
      if (target) notify(db, target.id, 'security', 'Appeal closed', appeal.decision.reason, '/appeal');
      return { appeal, lifted: [], outdated: true };
    }
  }
  appeal.status = value;
  appeal.decision = { at: now(), byUserId: staff.id, byDiscordId: staff.discordId || null, byName: staff.username, reason: why, via: via === 'discord' ? 'discord' : 'website' };
  const lifted = [];
  if (value === 'approved') {
    if (appeal.kind === 'website' && target) {
      if (appeal.websiteBan.type === 'blocked') {
        // Same as Admin → Players → Unblock account.
        const before = { bannedAt: target.bannedAt, banReason: target.banReason || null };
        target.bannedAt = null;
        target.bannedByUserId = null;
        target.banReason = null;
        db.bannedIps = (db.bannedIps || []).filter((x) => x.userId !== target.id);
        moderation.addHistory(target, { action: 'unban', reason: 'Ban appeal ' + appeal.id + ' approved: ' + why, byUserId: staff.id });
        audit(db, { actorUserId: staff.id, action: 'admin_user_unban', targetType: 'user', targetId: target.id, before, after: { bannedAt: null, reason: 'Appeal accepted: ' + why } });
        lifted.push('account unblocked');
      } else {
        // The suspension ends; a restriction or warning it replaced (and that has not ended) comes back.
        const restored = shared.standingBefore(target);
        const before = { standing: 'suspended', expiresAt: target.standingExpiresAt || null };
        Object.assign(target, { accountStanding: restored ? restored.standing : 'good', standingReason: restored ? restored.reason : null, standingExpiresAt: restored ? restored.expiresAt : null, standingSetByUserId: staff.id, standingSetAt: now() });
        moderation.addHistory(target, { action: 'standing', from: 'suspended', to: target.accountStanding, reason: 'Ban appeal ' + appeal.id + ' approved: ' + why, expiresAt: target.standingExpiresAt, byUserId: staff.id });
        audit(db, { actorUserId: staff.id, action: 'account_standing_changed', targetType: 'user', targetId: target.id, before, after: { standing: target.accountStanding, reason: 'Appeal accepted: ' + why, expiresAt: target.standingExpiresAt } });
        lifted.push(restored ? 'suspension lifted (the earlier ' + (restored.standing === 'restricted' ? 'restriction' : 'warning') + ' applies again)' : 'suspension lifted');
      }
    }
    if (appeal.kind === 'discord') { appeal.unban = { state: 'pending', tries: 0, nextAt: null, at: null, error: null }; lifted.push('Discord unban requested'); }
  }
  addLog(appeal, value, { by: staffLabel(staff) + ' on ' + appeal.decision.via, note: why + (lifted.length ? ' · ' + lifted.join(', ') : '') });
  audit(db, { actorUserId: staff.id, actorDiscordId: staff.discordId || null, action: 'ban_appeal_' + value, targetType: 'ban_appeal', targetId: appeal.id, reason: why, after: { kind: appeal.kind, userId: appeal.userId, discordUserId: appeal.discordUserId, via: appeal.decision.via, lifted } });
  if (target) notify(db, target.id, 'moderation', value === 'approved' ? 'Ban appeal approved' : 'Ban appeal rejected', (value === 'approved' ? 'Your appeal was approved. ' : 'Your appeal was rejected. ') + 'Reason: ' + why, '/appeal');
  return { appeal, lifted };
}

// TokenBlox Bot read the Discord ban list. A `discord` appeal from someone who is not banned is
// closed (nothing to lift); an unreadable list is tried again later.
function recordBanCheck(db, appeal, { banned, reason, error, bannedByDiscordId } = {}) {
  if (!appeal) return { error: 'Appeal not found.' };
  if (error) {
    appeal.discordBan = { checkedAt: now(), banned: null, reason: null, error: clean(error, 300) };
    appeal.updatedAt = now();
    return { appeal };
  }
  // A repeated confirmation (two bot processes during a deploy, a retried request) changes nothing.
  if (banned && appeal.discordBan?.banned === true) return { appeal };
  appeal.discordBan = { checkedAt: now(), banned: Boolean(banned), reason: clean(reason, 500) || null, error: null, bannedByDiscordId: validDiscordId(bannedByDiscordId) ? String(bannedByDiscordId) : null };
  addLog(appeal, 'ban_checked', { by: 'TokenBlox Bot', note: banned ? 'Discord ban confirmed' + (reason ? ': ' + clean(reason, 300) : '') : 'No Discord server ban found' });
  if (banned && appeal.kind === 'discord' && appeal.status === 'pending') tellReviewers(db, appeal);
  if (!banned && appeal.kind === 'discord' && appeal.status === 'pending') {
    appeal.status = 'closed';
    appeal.decision = { at: now(), byUserId: null, byDiscordId: null, byName: 'TokenBlox Bot', reason: 'No Discord server ban was found for this account, so there is nothing to appeal.', via: 'system' };
    addLog(appeal, 'closed', { by: 'TokenBlox Bot', note: appeal.decision.reason });
    audit(db, { action: 'ban_appeal_closed', targetType: 'ban_appeal', targetId: appeal.id, reason: 'not banned', after: { discordUserId: appeal.discordUserId } });
  }
  return { appeal };
}

function recordUnban(db, appeal, { ok, notBanned, error } = {}, nowMs = Date.now()) {
  if (!appeal || appeal.unban?.state !== 'pending') return { error: 'No unban is waiting for this appeal.' };
  const u = appeal.unban;
  u.tries = Number(u.tries || 0) + 1;
  if (ok || notBanned) {
    u.state = 'done'; u.at = now(); u.error = null;
    addLog(appeal, 'unbanned', { by: 'TokenBlox Bot', note: notBanned ? 'The user was no longer banned' : 'Unbanned from the Discord server' });
    audit(db, { action: 'ban_appeal_unbanned', targetType: 'ban_appeal', targetId: appeal.id, after: { discordUserId: appeal.discordUserId, notBanned: Boolean(notBanned) } });
  } else {
    u.error = clean(error, 300) || 'Unknown error';
    if (u.tries >= UNBAN_MAX_TRIES) {
      u.state = 'failed';
      addLog(appeal, 'unban_failed', { by: 'TokenBlox Bot', note: u.error + ' · unban them by hand with /unban' });
      audit(db, { action: 'ban_appeal_unban_failed', targetType: 'ban_appeal', targetId: appeal.id, reason: u.error });
    } else {
      u.nextAt = new Date(nowMs + UNBAN_RETRY_MS).toISOString();
      appeal.updatedAt = now();
    }
  }
  return { appeal };
}

// What TokenBlox Bot has to do. Each item is the appeal plus flags.
function outbox(db, nowMs = Date.now()) {
  const urgent = [], rest = [];
  for (const a of list(db)) {
    const d = a.discord || {};
    // A Discord appeal is shown to staff (card and log lines) only once the bot confirmed the ban,
    // so appeals from people who are not banned never reach the review room.
    const shown = a.kind !== 'discord' || a.discordBan?.banned === true;
    const needsCheck = a.kind === 'discord' && a.status === 'pending' && (!a.discordBan || (a.discordBan.banned === null && nowMs - Date.parse(a.discordBan.checkedAt || 0) >= BAN_CHECK_RETRY_MS));
    const needsUnban = a.unban?.state === 'pending' && (!a.unban.nextAt || Date.parse(a.unban.nextAt) <= nowMs);
    const needsCard = shown && (!d.messageId || Number(d.version || 0) > Number(d.deliveredVersion || 0));
    const needsDm = a.status !== 'pending' && !a.notifiedAt && (a.status !== 'approved' || a.kind !== 'discord' || a.unban?.state !== 'pending');
    const newLog = shown ? (a.log || []).slice(Number(d.loggedThrough || 0)) : [];
    if (!needsCheck && !needsUnban && !needsCard && !needsDm && !newLog.length) continue;
    (needsCheck || needsUnban ? urgent : rest).push({ appeal: view(db, a), needsCheck, needsUnban, needsCard, needsDm, newLog, logCount: (a.log || []).length });
  }
  // Ban checks and unbans first: review cards that cannot be posted never hold them back.
  return urgent.concat(rest).slice(0, OUTBOX_MAX);
}

// What is sent to the bot (and shown on the review card).
function view(db, a) {
  const account = a.userId ? (db.users || []).find((u) => u.id === a.userId) : null;
  return {
    id: a.id, kind: a.kind, kindLabel: KINDS[a.kind] || a.kind, status: a.status, source: a.source,
    discordUserId: a.discordUserId, discordUsername: a.discordUsername,
    username: account?.username || null, userId: a.userId,
    statement: a.statement, extra: a.extra, websiteBan: a.websiteBan, discordBan: a.discordBan,
    decision: a.decision, unban: a.unban, createdAt: a.createdAt,
    discord: { channelId: a.discord?.channelId || null, messageId: a.discord?.messageId || null, version: Number(a.discord?.version || 0) }
  };
}

function linkCard(appeal, { channelId, messageId }) {
  if (!validDiscordId(channelId) || !validDiscordId(messageId)) return { error: 'Invalid Discord message.' };
  if (appeal.discord?.messageId && appeal.discord.messageId !== String(messageId)) return { error: 'This appeal already has a review card.', duplicate: true };
  appeal.discord = { ...(appeal.discord || {}), channelId: String(channelId), messageId: String(messageId) };
  return { appeal };
}

function delivered(appeal, { version, loggedThrough, notified } = {}) {
  const d = appeal.discord = appeal.discord || {};
  const v = Number(version);
  if (Number.isSafeInteger(v) && v > Number(d.deliveredVersion || 0) && v <= Number(d.version || 0)) d.deliveredVersion = v;
  const l = Number(loggedThrough);
  if (Number.isSafeInteger(l) && l > Number(d.loggedThrough || 0) && l <= (appeal.log || []).length) d.loggedThrough = l;
  if (notified && appeal.status !== 'pending' && !appeal.notifiedAt) appeal.notifiedAt = now();
  return { appeal };
}

// The signed, short-lived identity of a person who signed in with Discord only to appeal. It is
// never a session: it opens /appeal and nothing else.
const IDENTITY_MAX_AGE_S = 3600;
function signIdentity(key, { discordUserId, discordUsername }, nowMs = Date.now()) {
  if (!key || !validDiscordId(discordUserId)) return '';
  const body = Buffer.from(JSON.stringify({ d: String(discordUserId), u: clean(discordUsername, 40), e: nowMs + IDENTITY_MAX_AGE_S * 1000 })).toString('base64url');
  const mac = require('crypto').createHmac('sha256', key).update(body).digest('base64url');
  return body + '.' + mac;
}
function readIdentity(key, token, nowMs = Date.now()) {
  if (!key) return null;
  const [body, mac] = String(token || '').split('.');
  if (!body || !mac) return null;
  const crypto = require('crypto');
  const want = crypto.createHmac('sha256', key).update(body).digest();
  let got;
  try { got = Buffer.from(mac, 'base64url'); } catch { return null; }
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return null;
  let data;
  try { data = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); } catch { return null; }
  if (!data || !validDiscordId(data.d) || !(Number(data.e) > nowMs)) return null;
  return { discordUserId: String(data.d), discordUsername: String(data.u || '') };
}

module.exports = {
  KINDS, STATUSES, STATEMENT_MIN, STATEMENT_MAX, EXTRA_MAX, REASON_MIN, REAPPEAL_WAIT_MS, UNBAN_MAX_TRIES, IDENTITY_MAX_AGE_S,
  list, byId, ofDiscordUser, accountOf, websiteBan, createProblem, create, decideProblem, decide,
  recordBanCheck, recordUnban, outbox, view, linkCard, delivered, signIdentity, readIdentity, validDiscordId
};
