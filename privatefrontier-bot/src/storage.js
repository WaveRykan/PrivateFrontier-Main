'use strict';

const fs = require('fs');
const path = require('path');

// TOKENBLOX_BOT_DATA_DIR lets tests use a temporary folder; the bot always uses data/.
const DATA_DIR = process.env.TOKENBLOX_BOT_DATA_DIR || path.join(__dirname, '..', 'data');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
// Set only by /setup set (staff_role = staff roles, higher_ups_role = escalations).
// reopenChannelId / appealReviewChannelId are the staff rooms chosen with /setup set (the reopen
// room the bot made itself, when none is chosen, stays reopenRequestsChannelId).
const SETUP_FIELDS = ['supportChannelId', 'logsChannelId', 'staffRoleId', 'higherUpsRoleId', 'announcementsChannelId', 'reopenChannelId', 'appealReviewChannelId'];

function defaultState() {
  return {
    version: 2,
    guilds: {},
    warnings: {},
    moderationActions: [],
    cases: [],
    nextCaseNumber: 1,
    maintenance: { enabled: false, reason: '' }
  };
}

function ensureState() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(STATE_FILE)) {
    fs.writeFileSync(STATE_FILE, JSON.stringify(defaultState(), null, 2));
  }
}

function normalizeState(state) {
  const base = defaultState();
  if (!state || typeof state !== 'object') return base;
  if (!state.guilds || typeof state.guilds !== 'object') state.guilds = {};
  if (!state.warnings || typeof state.warnings !== 'object') state.warnings = {};
  if (!Array.isArray(state.moderationActions)) state.moderationActions = [];
  if (!Array.isArray(state.cases)) state.cases = [];
  if (!Number.isInteger(state.nextCaseNumber) || state.nextCaseNumber < 1) state.nextCaseNumber = 1;
  if (!state.maintenance || typeof state.maintenance !== 'object') state.maintenance = { enabled: false, reason: '' };
  return { ...base, ...state };
}

// A damaged state file is kept as a copy and never overwritten, so the server setup (support
// channel, staff role, higher-ups role) can be restored instead of being silently wiped.
function readDisk() {
  if (!fs.existsSync(STATE_FILE)) return null;
  const raw = fs.readFileSync(STATE_FILE, 'utf8');
  try { return JSON.parse(raw); }
  catch (err) {
    const copy = `${STATE_FILE}.damaged-${Date.now()}`;
    try { fs.copyFileSync(STATE_FILE, copy); } catch {}
    const e = new Error('TokenBlox Bot state file is damaged; a copy was saved as ' + path.basename(copy) + '. Not overwriting it: restore it or fix it by hand.');
    e.code = 'STATE_DAMAGED';
    throw e;
  }
}

function loadState() {
  ensureState();
  try {
    return normalizeState(readDisk());
  } catch (err) {
    console.error('[storage]', err.message);
    return { ...defaultState(), damaged: true };
  }
}

// Handlers load the state, wait for Discord or the website, then save. The server setup is
// therefore always taken from the file as it is now, so a save from an older copy can never undo
// a newer /setup set (for example put back an old staff role). Only /setup set replaces the
// configuration of its own server (`setupGuildId`).
function saveState(state, { setupGuildId = null } = {}) {
  ensureState();
  const disk = readDisk(); // throws on a damaged file: nothing is written
  if (state.damaged) throw Object.assign(new Error('TokenBlox Bot state could not be read at start; not saving over it.'), { code: 'STATE_DAMAGED' });
  const next = normalizeState({ ...state });
  delete next.damaged;
  const guilds = { ...((disk && disk.guilds) || {}) };
  for (const [gid, cfg] of Object.entries(next.guilds || {})) {
    if (gid === setupGuildId || !guilds[gid]) { guilds[gid] = cfg; continue; }
    const kept = {};
    for (const key of SETUP_FIELDS) if (key in guilds[gid]) kept[key] = guilds[gid][key];
    guilds[gid] = { ...guilds[gid], ...cfg, ...kept }; // other fields (e.g. the reopen room) as before
  }
  next.guilds = guilds;
  const temp = `${STATE_FILE}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(next, null, 2));
  fs.renameSync(temp, STATE_FILE);
}

function guildConfig(state, guildId) {
  state.guilds[guildId] ||= {
    supportChannelId: null,
    reopenRequestsChannelId: null,
    reopenChannelId: null,
    appealReviewChannelId: null,
    logsChannelId: null,
    staffRoleId: null,
    higherUpsRoleId: null,
    announcementsChannelId: null
  };
  return state.guilds[guildId];
}

function warningKey(guildId, userId) {
  return `${guildId}:${userId}`;
}

function getWarnings(state, guildId, userId) {
  return Array.isArray(state.warnings[warningKey(guildId, userId)])
    ? state.warnings[warningKey(guildId, userId)]
    : [];
}

function addWarning(state, guildId, userId, warning) {
  const key = warningKey(guildId, userId);
  state.warnings[key] ||= [];
  state.warnings[key].push(warning);
  return state.warnings[key];
}

function clearWarnings(state, guildId, userId) {
  delete state.warnings[warningKey(guildId, userId)];
}

function createCase(state, payload) {
  const number = state.nextCaseNumber++;
  const record = {
    id: `PF-${String(number).padStart(5, '0')}`,
    number,
    status: 'open',
    claimedBy: null,
    claimedAt: null,
    closedBy: null,
    closedAt: null,
    createdAt: new Date().toISOString(),
    ...payload
  };
  state.cases.push(record);
  return record;
}

function findCase(state, caseId) {
  return state.cases.find(c => String(c.id).toUpperCase() === String(caseId).toUpperCase()) || null;
}

function addCaseNote(state, caseId, note) {
  const record = findCase(state, caseId);
  if (!record) return null;
  record.notes ||= [];
  record.notes.push(note);
  return record;
}

function addModerationAction(state, action) {
  state.moderationActions ||= [];
  state.moderationActions.push(action);
  if (state.moderationActions.length > 5000) {
    state.moderationActions = state.moderationActions.slice(-5000);
  }
  return action;
}

function getModerationHistory(state, guildId, userId) {
  return (state.moderationActions || []).filter(a => a.guildId === guildId && a.targetUserId === userId);
}

module.exports = {
  STATE_FILE,
  loadState,
  saveState,
  guildConfig,
  getWarnings,
  addWarning,
  clearWarnings,
  createCase,
  findCase,
  addCaseNote,
  addModerationAction,
  getModerationHistory
};
