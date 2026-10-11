// Support ticket helpers shared by the staff queue, the admin dashboard and the ticket page.
// A ticket's stored status stays open / escalated / resolved (TokenBlox Bot relies on those);
// the finer "stage" below is derived from claim state and who spoke last, so it can never
// drift out of sync with Discord.

const OPEN_STATUSES = ['open', 'escalated'];
const STAGE_LABELS = {
  new: 'New · unclaimed',
  on_hold: 'On hold · unclaimed',
  waiting_staff: 'Waiting on staff',
  waiting_player: 'Waiting on player',
  escalated: 'Escalated',
  resolved: 'Resolved'
};
const UNCLAIMED_OVERDUE_MS = 15 * 60 * 1000;
const STAFF_REPLY_OVERDUE_MS = 60 * 60 * 1000;
const DISCORD_STUCK_MS = 2 * 60 * 1000;

// A ticket nobody claims closes by itself after 30 minutes. The clock starts when the ticket is
// opened, and starts again when it is reopened or a staff member lets go of it.
const UNCLAIMED_CLOSE_MS = 30 * 60 * 1000;
function unclaimedClosesAt(request) {
  if (String(request?.status || '') !== 'open' || request.claimedByDiscordId || request.onHoldAt) return 0;
  const start = Math.max(Date.parse(request.createdAt || 0) || 0, Date.parse(request.claimClockAt || 0) || 0);
  return start ? start + UNCLAIMED_CLOSE_MS : 0;
}

// Discord queue rooms. A new ticket waits as a card in its group's room until a staff member
// claims it; claiming opens a private room with only the player and that staff member.
const QUEUE_GROUPS = {
  matchmaking: { label: 'Matchmaking', categories: ['not_marking', 'cheating', 'match_issue', 'rules'] },
  tournament: { label: 'Tournament', categories: ['tournament'] },
  system: { label: 'System', categories: ['bugs', 'payment', 'general', 'account'] }
};
function ticketGroup(category) {
  for (const [key, g] of Object.entries(QUEUE_GROUPS)) if (g.categories.includes(String(category || ''))) return key;
  return 'system';
}
// Every ticket is synced between the website and Discord, whatever its category (owner
// decision, October 2026): a ticket opened in Discord shows in the website's staff queue, and a
// ticket opened on the website gets its Discord queue card and room. Match categories still need
// a verified TokenBlox match link; no other category needs one.
const MATCH_CATEGORIES = QUEUE_GROUPS.matchmaking.categories;
function matchCategory(category) { return MATCH_CATEGORIES.includes(String(category || '')); }
// The player a ticket belongs to: the website account it was opened with, or (for a ticket opened
// in Discord by someone without a website account) the account later signed in with that same
// Discord ID. Website accounts are only made by signing in with Discord, so the Discord ID is the
// player. Without such an account the player has no website access until they sign in.
function isTicketOwner(request, user) {
  if (!request || !user) return false;
  if (request.userId) return request.userId === user.id;
  return Boolean(user.discordId && request.discordUserId && String(request.discordUserId) === String(user.discordId));
}
// Who may see a ticket on the website: the player it belongs to; while unclaimed, staff with
// Support (the queue); once claimed, only the claimer, the owner and staff the owner gave Take
// over tickets (they can take it over).
function websiteAccess(db, user, request) {
  if (!request || !user) return false;
  if (isTicketOwner(request, user)) return true;
  const roles = require('./roles');
  if (!roles.can(db, user, 'support')) return false;
  if (roles.isOwner(user) || !request.claimedByDiscordId) return true;
  if (request.claimedByDiscordId === user.discordId || request.claimedByDiscordId === 'web:' + user.id) return true;
  return roles.can(db, user, 'ticket_takeover');
}
// How staff pages name the person who opened a ticket: their website username, or their
// Discord name when they have no website account yet.
function requesterLabel(db, request) {
  const user = request?.userId ? (db.users || []).find((u) => u.id === request.userId) : null;
  if (user) return '@' + user.username;
  const name = String(request?.discordUsername || '').trim();
  return name ? name + ' (Discord · no website account)' : 'Discord member (no website account)';
}
// Tickets opened in Discord before the player had a website account join that account when it
// is made (sign-in with the same Discord ID). Returns how many tickets were attached.
function attachTicketsToAccount(db, user) {
  if (!user || !user.discordId) return 0;
  let n = 0;
  for (const request of db.supportRequests || []) {
    if (request.userId || String(request.discordUserId || '') !== String(user.discordId)) continue;
    request.userId = user.id;
    for (const message of request.messages || []) {
      if (!message.authorUserId && message.authorRole === 'user' && String(message.authorDiscordId || '') === String(user.discordId)) message.authorUserId = user.id;
    }
    n++;
  }
  return n;
}
// A TokenBlox match link from Discord: only this site's own address (PUBLIC_URL, tokenblox.site)
// and the path /matches/mat_…; anything else is not a TokenBlox match link.
function siteHosts(env = process.env) {
  const hosts = new Set(['tokenblox.site', 'www.tokenblox.site']);
  try { const h = new URL(String(env.PUBLIC_URL || '')).hostname.toLowerCase(); if (h) { hosts.add(h); hosts.add(h.replace(/^www\./, '')); hosts.add('www.' + h.replace(/^www\./, '')); } } catch {}
  return hosts;
}
function siteMatchId(value, env = process.env) {
  let u; try { u = new URL(String(value || '').trim()); } catch { return ''; }
  if (!['https:', 'http:'].includes(u.protocol) || !siteHosts(env).has(u.hostname.toLowerCase())) return '';
  const m = u.pathname.match(/^\/matches\/(mat_[a-f0-9]{6,40})\/?$/);
  return m ? m[1] : '';
}

