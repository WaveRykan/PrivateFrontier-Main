// Staff roles and permissions. Three roles, lowest to highest: Staff < Moderator < Admin
// (stored as 'admin', 'mod' and 'owner'; only the names shown to people changed in October 2026).
// The owner has every permission. What Admins and Mods may do is set by the owner per role
// (settings.rolePermissions) and can be changed per person (user.permissionOverrides).

const ROLES = ['admin', 'mod', 'owner'];
const RANK = { admin: 1, mod: 2, owner: 3 };
const ROLE_LABELS = { admin: 'Staff', mod: 'Moderator', owner: 'Admin' };
// Short badges in match chat: [STAFF] teal, [MOD] navy, [ADMIN] orange/gold.
const CHAT_BADGES = { admin: 'STAFF', mod: 'MOD', owner: 'ADMIN' };

// [key, label, what it allows]
const PERMISSIONS = [
  ['admin_panel', 'Staff panel', 'Open the staff overview, the players list and staff search.'],
  ['support', 'Support tickets', 'Reply to, claim and resolve support tickets, and answer Call staff in matches.'],
  ['disputes', 'Match decisions', 'Admin → Match Disputes: claim cases, review proof, require rematches, award a side or refund a disputed match.'],
  ['chat_restrict', 'Warnings and chat', 'Restrict match chat, write staff notes and warn players.'],
  ['suspend_ban', 'Suspend and ban', 'Restrict, suspend, block and unblock accounts, and hide profiles.'],
  ['tokens', 'Give or remove Tokens', 'Add or remove Tokens from a player\'s balance.'],
  ['token_requests', 'Token requests', 'Approve or reject Token requests and block players from requesting.'],
  ['gift_cards', 'Gift cards', 'Create, disable and enable gift card codes.'],
  ['vip', 'VIP', 'Give or remove VIP.'],
  ['cosmetics', 'Profile items', 'Give or remove avatars, titles, borders and stickers.'],
  ['connections', 'Linked accounts', 'Disconnect players\' Roblox, Twitch and X accounts and block them from connecting.'],
  ['tournaments', 'Tournaments', 'Create, edit, start, decide and cancel tournaments.'],
  ['giveaways', 'Giveaways', 'Create, end and redraw giveaways.'],
  ['announcements', 'Announcements', 'Post announcements to every player.'],
  ['usernames', 'Usernames', 'Change a player\'s TokenBlox username.'],
  ['shared_network', 'Shared connection', 'Allow or block two accounts on one internet connection.'],
  ['platform', 'Platform settings', 'Fees, limits, timers, games, rules, prices and maintenance.'],
  ['shop', 'Shop settings', 'Shop rotation (reset time, what is on sale, featured items, item prices) and Shop & VIP prices.'],
  ['audit', 'Audit log', 'Read the audit log of every staff action.'],
  // Added later: off for Staff and Moderator until the owner switches them on (Roles page).
  ['match_control', 'Match control', 'Admin → Matches: cancel any match or give the win to a side (with a reason).'],
  ['ticket_tools', 'Ticket queue tools', 'Put unclaimed tickets on hold and close them without claiming (with a reason).'],
  ['ticket_takeover', 'Take over tickets', 'Take over a ticket another staff member already claimed.'],
  ['delete_content', 'Delete old content', 'Delete finished giveaways and past tournaments from the lists.'],
  ['view_ips', 'See IP addresses', 'See players\' IP addresses in Admin → Players.'],
  ['view_balances', 'See Token balances', 'See players\' Token balances in Admin → Players.'],
  ['country_override', 'Country override', 'Admin → Players: confirm or correct a player\'s country after checking evidence (reason required, audited).'],
  ['gift_store', 'Gift card store', 'Admin → Gift card store: add and edit store gift cards, pictures and codes.'],
  ['finance_view', 'Finance (view)', 'Open Admin → Finance to read settings, grants and the launch checklist. Changes stay owner only.'],
  ['finance_withdrawal_review', 'Review withdrawals', 'Approve, hold or reject withdrawals waiting for review. Never marks a payout as paid.'],
  ['finance_risk', 'Risk holds', 'Clear review holds on cash winnings after checking them.'],
  ['roles', 'Roles and permissions', 'Give roles and choose what each role may do. Owner only.'],
  ['owner_activity', 'Owner window', 'See everything everyone does and reverse staff decisions. Owner only.'],
  ['security', 'Security', 'Security events, blocked addresses, the Token integrity check and backups. Owner only.']
];
const OWNER_ONLY = new Set(['roles', 'owner_activity', 'security']);
const PERMISSION_KEYS = PERMISSIONS.map(([key]) => key);

