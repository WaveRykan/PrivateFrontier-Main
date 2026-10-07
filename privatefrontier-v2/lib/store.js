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
    sessions: [],
    adminActions: [],
    bannedIps: [],
    settings: {
      platformFeePercent: 10,
      startingTestBalanceCents: 10000,
      regions: ['EU', 'NA', 'ME'],
      modes: ['1v1', '2v2'],
      allowedFirstTo: [3, 5, 7],
      rulesets: ['Standard', 'Competitive'],
      allowedEntriesCents: [500, 1000, 2500, 5000]
    }
  };
}

function normalizeDb(db) {
  const base = defaultDb();
  for (const key of ['users','inviteCodes','matches','tournaments','teams','teamInvites','supportRequests','ledger','sessions','adminActions','bannedIps']) {
    if (!Array.isArray(db[key])) db[key] = base[key];
  }
  db.settings = { ...base.settings, ...(db.settings || {}) };
  for (const request of db.supportRequests) {
    if (!Array.isArray(request.messages)) request.messages = [];
    if (!request.status) request.status = 'open';
    if (request.status === 'closed') request.status = 'resolved';
    if (!request.discordChannelId && request.discordThreadId) request.discordChannelId = request.discordThreadId;
    if (request.claimedByDiscordId === undefined) request.claimedByDiscordId = null;
    if (request.claimedAt === undefined) request.claimedAt = null;
    if (request.resolvedAt === undefined) request.resolvedAt = null;
    if (request.resolvedByDiscordId === undefined) request.resolvedByDiscordId = null;
    if (request.emergencyEscalatedAt === undefined) request.emergencyEscalatedAt = null;
    if (request.emergencyEscalatedByDiscordId === undefined) request.emergencyEscalatedByDiscordId = null;
    if (request.emergencyMisuseWarningAt === undefined) request.emergencyMisuseWarningAt = null;
    if (request.emergencyMisuseWarningByDiscordId === undefined) request.emergencyMisuseWarningByDiscordId = null;
    if (request.reopenRequest === undefined) request.reopenRequest = null;
    if (!Number.isInteger(request.discordStateVersion)) request.discordStateVersion = 0;
    if (!Number.isInteger(request.discordStateDeliveredVersion)) request.discordStateDeliveredVersion = 0;
  }
  for (const team of db.teams) {
    if (!Array.isArray(team.memberIds)) team.memberIds = team.ownerId ? [team.ownerId] : [];
    if (team.ownerId && !team.memberIds.includes(team.ownerId)) team.memberIds.unshift(team.ownerId);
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
function money(cents) { return `$${(Number(cents || 0) / 100).toFixed(2)}`; }
function userBalance(db, userId) { return db.ledger.filter((e) => e.userId === userId).reduce((s, e) => s + e.amountCents, 0); }
function appendLedger(db, { userId, amountCents, type, matchId = null, tournamentId = null, note = '' }) {
  const entry = { id: id('txn'), userId, amountCents, type, matchId, tournamentId, note, createdAt: now() };
  db.ledger.push(entry); return entry;
}
function userMatches(db, userId) { return db.matches.filter((m) => m.creatorId === userId || m.joinerId === userId); }
function userStats(db, userId) {
  const settled = userMatches(db, userId).filter((m) => m.status === 'settled');
  const wins = settled.filter((m) => m.winnerId === userId).length;
  const losses = settled.length - wins;
  const earnedCents = db.ledger.filter((e) => e.userId === userId && e.type === 'match_prize').reduce((s,e)=>s+e.amountCents,0);
  const feesPaidEntryCents = settled.reduce((sum, m) => sum + (m.entryCents || 0), 0);
  const profitCents = db.ledger.filter((e) => e.userId === userId && ['match_lock','match_prize','match_refund'].includes(e.type)).reduce((s,e)=>s+e.amountCents,0);
  let streak = 0;
  const ordered = settled.slice().sort((a,b) => new Date(b.settledAt || b.createdAt) - new Date(a.settledAt || a.createdAt));
  for (const m of ordered) { if (m.winnerId === userId) streak++; else break; }
  return { matches: settled.length, wins, losses, earnedCents, profitCents, streak, feesPaidEntryCents };
}

module.exports = { DB_FILE, loadDb, saveDb, id, now, money, userBalance, appendLedger, userMatches, userStats };