// Waiting in the queue: open and nobody has claimed it.
function inQueue(request) {
  return String(request?.status || '') === 'open' && !request.claimedByDiscordId;
}

function isOpenTicket(request) {
  return OPEN_STATUSES.includes(String(request?.status || 'open'));
}

function lastConversationMessage(request) {
  const messages = Array.isArray(request?.messages) ? request.messages : [];
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].kind !== 'system') return messages[i];
  }
  return null;
}

function ticketStage(request) {
  const status = String(request?.status || 'open');
  if (status === 'escalated') return 'escalated';
  if (!OPEN_STATUSES.includes(status)) return 'resolved';
  if (!request.claimedByDiscordId) return request.onHoldAt ? 'on_hold' : 'new';
  const last = lastConversationMessage(request);
  return last && last.authorRole === 'staff' ? 'waiting_player' : 'waiting_staff';
}

// When the current stage started, used to sort the queue oldest-waiting first.
function waitingSince(request) {
  const stage = ticketStage(request);
  if (stage === 'new') return request.createdAt;
  if (stage === 'on_hold') return request.onHoldAt || request.createdAt;
  if (stage === 'escalated') return request.emergencyEscalatedAt || request.updatedAt || request.createdAt;
  if (stage === 'resolved') return request.resolvedAt || request.updatedAt || request.createdAt;
  return lastConversationMessage(request)?.createdAt || request.claimedAt || request.createdAt;
}

function isOverdue(request, nowMs = Date.now()) {
  const stage = ticketStage(request);
  const since = Date.parse(waitingSince(request) || '');
  if (!Number.isFinite(since)) return false;
  if (stage === 'new') return nowMs - since > UNCLAIMED_OVERDUE_MS;
  if (stage === 'waiting_staff' || stage === 'escalated') return nowMs - since > STAFF_REPLY_OVERDUE_MS;
  return false;
}

// Website-written messages that have not reached the ticket's Discord room yet.
function pendingDiscordMessages(request, nowMs = Date.now(), olderThanMs = 0) {
  if (!(request?.discordChannelId || request?.discordThreadId)) return [];
  return (request.messages || []).filter((m) => m.source === 'website' && m.kind !== 'initial' && !m.discordDeliveredAt
    && nowMs - Date.parse(m.createdAt || 0) >= olderThanMs);
}

// What the ticket page shows under a message the player or staff wrote on the website.
function deliveryState(request, message) {
  if (message.source !== 'website' || message.kind === 'system') return null;
  if (message.discordDeliveredAt) return 'delivered';
  if (!(request.discordChannelId || request.discordThreadId)) return 'room_pending';
  return 'sending';
}

function staffNameForDiscordId(db, discordId) {
  if (!discordId) return null;
  if (String(discordId).startsWith('web:')) {
    const user = (db.users || []).find((u) => u.id === String(discordId).slice(4));
    return user ? '@' + user.username : 'staff';
  }
  const user = (db.users || []).find((u) => u.discordId === discordId);
  return user ? '@' + user.username : 'Discord staff';
}

module.exports = { MATCH_CATEGORIES, matchCategory, isTicketOwner, websiteAccess, requesterLabel, attachTicketsToAccount, siteHosts, siteMatchId,
  QUEUE_GROUPS,
  ticketGroup,
  inQueue,
  UNCLAIMED_CLOSE_MS,
  unclaimedClosesAt,
  OPEN_STATUSES,
  STAGE_LABELS,
  DISCORD_STUCK_MS,
  isOpenTicket,
  lastConversationMessage,
  ticketStage,
  waitingSince,
  isOverdue,
  pendingDiscordMessages,
  deliveryState,
  staffNameForDiscordId
};