const DEFAULT_ROLE_PERMISSIONS = {
  admin: ['admin_panel', 'support', 'disputes', 'chat_restrict', 'tournaments', 'announcements', 'shop'],
  mod: ['admin_panel', 'shop', 'support', 'disputes', 'chat_restrict', 'tournaments', 'announcements', 'suspend_ban', 'tokens', 'token_requests', 'gift_cards', 'vip', 'cosmetics', 'connections', 'giveaways', 'usernames', 'shared_network', 'audit']
};

// A staff account made outside the roles flow (isAdmin set, no role yet) counts as Admin until
// the database is next normalised.
function roleOf(user) {
  if (!user) return null;
  if (RANK[user.staffRole]) return user.staffRole;
  return user.isAdmin && !user.staffRoleRemovedAt ? 'admin' : null;
}
function rankOf(user) {
  return RANK[roleOf(user)] || 0;
}
function isStaff(user) {
  return Boolean(roleOf(user));
}
function isOwner(user) {
  return roleOf(user) === 'owner';
}

function rolePermissions(db, role) {
  if (role === 'owner') return PERMISSION_KEYS.slice();
  const saved = db?.settings?.rolePermissions?.[role];
  const list = Array.isArray(saved) ? saved : DEFAULT_ROLE_PERMISSIONS[role] || [];
  return list.filter((key) => PERMISSION_KEYS.includes(key) && !OWNER_ONLY.has(key));
}

// Everything this person may do: the role's permissions, plus what the owner granted them,
// minus what the owner took away. Owner-only permissions never reach anyone else.
function permissionsOf(db, user) {
  const role = roleOf(user);
  if (!role) return new Set();
  if (role === 'owner') return new Set(PERMISSION_KEYS);
  const set = new Set(rolePermissions(db, role));
  const o = user.permissionOverrides || {};
  for (const key of o.grant || []) if (PERMISSION_KEYS.includes(key) && !OWNER_ONLY.has(key)) set.add(key);
  for (const key of o.deny || []) set.delete(key);
  return set;
}

function can(db, user, permission) {
  if (!user || user.bannedAt) return false;
  if (isOwner(user)) return true;
  return permissionsOf(db, user).has(permission);
}

// ---------------- view-only access (owner decision, October 2026) ----------------
// Every permission above is "can manage": it opens the page and allows its actions. For the staff
// areas below the owner can also give a role "can view" only (settings.roleViewPermissions): the
// area's page opens read-only, its actions stay refused on the server (requirePermission), and
// the page says so. Nothing else is viewable this way: finance, analytics, security, roles, the
// owner window and money tools keep their own rules. No view list means no change: view = manage.
// Support is not on this list: tickets are private (only the player, the claimer and the owner read
// a claimed ticket), so there is no read-only version of the queue to give a role.
const VIEWABLE = ['disputes', 'match_control', 'tournaments', 'gift_cards', 'gift_store', 'shop', 'platform'];
const VIEW_HELP = {
  disputes: 'Admin → Match Disputes: the cases and their proof, without deciding them.',
  match_control: 'Admin → Matches: every match, without cancelling or giving wins.',
  tournaments: 'Admin → Tournaments: the tournaments list and settings, without changing them.',
  gift_cards: 'Admin → Gift cards: the list and status, codes masked to their last 4 characters, without creating, copying or disabling any.',
  gift_store: 'Admin → Gift card store: store cards and stock, without editing them.',
  shop: 'Admin → Shop: rotation and prices, without changing them.',
  platform: 'Admin → Platform: fees, limits, games and rules, without changing them.'
};
function roleViews(db, role) {
  if (role === 'owner') return VIEWABLE.slice();
  const saved = db?.settings?.roleViewPermissions?.[role];
  return (Array.isArray(saved) ? saved : []).filter((key) => VIEWABLE.includes(key));
}
// May this person open the area's page? Managing always includes viewing. A "never allow" for this
// person (permissionOverrides.deny) removes viewing too.
function canView(db, user, permission) {
  if (!user || user.bannedAt) return false;
  if (isOwner(user)) return true;
  if (can(db, user, permission)) return true;
  if (!VIEWABLE.includes(permission) || !isStaff(user)) return false;
  if ((user.permissionOverrides?.deny || []).includes(permission)) return false;
  return roleViews(db, roleOf(user)).includes(permission);
}
const viewOnly = (db, user, permission) => canView(db, user, permission) && !can(db, user, permission);

