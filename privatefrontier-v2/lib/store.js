const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA_DIR = path.join(__dirname, '..', 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');

function defaultDb() {
  return {
    users: [],
    inviteCodes: [],
    matches: [],
    tournaments: [],
    teams: [],
    teamInvites: [],
    supportRequests: [],
    ledger: [],
    notifications: [],
    playerMarkers: [],
    referrals: [],
    auditLog: [],
    sessions: [],
    adminActions: [],
    bannedIps: [],
    settings: {
      platformFeePercent: 10,
      startingTestBalanceCents: 10000,
      minimumEntryCents: 50,
      maximumEntryCents: 100000,
      robloxUnlinkFeeCents: 200,
      referralRewardCents: 100,
      regions: ['EU', 'NA', 'ME'],
      platforms: ['Both', 'PC', 'Mobile'],
      modes: ['1v1', '2v2'],
      allowedFirstTo: [3, 5, 7],
      rulesets: ['Standard', 'Competitive'],
      allowedEntriesCents: [50, 100, 200, 500, 1000],
      resultDelaySeconds: 120,
      disputeEvidenceSeconds: 180,
      resultResponseSeconds: 300,
      readyCheckSeconds: 300,
      waitingMatchExpiryMinutes: 60,
      teamInviteExpiryHours: 72,
      attachmentMaxBytes: 10 * 1024 * 1024,
      featureMaintenance: { matches: false, support: false, reason: '' }
    }
  };
}

function defaultStreamerMode() {
  return {
    enabled: false,
    hideTokenBalance: false,
    hideEarnings: false,
    hideUsername: false
  };
}

function defaultConnections(user = {}) {
  return {
    discord: user.discordId ? {
      status: 'connected',
      username: user.discordUsername || user.username || '',
      connectedAt: user.discordVerifiedAt || user.createdAt || null
    } : { status: 'disconnected' },
    roblox: { status: 'disconnected' },
    twitch: { status: 'disconnected' },
    x: { status: 'disconnected' }
  };
}

function normalizeUser(user) {
  if (user.displayName === undefined) user.displayName = user.discordGlobalName || user.username || '';
  if (user.preferredPlatform === undefined) user.preferredPlatform = 'Both';
  if (user.primaryRegion === undefined) user.primaryRegion = '';
  if (user.onboardingCompletedAt === undefined) user.onboardingCompletedAt = null;
  if (!user.streamerMode || typeof user.streamerMode !== 'object') user.streamerMode = defaultStreamerMode();
  user.streamerMode = { ...defaultStreamerMode(), ...user.streamerMode };
  if (!user.connections || typeof user.connections !== 'object') user.connections = defaultConnections(user);
  user.connections = { ...defaultConnections(user), ...user.connections };
  if (user.discordId) {
    user.connections.discord = {
      status: 'connected',
      username: user.discordUsername || user.username || '',
      connectedAt: user.discordVerifiedAt || user.createdAt || null
    };
  }
  if (!Array.isArray(user.quickMatchPresets)) user.quickMatchPresets = [];
  user.quickMatchPresets = user.quickMatchPresets.slice(0, 2);
  if (user.lastMatchSettings === undefined) user.lastMatchSettings = null;
  if (!user.savedMatchFilters || typeof user.savedMatchFilters !== 'object') user.savedMatchFilters = { mode: '', region: '', platform: '', entry: '' };
  if (user.accountStanding === undefined) user.accountStanding = 'good';
  if (!Array.isArray(user.staffNotes)) user.staffNotes = [];
  if (user.referralCode === undefined) user.referralCode = null;
  if (user.referredByUserId === undefined) user.referredByUserId = null;
  if (user.referralQualifiedAt === undefined) user.referralQualifiedAt = null;
  return user;
}

function normalizeMatch(match) {
  if (!Array.isArray(match.readyUserIds)) match.readyUserIds = [];
  if (!Array.isArray(match.reports)) match.reports = [];
  if (!Array.isArray(match.chatMessages)) match.chatMessages = [];
  if (!Array.isArray(match.timeline)) match.timeline = [];
  if (!Array.isArray(match.cancelVotes)) match.cancelVotes = [];
  if (!Array.isArray(match.evidenceSubmissions)) match.evidenceSubmissions = [];
  if (match.platformPreference === undefined) match.platformPreference = 'Both';
  if (match.platformLock === undefined) match.platformLock = false;
  if (match.visibility === undefined) match.visibility = 'public';
  if (match.joinCode === undefined) match.joinCode = null;
  if (match.resultAvailableAt === undefined) match.resultAvailableAt = match.startedAt ? new Date(new Date(match.startedAt).getTime() + 120000).toISOString() : null;
  if (match.evidenceDeadlineAt === undefined) match.evidenceDeadlineAt = null;
  if (match.lastActivityAt === undefined) match.lastActivityAt = match.createdAt || null;
  if (match.expiresAt === undefined) match.expiresAt = match.status === 'waiting' && match.createdAt ? new Date(new Date(match.createdAt).getTime() + 60 * 60 * 1000).toISOString() : null;
  return match;
}

function normalizeDb(db) {
  const base = defaultDb();
  for (const key of ['users','inviteCodes','matches','tournaments','teams','teamInvites','supportRequests','ledger','notifications','playerMarkers','referrals','auditLog','sessions','adminActions','bannedIps']) {
    if (!Array.isArray(db[key])) db[key] = base[key];
  }
  db.settings = { ...base.settings, ...(db.settings || {}) };

  for (const user of db.users) normalizeUser(user);
  for (const match of db.matches) normalizeMatch(match);

  for (const request of db.supportRequests) {
    if (!Array.isArray(request.messages)) request.messages = [];
    if (!request.status) request.status = 'open';
    if (request.status === 'closed') request.status = 'resolved';
    if (!request.discordChannelId && request.discordThreadId) request.discordChannelId = request.discordThreadId;
    if (request.claimedByDiscordId === undefined) request.claimedByDiscordId = null;
    if (request.claimedAt === undefined) request.claimedAt = null;
    if (request.resolvedAt === undefined) request.resolvedAt = null;
    if (request.resolvedByDiscordId === undefined) request.resolvedByDiscordId = null;
    if (request.resolutionReason === undefined) request.resolutionReason = null;
    if (request.resolutionCategory === undefined) request.resolutionCategory = null;
    if (request.emergencyEscalatedAt === undefined) request.emergencyEscalatedAt = null;
    if (request.emergencyEscalatedByDiscordId === undefined) request.emergencyEscalatedByDiscordId = null;
    if (request.emergencyMisuseWarningAt === undefined) request.emergencyMisuseWarningAt = null;
    if (request.emergencyMisuseWarningByDiscordId === undefined) request.emergencyMisuseWarningByDiscordId = null;
    if (request.reopenRequest === undefined) request.reopenRequest = null;
    if (request.feedback === undefined) request.feedback = null;
    if (!Number.isInteger(request.discordStateVersion)) request.discordStateVersion = 0;
    if (!Number.isInteger(request.discordStateDeliveredVersion)) request.discordStateDeliveredVersion = 0;
    for (const message of request.messages) {
      if (!Array.isArray(message.attachments)) message.attachments = [];
      if (!message.kind) message.kind = 'message';
    }
  }

  for (const team of db.teams) {
    if (!Array.isArray(team.memberIds)) team.memberIds = team.ownerId ? [team.ownerId] : [];
    if (team.ownerId && !team.memberIds.includes(team.ownerId)) team.memberIds.unshift(team.ownerId);
    if (!Array.isArray(team.captainIds)) team.captainIds = [];
    if (!Array.isArray(team.activity)) team.activity = [];
  }

  for (const invite of db.teamInvites) {
    if (!invite.expiresAt && invite.createdAt) invite.expiresAt = new Date(new Date(invite.createdAt).getTime() + db.settings.teamInviteExpiryHours * 3600000).toISOString();
  }

  return db;
}

function ensureDb() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(DB_FILE)) fs.writeFileSync(DB_FILE, JSON.stringify(defaultDb(), null, 2));
}

