'use strict';

const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, '..', 'data');
const STATE_FILE = path.join(DATA_DIR, 'state.json');

function defaultState() {
  return {
    version: 1,
    guilds: {},
    warnings: {},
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
  if (!Array.isArray(state.cases)) state.cases = [];
  if (!Number.isInteger(state.nextCaseNumber) || state.nextCaseNumber < 1) state.nextCaseNumber = 1;
  if (!state.maintenance || typeof state.maintenance !== 'object') state.maintenance = { enabled: false, reason: '' };
  return { ...base, ...state };
}

function loadState() {
  ensureState();
  try {
    return normalizeState(JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')));
  } catch {
    return defaultState();
  }
}

function saveState(state) {
  ensureState();
  const temp = `${STATE_FILE}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(normalizeState(state), null, 2));
  fs.renameSync(temp, STATE_FILE);
}

function guildConfig(state, guildId) {
  state.guilds[guildId] ||= {
    supportChannelId: null,
    logsChannelId: null,
    staffRoleId: null,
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

module.exports = {
  STATE_FILE,
  loadState,
  saveState,
  guildConfig,
  getWarnings,
  addWarning,
  clearWarnings,
  createCase,
  findCase
};
