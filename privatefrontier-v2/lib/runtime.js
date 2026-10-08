// In-memory process state that should not be written to db.json on every bot poll.
// TokenBlox Bot polls the support outbox every few seconds; remembering when it last did
// lets the admin dashboard say whether the Discord side is actually connected.
const BOT_ONLINE_WINDOW_MS = 30 * 1000;

const botHealth = {
  lastOutboxAt: null,
  lastMissingRoomAt: null
};

function markBotPoll() {
  botHealth.lastOutboxAt = new Date().toISOString();
}

function botStatus(nowMs = Date.now()) {
  const last = Date.parse(botHealth.lastOutboxAt || '');
  if (!Number.isFinite(last)) return { online: false, lastSeenAt: null, label: 'Not seen' };
  const online = nowMs - last <= BOT_ONLINE_WINDOW_MS;
  return { online, lastSeenAt: botHealth.lastOutboxAt, label: online ? 'Online' : 'Offline' };
}

module.exports = { botHealth, markBotPoll, botStatus };