function loadDb() {
  ensureDb();
  return normalizeDb(JSON.parse(fs.readFileSync(DB_FILE, 'utf8')));
}

function saveDb(db) {
  ensureDb();
  const temp = `${DB_FILE}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(normalizeDb(db), null, 2));
  fs.renameSync(temp, DB_FILE);
}

function id(prefix = 'id') { return `${prefix}_${crypto.randomBytes(8).toString('hex')}`; }
function now() { return new Date().toISOString(); }
function tokenAmount(cents) {
  const value = Number(cents || 0) / 100;
  return Number.isInteger(value) ? String(value) : value.toFixed(2).replace(/0+$/,'').replace(/\.$/,'');
}
function money(cents) { return `${tokenAmount(cents)} Token${Math.abs(Number(cents || 0)) === 100 ? '' : 's'}`; }
function userBalance(db, userId) { return db.ledger.filter((e) => e.userId === userId).reduce((s, e) => s + Number(e.amountCents || 0), 0); }

function appendLedger(db, { userId, amountCents, type, matchId = null, tournamentId = null, referralId = null, connectionProvider = null, note = '', metadata = null }) {
  const entry = {
    id: id('txn'),
    userId,
    amountCents: Number(amountCents || 0),
    type,
    matchId,
    tournamentId,
    referralId,
    connectionProvider,
    note,
    metadata,
    createdAt: now()
  };
  db.ledger.push(entry);
  return entry;
}

function addAudit(db, { actorUserId = null, actorDiscordId = null, action, entityType = null, entityId = null, before = null, after = null, metadata = null }) {
  const row = { id: id('audit'), actorUserId, actorDiscordId, action, entityType, entityId, before, after, metadata, createdAt: now() };
  db.auditLog.push(row);
  if (db.auditLog.length > 10000) db.auditLog = db.auditLog.slice(-10000);
  return row;
}

function addNotification(db, userId, { type = 'general', title, message = '', href = '', metadata = null }) {
  if (!userId) return null;
  const row = { id: id('ntf'), userId, type, title: String(title || '').slice(0,120), message: String(message || '').slice(0,1000), href: String(href || '').slice(0,500), metadata, readAt: null, createdAt: now() };
  db.notifications.push(row);
  if (db.notifications.length > 10000) db.notifications = db.notifications.slice(-10000);
  return row;
}

function userMatches(db, userId) { return db.matches.filter((m) => m.creatorId === userId || m.joinerId === userId); }
function userStats(db, userId) {
  const settled = userMatches(db, userId).filter((m) => m.status === 'settled');
  const wins = settled.filter((m) => m.winnerId === userId).length;
  const losses = settled.length - wins;
  const earnedCents = db.ledger.filter((e) => e.userId === userId && e.type === 'match_prize').reduce((s,e)=>s+Number(e.amountCents||0),0);
  const feesPaidEntryCents = settled.reduce((sum, m) => sum + Number(m.entryCents || 0), 0);
  const profitCents = db.ledger.filter((e) => e.userId === userId && ['match_lock','match_prize','match_refund'].includes(e.type)).reduce((s,e)=>s+Number(e.amountCents||0),0);
  let streak = 0;
  const ordered = settled.slice().sort((a,b) => new Date(b.settledAt || b.createdAt) - new Date(a.settledAt || a.createdAt));
  for (const m of ordered) { if (m.winnerId === userId) streak++; else break; }
  return { matches: settled.length, wins, losses, earnedCents, profitCents, streak, feesPaidEntryCents };
}

module.exports = {
  DATA_DIR,
  DB_FILE,
  loadDb,
  saveDb,
  id,
  now,
  money,
  tokenAmount,
  userBalance,
  appendLedger,
  addAudit,
  addNotification,
  userMatches,
  userStats
};
