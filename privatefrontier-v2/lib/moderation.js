// Player moderation: account standing with optional time limits, a per-player history of
// staff actions, and the search/filter used by the admin Players page.
const { id, now, audit, notify, balanceOf } = require('./store');

const STANDINGS = ['good', 'warning', 'restricted', 'suspended'];
const STANDING_LABELS = { good: 'Good standing', warning: 'Warning', restricted: 'Restricted', suspended: 'Suspended' };
const STANDING_EFFECTS = {
  good: 'No limits.',
  warning: 'A recorded warning. No limits yet.',
  restricted: 'No matches, tournaments, shop items, VIP, tips, Real Money or giveaways. Balances stay recorded.',
  suspended: 'Cannot sign in until it ends or is lifted. Balances stay recorded.'
};
const DURATIONS_HOURS = [0, 1, 24, 72, 168, 720];

function standingKey(value) {
  const clean = String(value || 'good');
  return clean === 'warned' ? 'warning' : STANDINGS.includes(clean) ? clean : 'good';
}

function durationLabel(hours) {
  const h = Number(hours || 0);
  if (!h) return 'Until staff lift it';
  if (h < 24) return h + ' hour' + (h === 1 ? '' : 's');
  const days = Math.round(h / 24);
  return days + ' day' + (days === 1 ? '' : 's');
}

function addHistory(target, entry) {
  target.moderationHistory = Array.isArray(target.moderationHistory) ? target.moderationHistory : [];
  const item = { id: id('mod'), createdAt: now(), ...entry };
  target.moderationHistory.push(item);
  if (target.moderationHistory.length > 200) target.moderationHistory = target.moderationHistory.slice(-200);
  return item;
}

function setStanding(db, admin, target, { standing, reason = '', durationHours = 0 } = {}, nowMs = Date.now()) {
  if (!target) return { error: 'Player not found.' };
  if (!require('./roles').canActOn(admin, target) || target.id === admin.id) return { error: 'You can only do this to players ranked below you.' };
  const value = standingKey(standing);
  if (!STANDINGS.includes(String(standing || ''))) return { error: 'Choose a valid account standing.' };
  const cleanReason = String(reason || '').trim().slice(0, 500);
  if (value !== 'good' && cleanReason.length < 5) return { error: 'Give the player a reason of at least 5 characters.' };
  const hours = Number(durationHours || 0);
  if (!DURATIONS_HOURS.includes(hours)) return { error: 'Choose a valid duration.' };
  const before = { standing: standingKey(target.accountStanding), expiresAt: target.standingExpiresAt || null };
  target.accountStanding = value;
  target.standingReason = value === 'good' ? null : cleanReason;
  target.standingExpiresAt = value !== 'good' && value !== 'warning' && hours ? new Date(nowMs + hours * 3600000).toISOString() : null;
  target.standingSetByUserId = admin.id;
  target.standingSetAt = now();
  if (value === 'suspended') db.sessions = (db.sessions || []).filter((s) => s.userId !== target.id);
  addHistory(target, { action: 'standing', from: before.standing, to: value, reason: cleanReason || null, expiresAt: target.standingExpiresAt, byUserId: admin.id });
  audit(db, { actorUserId: admin.id, action: 'account_standing_changed', targetType: 'user', targetId: target.id, before, after: { standing: value, reason: cleanReason || null, expiresAt: target.standingExpiresAt } });
  const until = target.standingExpiresAt ? ' until ' + new Date(target.standingExpiresAt).toUTCString().replace(' GMT', ' UTC') : '';
  const message = value === 'good'
    ? 'Your account is back in good standing.'
    : STANDING_LABELS[value] + until + '. Reason: ' + cleanReason;
  notify(db, target.id, 'security', 'Account standing updated', message, '/settings');
  return { target };
}