// Staff may only act on players below their own rank: an Admin cannot touch a Mod, a Mod
// cannot touch the Owner, nobody can act on the Owner. Acting on yourself is limited to
// things that are not a conflict of interest (callers decide; see canActOnSelf).
function canActOn(actor, target) {
  if (!actor || !target) return false;
  if (actor.id === target.id) return isOwner(actor);
  if (isOwner(target)) return false;
  return rankOf(actor) > rankOf(target);
}

function normalizeRoles(db) {
  const ownerDiscordId = String(process.env.DISCORD_OWNER_ID || '');
  db.settings.rolePermissions = db.settings.rolePermissions && typeof db.settings.rolePermissions === 'object' ? db.settings.rolePermissions : {};
  db.settings.roleViewPermissions = db.settings.roleViewPermissions && typeof db.settings.roleViewPermissions === 'object' ? db.settings.roleViewPermissions : {};
  for (const role of ['admin', 'mod']) db.settings.roleViewPermissions[role] = (Array.isArray(db.settings.roleViewPermissions[role]) ? db.settings.roleViewPermissions[role] : []).filter((key) => VIEWABLE.includes(key));
  for (const role of ['admin', 'mod']) {
    const saved = db.settings.rolePermissions[role];
    db.settings.rolePermissions[role] = Array.isArray(saved) ? saved.filter((key) => PERMISSION_KEYS.includes(key) && !OWNER_ONLY.has(key)) : DEFAULT_ROLE_PERMISSIONS[role].slice();
  }
  const users = db.users || [];
  // Older data (and the seeded owner) only had isAdmin: such an account gets a role, unless
  // the owner removed that person's role (staffRoleRemovedAt). The account linked to
  // DISCORD_OWNER_ID, or else the first staff account, is the owner.
  for (const user of users) if (user.isAdmin && !RANK[user.staffRole] && !user.staffRoleRemovedAt) user.staffRole = 'admin';
  let owner = users.find((u) => u.staffRole === 'owner');
  // DISCORD_OWNER_ID always wins: if another account somehow holds the owner role, the account
  // linked to that Discord ID takes it back (the other account drops to Mod below).
  const envOwner = ownerDiscordId ? users.find((u) => u.discordId === ownerDiscordId) : null;
  if (envOwner && owner && envOwner.id !== owner.id) { owner = envOwner; owner.staffRole = 'owner'; }
  if (!owner) {
    owner = (ownerDiscordId && users.find((u) => u.discordId === ownerDiscordId))
      || users.filter((u) => RANK[u.staffRole]).sort((a, b) => Date.parse(a.createdAt || 0) - Date.parse(b.createdAt || 0))[0]
      || null;
    if (owner) owner.staffRole = 'owner';
  }
  for (const user of users) {
    if (user.staffRole && !RANK[user.staffRole]) user.staffRole = null;
    // Only one owner. Anyone else marked owner by mistake becomes a Mod.
    if (user.staffRole === 'owner' && owner && user.id !== owner.id) user.staffRole = 'mod';
    user.isAdmin = Boolean(user.staffRole);
    if (!user.permissionOverrides || typeof user.permissionOverrides !== 'object') user.permissionOverrides = { grant: [], deny: [] };
    user.permissionOverrides.grant = (user.permissionOverrides.grant || []).filter((key) => PERMISSION_KEYS.includes(key) && !OWNER_ONLY.has(key));
    user.permissionOverrides.deny = (user.permissionOverrides.deny || []).filter((key) => PERMISSION_KEYS.includes(key));
  }
}

// Everyone who should hear about something: staff whose permissions cover it.
function staffWith(db, permission) {
  return (db.users || []).filter((u) => isStaff(u) && can(db, u, permission));
}

// Give, change or remove a role. Callers check that the actor is the owner.
function setRole(user, role) {
  if (role && RANK[role] && role !== 'owner') {
    user.staffRole = role;
    user.staffRoleRemovedAt = null;
  } else if (!role) {
    user.staffRole = null;
    user.staffRoleRemovedAt = new Date().toISOString();
    user.permissionOverrides = { grant: [], deny: [] };
  }
  user.isAdmin = Boolean(user.staffRole);
  return user;
}

module.exports = { VIEWABLE, VIEW_HELP, roleViews, canView, viewOnly, staffWith, setRole, ROLES, RANK, ROLE_LABELS, CHAT_BADGES, PERMISSIONS, PERMISSION_KEYS, OWNER_ONLY, DEFAULT_ROLE_PERMISSIONS, roleOf, rankOf, isStaff, isOwner, rolePermissions, permissionsOf, can, canActOn, normalizeRoles };
