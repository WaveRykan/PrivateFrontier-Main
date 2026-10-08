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

module.exports = {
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