// Called from the server tick: time-limited restrictions and suspensions lift themselves.
function expireStandings(db, nowMs = Date.now()) {
  let changed = false;
  for (const user of db.users || []) {
    if (!user.standingExpiresAt) continue;
    if (Date.parse(user.standingExpiresAt) > nowMs) continue;
    const from = standingKey(user.accountStanding);
    user.accountStanding = 'good';
    user.standingReason = null;
    user.standingExpiresAt = null;
    addHistory(user, { action: 'standing', from, to: 'good', reason: 'Time limit ended', expiresAt: null, byUserId: null });
    audit(db, { action: 'account_standing_expired', targetType: 'user', targetId: user.id, before: { standing: from }, after: { standing: 'good' } });
    notify(db, user.id, 'security', 'Account standing restored', 'Your ' + STANDING_LABELS[from].toLowerCase() + ' has ended. Your account is back in good standing.', '/settings');
    changed = true;
  }
  return changed;
}

const PLAYER_FILTERS = {
  all: () => true,
  flagged: (u) => standingKey(u.accountStanding) !== 'good' || u.bannedAt || u.profileHiddenAt || u.leaderboardHiddenAt || u.tokenPurchaseBlocked,
  blocked: (u) => Boolean(u.bannedAt),
  restricted: (u) => ['restricted', 'suspended'].includes(standingKey(u.accountStanding)),
  warning: (u) => standingKey(u.accountStanding) === 'warning',
  notes: (u) => (u.staffNotes || []).length > 0,
  staff: (u) => Boolean(u.isAdmin),
  new: (u) => Date.now() - Date.parse(u.createdAt || 0) < 7 * 86400000
};

// sort 'none' (the tab counts) keeps db.users order: only the number is used (performance, October 2026).
function searchPlayers(db, { q = '', filter = 'all', sort = 'recent', actor = null } = {}) {
  const query = String(q || '').trim().toLowerCase().replace(/^@/, '');
  const test = PLAYER_FILTERS[filter] || PLAYER_FILTERS.all;
  let list = (db.users || []).filter((u) => (filter === 'staff' || !u.isAdmin) && test(u));
  if (query) {
    // IP addresses only match for players the searcher outranks, and only with view_ips (the
    // page hides them otherwise, so a search must not confirm who uses an address either).
    const roles = require('./roles');
    const seesIps = !actor || roles.can(db, actor, 'view_ips');
    const ipsOf = (u) => (!actor || (seesIps && roles.canActOn(actor, u)) ? [u.lastIp, ...(u.knownIps || [])] : []);
    list = list.filter((u) => [u.username, u.displayName, u.discordUsername, u.discordId, u.id, ...ipsOf(u)]
      .some((value) => String(value || '').toLowerCase().includes(query)));
  }
  const sorters = {
    recent: (a, b) => Date.parse(b.lastSeenAt || b.createdAt || 0) - Date.parse(a.lastSeenAt || a.createdAt || 0),
    newest: (a, b) => Date.parse(b.createdAt || 0) - Date.parse(a.createdAt || 0),
    name: (a, b) => String(a.username).localeCompare(String(b.username)),
    balance: (a, b) => balanceOf(db, b.id) - balanceOf(db, a.id)
  };
  if (sort === 'none') return list;
  // Sorting by balance would reveal the balances: only with view_balances.
  if (sort === 'balance' && actor && !require('./roles').can(db, actor, 'view_balances')) sort = 'recent';
  return list.sort(sorters[sort] || sorters.recent);
}

// Privacy requests (owner, October 2026): "Remove personal details" for a closed account (blocked,
// or suspended until staff lift it). Clears the profile, Discord profile, linked accounts, IP and
// location history and preferences; keeps the account ID, Discord ID (ban evasion, links the
// records), residence, standing and moderation history, connection blocks, saved payout addresses
// and every financial, terms, audit, ticket and match record. Balances are never touched. The
// audit row lists field names only, never the old values. The route checks the fresh code.
const PERSONAL_FIELDS = {
  discordUsername: null, discordGlobalName: null, discordAvatar: null, discordRoleIds: [], previousUsernames: [], connections: {},
  knownIps: [], lastIp: null, signupIp: null, location: null, locationOverride: null, countryMismatches: [],
  streamerMode: {}, notificationPreferences: {}, lastMatchSettings: null, savedMatchPresets: [], favoritePresetIndex: null
};
const OPEN_WITHDRAWAL = ['requested', 'pending_review', 'on_hold', 'approved', 'processing', 'unknown']; // lib/cash.js OPEN_W
function removePersonalDetails(db, owner, target, { reason = '', confirm = '' } = {}) {
  if (!require('./roles').isOwner(owner)) return { error: 'Only the owner can remove personal details.' };
  if (!target) return { error: 'Player not found.' };
  if (target.isAdmin || target.id === owner.id) return { error: 'Staff accounts cannot be cleared here.' };
  if (target.personalDataRemovedAt) return { error: 'Personal details were already removed from this account.' };
  const closed = target.bannedAt || (standingKey(target.accountStanding) === 'suspended' && !target.standingExpiresAt);
  if (!closed) return { error: 'Close the account first (suspend it until staff lift it, or block it).' };
  const why = String(reason || '').trim().slice(0, 500);
  if (why.length < 5) return { error: 'Give a reason of at least 5 characters.' };
  if (String(confirm || '').trim() !== 'REMOVE @' + target.username) return { error: 'Type REMOVE @' + target.username + ' to confirm.' };
  const { matchPlayerIds } = require('./store');
  if ((db.matches || []).some((m) => !['settled', 'cancelled', 'no_contest'].includes(m.status) && matchPlayerIds(m).includes(target.id))) return { error: 'The player is still in an unfinished match. Wait until it is decided.' };
  if ((db.finance?.withdrawals || []).some((w) => w.userId === target.id && OPEN_WITHDRAWAL.includes(w.status))) return { error: 'The player has a withdrawal that is not finished yet.' };
  const fields = Object.keys(PERSONAL_FIELDS).filter((k) => target[k] !== undefined && JSON.stringify(target[k]) !== JSON.stringify(PERSONAL_FIELDS[k]));
  // Linked accounts keep only their account ID (no name, avatar or dates), like the Discord ID:
  // the same Roblox/Twitch/X account then cannot be linked to a new account to get around a block.
  const keptIds = Object.fromEntries(Object.entries(target.connections || {}).filter(([, c]) => c && c.userId).map(([key, c]) => [key, { connected: false, userId: String(c.userId), removedForPrivacy: true }]));
  for (const [k, v] of Object.entries(PERSONAL_FIELDS)) target[k] = structuredClone(v);
  target.connections = keptIds;
  const taken = (n) => (db.users || []).some((u) => u.id !== target.id && String(u.username || '').toLowerCase() === n);
  let name = 'closed_' + String(target.id).slice(-8);
  for (let i = 2; taken(name.toLowerCase()); i++) name = 'closed_' + String(target.id).slice(-8) + '_' + i;
  fields.push('username', 'displayName');
  target.username = name; target.displayName = name;
  target.profileHiddenAt = target.profileHiddenAt || now(); target.leaderboardHiddenAt = target.leaderboardHiddenAt || now();
  target.personalDataRemovedAt = now(); target.personalDataRemovedBy = owner.id;
  db.sessions = (db.sessions || []).filter((s) => s.userId !== target.id);
  db.playerMarkers = (db.playerMarkers || []).filter((x) => x.ownerUserId !== target.id && x.targetUserId !== target.id);
  addHistory(target, { action: 'personal_data_removed', reason: why, byUserId: owner.id });
  audit(db, { actorUserId: owner.id, action: 'personal_data_removed', targetType: 'user', targetId: target.id, after: { fields, reason: why } });
  return { ok: true, fields };
}

function adminReturn(body, fallback = '/admin/players') {
  const target = String(body?.returnTo || '');
  return /^\/admin(\/[a-z-]+)?(\?[A-Za-z0-9=&%._+-]*)?$/.test(target) && !/[?&]msg=/.test(target) ? target : fallback;
}

function withMsg(path, msg) {
  const clean = String(path || '/admin').split('#')[0];
  return clean + (clean.includes('?') ? '&' : '?') + 'msg=' + encodeURIComponent(msg);
}

module.exports = {
  STANDINGS,
  STANDING_LABELS,
  STANDING_EFFECTS,
  DURATIONS_HOURS,
  standingKey,
  durationLabel,
  addHistory,
  setStanding,
  expireStandings,
  searchPlayers,
  removePersonalDetails,
  adminReturn,
  withMsg
};
