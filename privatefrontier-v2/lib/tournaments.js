const crypto = require('crypto');
const {
  id, now, money, appendLedger, audit, notify, addMatchEvent, userStats, matchesOfTournament
} = require('./store');

const FORMAT_LABELS = {
  single_elimination: 'Single Elimination',
  double_elimination: 'Double Elimination',
  round_robin: 'Round Robin',
  swiss: 'Swiss',
  most_wins: 'Most Wins',
  points_race: 'Points Race',
  groups_bracket: 'Groups → Bracket'
};

const LOSS_LIMITS = {
  single_elimination: 1,
  double_elimination: 2,
  groups_bracket: 1
};
const ELIMINATION_FORMATS = new Set(['single_elimination','double_elimination']);
const LADDER_FORMATS = new Set(['most_wins','points_race']);
const PRE_START_STATUSES = ['open','full','checkin'];
const CHECKIN_LEAD_DEFAULT_MINUTES = 15;
const START_REMINDER_MINUTES = 15;
const MAX_SCHEDULE_DAYS = 90;

function formatLabel(format) {
  return FORMAT_LABELS[format] || FORMAT_LABELS.single_elimination;
}

function lossLimit(tournament) {
  if (tournament?.format === 'groups_bracket' && tournament.phase !== 'bracket') return null;
  return LOSS_LIMITS[tournament?.format] || null;
}

function isEliminationFormat(tournament) {
  return ELIMINATION_FORMATS.has(tournament?.format) || (tournament?.format === 'groups_bracket' && tournament.phase === 'bracket');
}

function isLadderFormat(tournament) {
  return LADDER_FORMATS.has(tournament?.format);
}

// ---------- Prizes ----------
// A prize split is a list of place ranges, each paying the same amount to every place in it:
// [{ from: 1, to: 1, amountCents: 1200 }, { from: 3, to: 4, amountCents: 400 }, ...].
function normalizePrizeSplit(rows) {
  if (!Array.isArray(rows)) return [];
  return rows
    .map((row) => ({ from: Math.floor(Number(row?.from)), to: Math.floor(Number(row?.to ?? row?.from)), amountCents: Math.round(Number(row?.amountCents)) }))
    .filter((row) => Number.isInteger(row.from) && row.from >= 1 && row.to >= row.from && row.to <= 128 && Number.isFinite(row.amountCents) && row.amountCents >= 0)
    .sort((a, b) => a.from - b.from)
    .slice(0, 20);
}

function ordinal(n) {
  const v = Number(n), mod100 = v % 100;
  if (mod100 >= 11 && mod100 <= 13) return v + 'th';
  return v + (({ 1: 'st', 2: 'nd', 3: 'rd' })[v % 10] || 'th');
}

function placeLabel(from, to) {
  return from === to ? ordinal(from) : ordinal(from) + '-' + ordinal(to);
}

// The rows shown on the Prizes tab. Without a split the champion takes the whole pool.
function prizeRows(tournament) {
  const split = normalizePrizeSplit(tournament?.prizeSplit);
  if (split.length) return split.map((row) => ({ ...row, label: placeLabel(row.from, row.to), places: row.to - row.from + 1 }));
  return Number(tournament?.prizeCents || 0) > 0 ? [{ from: 1, to: 1, amountCents: Number(tournament.prizeCents), label: '1st', places: 1 }] : [];
}

// A prize amount as players read it: Bonus Token prizes always say "Bonus Tokens".
function prizeMoney(tournament, cents) {
  const text = money(cents);
  return tournament?.prizeType === 'bonus' ? text.replace('Token', 'Bonus Token') : text;
}

function prizeSplitTotal(rows) {
  return normalizePrizeSplit(rows).reduce((sum, row) => sum + (row.to - row.from + 1) * row.amountCents, 0);
}

// Amount for each single place: index 0 is 1st place.
function placePrizeAmounts(tournament) {
  const amounts = [];
  for (const row of prizeRows(tournament)) for (let place = row.from; place <= row.to; place++) amounts[place - 1] = row.amountCents;
  return amounts;
}

// Ready-made splits for the admin form, as percentages of the pool per place.
const PRIZE_PRESETS = {
  winner: { label: 'Winner takes all', rows: [[1, 1, 100]] },
  top2: { label: 'Top 2', rows: [[1, 1, 65], [2, 2, 35]] },
  top4: { label: 'Top 4', rows: [[1, 1, 50], [2, 2, 25], [3, 4, 12.5]] },
  top8: { label: 'Top 8', rows: [[1, 1, 40], [2, 2, 20], [3, 4, 40 / 3], [5, 8, 10 / 3]] },
  top16: { label: 'Top 16', rows: [[1, 1, 30], [2, 2, 15], [3, 4, 8], [5, 8, 4], [9, 16, 2.875]] }
};

// Turns a preset into Token amounts for a pool. Rounding leftovers go to 1st place, so the
// split always adds up to the pool exactly.
function presetSplit(presetKey, poolCents) {
  const preset = PRIZE_PRESETS[presetKey] || PRIZE_PRESETS.winner;
  const pool = Math.max(0, Math.round(Number(poolCents || 0)));
  const rows = preset.rows.map(([from, to, pct]) => ({ from, to, amountCents: Math.floor(pool * pct / 100) }));
  const used = rows.reduce((sum, row) => sum + (row.to - row.from + 1) * row.amountCents, 0);
  rows[0].amountCents += pool - used;
  return rows;
}

// ---------- First to ----------
// "5" or "5+2". The number is what the match room plays to; the whole label is shown.
function parseFirstTo(value, fallback = 5) {
  const text = String(value ?? '').trim();
  if (!text) return { value: fallback, label: String(fallback) };
  const match = text.match(/^(\d{1,2})\s*(?:\+\s*(\d{1,2}))?$/);
  if (!match) return { error: 'First to must look like 5 or 3+2.' };
  const base = Number(match[1]), extra = match[2] ? Number(match[2]) : 0;
  if (base < 1 || base > 25 || extra > 10) return { error: 'First to must be between 1 and 25 (extra up to +10).' };
  return { value: base, label: extra ? base + '+' + extra : String(base) };
}

function firstToFor(tournament, stage) {
  const final = stage && stage.bracketRound && stage.bracketRound === stage.bracketRounds;
  if (final && tournament.firstToFinal) return { value: Number(tournament.firstToFinal), label: tournament.firstToFinalLabel || String(tournament.firstToFinal) };
  if (stage?.kind === 'group' && tournament.firstToGroups) return { value: Number(tournament.firstToGroups), label: tournament.firstToGroupsLabel || String(tournament.firstToGroups) };
  return { value: Number(tournament.firstTo || 5), label: tournament.firstToLabel || String(tournament.firstTo || 5) };
}

// ---------- Bracket tree ----------
// Standard seeding order for a bracket of `size` slots: 1 v 8, 4 v 5, 2 v 7, 3 v 6 ... so the
// top seeds can only meet late and the byes go to the top seeds.
function bracketOrder(size) {
  let order = [1];
  while (order.length < size) {
    const n = order.length * 2;
    order = order.flatMap((seed) => [seed, n + 1 - seed]);
  }
  return order;
}

function roundLabel(round, rounds) {
  const left = rounds - round;
  return left === 0 ? 'Final' : left === 1 ? 'Semi-Finals' : left === 2 ? 'Quarter-Finals' : 'Round ' + round;
}

function ensureTournament(tournament) {
  if (!tournament || typeof tournament !== 'object') return tournament;
  if (!FORMAT_LABELS[tournament.format]) tournament.format = 'single_elimination';
  if (!['registration','random','ranked','manual'].includes(tournament.seeding)) tournament.seeding = 'registration';
  if (!Array.isArray(tournament.entrants)) tournament.entrants = [];
  if (!Array.isArray(tournament.bracketStages)) tournament.bracketStages = [];
  if (!Array.isArray(tournament.playerIds)) tournament.playerIds = [];
  if (!Array.isArray(tournament.teamIds)) tournament.teamIds = [];
  if (!Array.isArray(tournament.matchIds)) tournament.matchIds = [];
  if (!Array.isArray(tournament.prizeTransactionIds)) tournament.prizeTransactionIds = [];
  if (!Number.isInteger(Number(tournament.maxEntrants))) tournament.maxEntrants = Number(tournament.maxPlayers || 16);
  tournament.maxEntrants = Math.max(2, Math.min(128, Number(tournament.maxEntrants || 16)));
  tournament.maxPlayers = tournament.maxEntrants;
  if (!tournament.ruleset) tournament.ruleset = 'Standard';
  if (!Number.isInteger(Number(tournament.firstTo))) tournament.firstTo = 5;
  if (tournament.checkInRequired === undefined) tournament.checkInRequired = false;
  if (!tournament.status) tournament.status = 'open';
  if (!tournament.phase) tournament.phase = isLadderFormat(tournament) ? 'ladder' : tournament.format === 'groups_bracket' ? 'groups' : 'competition';
  if (!Array.isArray(tournament.ladderQueue)) tournament.ladderQueue = [];
  if (!Array.isArray(tournament.ladderMatches)) tournament.ladderMatches = [];
  if (!Array.isArray(tournament.opponentHistory)) tournament.opponentHistory = [];
  if (!Array.isArray(tournament.roundSchedule)) tournament.roundSchedule = [];
  if (!Array.isArray(tournament.groups)) tournament.groups = [];
  if (!Array.isArray(tournament.groupRoundSchedule)) tournament.groupRoundSchedule = [];
  tournament.swissRounds = Math.max(2, Math.min(10, Number(tournament.swissRounds || Math.max(3, Math.ceil(Math.log2(Math.max(2, tournament.maxEntrants))) + 1))));
  tournament.openDurationMinutes = Math.max(0, Math.min(1440, Number(tournament.openDurationMinutes ?? 60)));
  tournament.maxOpponentRepeats = Math.max(1, Math.min(20, Number(tournament.maxOpponentRepeats || 2)));
  tournament.repeatCooldownMinutes = Math.max(0, Math.min(1440, Number(tournament.repeatCooldownMinutes ?? 10)));
  tournament.pointsPerWin = Math.max(0, Math.min(100, Number(tournament.pointsPerWin ?? 3)));
  tournament.pointsPerLoss = Math.max(0, Math.min(100, Number(tournament.pointsPerLoss ?? 0)));
  tournament.groupSize = Math.max(3, Math.min(8, Number(tournament.groupSize || 4)));
  tournament.advancePerGroup = Math.max(1, Math.min(tournament.groupSize - 1, Number(tournament.advancePerGroup || 2)));
  if (tournament.pausedAt === undefined) tournament.pausedAt = null;
  if (tournament.endsAt === undefined) tournament.endsAt = null;
  if (tournament.finalizingAt === undefined) tournament.finalizingAt = null;
  if (tournament.startsAt === undefined || !Number.isFinite(Date.parse(tournament.startsAt || ''))) tournament.startsAt = null;
  tournament.checkInLeadMinutes = Math.max(5, Math.min(240, Number(tournament.checkInLeadMinutes ?? CHECKIN_LEAD_DEFAULT_MINUTES) || CHECKIN_LEAD_DEFAULT_MINUTES));
  if (tournament.scheduleMissedAt === undefined) tournament.scheduleMissedAt = null;
  if (tournament.scheduleIssue === undefined) tournament.scheduleIssue = null;
  if (tournament.startReminderSentAt === undefined) tournament.startReminderSentAt = null;
  // Piece 9: display texts, first-to per stage, prize split, no-show forfeits.
  tournament.gameMode = String(tournament.gameMode || '').slice(0, 40);
  tournament.specification = String(tournament.specification || '').slice(0, 60);
  tournament.description = String(tournament.description || '').slice(0, 500);
  if (!Array.isArray(tournament.extraRules)) tournament.extraRules = [];
  tournament.firstTo = Math.max(1, Math.min(25, Number(tournament.firstTo || 5)));
  if (!tournament.firstToLabel) tournament.firstToLabel = String(tournament.firstTo);
  if (tournament.firstToGroups !== undefined && tournament.firstToGroups !== null) tournament.firstToGroups = Math.max(1, Math.min(25, Number(tournament.firstToGroups) || tournament.firstTo));
  if (tournament.firstToFinal !== undefined && tournament.firstToFinal !== null) tournament.firstToFinal = Math.max(1, Math.min(25, Number(tournament.firstToFinal) || tournament.firstTo));
  tournament.readyMinutes = Math.max(2, Math.min(30, Number(tournament.readyMinutes || 10)));
  if (tournament.noShowForfeit === undefined) tournament.noShowForfeit = true;
  // Piece 10: late joins fill a waiting player's slot, matches that start right away, and
  // tournament rules that can replace the normal rules.
  tournament.lateJoinMinutes = Math.max(0, Math.min(60, Number(tournament.lateJoinMinutes ?? 10)));
  if (tournament.lateJoinClosedAt === undefined) tournament.lateJoinClosedAt = null;
  tournament.autoStartMatches = tournament.autoStartMatches === true;
  tournament.replaceRules = tournament.replaceRules === true;
  tournament.prizeCents = Math.max(0, Number(tournament.prizeCents || 0));
  tournament.prizeSplit = normalizePrizeSplit(tournament.prizeSplit);

  if (!tournament.entrants.length && tournament.mode !== '2v2' && tournament.playerIds.length) {
    tournament.entrants = tournament.playerIds.map((userId, index) => ({
      id: userId,
      type: 'user',
      registeredAt: tournament.createdAt || now(),
      registrationIndex: index,
      checkedInUserIds: [],
      checkedInAt: null,
      seed: null,
      losses: 0,
      wins: 0,
      status: 'registered',
      eliminatedAt: null,
      eliminatedStage: null
    }));
  }

  for (let index = 0; index < tournament.entrants.length; index++) {
    const entrant = tournament.entrants[index];
    if (!entrant.type) entrant.type = tournament.mode === '2v2' ? 'team' : 'user';
    if (!entrant.registeredAt) entrant.registeredAt = tournament.createdAt || now();
    if (!Number.isInteger(entrant.registrationIndex)) entrant.registrationIndex = index;
    if (!Array.isArray(entrant.checkedInUserIds)) entrant.checkedInUserIds = [];
    if (entrant.checkedInAt === undefined) entrant.checkedInAt = null;
    if (entrant.seed === undefined) entrant.seed = null;
    if (!Number.isInteger(Number(entrant.losses))) entrant.losses = 0;
    if (!Number.isInteger(Number(entrant.wins))) entrant.wins = 0;
    if (!Number.isInteger(Number(entrant.points))) entrant.points = 0;
    if (!Number.isInteger(Number(entrant.matchesPlayed))) entrant.matchesPlayed = Number(entrant.wins || 0) + Number(entrant.losses || 0);
    if (!Number.isInteger(Number(entrant.groupWins))) entrant.groupWins = 0;
    if (!Number.isInteger(Number(entrant.groupLosses))) entrant.groupLosses = 0;
    if (!Number.isInteger(Number(entrant.groupPoints))) entrant.groupPoints = 0;
    if (entrant.groupId === undefined) entrant.groupId = null;
    if (!entrant.status) entrant.status = 'registered';
    if (entrant.eliminatedAt === undefined) entrant.eliminatedAt = null;
    if (entrant.eliminatedStage === undefined) entrant.eliminatedStage = null;
  }
  return tournament;
}

function entrantRecord(tournament, entrantId) {
  ensureTournament(tournament);
  return tournament.entrants.find((entrant) => entrant.id === entrantId) || null;
}

function entrantPlayerIds(db, tournament, entrantId) {
  const entrant = entrantRecord(tournament, entrantId);
  if (!entrant) return [];
  if (entrant.type === 'team') {
    const team = (db.teams || []).find((item) => item.id === entrant.id);
    return team ? [...new Set((team.memberIds || []).filter(Boolean))] : [];
  }
  return db.users.some((user) => user.id === entrant.id) ? [entrant.id] : [];
}

function entrantCaptainId(db, tournament, entrantId) {
  const entrant = entrantRecord(tournament, entrantId);
  if (!entrant) return null;
  if (entrant.type === 'team') {
    const team = (db.teams || []).find((item) => item.id === entrant.id);
    return team?.ownerId || team?.memberIds?.[0] || null;
  }
  return entrant.id;
}

function entrantName(db, tournament, entrantId) {
  const entrant = entrantRecord(tournament, entrantId);
  if (!entrant) return 'Unknown';
  if (entrant.type === 'team') return (db.teams || []).find((team) => team.id === entrant.id)?.name || 'Unknown team';
  return (db.users || []).find((user) => user.id === entrant.id)?.username || 'Unknown player';
}

function activeEntrants(tournament) {
  ensureTournament(tournament);
  const limit = lossLimit(tournament);
  return tournament.entrants.filter((entrant) => {
    if (['withdrawn','no_show','disqualified','eliminated'].includes(String(entrant.status))) return false;
    return limit == null || Number(entrant.losses || 0) < limit;
  });
}

function registeredPlayerIds(db, tournament) {
  ensureTournament(tournament);
  return playerIdsOfEntrants(db, tournament);
}
// The players of the entrants still in the list, read without ensureTournament. After the last
// entrant leaves, entrants is empty while playerIds still lists them, which is exactly what the
// legacy migration in ensureTournament rebuilds entrants from: going through it re-registered the
// player who had just left (still "registered", 1/16). Withdrawals and removals use this instead.
function playerIdsOfEntrants(db, tournament) {
  return [...new Set(tournament.entrants.flatMap((entrant) => entrantPlayerIds(db, tournament, entrant.id)))];
}

// Owner decision (October 2026): tournament sign-up needs a linked Roblox account for every
// player, on the website and in Discord (whenever Roblox linking is switched on).
function robloxMissing(db, userIds) {
  if (!require('./connections').configured('roblox')) return null;
  const onboarding = require('./onboarding');
  return userIds.map((uid) => (db.users || []).find((u) => u.id === uid)).find((u) => u && !onboarding.robloxConnected(u)) || null;
}

function eligibleTeamForRegistration(db, tournament, user, teamId) {
  const team = (db.teams || []).find((item) => item.id === teamId);
  if (!team) return { error: 'Choose a valid 2v2 team.' };
  if (team.ownerId !== user.id) return { error: 'Only the team owner can register a 2v2 team.' };
  const members = [...new Set((team.memberIds || []).filter(Boolean))];
  if (members.length !== 2) return { error: 'A 2v2 tournament team must contain exactly two players.' };
  const users = members.map((uid) => db.users.find((candidate) => candidate.id === uid)).filter(Boolean);
  if (users.length !== 2 || users.some((candidate) => candidate.bannedAt || ['restricted','suspended'].includes(String(candidate.accountStanding || 'good')))) {
    return { error: 'Every teammate must be eligible for competitive play.' };
  }
  // The team owner's own country is checked where they register (website or Discord); every
  // other teammate is checked here, on their country of residence (the same rule Discord uses).
  for (const mate of users) {
    if (mate.id === user.id) continue;
    const block = require('./countries').blockMessage(db, null, mate, 'tournaments');
    if (block) return { error: 'Your teammate @' + mate.username + ' cannot take part: ' + block };
  }
  const noRoblox = robloxMissing(db, members);
  if (noRoblox) return { error: noRoblox.id === user.id ? 'Link your Roblox account before registering.' : '@' + noRoblox.username + ' must link their Roblox account before your team can register.', code: 'roblox' };
  const alreadyUsed = tournament.entrants.some((entrant) => entrant.type === 'team' && entrantPlayerIds(db, tournament, entrant.id).some((uid) => members.includes(uid)));
  if (alreadyUsed) return { error: 'One of these players is already registered in this tournament.' };
  return { team, members };
}

// Same internet connection: the rule regular matches use (lib/v9.js sharedNetworkConflict), with
// the same Platform switch and the same per-player staff exemption. Staff are told; nobody is
// blocked except where a regular match would block the join (a direct pairing).
function sharedNetwork(db, aIds, bIds) { return require('./v9').sharedNetworkConflict(db, aIds, bIds); }
function flagSharedNetwork(db, tournament, conflict, where, href) {
  const name = (uid) => '@' + ((db.users || []).find((u) => u.id === uid)?.username || 'player');
  audit(db, { action: 'tournament_same_network', targetType: 'tournament', targetId: tournament.id, after: { userIds: [conflict.a, conflict.b], where } });
  for (const s of require('./roles').staffWith(db, 'tournaments')) notify(db, s.id, 'tournament_staff', 'Same internet connection', tournament.title + ': ' + name(conflict.a) + ' and ' + name(conflict.b) + ' use the same internet connection (' + where + '). Check it is not a second account; family members sharing Wi-Fi can be allowed on the player\'s admin page.', href);
}

function registerEntrant(db, tournament, user, teamId = '') {
  ensureTournament(tournament);
  if (tournament.status === 'running') return lateJoinEntrant(db, tournament, user, teamId);
  if (!['open','full'].includes(String(tournament.status))) return { error: 'Registration is closed.' };
  if (tournament.entrants.length >= tournament.maxEntrants) return { error: 'Tournament registration is full.' };
  if (user.bannedAt || ['restricted','suspended'].includes(String(user.accountStanding || 'good'))) return { error: 'This account cannot register for competitive events.' };

  let entrant;
  if (tournament.mode === '2v2') {
    const check = eligibleTeamForRegistration(db, tournament, user, teamId);
    if (check.error) return check;
    if (tournament.entrants.some((item) => item.id === check.team.id)) return { error: 'This team is already registered.' };
    entrant = {
      id: check.team.id,
      type: 'team',
      registeredAt: now(),
      registrationIndex: tournament.entrants.length,
      checkedInUserIds: [],
      checkedInAt: null,
      seed: null,
      losses: 0,
      wins: 0,
      status: 'registered',
      eliminatedAt: null,
      eliminatedStage: null
    };
    tournament.teamIds.push(check.team.id);
    tournament.playerIds = [...new Set([...tournament.playerIds, ...check.members])];
  } else {
    if (tournament.entrants.some((item) => item.id === user.id)) return { error: 'You are already registered.' };
    if (robloxMissing(db, [user.id])) return { error: 'Link your Roblox account before registering.', code: 'roblox' };
    entrant = {
      id: user.id,
      type: 'user',
      registeredAt: now(),
      registrationIndex: tournament.entrants.length,
      checkedInUserIds: [],
      checkedInAt: null,
      seed: null,
      losses: 0,
      wins: 0,
      status: 'registered',
      eliminatedAt: null,
      eliminatedStage: null
    };
    tournament.playerIds.push(user.id);
  }

  tournament.entrants.push(entrant);
  if (tournament.entrants.length >= tournament.maxEntrants) tournament.status = 'full';
  {
    const mine = entrantPlayerIds(db, tournament, entrant.id);
    for (const other of tournament.entrants) {
      const clash = other.id !== entrant.id && sharedNetwork(db, mine, entrantPlayerIds(db, tournament, other.id));
      if (clash) { flagSharedNetwork(db, tournament, clash, 'both registered', '/tournaments/' + tournament.id + '#staff'); break; }
    }
  }
  for (const uid of entrantPlayerIds(db, tournament, entrant.id)) {
    notify(db, uid, 'tournament', 'Tournament registration confirmed', 'You are registered for ' + tournament.title + '.', '/tournaments/' + tournament.id);
  }
  audit(db, {
    actorUserId: user.id,
    action: 'tournament_registered',
    targetType: 'tournament',
    targetId: tournament.id,
    after: { entrantId: entrant.id, entrantType: entrant.type }
  });
  return { entrant };
}

function checkInEntrant(db, tournament, user) {
  ensureTournament(tournament);
  if (tournament.status !== 'checkin') return { error: 'Tournament check-in is not open.' };
  const entrant = tournament.entrants.find((candidate) => entrantPlayerIds(db, tournament, candidate.id).includes(user.id));
  if (!entrant) { const r = reserveCheckIn(db, tournament, user); if (r) return r; }
  if (!entrant || !['registered','checked_in'].includes(String(entrant.status))) return { error: 'You are not registered for this tournament.' };
  if (!entrant.checkedInUserIds.includes(user.id)) entrant.checkedInUserIds.push(user.id);
  const required = entrantPlayerIds(db, tournament, entrant.id);
  if (required.length && required.every((uid) => entrant.checkedInUserIds.includes(uid))) {
    entrant.checkedInAt = now();
    entrant.status = 'checked_in';
  }
  audit(db, {
    actorUserId: user.id,
    action: 'tournament_checkin',
    targetType: 'tournament',
    targetId: tournament.id,
    after: { entrantId: entrant.id, fullyCheckedIn: Boolean(entrant.checkedInAt) }
  });
  return { entrant };
}

function deterministicRankScore(db, tournament, entrant) {
  const ids = entrantPlayerIds(db, tournament, entrant.id);
  return ids.reduce((sum, uid) => {
    const stats = userStats(db, uid);
    return sum + (Number(stats.wins || 0) * 1000) + Number(stats.earnedCents || 0);
  }, 0);
}

function seededEntrants(db, tournament, entrants) {
  let list = entrants.slice();
  if (tournament.seeding === 'random') {
    for (let i = list.length - 1; i > 0; i--) {
      const j = crypto.randomInt(i + 1);
      [list[i], list[j]] = [list[j], list[i]];
    }
  } else if (tournament.seeding === 'ranked') {
    list.sort((a, b) => deterministicRankScore(db, tournament, b) - deterministicRankScore(db, tournament, a) || a.registrationIndex - b.registrationIndex);
  } else if (tournament.seeding === 'manual') {
    list.sort((a, b) => {
      const aSeed = Number.isFinite(Number(a.seed)) && Number(a.seed) > 0 ? Number(a.seed) : Number.MAX_SAFE_INTEGER;
      const bSeed = Number.isFinite(Number(b.seed)) && Number(b.seed) > 0 ? Number(b.seed) : Number.MAX_SAFE_INTEGER;
      return aSeed - bSeed || a.registrationIndex - b.registrationIndex;
    });
  } else {
    list.sort((a, b) => a.registrationIndex - b.registrationIndex);
  }
  list.forEach((entrant, index) => { entrant.seed = index + 1; });
  return list;
}

function createTournamentMatch(db, tournament, stage, bracketMatch, opts = {}) {
  const aIds = entrantPlayerIds(db, tournament, bracketMatch.entrantAId);
  const bIds = entrantPlayerIds(db, tournament, bracketMatch.entrantBId);
  const creatorId = entrantCaptainId(db, tournament, bracketMatch.entrantAId);
  const joinerId = entrantCaptainId(db, tournament, bracketMatch.entrantBId);
  if (!creatorId || !joinerId || !aIds.length || !bIds.length) {
    bracketMatch.status = 'needs_admin';
    bracketMatch.issue = 'A registered entrant no longer has a valid roster.';
    tournament.needsAdmin = true;
    return null;
  }

  const createdAt = now();
  const match = {
    id: id('mat'),
    gameId: tournament.gameId || null,
    source: 'tournament',
    tournamentId: tournament.id,
    tournamentBracketMatchId: bracketMatch.id,
    tournamentStageNumber: stage.number,
    tournamentStageKind: stage.kind || 'elimination',
    tournamentCompetitionMatchId: bracketMatch.id,
    mode: tournament.mode,
    region: tournament.region,
    ruleset: tournament.ruleset || 'Standard',
    firstTo: firstToFor(tournament, stage).value,
    firstToLabel: firstToFor(tournament, stage).label,
    entryCents: 0,
    platformPreference: 'both',
    strictPlatformLock: false,
    visibility: 'public',
    spectatorVisible: tournament.spectatorVisible !== false,
    creatorId,
    joinerId,
    creatorPlayerIds: aIds,
    joinerPlayerIds: bIds,
    creatorTeamId: tournament.mode === '2v2' ? bracketMatch.entrantAId : null,
    joinerTeamId: tournament.mode === '2v2' ? bracketMatch.entrantBId : null,
    status: 'ready',
    readyUserIds: [],
    reports: [],
    evidence: [],
    events: [],
    chat: [],
    cancelVotes: [],
    createdAt,
    joinedAt: createdAt,
    readyStartedAt: createdAt,
    readyExpiresAt: new Date(Date.now() + Number(tournament.readyMinutes || Math.round(Number(db.settings.readyTimeoutSeconds || 600) / 60)) * 60000).toISOString()
  };
  // A late joiner's match, or every match when staff switched the ready check off, starts
  // straight away: the result can be reported after the usual delay, and a player whose
  // opponent never shows up can claim a no-show; unanswered claims go to staff (see the no-show claim in lib/v9.js).
  const autoStart = Boolean(opts.autoStart || tournament.autoStartMatches);
  if (autoStart) {
    const resultAt = Date.now() + Number(db.settings.resultDelaySeconds || 120) * 1000;
    Object.assign(match, {
      status: 'active', autoStarted: true, lateJoin: Boolean(opts.autoStart), startedAt: createdAt,
      readyUserIds: [...aIds, ...bIds], readyExpiresAt: null,
      resultAvailableAt: new Date(resultAt).toISOString(),
      resultSubmissionDeadlineAt: null,
      disputeDeadlineAt: null, disputePausedAt: null, evidenceRound: 0
    });
  }
  addMatchEvent(match, autoStart ? 'started' : 'tournament_match_created', autoStart
    ? 'Tournament match for ' + tournament.title + ' started right away. Join your opponent now; if they do not show up within ' + NO_SHOW_CLAIM_MINUTES + ' minutes you can claim a no-show, and staff decide the match if they do not answer.'
    : 'Tournament match created for ' + tournament.title + '. Complete the ready check.', null, {
    tournamentId: tournament.id,
    bracketMatchId: bracketMatch.id,
    stageNumber: stage.number
  });
  // The host is picked at random (secure randomness, each side 50/50), stored with the match
  // and never picked again: not the higher seed, not the first entrant. Only the host can post
  // the Roblox server link. creatorId stays as it was, so results and seeding are unchanged.
  const hostSide = crypto.randomInt(2) === 0 ? 'A' : 'B';
  match.hostSide = hostSide;
  match.hostUserId = hostSide === 'A' ? creatorId : joinerId;
  match.hostSelectedAt = createdAt;
  addMatchEvent(match, 'host_selected', 'TokenBlox picked the host at random.', null, { hostSide });
  db.matches.push(match);
  { const clash = sharedNetwork(db, aIds, bIds); if (clash) { match.sameNetworkFlaggedAt = createdAt; flagSharedNetwork(db, tournament, clash, 'paired in a tournament match', '/matches/' + match.id); } }
  bracketMatch.matchId = match.id;
  bracketMatch.status = 'active';
  bracketMatch.startedAt = createdAt;
  tournament.matchIds.push(match.id);

  for (const uid of [...aIds, ...bIds]) {
    notify(db, uid, 'tournament', autoStart ? 'Tournament match started' : 'Tournament match ready', autoStart ? 'Your ' + tournament.mode + ' Tournament match in ' + tournament.title + ' has started. Play now.' : 'Your next ' + tournament.title + ' match is ready.', '/matches/' + match.id);
  }
  return match;
}

function pairIdsBySeed(tournament, ids, stageNumber) {
  const records = ids.map((entrantId) => entrantRecord(tournament, entrantId)).filter(Boolean).sort((a, b) => Number(a.seed || 9999) - Number(b.seed || 9999));
  if (records.length <= 1) return { pairs: [], byes: records.map((item) => item.id) };

  let byes;
  if (stageNumber === 1) {
    const targetSize = 2 ** Math.ceil(Math.log2(records.length));
    byes = Math.max(0, targetSize - records.length);
  } else {
    byes = records.length % 2;
  }
  const byeIds = records.slice(0, byes).map((item) => item.id);
  const pool = records.slice(byes);
  const pairs = [];
  while (pool.length >= 2) {
    const first = pool.shift();
    const second = pool.pop();
    pairs.push([first.id, second.id]);
  }
  return { pairs, byes: byeIds };
}


function pairKey(a, b) {
  return [String(a || ''), String(b || '')].sort().join('::');
}

function pairHistory(tournament, a, b) {
  const key = pairKey(a, b);
  return (tournament.opponentHistory || []).filter((item) => pairKey(item.entrantAId, item.entrantBId) === key);
}

function addOpponentHistory(tournament, entrantAId, entrantBId, matchId = null) {
  if (!entrantAId || !entrantBId) return;
  tournament.opponentHistory = Array.isArray(tournament.opponentHistory) ? tournament.opponentHistory : [];
  tournament.opponentHistory.push({
    entrantAId,
    entrantBId,
    matchId,
    playedAt: now()
  });
  if (tournament.opponentHistory.length > 2000) tournament.opponentHistory = tournament.opponentHistory.slice(-2000);
}

// Group tables break a tie on points and wins with the match the two players played.
function headToHead(tournament, aId, bId) {
  for (const stage of tournament.bracketStages || []) {
    if (stage.kind !== 'group') continue;
    for (const node of stage.matches || []) {
      if (!node.winnerEntrantId) continue;
      if ((node.entrantAId === aId && node.entrantBId === bId) || (node.entrantAId === bId && node.entrantBId === aId)) return node.winnerEntrantId === aId ? -1 : 1;
    }
  }
  return 0;
}

function standings(db, tournament, options = {}) {
  ensureTournament(tournament);
  const groupId = options.groupId || null;
  let rows = tournament.entrants.filter((entrant) => {
    if (['withdrawn','no_show','disqualified'].includes(String(entrant.status))) return false;
    if (groupId && entrant.groupId !== groupId) return false;
    return true;
  });

  const value = (entrant) => {
    if (groupId) {
      return {
        points: Number(entrant.groupPoints || 0),
        wins: Number(entrant.groupWins || 0),
        losses: Number(entrant.groupLosses || 0),
        played: Number(entrant.groupWins || 0) + Number(entrant.groupLosses || 0)
      };
    }
    return {
      points: Number(entrant.points || 0),
      wins: Number(entrant.wins || 0),
      losses: Number(entrant.losses || 0),
      played: Number(entrant.matchesPlayed || (Number(entrant.wins || 0) + Number(entrant.losses || 0)))
    };
  };

  rows = rows.slice().sort((a, b) => {
    const av = value(a), bv = value(b);
    // Ladders: an entrant who has not played a match is listed after everyone who has.
    const idle = isLadderFormat(tournament) && !groupId ? (av.played > 0 ? 0 : 1) - (bv.played > 0 ? 0 : 1) : 0;
    if (idle) return idle;
    if (tournament.format === 'most_wins' && !groupId) {
      return bv.wins - av.wins || av.losses - bv.losses || av.played - bv.played || Number(a.seed || 9999) - Number(b.seed || 9999) || a.registrationIndex - b.registrationIndex;
    }
    return bv.points - av.points || bv.wins - av.wins || (groupId ? headToHead(tournament, a.id, b.id) : 0) || av.losses - bv.losses || av.played - bv.played || Number(a.seed || 9999) - Number(b.seed || 9999) || a.registrationIndex - b.registrationIndex;
  });

  return rows.map((entrant, index) => ({
    entrant,
    rank: index + 1,
    ...value(entrant),
    name: entrantName(db, tournament, entrant.id)
  }));
}

function recordStandingResult(db, tournament, stage, node, winnerEntrantId, reason = 'Match result') {
  if (!node || node.winnerEntrantId) return false;
  if (![node.entrantAId, node.entrantBId].includes(winnerEntrantId)) return false;
  const loserEntrantId = winnerEntrantId === node.entrantAId ? node.entrantBId : node.entrantAId;
  const winner = entrantRecord(tournament, winnerEntrantId);
  const loser = entrantRecord(tournament, loserEntrantId);
  if (!winner || !loser) return false;

  const isGroup = stage?.kind === 'group';
  if (isGroup) {
    winner.groupWins = Number(winner.groupWins || 0) + 1;
    loser.groupLosses = Number(loser.groupLosses || 0) + 1;
    winner.groupPoints = Number(winner.groupPoints || 0) + Number(tournament.pointsPerWin || 0);
    loser.groupPoints = Number(loser.groupPoints || 0) + Number(tournament.pointsPerLoss || 0);
  } else {
    winner.wins = Number(winner.wins || 0) + 1;
    loser.losses = Number(loser.losses || 0) + 1;
    winner.matchesPlayed = Number(winner.matchesPlayed || 0) + 1;
    loser.matchesPlayed = Number(loser.matchesPlayed || 0) + 1;
    winner.points = Number(winner.points || 0) + Number(tournament.pointsPerWin || 0);
    loser.points = Number(loser.points || 0) + Number(tournament.pointsPerLoss || 0);
  }

  node.winnerEntrantId = winnerEntrantId;
  node.loserEntrantId = loserEntrantId;
  node.status = 'settled';
  node.settledAt = now();
  node.reason = reason;
  addOpponentHistory(tournament, node.entrantAId, node.entrantBId, node.matchId || null);

  for (const uid of entrantPlayerIds(db, tournament, winnerEntrantId)) {
    notify(db, uid, 'tournament', 'Tournament match won', 'Your result in ' + tournament.title + ' was recorded.', '/tournaments/' + tournament.id);
  }
  for (const uid of entrantPlayerIds(db, tournament, loserEntrantId)) {
    notify(db, uid, 'tournament', 'Tournament result recorded', 'Your result in ' + tournament.title + ' was recorded.', '/tournaments/' + tournament.id);
  }
  return true;
}

function roundRobinRounds(ids) {
  const list = ids.slice();
  if (list.length % 2) list.push(null);
  if (list.length < 2) return [];
  const fixed = list[0];
  let rotating = list.slice(1);
  const rounds = [];
  for (let round = 0; round < list.length - 1; round++) {
    const current = [fixed, ...rotating];
    const pairs = [];
    for (let i = 0; i < current.length / 2; i++) {
      const a = current[i];
      const b = current[current.length - 1 - i];
      if (a && b) pairs.push([a, b]);
    }
    rounds.push(pairs);
    rotating = [rotating[rotating.length - 1], ...rotating.slice(0, -1)];
  }
  return rounds;
}

function scheduledEntrantAvailable(tournament, entrantId) {
  const entrant = entrantRecord(tournament, entrantId);
  return Boolean(entrant && !['withdrawn','no_show','disqualified','eliminated'].includes(String(entrant.status)));
}

function createCompetitionStage(db, tournament, label, kind, pairs, extra = {}) {
  const stage = {
    id: id('tstage'),
    number: tournament.bracketStages.length + 1,
    label,
    kind,
    createdAt: now(),
    completedAt: null,
    matches: [],
    ...extra
  };
  for (const pair of pairs) {
    const entrantAId = pair[0], entrantBId = pair[1], meta = pair[2] || {};
    if (!entrantAId || !entrantBId) continue;
    const node = {
      id: id('tbm'),
      lossGroup: null,
      entrantAId,
      entrantBId,
      matchId: null,
      status: 'pending',
      winnerEntrantId: null,
      loserEntrantId: null,
      createdAt: now(),
      settledAt: null,
      reason: null,
      ...meta
    };
    stage.matches.push(node);

    const aAvailable = scheduledEntrantAvailable(tournament, entrantAId);
    const bAvailable = scheduledEntrantAvailable(tournament, entrantBId);
    if (!aAvailable && !bAvailable) {
      node.status = 'void';
      node.settledAt = now();
      node.reason = 'Both scheduled entrants are unavailable.';
      continue;
    }
    if (aAvailable !== bAvailable) {
      const winnerEntrantId = aAvailable ? entrantAId : entrantBId;
      recordStandingResult(db, tournament, stage, node, winnerEntrantId, 'Automatic forfeit: opponent unavailable');
      continue;
    }

    createTournamentMatch(db, tournament, stage, node);
  }
  if (stage.matches.length && stage.matches.every((node) => ['settled','bye','void'].includes(node.status))) stage.completedAt = now();
  tournament.bracketStages.push(stage);
  return stage;
}

function buildRoundRobinSchedule(tournament, entrants) {
  tournament.roundSchedule = roundRobinRounds(entrants.map((entrant) => entrant.id));
  tournament.roundCursor = 0;
}

function makeNextRoundRobinStage(db, tournament) {
  const index = Number(tournament.roundCursor || 0);
  const pairs = tournament.roundSchedule[index];
  if (!pairs) return null;
  tournament.roundCursor = index + 1;
  return createCompetitionStage(db, tournament, 'Round ' + (index + 1), 'round_robin', pairs);
}

function swissPairings(db, tournament) {
  const rows = standings(db, tournament);
  const pool = rows.map((row) => row.entrant);
  let byeEntrant = null;
  if (pool.length % 2) {
    const reversed = pool.slice().reverse();
    byeEntrant = reversed.find((entrant) => Number(entrant.swissByes || 0) === 0) || reversed[0];
    pool.splice(pool.indexOf(byeEntrant), 1);
  }

  const pairs = [];
  while (pool.length >= 2) {
    const first = pool.shift();
    let idx = pool.findIndex((candidate) => pairHistory(tournament, first.id, candidate.id).length === 0);
    if (idx < 0) idx = 0;
    const second = pool.splice(idx, 1)[0];
    pairs.push([first.id, second.id]);
  }
  return { pairs, byeEntrant };
}

function makeSwissStage(db, tournament) {
  const round = Number(tournament.roundCursor || 0) + 1;
  if (round > Number(tournament.swissRounds || 3)) return null;
  const { pairs, byeEntrant } = swissPairings(db, tournament);
  if (byeEntrant) {
    byeEntrant.swissByes = Number(byeEntrant.swissByes || 0) + 1;
    byeEntrant.points = Number(byeEntrant.points || 0) + Number(tournament.pointsPerWin || 0);
  }
  tournament.roundCursor = round;
  const stage = createCompetitionStage(db, tournament, 'Swiss Round ' + round, 'swiss', pairs, {
    byeEntrantId: byeEntrant?.id || null
  });
  if (!stage.matches.length) stage.completedAt = now();
  return stage;
}

function setupGroups(tournament, entrants) {
  const groupCount = Math.max(1, Math.ceil(entrants.length / Number(tournament.groupSize || 4)));
  tournament.groups = Array.from({ length: groupCount }, (_, index) => ({
    id: 'group_' + String.fromCharCode(65 + index),
    label: 'Group ' + String.fromCharCode(65 + index),
    entrantIds: []
  }));
  entrants.forEach((entrant, index) => {
    const row = Math.floor(index / groupCount);
    const col = index % groupCount;
    const groupIndex = row % 2 === 0 ? col : Math.max(0, groupCount - 1 - col);
    const group = tournament.groups[groupIndex] || tournament.groups[0];
    group.entrantIds.push(entrant.id);
    entrant.groupId = group.id;
  });

  const perGroup = tournament.groups.map((group) => roundRobinRounds(group.entrantIds));
  const maxRounds = Math.max(0, ...perGroup.map((rounds) => rounds.length));
  tournament.groupRoundSchedule = Array.from({ length: maxRounds }, (_, roundIndex) => {
    const combined = [];
    tournament.groups.forEach((group, groupIndex) => {
      const pairs = perGroup[groupIndex][roundIndex] || [];
      for (const pair of pairs) combined.push([pair[0], pair[1], { groupId: group.id }]);
    });
    return combined;
  });
  tournament.groupRoundCursor = 0;
}

// How many players a Groups → Bracket stage sends to the playoffs with `count` entrants (the
// same groups setupGroups makes).
function groupQualifiers(tournament, count) {
  const groupCount = Math.max(1, Math.ceil(count / Number(tournament.groupSize || 4)));
  const advance = Number(tournament.advancePerGroup || 2);
  let total = 0;
  for (let g = 0; g < groupCount; g++) total += Math.min(advance, Math.floor(count / groupCount) + (g < count % groupCount ? 1 : 0));
  return total;
}

function makeNextGroupStage(db, tournament) {
  const index = Number(tournament.groupRoundCursor || 0);
  const pairs = tournament.groupRoundSchedule[index];
  if (!pairs) return null;
  tournament.groupRoundCursor = index + 1;
  return createCompetitionStage(db, tournament, 'Group Round ' + (index + 1), 'group', pairs);
}

function promoteGroupsToBracket(db, tournament) {
  const qualifiers = [];
  for (const group of tournament.groups || []) {
    const rows = standings(db, tournament, { groupId: group.id });
    rows.forEach((row) => { row.entrant.groupRank = row.rank; });
    const advancing = rows.slice(0, Math.min(Number(tournament.advancePerGroup || 2), rows.length));
    qualifiers.push(...advancing.map((row) => row.entrant));
    for (const row of rows.slice(advancing.length)) {
      row.entrant.status = 'eliminated';
      row.entrant.eliminatedAt = now();
      row.entrant.eliminatedStage = 'groups';
    }
  }
  if (qualifiers.length < 2) return { error: 'Not enough group-stage qualifiers to create the bracket.' };

  // Group winners are seeded first, then the runners-up, and so on; within each finishing
  // position the better group record seeds higher.
  qualifiers.sort((a, b) => Number(a.groupRank || 99) - Number(b.groupRank || 99) || Number(b.groupPoints || 0) - Number(a.groupPoints || 0) || Number(b.groupWins || 0) - Number(a.groupWins || 0) || a.registrationIndex - b.registrationIndex);
  placeQualifiersApart(qualifiers);
  qualifiers.forEach((entrant, index) => {
    entrant.seed = index + 1;
    entrant.wins = 0;
    entrant.losses = 0;
    entrant.matchesPlayed = 0;
    entrant.points = 0;
    entrant.status = 'active';
  });
  tournament.phase = 'bracket';
  tournament.roundCursor = 0;
  makeStage(db, tournament);
  return { qualifiers };
}

// Puts the playoff qualifiers into bracket positions by seed, then swaps players with the
// same group finish so two players from one group never meet in the first playoff round
// and, where possible, sit in opposite halves (so they could only meet again in the final).
function placeQualifiersApart(qualifiers) {
  const size = 2 ** Math.ceil(Math.log2(Math.max(2, qualifiers.length)));
  const order = bracketOrder(size);
  const pos = Array(size).fill(null);
  order.forEach((seed, position) => { if (qualifiers[seed - 1]) pos[position] = qualifiers[seed - 1]; });
  const half = (p) => (p < size / 2 ? 0 : 1);
  const partner = (p) => p ^ 1;
  const sameGroup = (a, b) => a && b && a.groupId && a.groupId === b.groupId;
  const conflicts = () => {
    let count = 0;
    for (let p = 0; p < size; p += 2) if (sameGroup(pos[p], pos[p + 1])) count += 10;
    const byGroup = new Map();
    pos.forEach((entrant, p) => { if (!entrant?.groupId) return; if (!byGroup.has(entrant.groupId)) byGroup.set(entrant.groupId, []); byGroup.get(entrant.groupId).push(half(p)); });
    for (const halves of byGroup.values()) if (halves.length === 2 && halves[0] === halves[1]) count += 1;
    return count;
  };
  let score = conflicts();
  for (let pass = 0; pass < 4 && score > 0; pass++) {
    for (let p = 0; p < size && score > 0; p++) {
      const a = pos[p];
      if (!a || !(sameGroup(a, pos[partner(p)]) || pos.some((other, q) => other !== a && sameGroup(a, other) && half(q) === half(p)))) continue;
      for (let q = 0; q < size; q++) {
        const b = pos[q];
        if (q === p || !b || Number(b.groupRank || 0) !== Number(a.groupRank || 0)) continue;
        [pos[p], pos[q]] = [pos[q], pos[p]];
        const next = conflicts();
        if (next < score) { score = next; break; }
        [pos[p], pos[q]] = [pos[q], pos[p]];
      }
    }
  }
  pos.forEach((entrant, p) => { if (entrant) entrant.bracketPosition = p; });
}

function entrantHasActiveTournamentMatch(db, tournament, entrantId) {
  const ids = entrantPlayerIds(db, tournament, entrantId);
  return (db.matches || []).some((match) =>
    match.tournamentId === tournament.id &&
    !['settled','cancelled','no_contest'].includes(String(match.status)) &&
    ids.some((uid) => (match.creatorPlayerIds || [match.creatorId]).includes(uid) || (match.joinerPlayerIds || [match.joinerId]).includes(uid))
  );
}

function canPairLadderEntrants(tournament, a, b, db = null) {
  if (db && sharedNetwork(db, entrantPlayerIds(db, tournament, a), entrantPlayerIds(db, tournament, b))) return false;
  const history = pairHistory(tournament, a, b);
  if (history.length >= Number(tournament.maxOpponentRepeats || 2)) return false;
  const last = history[history.length - 1];
  if (last && Number(tournament.repeatCooldownMinutes || 0) > 0) {
    const waitMs = Number(tournament.repeatCooldownMinutes) * 60000;
    if (Date.now() - new Date(last.playedAt || 0).getTime() < waitMs) return false;
  }
  return true;
}

function createLadderMatch(db, tournament, entrantAId, entrantBId) {
  const node = {
    id: id('tbm'),
    entrantAId,
    entrantBId,
    matchId: null,
    status: 'pending',
    winnerEntrantId: null,
    loserEntrantId: null,
    createdAt: now(),
    settledAt: null,
    reason: null
  };
  tournament.ladderMatches.push(node);
  createTournamentMatch(db, tournament, { number: 0, label: formatLabel(tournament.format), kind: 'ladder' }, node);
  return node;
}

function queueLadderEntrant(db, tournament, user) {
  ensureTournament(tournament);
  if (!isLadderFormat(tournament)) return { error: 'This tournament does not use open matchmaking.' };
  if (tournament.status !== 'running') return { error: 'This tournament is not currently running.' };
  if (tournament.pausedAt) return { error: 'Tournament matchmaking is paused by staff.' };
  if (tournament.endsAt && new Date(tournament.endsAt).getTime() <= Date.now()) return { error: 'The tournament match window has ended.' };

  const entrant = tournament.entrants.find((candidate) => entrantPlayerIds(db, tournament, candidate.id).includes(user.id));
  if (!entrant || ['withdrawn','no_show','disqualified','eliminated'].includes(String(entrant.status))) return { error: 'You are not an active entrant.' };
  if (entrant.type === 'team' && entrantCaptainId(db, tournament, entrant.id) !== user.id) return { error: 'Only the team owner can queue the 2v2 roster.' };
  if (entrantHasActiveTournamentMatch(db, tournament, entrant.id)) return { error: 'Finish your current tournament match before searching again.' };

  tournament.ladderQueue = tournament.ladderQueue.filter((entrantId) => entrantRecord(tournament, entrantId));
  if (!tournament.ladderQueue.includes(entrant.id)) tournament.ladderQueue.push(entrant.id);

  const opponentId = tournament.ladderQueue.find((candidateId) =>
    candidateId !== entrant.id &&
    !entrantHasActiveTournamentMatch(db, tournament, candidateId) &&
    canPairLadderEntrants(tournament, entrant.id, candidateId, db)
  );
  if (!opponentId) return { queued: true, entrant };

  tournament.ladderQueue = tournament.ladderQueue.filter((candidateId) => candidateId !== entrant.id && candidateId !== opponentId);
  const node = createLadderMatch(db, tournament, opponentId, entrant.id);
  if (!node.matchId) {
    tournament.needsAdmin = true;
    return { error: 'The tournament match could not be created because one roster is no longer valid. Staff has been notified.' };
  }
  audit(db, {
    actorUserId: user.id,
    action: 'tournament_open_match_created',
    targetType: 'tournament',
    targetId: tournament.id,
    after: { competitionMatchId: node.id, entrantAId: opponentId, entrantBId: entrant.id }
  });
  return { queued: false, matched: true, entrant, node };
}

// Pairs the entrant at the front of the queue with the first fair opponent waiting.
function pairLadderFront(db, tournament) {
  const first = tournament.ladderQueue[0];
  if (!first || tournament.pausedAt || (tournament.endsAt && Date.parse(tournament.endsAt) <= Date.now())) return null;
  if (entrantHasActiveTournamentMatch(db, tournament, first)) return null;
  const opponentId = tournament.ladderQueue.find((c) => c !== first && scheduledEntrantAvailable(tournament, c) && !entrantHasActiveTournamentMatch(db, tournament, c) && canPairLadderEntrants(tournament, first, c, db));
  if (!opponentId) return null;
  tournament.ladderQueue = tournament.ladderQueue.filter((c) => c !== first && c !== opponentId);
  return createLadderMatch(db, tournament, first, opponentId);
}

// Server tick: players who wait in the queue (for example during the rematch cooldown) are
// paired as soon as a fair opponent is allowed, earliest in the queue first.
function pairLadderQueue(db, tournament) {
  let made = 0;
  for (let guard = 0; guard < 64; guard++) {
    if (tournament.pausedAt || (tournament.endsAt && Date.parse(tournament.endsAt) <= Date.now())) break;
    const queue = tournament.ladderQueue || [];
    const free = (entrantId) => scheduledEntrantAvailable(tournament, entrantId) && !entrantHasActiveTournamentMatch(db, tournament, entrantId);
    let pair = null;
    for (let i = 0; i < queue.length && !pair; i++) {
      if (!free(queue[i])) continue;
      const opponentId = queue.slice(i + 1).find((candidateId) => free(candidateId) && canPairLadderEntrants(tournament, queue[i], candidateId, db));
      if (opponentId) pair = [queue[i], opponentId];
    }
    if (!pair) break;
    tournament.ladderQueue = queue.filter((entrantId) => !pair.includes(entrantId));
    const node = createLadderMatch(db, tournament, pair[0], pair[1]);
    if (!node.matchId) break;
    made++;
    audit(db, { action: 'tournament_open_match_created', targetType: 'tournament', targetId: tournament.id, after: { competitionMatchId: node.id, entrantAId: pair[0], entrantBId: pair[1], fromQueue: true } });
  }
  return made;
}

function leaveLadderQueue(db, tournament, user) {
  ensureTournament(tournament);
  const entrant = tournament.entrants.find((candidate) => entrantPlayerIds(db, tournament, candidate.id).includes(user.id));
  if (!entrant) return { error: 'You are not registered.' };
  const before = tournament.ladderQueue.length;
  tournament.ladderQueue = tournament.ladderQueue.filter((entrantId) => entrantId !== entrant.id);
  return { removed: before !== tournament.ladderQueue.length };
}

function finalizeByStandings(db, tournament, reason = 'Tournament standings finalized', actorUserId = null) {
  ensureTournament(tournament);
  if (tournament.status === 'completed') return { error: 'Tournament is already completed.' };
  const unresolved = (db.matches || []).some((match) => match.tournamentId === tournament.id && !['settled','cancelled','no_contest'].includes(String(match.status)));
  if (unresolved) return { error: 'Finish or resolve active tournament matches before finalizing.' };
  // Ladders: an entrant who never played a match holds no place and no prize.
  const rows = standings(db, tournament).filter((row) => !isLadderFormat(tournament) || row.played > 0);
  if (!rows.length) return { error: isLadderFormat(tournament) ? 'Nobody played a match, so nobody can be ranked. Cancel the tournament to return the prize.' : 'No eligible entrants are available to rank.' };
  rows.forEach((row, index) => { row.entrant.placement = index + 1; row.entrant.placementTo = index + 1; });
  tournament.runnerUpEntrantId = rows[1]?.entrant.id || null;
  completeTournament(db, tournament, rows[0].entrant.id, reason);
  tournament.completedByUserId = actorUserId;
  audit(db, {
    actorUserId,
    action: 'tournament_standings_finalized',
    targetType: 'tournament',
    targetId: tournament.id,
    after: { championEntrantId: rows[0].entrant.id, format: tournament.format, reason }
  });
  return { tournament, rows };
}

function eliminationStages(tournament) {
  return (tournament.bracketStages || []).filter((stage) => (stage.kind || 'elimination') === 'elimination');
}

// ---------- Late joins (Single Elimination) ----------
// With an odd number of players someone waits in round 1 (a bye). While the late-join window
// is open (lateJoinMinutes after the start, staff can close it early) a new player can still
// register: they take the waiting player's empty slot and their match starts right away as
// "1v1 Tournament". Round 2 waits until every waiting player has an opponent or the window
// closes; then waiting players go through on their bye as usual.
const NO_SHOW_CLAIM_MINUTES = 7;
function waitingNodes(tournament) {
  if (tournament.format !== 'single_elimination') return [];
  const stages = eliminationStages(tournament);
  if (stages.length !== 1 || Number(stages[0].bracketRound || 1) !== 1) return [];
  return stages[0].matches.filter((node) => node.status === 'bye' && node.reason === 'Bye' && !node.matchId && node.winnerEntrantId && scheduledEntrantAvailable(tournament, node.winnerEntrantId));
}
function lateJoinEndsAt(tournament) {
  if (!tournament.startedAt || !Number(tournament.lateJoinMinutes)) return null;
  return new Date(Date.parse(tournament.startedAt) + Number(tournament.lateJoinMinutes) * 60000).toISOString();
}
function lateJoinOpen(tournament, nowMs = Date.now()) {
  if (tournament.status !== 'running' || tournament.pausedAt || tournament.lateJoinClosedAt) return false;
  const ends = lateJoinEndsAt(tournament);
  if (!ends || nowMs >= Date.parse(ends)) return false;
  const counted = tournament.entrants.filter((e) => !['withdrawn', 'no_show'].includes(String(e.status))).length;
  if (counted >= Number(tournament.maxEntrants || Infinity)) return false;
  return waitingNodes(tournament).length > 0;
}
function lateJoinEntrant(db, tournament, user, teamId = '') {
  if (!lateJoinOpen(tournament)) return { error: tournament.format === 'single_elimination' && tournament.lateJoinMinutes ? 'Late joins are closed: nobody is waiting for an opponent any more.' : 'Registration is closed.' };
  if (user.bannedAt || ['restricted','suspended'].includes(String(user.accountStanding || 'good'))) return { error: 'This account cannot register for competitive events.' };
  const counted = tournament.entrants.filter((e) => !['withdrawn', 'no_show'].includes(String(e.status))).length;
  if (counted >= tournament.maxEntrants) return { error: 'Tournament registration is full.' };
  let entrantId, type = 'user', newIds;
  if (tournament.mode === '2v2') {
    const check = eligibleTeamForRegistration(db, tournament, user, teamId);
    if (check.error) return check;
    entrantId = check.team.id; type = 'team'; newIds = check.members;
    if (tournament.entrants.some((item) => item.id === entrantId)) return { error: 'This team is already registered.' };
  } else {
    entrantId = user.id; newIds = [user.id];
    if (tournament.entrants.some((item) => item.id === entrantId)) return { error: 'You are already registered.' };
    if (robloxMissing(db, [user.id])) return { error: 'Link your Roblox account before registering.', code: 'roblox' };
  }
  // As when joining a regular match: never paired with a player on the same internet connection.
  const waiting = waitingNodes(tournament).filter((n) => !sharedNetwork(db, newIds, entrantPlayerIds(db, tournament, n.winnerEntrantId)));
  if (!waiting.length) {
    audit(db, { actorUserId: user.id, action: 'tournament_late_join_blocked_same_network', targetType: 'tournament', targetId: tournament.id });
    return { error: 'You cannot be paired with a player on the same internet connection, and every player waiting for an opponent is on yours. If this is a mistake (for example family members), ask staff to allow it.' };
  }
  if (type === 'team') { tournament.teamIds.push(entrantId); tournament.playerIds = [...new Set([...tournament.playerIds, ...newIds])]; } else tournament.playerIds.push(user.id);
  // The waiting player with the lowest seed meets the newcomer, so top seeds keep their bye longest.
  const seedOf = (id) => Number(tournament.entrants.find((e) => e.id === id)?.seed || 0);
  const node = waiting.sort((a, b) => seedOf(b.winnerEntrantId) - seedOf(a.winnerEntrantId))[0];
  const maxSeed = Math.max(0, ...tournament.entrants.map((e) => Number(e.seed || 0)));
  const entrant = { id: entrantId, type, registeredAt: now(), registrationIndex: tournament.entrants.length, checkedInUserIds: [], checkedInAt: now(), seed: maxSeed + 1, losses: 0, wins: 0, status: 'active', eliminatedAt: null, eliminatedStage: null, lateJoinedAt: now() };
  tournament.entrants.push(entrant);
  const stage = eliminationStages(tournament)[0];
  const waitingId = node.winnerEntrantId;
  if (node.byeSide === 'A') { node.entrantAId = entrantId; node.entrantBId = waitingId; } else { node.entrantAId = waitingId; node.entrantBId = entrantId; }
  Object.assign(node, { status: 'pending', winnerEntrantId: null, loserEntrantId: null, settledAt: null, reason: null, lateJoin: true });
  delete node.byeSide;
  stage.completedAt = null;
  const match = createTournamentMatch(db, tournament, stage, node, { autoStart: true });
  if (!match) return { error: 'The match could not be created. Staff were told.' };
  for (const uid of entrantPlayerIds(db, tournament, waitingId)) notify(db, uid, 'tournament', 'Opponent found', 'A new player joined ' + tournament.title + ' and was paired with you. Your match has started.', '/matches/' + match.id);
  audit(db, { actorUserId: user.id, action: 'tournament_late_join', targetType: 'tournament', targetId: tournament.id, after: { entrantId, pairedWith: waitingId, matchId: match.id } });
  return { entrant, match, lateJoin: true };
}
function closeLateJoins(db, tournament, admin) {
  if (tournament.lateJoinClosedAt) return { error: 'Late joins are already closed.' };
  tournament.lateJoinClosedAt = now();
  audit(db, { actorUserId: admin?.id || null, action: 'tournament_late_join_closed', targetType: 'tournament', targetId: tournament.id });
  return { ok: true };
}

// Single elimination (and the Groups → Bracket playoffs) use a fixed bracket tree: round 1
// places everyone by seed with byes for the top seeds, and every later match is "winner of
// match 2j" against "winner of match 2j+1". Nobody meets a player who is already out (late
// joiners only take round-1 byes, above); if a winner is disqualified before the next round, their
// next opponent goes through on a walkover.
function makeTreeStage(db, tournament) {
  const previous = eliminationStages(tournament);
  const last = previous[previous.length - 1];
  let slots, size, round;
  if (!last) {
    const entrants = activeEntrants(tournament).slice().sort((a, b) => Number(a.seed || 9999) - Number(b.seed || 9999) || a.registrationIndex - b.registrationIndex);
    if (entrants.length < 2) return null;
    size = 2 ** Math.ceil(Math.log2(entrants.length));
    let positions;
    if (entrants.every((entrant) => Number.isInteger(entrant.bracketPosition) && entrant.bracketPosition >= 0 && entrant.bracketPosition < size)
      && new Set(entrants.map((entrant) => entrant.bracketPosition)).size === entrants.length) {
      positions = Array(size).fill(null);
      for (const entrant of entrants) positions[entrant.bracketPosition] = entrant.id;
    } else {
      positions = bracketOrder(size).map((seed) => entrants[seed - 1]?.id || null);
    }
    slots = [];
    for (let j = 0; j < size / 2; j++) slots.push([positions[2 * j], positions[2 * j + 1]]);
    round = 1;
  } else {
    if (!stageComplete(last) || last.matches.length <= 1) return null;
    size = Number(last.bracketSize || last.matches.length * 2);
    round = Number(last.bracketRound || previous.length) + 1;
    const ordered = last.matches.slice().sort((a, b) => Number(a.slot || 0) - Number(b.slot || 0));
    const winners = ordered.map((node) => (node.winnerEntrantId && scheduledEntrantAvailable(tournament, node.winnerEntrantId) ? node.winnerEntrantId : null));
    slots = [];
    for (let j = 0; j < winners.length / 2; j++) slots.push([winners[2 * j], winners[2 * j + 1]]);
  }
  const rounds = Math.max(1, Math.round(Math.log2(size)));
  const stage = {
    id: id('tstage'),
    number: tournament.bracketStages.length + 1,
    label: roundLabel(round, rounds),
    kind: 'elimination',
    bracketRound: round,
    bracketRounds: rounds,
    bracketSize: size,
    createdAt: now(),
    completedAt: null,
    matches: []
  };
  tournament.bracketSize = size;
  tournament.bracketRounds = rounds;
  slots.forEach(([a, b], slot) => {
    const node = { id: id('tbm'), slot, lossGroup: 0, entrantAId: a || null, entrantBId: b || null, matchId: null, status: 'pending', winnerEntrantId: null, loserEntrantId: null, createdAt: now(), settledAt: null, reason: null };
    if (a && b) {
      stage.matches.push(node);
      createTournamentMatch(db, tournament, stage, node);
    } else if (a || b) {
      Object.assign(node, { status: 'bye', winnerEntrantId: a || b, settledAt: now(), reason: round === 1 ? 'Bye' : 'Walkover: opponent unavailable', byeSide: a ? 'B' : 'A' });
      stage.matches.push(node);
    } else {
      Object.assign(node, { status: 'void', settledAt: now(), reason: 'Empty slot' });
      stage.matches.push(node);
    }
  });
  tournament.bracketStages.push(stage);
  return stage;
}

function makeStage(db, tournament) {
  ensureTournament(tournament);
  if (tournament.format !== 'double_elimination') return makeTreeStage(db, tournament);
  const active = activeEntrants(tournament);
  if (active.length <= 1) return null;
  const number = tournament.bracketStages.length + 1;
  const stage = {
    id: id('tstage'),
    number,
    label: tournament.format === 'double_elimination' ? 'Stage ' + number : 'Round ' + number,
    kind: 'elimination',
    createdAt: now(),
    completedAt: null,
    matches: []
  };

  let groups;
  if (tournament.format === 'double_elimination') {
    const zero = active.filter((entrant) => Number(entrant.losses || 0) === 0);
    const one = active.filter((entrant) => Number(entrant.losses || 0) === 1);
    if (active.length === 2 && zero.length === 1 && one.length === 1) groups = [{ lossGroup: 'final', ids: active.map((entrant) => entrant.id) }];
    else groups = [
      { lossGroup: 0, ids: zero.map((entrant) => entrant.id) },
      { lossGroup: 1, ids: one.map((entrant) => entrant.id) }
    ].filter((group) => group.ids.length);
  } else {
    groups = [{ lossGroup: 0, ids: active.map((entrant) => entrant.id) }];
  }

  for (const group of groups) {
    const { pairs, byes } = pairIdsBySeed(tournament, group.ids, number);
    for (const entrantId of byes) {
      stage.matches.push({
        id: id('tbm'),
        lossGroup: group.lossGroup,
        entrantAId: entrantId,
        entrantBId: null,
        matchId: null,
        status: 'bye',
        winnerEntrantId: entrantId,
        loserEntrantId: null,
        createdAt: now(),
        settledAt: now(),
        reason: 'Bye'
      });
    }
    for (const [entrantAId, entrantBId] of pairs) {
      const bracketMatch = {
        id: id('tbm'),
        lossGroup: group.lossGroup,
        entrantAId,
        entrantBId,
        matchId: null,
        status: 'pending',
        winnerEntrantId: null,
        loserEntrantId: null,
        createdAt: now(),
        settledAt: null,
        reason: null
      };
      stage.matches.push(bracketMatch);
      createTournamentMatch(db, tournament, stage, bracketMatch);
    }
  }

  tournament.bracketStages.push(stage);
  return stage;
}

function markBracketResult(db, tournament, stage, bracketMatch, winnerEntrantId, reason = 'Match result') {
  if (!bracketMatch || bracketMatch.winnerEntrantId) return false;
  if (![bracketMatch.entrantAId, bracketMatch.entrantBId].includes(winnerEntrantId)) return false;
  const loserEntrantId = winnerEntrantId === bracketMatch.entrantAId ? bracketMatch.entrantBId : bracketMatch.entrantAId;
  const winner = entrantRecord(tournament, winnerEntrantId);
  const loser = entrantRecord(tournament, loserEntrantId);
  if (!winner || !loser) return false;

  winner.wins = Number(winner.wins || 0) + 1;
  loser.losses = Number(loser.losses || 0) + 1;
  if (loser.losses >= lossLimit(tournament)) {
    loser.status = 'eliminated';
    loser.eliminatedAt = now();
    loser.eliminatedStage = stage.number;
    // Tree brackets: losing in round r of R shares the places 2^(R-r)+1 .. 2^(R-r+1)
    // (final 2nd, semi-finals 3rd-4th, quarter-finals 5th-8th, ...).
    if (stage.bracketRound && stage.bracketRounds) {
      const left = Number(stage.bracketRounds) - Number(stage.bracketRound);
      loser.placement = 2 ** left + 1;
      loser.placementTo = 2 ** (left + 1);
    }
  }

  bracketMatch.winnerEntrantId = winnerEntrantId;
  bracketMatch.loserEntrantId = loserEntrantId;
  bracketMatch.status = 'settled';
  bracketMatch.settledAt = now();
  bracketMatch.reason = reason;
  addOpponentHistory(tournament, bracketMatch.entrantAId, bracketMatch.entrantBId, bracketMatch.matchId || null);

  const winnerPlayers = entrantPlayerIds(db, tournament, winnerEntrantId);
  const loserPlayers = entrantPlayerIds(db, tournament, loserEntrantId);
  for (const uid of winnerPlayers) notify(db, uid, 'tournament', 'Tournament match won', 'You advanced in ' + tournament.title + '.', '/tournaments/' + tournament.id);
  for (const uid of loserPlayers) {
    const out = Number(loser.losses || 0) >= lossLimit(tournament);
    notify(db, uid, 'tournament', out ? 'Eliminated from tournament' : 'Moved to elimination side', out ? 'Your run in ' + tournament.title + ' has ended.' : 'You still have one life remaining in ' + tournament.title + '.', '/tournaments/' + tournament.id);
  }
  return true;
}

function entrantIdForMatchWinner(db, tournament, bracketMatch, match) {
  const winnerPlayers = Array.isArray(match.winnerPlayerIds) && match.winnerPlayerIds.length
    ? match.winnerPlayerIds
    : (match.winnerId ? [match.winnerId] : []);
  if (!winnerPlayers.length) return null;
  const aPlayers = entrantPlayerIds(db, tournament, bracketMatch.entrantAId);
  const bPlayers = entrantPlayerIds(db, tournament, bracketMatch.entrantBId);
  if (winnerPlayers.some((uid) => aPlayers.includes(uid))) return bracketMatch.entrantAId;
  if (winnerPlayers.some((uid) => bPlayers.includes(uid))) return bracketMatch.entrantBId;
  return null;
}

function stageComplete(stage) {
  return stage.matches.every((match) => ['settled','bye','void'].includes(match.status));
}

// Tournament prizes are backed Tokens (1 Token = $1). The whole promised prize is set aside
// before anyone can rely on it: from business funds when the owner creates or edits the
// tournament, otherwise from the staff member's funded budget. Winners are paid from that
// reserve; what is not paid (unreached places, a cancellation) goes back.
function prizeTotal(tournament) { return placePrizeAmounts(tournament).reduce((sum, a) => sum + Number(a || 0), 0); }
function fundPrize(db, tournament, actor) {
  if (tournament.prizeAwardedAt || ['completed', 'cancelled'].includes(tournament.status)) return { ok: true };
  const economy = require('./economy');
  const key = 'tournament:' + tournament.id;
  const want = prizeTotal(tournament), have = economy.reservedLeft(db, key);
  // Bonus Tokens prize pool (owner decision 11f): owner only, promotional, nothing is set aside
  // from business money; the owner's monthly Bonus cap is checked for the extra commitment.
  if (tournament.prizeType === 'bonus') {
    if (want > 0 && !require('./roles').isOwner(actor)) return { error: 'Only the owner can create Bonus Token prize pools.' };
    const extra = want - Number(tournament.promoCommittedCents || 0);
    if (extra > 0) { const cap = require('./promo').capProblem(db, extra); if (cap) return { error: cap }; }
    if (have > 0) economy.release(db, key, { actorUserId: actor?.id || null, reason: 'Prize changed to Bonus Tokens' });
    tournament.promoCommittedCents = want; tournament.prizeFundedCents = 0; tournament.prizeFundedFrom = 'promotional';
    return { ok: true };
  }
  if (want === have) { if (tournament.promoCommittedCents) tournament.promoCommittedCents = 0; return { ok: true }; }
  const from = want > 0 ? (require('./roles').isOwner(actor) ? 'business' : 'staff:' + actor.id) : null;
  // A staff-funded prize follows the same staff limits as a grant, a gift card or a giveaway (security review, October 2026).
  if (from && from !== 'business' && want > have) { const over = require('./security').staffMintCheck(db, actor, want - have, 'tournament prize'); if (over) return { error: over }; }
  // A refused change must leave the funded prize exactly as it was, so the new amount is checked
  // (counting the money the old reservation gives back) before anything is released.
  if (want > 0) {
    const problem = economy.reserveProblem(db, { amountCents: want, from, releasing: have > 0 ? key : null });
    if (problem) return { error: 'The prize must be funded before it is promised. ' + problem };
  }
  const before = have > 0 ? economy.releaseShares(db, key) : [];
  if (have > 0) economy.release(db, key, { actorUserId: actor?.id || null, reason: 'Prize changed' });
  if (want <= 0) { tournament.prizeFundedCents = 0; tournament.promoCommittedCents = 0; return { ok: true }; }
  const r = economy.reserve(db, { key, amountCents: want, from, actorUserId: actor?.id || null, reason: 'Tournament prize: ' + tournament.title, settles: want < have }); // a lower prize is not new funding (wind-down)
  if (r.error) {
    // Not expected after the check above. The money just released goes back where it was, from
    // the same sources, so the prize that was already promised stays funded.
    for (const s of before.slice().reverse()) economy.reserve(db, { key, amountCents: s.amountCents, from: s.from, actorUserId: actor?.id || null, reason: 'Prize kept', restore: true });
    return { error: 'The prize must be funded before it is promised. ' + r.error };
  }
  tournament.promoCommittedCents = 0;
  tournament.prizeFundedCents = want; tournament.prizeFundedFrom = from; tournament.prizeFundedAt = now();
  return { ok: true };
}
// Owner: pays prizes that could not be paid because nothing had been set aside (tournaments
// created before the backed economy), from available business funds, once each.
function payUnpaidPrizes(db, tournament, actor) {
  const list = (tournament.unpaidPrizes || []).filter((x) => !x.paidAt);
  if (!list.length) return { error: 'No unpaid prizes.' };
  if (!require('./roles').isOwner(actor)) return { error: 'Only the owner can fund old prizes.' };
  const economy = require('./economy');
  const key = 'tournament:' + tournament.id + ':late';
  // Bonus (promotional) prizes are credited as Bonus Tokens again, never as backed Tokens, so
  // only the Token prizes are set aside from business funds.
  const backedCents = list.filter((x) => !x.bonus).reduce((s, x) => s + x.amountCents, 0);
  if (backedCents > 0) { const r = economy.reserve(db, { key, amountCents: backedCents, from: 'business', actorUserId: actor.id, reason: 'Unpaid prizes: ' + tournament.title, settles: true }); if (r.error) return r; }
  const rows = [];
  for (const x of list) {
    // Entries recorded before entry ids were kept (and 1v1 entries) keep the old key.
    const idemKey = 'tournament:' + tournament.id + ':' + (x.entrantId && x.entrantId !== x.userId ? x.entrantId + ':' : '') + x.userId + ':' + x.label + ':late';
    let r;
    if (x.bonus) r = require('./promo').credit(db, { userId: x.userId, amountCents: x.amountCents, type: 'tournament_prize', source: { kind: 'tournament', id: tournament.id }, idemKey, actorUserId: actor.id, note: 'Tournament prize (' + x.label + '): ' + tournament.title });
    else {
      try { r = economy.payFromReserve(db, key, { userId: x.userId, amountCents: x.amountCents, type: 'tournament_prize', fundingRef: 'tournament:' + tournament.id, idemKey, note: 'Tournament prize (' + x.label + '): ' + tournament.title, actorUserId: actor.id, ledgerRefs: { tournamentId: tournament.id } }); }
      catch (err) { r = { error: String(err?.message || err) }; }
    }
    const row = { userId: x.userId, entrantId: x.entrantId || null, label: x.label, amountCents: x.amountCents, bonus: Boolean(x.bonus) };
    if (r.error) { rows.push({ ...row, error: String(r.error).slice(0, 120) }); continue; }
    x.paidAt = now(); x.paidByUserId = actor.id;
    if (r.transaction) tournament.prizeTransactionIds.push(r.transaction.id);
    notify(db, x.userId, 'tournament', 'Prize paid', x.bonus ? (x.amountCents / 100) + ' Bonus Tokens from ' + tournament.title + ' were added (promotional: they cannot be withdrawn or cashed out).' : 'Your prize from ' + tournament.title + ' was paid.', x.bonus ? '/wallet#bonus-tokens' : '/wallet');
    rows.push({ ...row, paid: true });
  }
  if (backedCents > 0) economy.release(db, key, { actorUserId: actor.id, reason: 'Unpaid prizes settled' });
  const sum = (f) => rows.filter(f).reduce((s, x) => s + x.amountCents, 0);
  const result = { paidCount: rows.filter((x) => x.paid).length, failedCount: rows.filter((x) => !x.paid).length, paidTokenCents: sum((x) => x.paid && !x.bonus), paidBonusCents: sum((x) => x.paid && x.bonus) };
  audit(db, { actorUserId: actor.id, action: 'tournament_unpaid_prizes_paid', targetType: 'tournament', targetId: tournament.id, after: { ...result, prizes: rows.slice(0, 50) } });
  return { ok: true, ...result };
}
function releasePrize(db, tournament, reason) {
  require('./economy').release(db, 'tournament:' + tournament.id, { reason });
}

function payEntrant(db, tournament, entrant, amountCents, label) {
  // A team's prize goes to the players who played for it in this tournament, never to whoever
  // is on the team when it ends.
  const players = entrant.type === 'team' ? playedPlayerIds(db, tournament, entrant.id) : entrantPlayerIds(db, tournament, entrant.id);
  if (!players.length || amountCents <= 0) return 0;
  let remaining = amountCents;
  for (let index = 0; index < players.length; index++) {
    const amount = Math.floor(remaining / (players.length - index));
    remaining -= amount;
    if (amount <= 0) continue;
    const userId = players[index];
    // One key per entry and player (a 1v1 entry is the player, so its key is unchanged).
    const idemKey = 'tournament:' + tournament.id + ':' + (entrant.type === 'team' ? entrant.id + ':' : '') + userId + ':' + label;
    const unpaid = (reason, extra = {}) => { tournament.unpaidPrizes = [...(tournament.unpaidPrizes || []), { userId, entrantId: entrant.id, amountCents: amount, label, reason: String(reason || '').slice(0, 200), at: now(), ...extra }]; };
    if (tournament.prizeType === 'bonus') {
      const r = require('./promo').credit(db, { userId, amountCents: amount, type: 'tournament_prize', source: { kind: 'tournament', id: tournament.id }, idemKey, note: 'Tournament prize (' + label + '): ' + tournament.title });
      if (r.error) unpaid(r.error, { bonus: true });
      else notify(db, userId, 'tournament', 'Bonus Tokens won', (amount / 100) + ' Bonus Tokens from ' + tournament.title + ' (promotional: they cannot be withdrawn or cashed out).', '/wallet#bonus-tokens');
      continue;
    }
    let paid;
    try {
      paid = require('./economy').payFromReserve(db, 'tournament:' + tournament.id, { userId, amountCents: amount, type: 'tournament_prize', fundingRef: 'tournament:' + tournament.id, idemKey, note: 'Tournament prize (' + label + '): ' + tournament.title, ledgerRefs: { tournamentId: tournament.id } });
    } catch (err) {
      // The ledger refused this payment. The same key means this exact share was already paid.
      if (err && err.code === 'DUPLICATE') continue;
      paid = { error: String(err?.message || err), refused: true };
    }
    if (paid.error) {
      // Never paid unbacked or twice: the owner is told and can pay it (payUnpaidPrizes).
      unpaid(paid.error);
      require('./security').logEvent(db, { type: 'prize_unfunded', severity: 'high', detail: paid.refused ? 'Tournament "' + tournament.title + '": a ' + (amount / 100) + ' Token prize could not be paid (' + paid.error.slice(0, 120) + '). It is listed as unpaid on the tournament page.' : 'Tournament "' + tournament.title + '": a ' + (amount / 100) + ' Token prize could not be paid because it was never funded. Fund it in the tournament page.' });
      notify(db, userId, 'tournament', 'Prize waiting', 'Your ' + (amount / 100) + ' Token prize from ' + tournament.title + ' is waiting for TokenBlox to fund it.', '/tournaments/' + tournament.id);
      continue;
    }
    tournament.prizeTransactionIds.push(paid.transaction.id);
  }
  return amountCents;
}

// Pays every finishing place from the prize split. Entrants who share a finish (both
// semi-final losers, say) split the prizes for the places they share; a place nobody
// reached (an 8-place split with only 6 players) is not paid. Disqualified, withdrawn and
// no-show entrants never receive a prize.
function awardTournamentPrize(db, tournament) {
  if (tournament.prizeAwardedAt) return;
  const amounts = placePrizeAmounts(tournament);
  const eligible = tournament.entrants.filter((entrant) => Number.isInteger(entrant.placement) && entrant.placement > 0 && !['disqualified','withdrawn','no_show'].includes(String(entrant.status)));
  const groups = new Map();
  for (const entrant of eligible) {
    if (!groups.has(entrant.placement)) groups.set(entrant.placement, []);
    groups.get(entrant.placement).push(entrant);
  }
  for (const [start, members] of [...groups.entries()].sort((a, b) => a[0] - b[0])) {
    members.sort((a, b) => Number(a.seed || 9999) - Number(b.seed || 9999) || a.registrationIndex - b.registrationIndex);
    let total = 0;
    for (let place = start; place < start + members.length; place++) total += Number(amounts[place - 1] || 0);
    const label = placeLabel(start, start + members.length - 1);
    let remaining = total;
    members.forEach((entrant, index) => {
      const share = Math.floor(remaining / (members.length - index));
      remaining -= share;
      entrant.prizeCents = share;
      payEntrant(db, tournament, entrant, share, label);
    });
  }
  tournament.prizeAwardedAt = now();
  releasePrize(db, tournament, 'Prize places not reached');
}

// The players each team played with in a tournament's matches (one pass, indexed).
function playedRosters(db, tournament) {
  const rosters = new Map();
  for (const m of matchesOfTournament(db, tournament.id)) for (const [teamId, ids] of [[m.creatorTeamId, m.creatorPlayerIds], [m.joinerTeamId, m.joinerPlayerIds]]) {
    if (!teamId) continue;
    if (!rosters.has(teamId)) rosters.set(teamId, new Set());
    for (const uid of ids || []) rosters.get(teamId).add(uid);
  }
  return rosters;
}
// The players of an entry once the tournament has started: a player entry is that player; a team
// is the players who played for it in its tournament matches (or, with no match on record, its
// registered players who are still on the team), never whoever joined the team later.
function playedPlayerIds(db, tournament, entrantId, rosters = null) {
  const entrant = (tournament.entrants || []).find((e) => e.id === entrantId);
  const team = (db.teams || []).find((t) => t.id === entrantId);
  if (entrant ? entrant.type !== 'team' : !team) return [entrantId];
  const played = (rosters || playedRosters(db, tournament)).get(entrantId);
  if (played && played.size) return [...played];
  return (team?.memberIds || []).filter((uid) => (tournament.playerIds || []).includes(uid));
}
// The players who won a completed tournament. Stored when it completes; for tournaments that
// completed before that, the roster that played (playedPlayerIds).
function championPlayerIds(db, tournament) {
  if (!tournament || !tournament.championEntrantId) return [];
  if (Array.isArray(tournament.championPlayerIds)) return tournament.championPlayerIds;
  return playedPlayerIds(db, tournament, tournament.championEntrantId);
}
// The entry a player is (or was) in. Before the start it follows the team's current roster;
// once started, the roster that played, so joining or leaving a team later moves no results.
function playerEntry(db, tournament, userId) {
  const entrants = tournament.entrants || [];
  if (['open', 'full', 'checkin'].includes(String(tournament.status))) return entrants.find((e) => entrantPlayerIds(db, tournament, e.id).includes(userId)) || null;
  let rosters = null;
  return entrants.find((e) => e.type !== 'team' ? e.id === userId
    : (e.id === tournament.championEntrantId ? championPlayerIds(db, tournament) : playedPlayerIds(db, tournament, e.id, rosters || (rosters = playedRosters(db, tournament)))).includes(userId)) || null;
}

// Disqualified, withdrawn and no-show entrants never hold a prize place: everyone placed below
// them moves up (a finalist disqualified before the final leaves 2nd place to the semi-final
// losers), and they are placed after everyone who finished, in the same order as before.
function compactPlaces(tournament) {
  const out = (e) => ['disqualified', 'withdrawn', 'no_show'].includes(String(e.status));
  const placed = tournament.entrants.filter((e) => Number.isInteger(e.placement) && e.placement > 0);
  const eligible = placed.filter((e) => !out(e));
  const before = new Map(placed.map((e) => [e, e.placement]));
  for (const e of eligible) {
    const ahead = eligible.filter((o) => before.get(o) < before.get(e)).length;
    const tied = eligible.filter((o) => before.get(o) === before.get(e)).length;
    e.placement = ahead + 1; e.placementTo = ahead + tied;
  }
  placed.filter(out).sort((a, b) => before.get(a) - before.get(b)).forEach((e, i) => { e.placement = eligible.length + i + 1; e.placementTo = e.placement; });
  if (tournament.runnerUpEntrantId && placed.some((e) => e.id === tournament.runnerUpEntrantId && out(e))) tournament.runnerUpEntrantId = eligible.find((e) => e.placement === 2)?.id || null;
}

function completeTournament(db, tournament, championEntrantId, reason = 'Bracket completed') {
  if (tournament.status === 'completed') return false;
  const champion = entrantRecord(tournament, championEntrantId);
  if (!champion) return false;
  champion.status = 'champion';
  champion.placement = 1;
  tournament.status = 'completed';
  tournament.championEntrantId = championEntrantId;
  tournament.winnerId = champion.type === 'user' ? champion.id : entrantCaptainId(db, tournament, champion.id);
  tournament.winnerTeamId = champion.type === 'team' ? champion.id : null;
  // The players who won, kept as they were: a team's roster can change after the event.
  tournament.championPlayerIds = entrantPlayerIds(db, tournament, championEntrantId);
  tournament.completedAt = now();
  tournament.resultReason = reason;

  const treeBracket = tournament.format !== 'double_elimination' && eliminationStages(tournament).some((stage) => stage.bracketRound);
  if (treeBracket) {
    // Bracket places come from the round each entrant lost in (set in markBracketResult).
    // Group-stage players who did not reach the playoffs follow, best group finish first.
    const inBracket = new Set(eliminationStages(tournament).flatMap((stage) => stage.matches.flatMap((node) => [node.entrantAId, node.entrantBId])).filter(Boolean));
    const finalStage = eliminationStages(tournament).slice(-1)[0];
    const finalNode = finalStage?.matches?.find((node) => node.loserEntrantId);
    if (finalNode) tournament.runnerUpEntrantId = finalNode.loserEntrantId;
    champion.placementTo = 1;
    const out = tournament.entrants.filter((entrant) => !inBracket.has(entrant.id) && entrant.eliminatedStage === 'groups');
    out.sort((a, b) => Number(a.groupRank || 99) - Number(b.groupRank || 99) || Number(b.groupPoints || 0) - Number(a.groupPoints || 0) || Number(b.groupWins || 0) - Number(a.groupWins || 0) || Number(a.groupLosses || 0) - Number(b.groupLosses || 0) || Number(a.seed || 9999) - Number(b.seed || 9999));
    out.forEach((entrant, index) => { entrant.placement = inBracket.size + index + 1; entrant.placementTo = entrant.placement; });
  } else if (isEliminationFormat(tournament)) {
    const lastResolved = tournament.bracketStages.slice().reverse().flatMap((stage) => stage.matches.slice().reverse()).find((match) => match.loserEntrantId);
    if (lastResolved) {
      const runner = entrantRecord(tournament, lastResolved.loserEntrantId);
      if (runner) runner.placement = 2;
      tournament.runnerUpEntrantId = lastResolved.loserEntrantId;
    }
    const runnerId = tournament.runnerUpEntrantId || null;
    const remaining = tournament.entrants.filter((entrant) => entrant.id !== championEntrantId && entrant.id !== runnerId);
    // Disqualified, withdrawn and no-show entrants never hold a prize place: everyone who
    // finished is placed ahead of them (as tree brackets and standings already do).
    const out = (entrant) => (['disqualified','withdrawn','no_show'].includes(String(entrant.status)) ? 1 : 0);
    remaining.sort((a,b) => {
      const aStage = Number.isFinite(Number(a.eliminatedStage)) ? Number(a.eliminatedStage) : -1;
      const bStage = Number.isFinite(Number(b.eliminatedStage)) ? Number(b.eliminatedStage) : -1;
      return out(a) - out(b) || bStage - aStage || Number(b.wins||0) - Number(a.wins||0) || Number(a.seed||9999) - Number(b.seed||9999);
    });
    remaining.forEach((entrant,index)=>{ entrant.placement = index + 3; });
  }

  compactPlaces(tournament);
  awardTournamentPrize(db, tournament);
  const championName = entrantName(db, tournament, championEntrantId);
  for (const uid of registeredPlayerIds(db, tournament)) {
    notify(db, uid, 'tournament', 'Tournament completed', championName + ' won ' + tournament.title + '.', '/tournaments/' + tournament.id);
  }
  audit(db, {
    action: 'tournament_completed',
    targetType: 'tournament',
    targetId: tournament.id,
    after: { championEntrantId, winnerId: tournament.winnerId, winnerTeamId: tournament.winnerTeamId, reason }
  });
  return true;
}

// A tournament ready check that runs out: when one side was fully ready and the other was
// not, the ready side goes through (if the tournament allows no-show forfeits). Otherwise
// staff decide.
function noShowWinner(db, tournament, node, match) {
  if (tournament.noShowForfeit === false || match.status !== 'cancelled' || match.startedAt) return null;
  if (!/^Ready check expired/i.test(String(match.cancelReason || ''))) return null;
  const ready = new Set(match.readyUserIds || []);
  const sideReady = (entrantId) => { const ids = entrantPlayerIds(db, tournament, entrantId); return ids.length > 0 && ids.every((uid) => ready.has(uid)); };
  const a = sideReady(node.entrantAId), b = sideReady(node.entrantBId);
  if (a && !b) return node.entrantAId;
  if (b && !a) return node.entrantBId;
  return null;
}

// ---------- Opponent replacement (owner decisions, docs/discord/PROGRESS.md 1-3) ----------
// When one side was fully ready and the other missed the ready deadline, a fair substitute
// replaces the missing side where the format allows it:
//   - Single elimination, round 1 only: the first checked-in player from the reserve list.
//   - Double elimination: the player who has a bye in this stage with the same record.
//   - Swiss: the player who has this round's bye, if they have not met the ready side yet.
//   - Ladders: the ready side goes back to the front of the queue (see syncLadderMatches).
// Round robin, groups and later bracket rounds never replace. Without a substitute the pairing
// waits for staff with no time limit (owner decision, final): nothing is decided automatically
// and no deadline restarts; staff record the result (or disqualify) on the tournament page. A
// replaced missing side is out of the tournament (no_show). Completed results are never changed.
const MAX_RESERVES = 8;
const LIVE_MATCH = new Set(['waiting', 'ready', 'active', 'confirming', 'disputed', 'staff_review']);
function busyPlayerIds(db) {
  const busy = new Set();
  for (const m of db.matches || []) if (LIVE_MATCH.has(String(m.status))) for (const uid of [...(m.creatorPlayerIds || [m.creatorId]), ...(m.joinerPlayerIds || [m.joinerId])]) if (uid) busy.add(uid);
  return busy;
}
function reserveList(tournament) { if (!Array.isArray(tournament.reserves)) tournament.reserves = []; return tournament.reserves; }
function reservesAllowed(tournament) { return tournament.format === 'single_elimination'; }
function reservePlayerIds(db, reserve) {
  if (reserve.type === 'team') { const team = (db.teams || []).find((t) => t.id === reserve.id); return team ? [...new Set((team.memberIds || []).filter(Boolean))] : []; }
  return [reserve.id];
}
// Joining the reserve list of a full single-elimination tournament (before it starts).
function joinReserve(db, tournament, user, teamId = '') {
  ensureTournament(tournament);
  if (!reservesAllowed(tournament)) return { error: 'This tournament format has no reserve list.' };
  if (!['open', 'full'].includes(String(tournament.status))) return { error: 'Registration is closed.' };
  if (tournament.entrants.length < tournament.maxEntrants) return { error: 'There is still room: register normally.' };
  if (user.bannedAt || ['restricted', 'suspended'].includes(String(user.accountStanding || 'good'))) return { error: 'This account cannot register for competitive events.' };
  const list = reserveList(tournament).filter((r) => ['reserve', 'checked_in'].includes(r.status));
  if (list.length >= MAX_RESERVES) return { error: 'The reserve list is full too.' };
  let reserve;
  if (tournament.mode === '2v2') {
    const check = eligibleTeamForRegistration(db, tournament, user, teamId);
    if (check.error) return check;
    if (tournament.entrants.some((e) => e.id === check.team.id) || list.some((r) => r.id === check.team.id)) return { error: 'This team is already registered.' };
    if (list.some((r) => reservePlayerIds(db, r).some((uid) => check.members.includes(uid)))) return { error: 'One of these players is already on the reserve list.' };
    reserve = { id: check.team.id, type: 'team' };
  } else {
    if (tournament.entrants.some((e) => e.id === user.id)) return { error: 'You are already registered.' };
    if (list.some((r) => reservePlayerIds(db, r).includes(user.id))) return { error: 'You are already on the reserve list.' };
    reserve = { id: user.id, type: 'user' };
  }
  Object.assign(reserve, { registeredAt: now(), checkedInUserIds: [], checkedInAt: null, status: 'reserve' });
  reserveList(tournament).push(reserve);
  for (const uid of reservePlayerIds(db, reserve)) notify(db, uid, 'tournament', 'On the reserve list', 'You are reserve #' + (list.length + 1) + ' for ' + tournament.title + '. If a player misses their round 1 match, a checked-in reserve takes their place.', '/tournaments/' + tournament.id);
  audit(db, { actorUserId: user.id, action: 'tournament_reserve_joined', targetType: 'tournament', targetId: tournament.id, after: { reserveId: reserve.id, position: list.length + 1 } });
  return { reserve, position: list.length + 1 };
}
function leaveReserve(db, tournament, user) {
  const r = reserveList(tournament).find((x) => ['reserve', 'checked_in'].includes(x.status) && reservePlayerIds(db, x).includes(user.id));
  if (!r) return { error: 'You are not on the reserve list.' };
  if (r.type === 'team' && (db.teams || []).find((t) => t.id === r.id)?.ownerId !== user.id) return { error: 'Only the team owner can leave the reserve list.' };
  if (tournament.status === 'running') return { error: 'The tournament has started.' };
  r.status = 'left'; r.leftAt = now();
  audit(db, { actorUserId: user.id, action: 'tournament_reserve_left', targetType: 'tournament', targetId: tournament.id, after: { reserveId: r.id } });
  return { ok: true };
}
function reserveCheckIn(db, tournament, user) {
  const r = reserveList(tournament).find((x) => ['reserve', 'checked_in'].includes(x.status) && reservePlayerIds(db, x).includes(user.id));
  if (!r) return null;
  if (!r.checkedInUserIds.includes(user.id)) r.checkedInUserIds.push(user.id);
  if (reservePlayerIds(db, r).every((uid) => r.checkedInUserIds.includes(uid))) { r.checkedInAt = now(); r.status = 'checked_in'; }
  audit(db, { actorUserId: user.id, action: 'tournament_reserve_checkin', targetType: 'tournament', targetId: tournament.id, after: { reserveId: r.id, fullyCheckedIn: Boolean(r.checkedInAt) } });
  return { reserve: r };
}

function replacementFor(db, tournament, stage, node, keepId) {
  const busy = busyPlayerIds(db);
  const free = (ids) => ids.length > 0 && ids.every((uid) => !busy.has(uid));
  if (tournament.format === 'single_elimination' && (stage?.kind || 'elimination') === 'elimination' && Number(stage.bracketRound || 1) === 1 && eliminationStages(tournament).length === 1) {
    const entrantPlayers = new Set(registeredPlayerIds(db, tournament));
    const reserve = reserveList(tournament).find((r) => (r.status === 'checked_in' || (r.status === 'reserve' && !tournament.checkInRequired)) && free(reservePlayerIds(db, r)) && reservePlayerIds(db, r).every((uid) => !entrantPlayers.has(uid) && db.users.some((u) => u.id === uid && !u.bannedAt)));
    return reserve ? { kind: 'reserve', reserve } : null;
  }
  if (tournament.format === 'double_elimination' && (stage?.kind || 'elimination') === 'elimination') {
    const byeNode = stage.matches.find((n) => n.status === 'bye' && n.reason === 'Bye' && !n.matchId && n.lossGroup === node.lossGroup && n.entrantAId && n.entrantAId !== keepId && scheduledEntrantAvailable(tournament, n.entrantAId) && free(entrantPlayerIds(db, tournament, n.entrantAId)));
    return byeNode ? { kind: 'bye', byeNode } : null;
  }
  if (tournament.format === 'swiss' && stage?.kind === 'swiss' && stage.byeEntrantId && !stage.byeUsedAt) {
    const byeId = stage.byeEntrantId;
    if (byeId !== keepId && scheduledEntrantAvailable(tournament, byeId) && free(entrantPlayerIds(db, tournament, byeId)) && pairHistory(tournament, keepId, byeId).length === 0) return { kind: 'swissBye', entrantId: byeId };
  }
  return null;
}

// Puts the substitute in the missing side's place and starts a fresh match (new deadline, new
// random host). Returns the new match, or null when no substitute exists.
function replaceMissingSide(db, tournament, stage, node, match, keepId) {
  const missingId = keepId === node.entrantAId ? node.entrantBId : node.entrantAId;
  const found = replacementFor(db, tournament, stage, node, keepId);
  if (!found) return null;
  let newId;
  if (found.kind === 'reserve') {
    const r = found.reserve, missing = entrantRecord(tournament, missingId);
    const entrant = { id: r.id, type: r.type, registeredAt: r.registeredAt, registrationIndex: tournament.entrants.length, checkedInUserIds: r.checkedInUserIds.slice(), checkedInAt: r.checkedInAt || now(), seed: missing?.seed || null, losses: 0, wins: 0, status: 'checked_in', eliminatedAt: null, eliminatedStage: null, fromReserve: true };
    tournament.entrants.push(entrant);
    if (r.type === 'team') { tournament.teamIds.push(r.id); tournament.playerIds = [...new Set([...tournament.playerIds, ...reservePlayerIds(db, r)])]; } else tournament.playerIds.push(r.id);
    r.status = 'promoted'; r.promotedAt = now(); r.replacedEntrantId = missingId;
    newId = r.id;
  } else if (found.kind === 'bye') {
    // The bye holder plays instead; their bye (an automatic advance, no stats) is no longer used.
    Object.assign(found.byeNode, { status: 'void', winnerEntrantId: null, reason: 'Bye used: replaced a player who did not show up' });
    newId = found.byeNode.entrantAId;
  } else {
    // Swiss: the bye's points come back off, because the player now plays this round.
    const e = entrantRecord(tournament, found.entrantId);
    e.points = Number(e.points || 0) - Number(tournament.pointsPerWin || 0);
    e.swissByes = Math.max(0, Number(e.swissByes || 0) - 1);
    stage.byeUsedAt = now(); stage.byeUsedForNodeId = node.id;
    newId = found.entrantId;
  }
  const out = entrantRecord(tournament, missingId);
  if (out) { out.status = 'no_show'; out.eliminatedAt = now(); out.eliminatedStage = stage?.number || null; }
  node.replacedMatchIds = [...(node.replacedMatchIds || []), match.id];
  node.replacements = [...(node.replacements || []), { at: now(), missingEntrantId: missingId, newEntrantId: newId, kind: found.kind, oldMatchId: match.id }];
  if (node.entrantAId === missingId) node.entrantAId = newId; else node.entrantBId = newId;
  Object.assign(node, { matchId: null, status: 'pending', reviewUntil: null, reviewOpenedAt: null, reviewForfeitWinnerId: null, issue: null });
  const fresh = createTournamentMatch(db, tournament, stage, node);
  addMatchEvent(match, 'tournament_replaced', entrantName(db, tournament, missingId) + ' did not ready up in time and was replaced. ' + (fresh ? 'A new match was created.' : ''), null, { tournamentId: tournament.id, newMatchId: fresh?.id || null });
  if (fresh) fresh.replacesMatchId = match.id;
  const href = fresh ? '/matches/' + fresh.id : '/tournaments/' + tournament.id;
  for (const uid of entrantPlayerIds(db, tournament, missingId)) notify(db, uid, 'tournament', 'You were replaced', 'You did not ready up in time for your ' + tournament.title + ' match, so another player took your place.', '/tournaments/' + tournament.id);
  for (const uid of entrantPlayerIds(db, tournament, keepId)) notify(db, uid, 'tournament', 'New opponent', 'Your opponent did not show up. TokenBlox found a replacement: a new match is ready.', href);
  for (const uid of entrantPlayerIds(db, tournament, newId)) notify(db, uid, 'tournament', 'You are in!', 'You replace a player who did not show up in ' + tournament.title + '. Your match is ready.', href);
  audit(db, { action: 'tournament_opponent_replaced', targetType: 'tournament', targetId: tournament.id, after: { nodeId: node.id, missingEntrantId: missingId, newEntrantId: newId, kind: found.kind, oldMatchId: match.id, newMatchId: fresh?.id || null } });
  return fresh || node;
}

// Staff are told once when a pairing is waiting for them; the players are told it waits.
function askStaffAboutNoShow(db, tournament, node, keepId) {
  const roles = require('./roles');
  const missingId = keepId === node.entrantAId ? node.entrantBId : node.entrantAId;
  for (const s of roles.staffWith(db, 'tournaments')) notify(db, s.id, 'tournament_staff', 'No-show needs a decision', tournament.title + ': ' + entrantName(db, tournament, keepId) + ' was ready but ' + entrantName(db, tournament, missingId) + ' did not ready up and no fair replacement exists. The pairing waits for a staff decision.', '/tournaments/' + tournament.id);
  for (const uid of entrantPlayerIds(db, tournament, keepId)) notify(db, uid, 'tournament', 'Waiting for staff', 'Your opponent in ' + tournament.title + ' did not ready up and no replacement is available. Staff will decide this match; you do not need to do anything.', '/tournaments/' + tournament.id);
}

function resolveStageNodeFromMatch(db, tournament, stage, node, match) {
  if (!match || node.winnerEntrantId) return false;
  if (match.status === 'settled') {
    const winnerEntrantId = entrantIdForMatchWinner(db, tournament, node, match);
    if (!winnerEntrantId) {
      node.status = 'needs_admin';
      node.issue = 'Settled match winner could not be mapped to a tournament entrant.';
      tournament.needsAdmin = true;
      return true;
    }
    if ((stage?.kind || 'elimination') === 'elimination') {
      return markBracketResult(db, tournament, stage, node, winnerEntrantId, 'Settled match ' + match.id);
    }
    return recordStandingResult(db, tournament, stage, node, winnerEntrantId, 'Settled match ' + match.id);
  }
  if (['cancelled','no_contest'].includes(String(match.status)) && node.status !== 'needs_admin') {
    const forfeitWinner = noShowWinner(db, tournament, node, match);
    if (forfeitWinner) {
      // First time: try a fair replacement; otherwise the pairing waits for staff (no timeout:
      // only a staff decision through forceBracketWinner or a disqualification moves it on).
      if (node.status === 'staff_review' || node.reviewOpenedAt) return false;
      if (replaceMissingSide(db, tournament, stage, node, match, forfeitWinner)) return true;
      node.status = 'staff_review';
      node.reviewOpenedAt = now();
      node.reviewForfeitWinnerId = forfeitWinner;
      node.issue = 'No-show and no fair replacement: ' + entrantName(db, tournament, forfeitWinner) + ' was ready. Waiting for a staff decision.';
      tournament.needsAdmin = true;
      addMatchEvent(match, 'tournament_review', 'No fair replacement is available. Staff will decide this match.', null, { tournamentId: tournament.id });
      askStaffAboutNoShow(db, tournament, node, forfeitWinner);
      return true;
    }
    node.status = 'needs_admin';
    node.issue = 'Match ended without a winner.';
    tournament.needsAdmin = true;
    return true;
  }
  return false;
}

function syncStageMatches(db, tournament) {
  let changed = false;
  for (const stage of tournament.bracketStages) {
    for (const node of stage.matches) {
      if (!node.matchId || node.winnerEntrantId) continue;
      const match = db.matches.find((candidate) => candidate.id === node.matchId);
      if (!match) {
        if (node.status !== 'needs_admin') {
          node.status = 'needs_admin';
          node.issue = 'Linked match no longer exists.';
          tournament.needsAdmin = true;
          changed = true;
        }
        continue;
      }
      if (resolveStageNodeFromMatch(db, tournament, stage, node, match)) changed = true;
    }
    if (!stage.completedAt && stageComplete(stage)) {
      stage.completedAt = now();
      changed = true;
      // Round 1 is over: reserves who were not needed are told and released.
      if (tournament.format === 'single_elimination' && Number(stage.bracketRound || 1) === 1) {
        for (const r of reserveList(tournament).filter((x) => ['reserve', 'checked_in'].includes(x.status))) {
          r.status = 'unused'; r.releasedAt = now();
          for (const uid of reservePlayerIds(db, r)) notify(db, uid, 'tournament', 'Reserve list closed', 'Round 1 of ' + tournament.title + ' is over and every player showed up. Thanks for waiting!', '/tournaments/' + tournament.id);
        }
      }
    }
  }
  return changed;
}

function syncLadderMatches(db, tournament) {
  let changed = false;
  for (const node of tournament.ladderMatches || []) {
    if (!node.matchId || node.winnerEntrantId || node.status === 'void') continue;
    const match = db.matches.find((candidate) => candidate.id === node.matchId);
    if (!match) {
      node.status = 'void';
      node.issue = 'Linked match no longer exists.';
      changed = true;
      continue;
    }
    if (match.status === 'settled') {
      const winnerEntrantId = entrantIdForMatchWinner(db, tournament, node, match);
      if (winnerEntrantId && recordStandingResult(db, tournament, { kind:'ladder', number:0 }, node, winnerEntrantId, 'Settled match ' + match.id)) changed = true;
      else if (!winnerEntrantId) {
        node.status = 'void';
        node.issue = 'Winner could not be mapped to an entrant.';
        changed = true;
      }
    } else if (['cancelled','no_contest'].includes(String(match.status))) {
      node.status = 'void';
      node.settledAt = now();
      node.reason = 'Match void';
      changed = true;
      // Ready side present, other side missed the ready check: the missing side is out and the
      // ready side goes straight back to the front of the queue (no penalty).
      const keepId = noShowWinner(db, tournament, node, match);
      if (keepId) {
        const missingId = keepId === node.entrantAId ? node.entrantBId : node.entrantAId;
        const out = entrantRecord(tournament, missingId);
        if (out) { out.status = 'no_show'; out.eliminatedAt = now(); }
        node.reason = 'No-show: ' + entrantName(db, tournament, missingId) + ' did not ready up';
        tournament.ladderQueue = [keepId, ...tournament.ladderQueue.filter((x) => x !== keepId && x !== missingId)];
        for (const uid of entrantPlayerIds(db, tournament, missingId)) notify(db, uid, 'tournament', 'Removed for a no-show', 'You did not ready up in time in ' + tournament.title + ', so you are out of this event.', '/tournaments/' + tournament.id);
        for (const uid of entrantPlayerIds(db, tournament, keepId)) notify(db, uid, 'tournament', 'Back in the queue', 'Your opponent did not show up. You are first in the queue for your next opponent.', '/tournaments/' + tournament.id);
        pairLadderFront(db, tournament);
      }
    }
  }
  return changed;
}

function refreshTournamentNeedsAdmin(tournament) {
  const stageIssue = (tournament.bracketStages || []).some((stage) => (stage.matches || []).some((node) => node.status === 'needs_admin' || (node.status === 'staff_review' && !node.winnerEntrantId)));
  const ladderIssue = (tournament.ladderMatches || []).some((node) => node.status === 'needs_admin');
  tournament.needsAdmin = Boolean(stageIssue || ladderIssue || tournament.phaseIssue);
  return tournament.needsAdmin;
}

function syncTournament(db, tournament) {
  ensureTournament(tournament);
  if (tournament.status !== 'running') return false;
  let changed = false;

  if (syncStageMatches(db, tournament)) changed = true;
  if (isLadderFormat(tournament) && syncLadderMatches(db, tournament)) changed = true;

  refreshTournamentNeedsAdmin(tournament);
  if (tournament.pausedAt) return changed;

  if (isLadderFormat(tournament)) {
    if (tournament.endsAt && new Date(tournament.endsAt).getTime() <= Date.now()) {
      tournament.finalizingAt = tournament.finalizingAt || now();
      tournament.ladderQueue = [];
      const unresolved = (db.matches || []).some((match) => match.tournamentId === tournament.id && !['settled','cancelled','no_contest'].includes(String(match.status)));
      if (!unresolved) {
        const result = finalizeByStandings(db, tournament, 'Open match window completed');
        if (!result.error) changed = true;
        else if (tournament.phaseIssue !== result.error) { tournament.phaseIssue = result.error; tournament.needsAdmin = true; changed = true; }
      }
    } else if ((tournament.ladderQueue || []).length >= 2 && pairLadderQueue(db, tournament)) changed = true;
    return changed;
  }

  if (tournament.format === 'round_robin') {
    const latest = tournament.bracketStages[tournament.bracketStages.length - 1];
    if (!latest || latest.completedAt) {
      if (Number(tournament.roundCursor || 0) < tournament.roundSchedule.length) {
        const stage = makeNextRoundRobinStage(db, tournament);
        if (stage) changed = true;
      } else {
        const result = finalizeByStandings(db, tournament, 'Round-robin schedule completed');
        if (!result.error) changed = true;
      }
    }
    return changed;
  }

  if (tournament.format === 'swiss') {
    const latest = tournament.bracketStages[tournament.bracketStages.length - 1];
    if (!latest || latest.completedAt) {
      if (Number(tournament.roundCursor || 0) < Number(tournament.swissRounds || 3)) {
        const stage = makeSwissStage(db, tournament);
        if (stage) changed = true;
      } else {
        const result = finalizeByStandings(db, tournament, 'Swiss rounds completed');
        if (!result.error) changed = true;
      }
    }
    return changed;
  }

  if (tournament.format === 'groups_bracket' && tournament.phase === 'groups') {
    const latest = tournament.bracketStages[tournament.bracketStages.length - 1];
    if (!latest || latest.completedAt) {
      if (Number(tournament.groupRoundCursor || 0) < tournament.groupRoundSchedule.length) {
        const stage = makeNextGroupStage(db, tournament);
        if (stage) changed = true;
      } else {
        const result = promoteGroupsToBracket(db, tournament);
        if (result.error) {
          tournament.needsAdmin = true;
          tournament.phaseIssue = result.error;
        } else changed = true;
      }
    }
    return changed;
  }

  let safety = 0;
  // Tree brackets always run to their Final, so the bracket on the page is complete even
  // when a round is decided by walkovers.
  if (tournament.format !== 'double_elimination') {
    while (safety++ < 10) {
      const last = eliminationStages(tournament).slice(-1)[0];
      if (last && stageComplete(last) && last.matches.length === 1) {
        last.completedAt = last.completedAt || now();
        const championId = last.matches[0].winnerEntrantId;
        if (championId && scheduledEntrantAvailable(tournament, championId)) {
          if (completeTournament(db, tournament, championId)) changed = true;
        } else if (!tournament.phaseIssue) {
          tournament.phaseIssue = 'The final has no eligible winner. Staff must decide the result.';
          tournament.needsAdmin = true;
          changed = true;
        }
        break;
      }
      if (last && !stageComplete(last)) break;
      // Players waiting in round 1 (byes) wait for a late joiner while late joins are open.
      if (last && lateJoinOpen(tournament)) break;
      if (last) last.completedAt = last.completedAt || now();
      const next = makeStage(db, tournament);
      if (!next) {
        const active = activeEntrants(tournament);
        if (active.length === 1 && completeTournament(db, tournament, active[0].id)) changed = true;
        break;
      }
      changed = true;
      if (!stageComplete(next)) break;
      next.completedAt = next.completedAt || now();
    }
    return changed;
  }
  while (safety++ < 10) {
    const active = activeEntrants(tournament);
    if (active.length <= 1) {
      if (active.length === 1 && completeTournament(db, tournament, active[0].id)) changed = true;
      break;
    }
    const latest = tournament.bracketStages[tournament.bracketStages.length - 1];
    if (!latest || latest.completedAt) {
      const next = makeStage(db, tournament);
      if (next) {
        changed = true;
        if (!stageComplete(next)) break;
        next.completedAt = next.completedAt || now();
        continue;
      }
    }
    break;
  }
  return changed;
}

// Reads the admin form's start time. The browser sends `startsAt` as an ISO string
// (converted from the admin's own timezone); without JavaScript we fall back to the raw
// datetime-local value plus the reported timezone offset, and finally to UTC.
function parseStartsAt(input = {}, nowMs = Date.now()) {
  const iso = String(input.startsAt || '').trim();
  const local = String(input.startsAtLocal || '').trim();
  if (!iso && !local) return { startsAt: null };
  let ms = iso ? Date.parse(iso) : NaN;
  if (!Number.isFinite(ms) && local) {
    const parts = local.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/);
    if (parts) {
      const offset = Math.max(-840, Math.min(840, Number(input.startsAtTz) || 0));
      ms = Date.UTC(Number(parts[1]), Number(parts[2]) - 1, Number(parts[3]), Number(parts[4]), Number(parts[5])) + offset * 60000;
    }
  }
  if (!Number.isFinite(ms)) return { error: 'Choose a valid start date and time.' };
  if (ms < nowMs + 60000) return { error: 'The start time must be at least one minute in the future.' };
  if (ms > nowMs + MAX_SCHEDULE_DAYS * 86400000) return { error: 'Tournaments can be scheduled up to ' + MAX_SCHEDULE_DAYS + ' days ahead.' };
  return { startsAt: new Date(ms).toISOString() };
}

// Runs every tick for tournaments that have not started: opens check-in ahead of time,
// sends one "starting soon" reminder, and starts the event at its scheduled time. If the
// start fails (for example too few checked-in entrants) the schedule is parked and staff
// decide what happens next, instead of retrying silently every few seconds.
function applySchedule(db, tournament, nowMs = Date.now()) {
  ensureTournament(tournament);
  if (!tournament.startsAt || tournament.scheduleMissedAt) return false;
  if (!PRE_START_STATUSES.includes(String(tournament.status))) return false;
  const startMs = Date.parse(tournament.startsAt);
  let changed = false;

  if (tournament.checkInRequired && ['open','full'].includes(String(tournament.status)) && nowMs >= startMs - tournament.checkInLeadMinutes * 60000) {
    if (!openCheckIn(db, tournament, null).error) changed = true;
  }

  if (!tournament.startReminderSentAt && nowMs < startMs && nowMs >= startMs - START_REMINDER_MINUTES * 60000) {
    tournament.startReminderSentAt = now();
    const detail = tournament.title + ' starts in about ' + Math.max(1, Math.round((startMs - nowMs) / 60000)) + ' minutes.' + (tournament.status === 'checkin' ? ' Check in now to keep your slot.' : '');
    for (const uid of registeredPlayerIds(db, tournament)) notify(db, uid, 'tournament', 'Tournament starting soon', detail, '/tournaments/' + tournament.id);
    changed = true;
  }

  if (nowMs >= startMs) {
    const result = startTournament(db, tournament, null);
    if (result.error) {
      tournament.scheduleMissedAt = now();
      tournament.scheduleIssue = result.error;
      tournament.needsAdmin = true;
      for (const admin of require('./roles').staffWith(db, 'tournaments')) {
        notify(db, admin.id, 'admin', 'Tournament did not start', tournament.title + ': ' + result.error + ' Start it, pick a new time or cancel it.', '/tournaments/' + tournament.id);
      }
      for (const uid of registeredPlayerIds(db, tournament)) {
        notify(db, uid, 'tournament', 'Tournament delayed', tournament.title + ' did not start on time. Staff will start, reschedule or cancel it.', '/tournaments/' + tournament.id);
      }
      audit(db, { action: 'tournament_schedule_missed', targetType: 'tournament', targetId: tournament.id, after: { startsAt: tournament.startsAt, reason: result.error } });
    } else {
      tournament.startedBySchedule = true;
    }
    changed = true;
  }
  return changed;
}

// Outages (lib/v9.js extendForOutage): a scheduled tournament with check-in whose check-in window
// ran while TokenBlox was down (and whose start had not passed when it went down) starts later by
// the time TokenBlox was down, so nobody loses their slot because they could not check in.
function extendScheduleForOutage(db, downMs, nowMs = Date.now()) {
  const downSince = nowMs - downMs;
  let count = 0;
  for (const tournament of db.tournaments || []) {
    ensureTournament(tournament);
    if (!tournament.startsAt || tournament.scheduleMissedAt || !tournament.checkInRequired || !PRE_START_STATUSES.includes(String(tournament.status))) continue;
    const startMs = Date.parse(tournament.startsAt);
    if (!(startMs > downSince) || startMs - tournament.checkInLeadMinutes * 60000 >= nowMs) continue;
    const before = tournament.startsAt;
    tournament.startsAt = new Date(startMs + downMs).toISOString();
    const mins = Math.max(1, Math.round(downMs / 60000));
    for (const uid of registeredPlayerIds(db, tournament)) notify(db, uid, 'tournament', 'Tournament start moved', 'TokenBlox was offline for about ' + mins + ' minute' + (mins === 1 ? '' : 's') + ', so ' + tournament.title + ' starts that much later. Check in on the tournament page.', '/tournaments/' + tournament.id);
    audit(db, { action: 'tournament_start_extended', targetType: 'tournament', targetId: tournament.id, before: { startsAt: before }, after: { startsAt: tournament.startsAt, downSeconds: Math.round(downMs / 1000) } });
    count++;
  }
  return count;
}

function rescheduleTournament(db, tournament, startsAt, actorUserId = null) {
  ensureTournament(tournament);
  if (!PRE_START_STATUSES.includes(String(tournament.status))) return { error: 'Only tournaments that have not started can be rescheduled.' };
  const before = tournament.startsAt;
  tournament.startsAt = startsAt || null;
  tournament.scheduleMissedAt = null;
  tournament.scheduleIssue = null;
  tournament.startReminderSentAt = null;
  tournament.needsAdmin = false;
  const message = startsAt
    ? tournament.title + ' now starts at the new scheduled time. Open the tournament to see it in your timezone.'
    : tournament.title + ' no longer has a fixed start time. Staff will start it manually.';
  for (const uid of registeredPlayerIds(db, tournament)) notify(db, uid, 'tournament', 'Tournament start time changed', message, '/tournaments/' + tournament.id);
  audit(db, { actorUserId, action: 'tournament_rescheduled', targetType: 'tournament', targetId: tournament.id, before: { startsAt: before }, after: { startsAt: tournament.startsAt } });
  return { tournament };
}

// Lets a player (or either member of a registered 2v2 team) give their slot back before
// the event starts, so full events can refill instead of carrying a no-show.
function withdrawEntrant(db, tournament, user) {
  ensureTournament(tournament);
  if (!PRE_START_STATUSES.includes(String(tournament.status))) return { error: 'You can only leave a tournament before it starts.' };
  const entrant = tournament.entrants.find((candidate) => entrantPlayerIds(db, tournament, candidate.id).includes(user.id));
  if (!entrant) return { error: 'You are not registered for this tournament.' };
  const affected = entrantPlayerIds(db, tournament, entrant.id);
  tournament.entrants = tournament.entrants.filter((candidate) => candidate.id !== entrant.id);
  tournament.teamIds = (tournament.teamIds || []).filter((teamId) => teamId !== entrant.id);
  tournament.playerIds = playerIdsOfEntrants(db, tournament);
  tournament.entrants.forEach((candidate, index) => { candidate.registrationIndex = index; });
  if (tournament.status === 'full') tournament.status = 'open';
  for (const uid of affected.filter((uid) => uid !== user.id)) {
    notify(db, uid, 'tournament', 'Tournament entry withdrawn', '@' + user.username + ' withdrew your team from ' + tournament.title + '.', '/tournaments/' + tournament.id);
  }
  audit(db, { actorUserId: user.id, action: 'tournament_withdrawn', targetType: 'tournament', targetId: tournament.id, after: { entrantId: entrant.id, entrantType: entrant.type } });
  return { tournament, entrant };
}

// A tournament whose update throws is left out of the next updates for SYNC_RETRY_MS (kept in
// memory only), so it never blocks the others. The throw still reaches the tick job, which drops
// that round's half-made changes and runs again without it: nothing half-done is ever saved.
const SYNC_RETRY_MS = 10 * 60000;
const syncFailures = new Map();
function syncAllTournaments(db, nowMs = Date.now()) {
  let changed = false;
  for (const tournament of db.tournaments || []) {
    const failed = syncFailures.get(tournament.id);
    if (failed && nowMs - failed.at < SYNC_RETRY_MS) {
      if (tournament.syncIssue !== failed.message) {
        if (failed.prevNeedsAdmin === undefined) failed.prevNeedsAdmin = Boolean(tournament.needsAdmin);
        tournament.syncIssue = failed.message; tournament.needsAdmin = true; changed = true;
        require('./security').logEvent(db, { type: 'tournament_sync_failed', severity: 'high', detail: 'Tournament "' + tournament.title + '" could not be updated (' + failed.message + '). The other tournaments keep running; it is retried every 10 minutes.' });
      }
      continue;
    }
    try {
      if (applySchedule(db, tournament, nowMs)) changed = true;
      if (syncTournament(db, tournament)) changed = true;
    } catch (err) {
      syncFailures.set(tournament.id, { at: nowMs, message: String(err?.message || err).slice(0, 160) });
      throw err;
    }
    if (failed) syncFailures.delete(tournament.id);
    // Recovered: put back the staff flag the tournament had before (a running one is worked out again).
    if (tournament.syncIssue) { tournament.syncIssue = null; if (tournament.status === 'running') refreshTournamentNeedsAdmin(tournament); else tournament.needsAdmin = Boolean(failed ? failed.prevNeedsAdmin : tournament.phaseIssue); changed = true; }
  }
  return changed;
}

function startTournament(db, tournament, actorUserId = null) {
  ensureTournament(tournament);
  if (!['open','full','checkin'].includes(String(tournament.status))) return { error: 'Tournament cannot be started from its current state.' };

  const eligible = tournament.entrants.filter((entrant) => {
    if (entrant.status === 'withdrawn' || entrant.status === 'disqualified') return false;
    if (!tournament.checkInRequired) return true;
    return Boolean(entrant.checkedInAt);
  });

  if (eligible.length < 2) return { error: 'At least two eligible entrants are required to start.' };
  if (tournament.format === 'groups_bracket' && groupQualifiers(tournament, eligible.length) < 2) {
    return { error: 'With ' + eligible.length + ' entrants there is only one group, so at least 2 players must advance from it to play the bracket. Set "Advance per group" to 2 or more, or lower the group size, in the tournament settings.' };
  }

  for (const entrant of tournament.entrants) {
    if (!eligible.includes(entrant) && entrant.status !== 'withdrawn' && entrant.status !== 'disqualified') {
      entrant.status = 'no_show';
      entrant.eliminatedAt = now();
      entrant.eliminatedStage = 0;
    } else if (eligible.includes(entrant)) {
      entrant.status = 'active';
      entrant.wins = 0;
      entrant.losses = 0;
      entrant.points = 0;
      entrant.matchesPlayed = 0;
      entrant.groupWins = 0;
      entrant.groupLosses = 0;
      entrant.groupPoints = 0;
      entrant.groupId = null;
      entrant.groupRank = null;
      entrant.bracketPosition = null;
      entrant.placement = null;
      entrant.placementTo = null;
      entrant.prizeCents = null;
    }
  }

  seededEntrants(db, tournament, eligible);
  tournament.status = 'running';
  tournament.startedAt = now();
  tournament.startedByUserId = actorUserId;
  tournament.needsAdmin = false;
  tournament.phaseIssue = null;
  tournament.bracketStages = [];
  tournament.matchIds = [];
  tournament.ladderQueue = [];
  tournament.ladderMatches = [];
  tournament.opponentHistory = [];
  tournament.roundSchedule = [];
  tournament.roundCursor = 0;
  tournament.groupRoundSchedule = [];
  tournament.groupRoundCursor = 0;
  tournament.groups = [];
  tournament.pausedAt = null;
  tournament.finalizingAt = null;

  if (tournament.format === 'round_robin') {
    tournament.phase = 'round_robin';
    buildRoundRobinSchedule(tournament, eligible);
    makeNextRoundRobinStage(db, tournament);
  } else if (tournament.format === 'swiss') {
    tournament.phase = 'swiss';
    makeSwissStage(db, tournament);
  } else if (isLadderFormat(tournament)) {
    tournament.phase = 'ladder';
    tournament.endsAt = Number(tournament.openDurationMinutes || 0) > 0
      ? new Date(Date.now() + Number(tournament.openDurationMinutes) * 60000).toISOString()
      : null;
  } else if (tournament.format === 'groups_bracket') {
    tournament.phase = 'groups';
    setupGroups(tournament, eligible);
    makeNextGroupStage(db, tournament);
  } else {
    tournament.phase = 'bracket';
    makeStage(db, tournament);
    syncTournament(db, tournament);
  }

  for (const entrant of eligible) {
    for (const uid of entrantPlayerIds(db, tournament, entrant.id)) {
      const detail = isLadderFormat(tournament)
        ? 'The open match window is live. Queue from the tournament page to play as many eligible matches as you can.'
        : tournament.format === 'groups_bracket'
          ? 'The group stage is live. Your scheduled tournament matches will appear automatically.'
          : tournament.title + ' has started. Your competition is live.';
      notify(db, uid, 'tournament', 'Tournament started', detail, '/tournaments/' + tournament.id);
    }
  }
  audit(db, {
    actorUserId,
    action: 'tournament_started',
    targetType: 'tournament',
    targetId: tournament.id,
    after: {
      format: tournament.format,
      entrantCount: eligible.length,
      seeding: tournament.seeding,
      swissRounds: tournament.swissRounds,
      openDurationMinutes: tournament.openDurationMinutes,
      groupSize: tournament.groupSize,
      advancePerGroup: tournament.advancePerGroup
    }
  });
  return { tournament };
}

function setManualSeed(db, tournament, entrantId, seed, actorUserId = null) {
  ensureTournament(tournament);
  if (!['open','full','checkin'].includes(String(tournament.status))) return { error: 'Seeds can only be changed before the tournament starts.' };
  const entrant = entrantRecord(tournament, entrantId);
  if (!entrant || ['disqualified','withdrawn','no_show'].includes(String(entrant.status))) return { error: 'Choose an active registered entrant.' };
  const value = Number(seed);
  if (!Number.isInteger(value) || value < 1 || value > Math.max(128, tournament.maxEntrants || 128)) return { error: 'Seed must be a positive whole number.' };
  if (tournament.entrants.some((candidate) => candidate.id !== entrant.id && Number(candidate.seed) === value && !['disqualified','withdrawn','no_show'].includes(String(candidate.status)))) {
    return { error: 'That seed is already assigned to another entrant.' };
  }
  const before = entrant.seed;
  entrant.seed = value;
  tournament.seeding = 'manual';
  audit(db, { actorUserId, action:'tournament_seed_updated', targetType:'tournament', targetId:tournament.id, before:{entrantId,seed:before}, after:{entrantId,seed:value} });
  return { tournament, entrant };
}

function removeEntrantBeforeStart(db, tournament, entrantId, reason, actorUserId = null) {
  ensureTournament(tournament);
  if (!['open','full','checkin'].includes(String(tournament.status))) return { error: 'Entrants can only be removed before the tournament starts.' };
  const entrant = entrantRecord(tournament, entrantId);
  if (!entrant) return { error: 'Tournament entrant was not found.' };
  const cleanReason = String(reason || '').trim().slice(0,300);
  if (cleanReason.length < 5) return { error: 'Provide a removal reason of at least 5 characters.' };
  const affectedPlayers = entrantPlayerIds(db, tournament, entrant.id);
  tournament.entrants = tournament.entrants.filter((candidate) => candidate.id !== entrant.id);
  tournament.teamIds = (tournament.teamIds || []).filter((id) => id !== entrant.id);
  tournament.playerIds = playerIdsOfEntrants(db, tournament);
  tournament.entrants.forEach((candidate,index)=>{ candidate.registrationIndex=index; });
  if (tournament.status === 'full') tournament.status = 'open';
  for (const uid of affectedPlayers) notify(db,uid,'tournament','Tournament registration removed','Staff removed your entry from '+tournament.title+'. '+cleanReason,'/tournaments/'+tournament.id);
  audit(db,{actorUserId,action:'tournament_entrant_removed',targetType:'tournament',targetId:tournament.id,after:{entrantId,reason:cleanReason}});
  return { tournament };
}

function reopenRegistration(db, tournament, actorUserId = null) {
  ensureTournament(tournament);
  if (!['open','full','checkin'].includes(String(tournament.status))) return { error: 'Registration cannot be reopened after the tournament has started.' };
  tournament.status = tournament.entrants.length >= tournament.maxEntrants ? 'full' : 'open';
  tournament.checkInOpenedAt = null;
  for (const entrant of tournament.entrants) {
    if (['disqualified','withdrawn','no_show'].includes(String(entrant.status))) continue;
    entrant.status = 'registered';
    entrant.checkedInUserIds = [];
    entrant.checkedInAt = null;
  }
  // Reserves check in again too.
  for (const r of reserveList(tournament)) {
    if (r.status !== 'checked_in' && r.status !== 'reserve') continue;
    const wasIn = r.status === 'checked_in' || (r.checkedInUserIds || []).length > 0;
    r.status = 'reserve';
    r.checkedInUserIds = [];
    r.checkedInAt = null;
    if (wasIn) for (const uid of reservePlayerIds(db, r)) notify(db, uid, 'tournament', 'Tournament registration reopened', tournament.title + ' registration was reopened. Reserves must check in again before start.', '/tournaments/' + tournament.id);
  }
  for (const uid of registeredPlayerIds(db,tournament)) notify(db,uid,'tournament','Tournament registration reopened',tournament.title+' registration was reopened. Check-in will be required again before start.','/tournaments/'+tournament.id);
  audit(db,{actorUserId,action:'tournament_registration_reopened',targetType:'tournament',targetId:tournament.id});
  return { tournament };
}

function openCheckIn(db, tournament, actorUserId = null) {
  ensureTournament(tournament);
  if (!['open','full'].includes(String(tournament.status))) return { error: 'Check-in cannot be opened now.' };
  tournament.status = 'checkin';
  tournament.checkInOpenedAt = now();
  tournament.checkInRequired = true;
  for (const entrant of tournament.entrants) {
    for (const uid of entrantPlayerIds(db, tournament, entrant.id)) {
      notify(db, uid, 'tournament', 'Tournament check-in open', 'Check in for ' + tournament.title + ' before it starts, or your slot is released.', '/tournaments/' + tournament.id);
    }
  }
  audit(db, { actorUserId, action: 'tournament_checkin_opened', targetType: 'tournament', targetId: tournament.id });
  return { tournament };
}

function bracketMatchById(tournament, bracketMatchId) {
  ensureTournament(tournament);
  for (const stage of tournament.bracketStages) {
    const match = stage.matches.find((item) => item.id === bracketMatchId);
    if (match) return { stage, match };
  }
  return null;
}

function forceBracketWinner(db, tournament, bracketMatchId, winnerEntrantId, reason, actorUserId = null) {
  ensureTournament(tournament);
  if (tournament.status !== 'running') return { error: 'Results can only be recorded while the tournament is running.' };
  const found = bracketMatchById(tournament, bracketMatchId);
  if (!found) return { error: 'Bracket match was not found.' };
  const bracketMatch = found.match;
  if (bracketMatch.winnerEntrantId) return { error: 'Bracket match already has a winner.' };
  if (![bracketMatch.entrantAId, bracketMatch.entrantBId].includes(winnerEntrantId)) return { error: 'Choose one of the two entrants in this bracket match.' };
  const cleanReason = String(reason || '').trim().slice(0, 300);
  if (cleanReason.length < 5) return { error: 'Provide a staff reason of at least 5 characters.' };

  if (bracketMatch.matchId) {
    const linked = db.matches.find((candidate) => candidate.id === bracketMatch.matchId);
    if (linked && linked.status !== 'settled') {
      const winnerPlayers = entrantPlayerIds(db, tournament, winnerEntrantId);
      linked.status = 'settled';
      linked.winnerId = entrantCaptainId(db, tournament, winnerEntrantId);
      linked.winnerPlayerIds = winnerPlayers;
      linked.winnerPayouts = [];
      linked.prizeCents = 0;
      linked.feeCents = 0;
      linked.settledBy = 'tournament_admin';
      linked.settledAt = now();
      addMatchEvent(linked, 'tournament_forfeit', 'Tournament staff advanced ' + entrantName(db, tournament, winnerEntrantId) + '. Reason: ' + cleanReason, actorUserId, { tournamentId: tournament.id });
    }
  }

  if ((found.stage.kind || 'elimination') === 'elimination') markBracketResult(db, tournament, found.stage, bracketMatch, winnerEntrantId, cleanReason);
  else recordStandingResult(db, tournament, found.stage, bracketMatch, winnerEntrantId, cleanReason);
  audit(db, {
    actorUserId,
    action: 'tournament_bracket_force_result',
    targetType: 'tournament',
    targetId: tournament.id,
    after: { bracketMatchId, winnerEntrantId, reason: cleanReason }
  });
  refreshTournamentNeedsAdmin(tournament);
  syncTournament(db, tournament);
  return { tournament, bracketMatch };
}

// ---------- Owner correction of a recorded result ----------
// Owner only (the route also asks for a fresh two-step code), while the tournament is running and
// nothing after the result was played: the round is still the latest one, or (tree brackets) the
// next match has no reported result yet, so the corrected winner takes the advanced entrant's
// place and that match starts again. The win always goes to the other side of the match.
// Completed tournaments are never changed here: their prizes were paid.
const CORRECTION_LOCKED = ['confirming', 'disputed', 'staff_review', 'settled'];
function resultNode(tournament, nodeId) {
  const found = bracketMatchById(tournament, nodeId);
  if (found) return found;
  const node = (tournament.ladderMatches || []).find((n) => n.id === nodeId);
  return node ? { stage: { kind: 'ladder', number: 0 }, match: node } : null;
}
// '' when the result can be corrected now; otherwise why not. `plan.next` is the tree-bracket match
// the old winner went on to, when it has to be replayed.
function correctionProblem(db, tournament, stage, node, plan = {}) {
  if (tournament.status === 'completed') return 'This tournament is completed and its prizes were paid, so its results are not changed. If a prize went to the wrong player, correct the balances in Admin → Finance → Adjustments (reason: Incorrect prize award).';
  if (tournament.status !== 'running') return 'Results can only be corrected while the tournament is running.';
  if (!node || node.status !== 'settled' || !node.winnerEntrantId || !node.loserEntrantId) return 'This match has no recorded result to correct.';
  if (/^Disqualification/.test(String(node.reason || ''))) return 'This result came from a disqualification, so it cannot be corrected here.';
  const sides = [entrantRecord(tournament, node.winnerEntrantId), entrantRecord(tournament, node.loserEntrantId)];
  if (sides.some((e) => !e || ['disqualified', 'withdrawn', 'no_show'].includes(String(e.status)))) return 'One of these entrants is out of the tournament, so this result cannot be corrected.';
  const kind = stage.kind || 'elimination';
  if (kind === 'group' && tournament.phase !== 'groups') return 'The group stage is over and the playoffs were drawn from it, so group results cannot be corrected.';
  if (kind !== 'elimination') return '';
  const stages = eliminationStages(tournament), at = stages.indexOf(stage);
  if (at === stages.length - 1) return '';
  const next = at === stages.length - 2 && tournament.format !== 'double_elimination' && stage.bracketRound ? stages[at + 1].matches.find((n) => Number(n.slot) === Math.floor(Number(node.slot) / 2)) : null;
  const linked = next?.matchId ? (db.matches || []).find((m) => m.id === next.matchId) : null;
  if (!next || next.winnerEntrantId || ![next.entrantAId, next.entrantBId].includes(node.winnerEntrantId) || (linked && (CORRECTION_LOCKED.includes(String(linked.status)) || (linked.reports || []).length))) return 'A later match was already played, so this result can no longer be corrected.';
  plan.next = next; plan.nextStage = stages[at + 1]; plan.linked = linked;
  return '';
}
function undoResult(tournament, stage, node) {
  const winner = entrantRecord(tournament, node.winnerEntrantId), loser = entrantRecord(tournament, node.loserEntrantId);
  const kind = stage.kind || 'elimination', down = (e, k, by = 1) => { e[k] = Math.max(0, Number(e[k] || 0) - by); };
  if (kind === 'elimination') {
    down(winner, 'wins'); down(loser, 'losses');
    if (loser.status === 'eliminated' && loser.eliminatedStage === stage.number) Object.assign(loser, { status: 'active', eliminatedAt: null, eliminatedStage: null, placement: null, placementTo: null });
  } else if (kind === 'group') {
    down(winner, 'groupWins'); down(loser, 'groupLosses'); down(winner, 'groupPoints', Number(tournament.pointsPerWin || 0)); down(loser, 'groupPoints', Number(tournament.pointsPerLoss || 0));
  } else {
    down(winner, 'wins'); down(loser, 'losses'); down(winner, 'matchesPlayed'); down(loser, 'matchesPlayed');
    down(winner, 'points', Number(tournament.pointsPerWin || 0)); down(loser, 'points', Number(tournament.pointsPerLoss || 0));
  }
  const key = pairKey(node.entrantAId, node.entrantBId), history = tournament.opponentHistory || [];
  for (let i = history.length - 1; i >= 0; i--) if (pairKey(history[i].entrantAId, history[i].entrantBId) === key && (history[i].matchId || null) === (node.matchId || null)) { history.splice(i, 1); break; }
  Object.assign(node, { winnerEntrantId: null, loserEntrantId: null, status: 'pending', settledAt: null, reason: null });
}
// The results the owner can correct right now, newest first (for the Staff tab).
function correctableResults(db, tournament, limit = 50) {
  if (tournament.status !== 'running') return [];
  const all = [];
  for (const stage of tournament.bracketStages || []) for (const node of stage.matches || []) all.push({ stage, node });
  for (const node of (tournament.ladderMatches || []).slice(-limit)) all.push({ stage: { kind: 'ladder', number: 0, label: formatLabel(tournament.format) }, node });
  return all.filter(({ stage, node }) => !correctionProblem(db, tournament, stage, node)).sort((a, b) => Date.parse(b.node.settledAt || 0) - Date.parse(a.node.settledAt || 0)).slice(0, limit);
}
function correctResult(db, tournament, nodeId, reason, actor) {
  ensureTournament(tournament);
  if (!require('./roles').isOwner(actor)) return { error: 'Only the owner can correct a recorded result.' };
  const cleanReason = String(reason || '').trim().slice(0, 300);
  if (cleanReason.length < 5) return { error: 'Provide a correction reason of at least 5 characters.' };
  const found = resultNode(tournament, nodeId);
  if (!found && tournament.status === 'running') return { error: 'Tournament match was not found.' };
  const plan = {};
  const problem = correctionProblem(db, tournament, found?.stage || {}, found?.match, plan);
  if (problem) return { error: problem };
  const { stage, match: node } = found;
  const before = { winnerEntrantId: node.winnerEntrantId, loserEntrantId: node.loserEntrantId, reason: node.reason };
  const newWinnerId = node.loserEntrantId, oldWinnerId = node.winnerEntrantId;
  undoResult(tournament, stage, node);
  const why = 'Owner correction: ' + cleanReason;
  if ((stage.kind || 'elimination') === 'elimination') markBracketResult(db, tournament, stage, node, newWinnerId, why);
  else recordStandingResult(db, tournament, stage, node, newWinnerId, why);
  // The played match keeps its history and now shows the corrected winner (no rating change).
  const played = node.matchId ? (db.matches || []).find((m) => m.id === node.matchId) : null;
  if (played && played.status === 'settled') {
    // Rating and Streak Shield reversal as in v9.changeMatchDecision.
    for (const [uid, delta] of Object.entries(played.ratingDeltas || {})) {
      const u = (db.users || []).find((x) => x.id === uid); if (!u) continue;
      u.rating = Math.max(100, require('./progression').ratingOf(u) - Number(delta || 0)); u.ratedMatches = Math.max(0, Number(u.ratedMatches || 0) - 1);
      u.ratingHistory = (u.ratingHistory || []).filter((h) => h.matchId !== played.id);
    }
    for (const uid of [...(played.creatorPlayerIds || []), ...(played.joinerPlayerIds || [])]) {
      const u = (db.users || []).find((x) => x.id === uid);
      if (u && (u.streakProtectedMatchIds || []).includes(played.id)) { u.streakProtectedMatchIds = u.streakProtectedMatchIds.filter((x) => x !== played.id); u.streakShields = Number(u.streakShields || 0) + 1; }
    }
    const side = newWinnerId === node.entrantAId ? 'creator' : 'joiner';
    Object.assign(played, { winnerId: side === 'creator' ? played.creatorId : played.joinerId, winnerPlayerIds: [...((side === 'creator' ? played.creatorPlayerIds : played.joinerPlayerIds) || [])], ratingApplied: false, ratingDeltas: null, settledBy: 'tournament_correction' });
    addMatchEvent(played, 'tournament_corrected', 'The owner corrected this result: ' + entrantName(db, tournament, newWinnerId) + ' wins. Reason: ' + cleanReason, actor.id, { tournamentId: tournament.id });
  }
  // Tree brackets: the corrected winner takes the old winner's place in the next match, which starts again.
  let replay = null;
  if (plan.next) {
    const next = plan.next, old = plan.linked;
    if (old && LIVE_MATCH.has(String(old.status))) {
      Object.assign(old, { status: 'cancelled', cancelledAt: now(), cancelReason: 'Tournament result corrected: ' + cleanReason });
      addMatchEvent(old, 'tournament_corrected', 'The owner corrected an earlier result, so this match starts again with the corrected player. Reason: ' + cleanReason, actor.id, { tournamentId: tournament.id });
    }
    if (next.entrantAId === oldWinnerId) next.entrantAId = newWinnerId; else next.entrantBId = newWinnerId;
    if (old) next.replacedMatchIds = [...(next.replacedMatchIds || []), old.id];
    Object.assign(next, { matchId: null, status: 'pending', reviewUntil: null, reviewOpenedAt: null, reviewForfeitWinnerId: null, issue: null });
    replay = createTournamentMatch(db, tournament, plan.nextStage, next);
    plan.nextStage.completedAt = null;
  }
  for (const uid of [...entrantPlayerIds(db, tournament, newWinnerId), ...entrantPlayerIds(db, tournament, oldWinnerId)]) notify(db, uid, 'tournament', 'Tournament result corrected', 'The owner corrected a result in ' + tournament.title + ': ' + entrantName(db, tournament, newWinnerId) + ' wins. Reason: ' + cleanReason, '/tournaments/' + tournament.id);
  audit(db, { actorUserId: actor.id, action: 'tournament_result_corrected', targetType: 'tournament', targetId: tournament.id, before: { nodeId: node.id, ...before }, after: { nodeId: node.id, winnerEntrantId: newWinnerId, loserEntrantId: oldWinnerId, reason: cleanReason, nextNodeId: plan.next?.id || null, cancelledMatchId: plan.linked?.id || null, newMatchId: replay?.id || null } });
  refreshTournamentNeedsAdmin(tournament);
  syncTournament(db, tournament);
  return { tournament, node, replay };
}


function pauseTournament(db, tournament, actorUserId = null) {
  ensureTournament(tournament);
  if (tournament.status !== 'running') return { error: 'Only a running tournament can be paused.' };
  if (tournament.pausedAt) return { error: 'Tournament is already paused.' };
  tournament.pausedAt = now();
  tournament.ladderQueue = [];
  for (const uid of registeredPlayerIds(db, tournament)) {
    notify(db, uid, 'tournament', 'Tournament paused', tournament.title + ' has been paused by staff. Existing live matches may still be resolved.', '/tournaments/' + tournament.id);
  }
  audit(db, { actorUserId, action:'tournament_paused', targetType:'tournament', targetId:tournament.id });
  return { tournament };
}

function resumeTournament(db, tournament, actorUserId = null) {
  ensureTournament(tournament);
  if (tournament.status !== 'running') return { error: 'Only a running tournament can be resumed.' };
  if (!tournament.pausedAt) return { error: 'Tournament is not paused.' };
  const pausedAt = tournament.pausedAt;
  if (tournament.endsAt) {
    const pauseMs = Math.max(0, Date.now() - new Date(pausedAt).getTime());
    tournament.endsAt = new Date(new Date(tournament.endsAt).getTime() + pauseMs).toISOString();
  }
  tournament.pausedAt = null;
  for (const uid of registeredPlayerIds(db, tournament)) {
    notify(db, uid, 'tournament', 'Tournament resumed', tournament.title + ' is live again.', '/tournaments/' + tournament.id);
  }
  audit(db, { actorUserId, action:'tournament_resumed', targetType:'tournament', targetId:tournament.id });
  syncTournament(db, tournament);
  return { tournament };
}

function settleLinkedMatchAsForfeit(db, tournament, node, winnerEntrantId, reason, actorUserId = null) {
  if (!node?.matchId) return;
  const linked = db.matches.find((candidate) => candidate.id === node.matchId);
  if (!linked || linked.status === 'settled') return;
  const winnerPlayers = entrantPlayerIds(db, tournament, winnerEntrantId);
  linked.status = 'settled';
  linked.winnerId = entrantCaptainId(db, tournament, winnerEntrantId);
  linked.winnerPlayerIds = winnerPlayers;
  linked.winnerPayouts = [];
  linked.prizeCents = 0;
  linked.feeCents = 0;
  linked.settledBy = 'tournament_admin';
  linked.settledAt = now();
  addMatchEvent(linked, 'tournament_forfeit', 'Tournament staff awarded the match by forfeit. Reason: ' + reason, actorUserId, { tournamentId:tournament.id });
}

function disqualifyEntrant(db, tournament, entrantId, reason, actorUserId = null) {
  ensureTournament(tournament);
  if (tournament.status !== 'running') return { error: 'Entrants can only be disqualified while the tournament is running. Before the start, remove the entrant instead.' };
  const entrant = entrantRecord(tournament, entrantId);
  if (!entrant) return { error:'Tournament entrant was not found.' };
  if (['champion','disqualified','withdrawn','no_show'].includes(String(entrant.status))) return { error:'This entrant cannot be disqualified from its current state.' };
  const cleanReason = String(reason || '').trim().slice(0,300);
  if (cleanReason.length < 5) return { error:'Provide a disqualification reason of at least 5 characters.' };

  for (const stage of tournament.bracketStages || []) {
    for (const node of stage.matches || []) {
      if (node.winnerEntrantId || ![node.entrantAId,node.entrantBId].includes(entrantId)) continue;
      const opponentId = node.entrantAId === entrantId ? node.entrantBId : node.entrantAId;
      if (!opponentId) continue;
      settleLinkedMatchAsForfeit(db,tournament,node,opponentId,cleanReason,actorUserId);
      if ((stage.kind || 'elimination') === 'elimination') markBracketResult(db,tournament,stage,node,opponentId,'Disqualification: '+cleanReason);
      else recordStandingResult(db,tournament,stage,node,opponentId,'Disqualification: '+cleanReason);
    }
  }
  for (const node of tournament.ladderMatches || []) {
    if (node.winnerEntrantId || node.status === 'void' || ![node.entrantAId,node.entrantBId].includes(entrantId)) continue;
    const opponentId = node.entrantAId === entrantId ? node.entrantBId : node.entrantAId;
    if (!opponentId) continue;
    settleLinkedMatchAsForfeit(db,tournament,node,opponentId,cleanReason,actorUserId);
    recordStandingResult(db,tournament,{kind:'ladder',number:0},node,opponentId,'Disqualification: '+cleanReason);
  }

  entrant.status = 'disqualified';
  entrant.disqualifiedAt = now();
  entrant.disqualifiedByUserId = actorUserId;
  entrant.disqualificationReason = cleanReason;
  tournament.ladderQueue = (tournament.ladderQueue || []).filter((id) => id !== entrantId);
  for (const uid of entrantPlayerIds(db,tournament,entrantId)) {
    notify(db,uid,'tournament','Tournament disqualification','Your entry in '+tournament.title+' was disqualified. '+cleanReason,'/tournaments/'+tournament.id);
  }
  audit(db,{actorUserId,action:'tournament_entrant_disqualified',targetType:'tournament',targetId:tournament.id,after:{entrantId,reason:cleanReason}});
  syncTournament(db,tournament);
  return { tournament, entrant };
}

// Staff tools on a tournament follow the same rules as staff decisions on regular matches:
// staff who play in the tournament leave its decisions to another staff member (the owner may
// act), and nobody acts on a player ranked the same as them or higher (roles.canActOn).
// `entrantIds` are the entries the action touches ('all': every player in it, for cancelling it
// or changing its settings once started); `doing` finishes "another staff member has to ...".
function staffConflict(db, tournament, actor, entrantIds = [], doing = 'decide its matches') {
  const roles = require('./roles');
  if (!actor) return 'Staff only.';
  const plays = (tournament.playerIds || []).includes(actor.id) || registeredPlayerIds(db, tournament).includes(actor.id)
    || (tournament.reserves || []).some((r) => ['reserve', 'checked_in'].includes(String(r.status)) && reservePlayerIds(db, r).includes(actor.id));
  if (!roles.isOwner(actor) && plays) return 'You play in this tournament, so another staff member has to ' + doing + '.';
  const all = entrantIds === 'all';
  const ids = all ? [...new Set([...(tournament.playerIds || []), ...registeredPlayerIds(db, tournament)])]
    : [...new Set(entrantIds.filter(Boolean).flatMap((entrantId) => entrantPlayerIds(db, tournament, entrantId)))];
  const outranked = ids.some((uid) => { if (uid === actor.id) return false; const target = (db.users || []).find((u) => u.id === uid); return target && !roles.canActOn(actor, target); });
  if (outranked) return 'A player in ' + (all ? 'this tournament' : entrantIds.length > 1 ? 'this tournament match' : 'this entry') + ' is ranked the same as you or higher. Ask a higher-ranked staff member.';
  return '';
}

// Groups → Bracket that cannot reach its playoffs (fewer than two qualifiers after the whole
// group stage, see promoteGroupsToBracket): staff may finish it from the group tables.
function groupStageStuck(tournament) {
  return tournament?.format === 'groups_bracket' && tournament.phase === 'groups' && Boolean(tournament.phaseIssue)
    && Number(tournament.groupRoundCursor || 0) >= (tournament.groupRoundSchedule || []).length;
}
function finalizeByGroupStandings(db, tournament, reason, actorUserId = null) {
  const unresolved = (db.matches || []).some((match) => match.tournamentId === tournament.id && !['settled','cancelled','no_contest'].includes(String(match.status)));
  if (unresolved) return { error: 'Finish or resolve active tournament matches before finalizing.' };
  const rows = [];
  for (const group of tournament.groups || []) for (const row of standings(db, tournament, { groupId: group.id })) { row.entrant.groupRank = row.rank; rows.push(row); }
  if (!rows.length) return { error: 'No eligible entrants are available to rank.' };
  // Group winners first, then the runners-up, and so on; the better group record goes first.
  rows.sort((a, b) => a.rank - b.rank || b.points - a.points || b.wins - a.wins || a.losses - b.losses || Number(a.entrant.seed || 9999) - Number(b.entrant.seed || 9999) || a.entrant.registrationIndex - b.entrant.registrationIndex);
  rows.forEach((row, index) => { row.entrant.placement = index + 1; row.entrant.placementTo = index + 1; });
  tournament.runnerUpEntrantId = rows[1]?.entrant.id || null;
  tournament.phaseIssue = null;
  tournament.needsAdmin = false;
  completeTournament(db, tournament, rows[0].entrant.id, reason);
  tournament.completedByUserId = actorUserId;
  audit(db, { actorUserId, action: 'tournament_standings_finalized', targetType: 'tournament', targetId: tournament.id, after: { championEntrantId: rows[0].entrant.id, format: tournament.format, byGroupStandings: true, reason } });
  return { tournament, rows };
}

function finalizeTournament(db, tournament, reason, actorUserId = null) {
  ensureTournament(tournament);
  if (tournament.status !== 'running') return { error: 'Only a running tournament can be finalized.' };
  const cleanReason = String(reason || '').trim().slice(0,300);
  if (cleanReason.length < 5) return { error:'Provide a finalization reason of at least 5 characters.' };
  if (groupStageStuck(tournament)) return finalizeByGroupStandings(db, tournament, cleanReason, actorUserId);
  if (!['round_robin','swiss','most_wins','points_race'].includes(tournament.format)) {
    return { error:'This tournament format completes through its bracket flow.' };
  }
  return finalizeByStandings(db,tournament,cleanReason,actorUserId);
}

function cancelTournament(db, tournament, reason, actorUserId = null) {
  ensureTournament(tournament);
  if (tournament.status === 'completed' || tournament.status === 'cancelled') return { error: 'Tournament is already closed.' };
  const cleanReason = String(reason || '').trim().slice(0, 300);
  if (cleanReason.length < 5) return { error: 'Provide a cancellation reason of at least 5 characters.' };
  tournament.status = 'cancelled';
  tournament.cancelledAt = now();
  tournament.cancelReason = cleanReason;
  tournament.cancelledByUserId = actorUserId;
  // Nothing is left for staff to decide in a cancelled tournament.
  tournament.needsAdmin = false;
  tournament.phaseIssue = null;
  releasePrize(db, tournament, 'Tournament cancelled');
  for (const matchId of tournament.matchIds || []) {
    const match = db.matches.find((candidate) => candidate.id === matchId);
    if (match && !['settled','cancelled','no_contest'].includes(match.status)) {
      match.status = 'cancelled';
      match.cancelledAt = now();
      match.cancelReason = 'Tournament cancelled: ' + cleanReason;
      addMatchEvent(match, 'tournament_cancelled', 'Tournament cancelled by staff. ' + cleanReason, actorUserId, { tournamentId: tournament.id });
    }
  }
  for (const uid of registeredPlayerIds(db, tournament)) notify(db, uid, 'tournament', 'Tournament cancelled', tournament.title + ' was cancelled. ' + cleanReason, '/tournaments/' + tournament.id);
  audit(db, { actorUserId, action: 'tournament_cancelled', targetType: 'tournament', targetId: tournament.id, after: { reason: cleanReason } });
  return { tournament };
}

// Staff are alerted once when a randomly picked host has not posted the Roblox server link
// 7 minutes after the match was created, the same as regular matches (owner decision, October
// 2026; owner decision 4: the host never changes).
const HOST_LINK_ALERT_MS = 7 * 60000;
function hostLinkWatch(db, nowMs = Date.now()) {
  let changed = false;
  for (const t of db.tournaments || []) {
    if (!['running', 'paused'].includes(String(t.status))) continue;
    for (const matchId of t.matchIds || []) {
      const m = (db.matches || []).find((x) => x.id === matchId);
      if (!m || !m.hostUserId || m.hostServerUrl || m.hostLinkAlertAt || !['ready', 'active'].includes(String(m.status))) continue;
      if (nowMs - Date.parse(m.hostSelectedAt || m.createdAt) < HOST_LINK_ALERT_MS) continue;
      m.hostLinkAlertAt = new Date(nowMs).toISOString();
      const host = (db.users || []).find((u) => u.id === m.hostUserId);
      addMatchEvent(m, 'host_link_missing', 'The host has not posted the Roblox server link yet. Staff were alerted.', null, { tournamentId: t.id });
      for (const s of require('./roles').staffWith(db, 'tournaments')) notify(db, s.id, 'tournament_staff', 'Host link missing', t.title + ': @' + (host?.username || 'the host') + ' has not posted the Roblox server link for 7 minutes.', '/matches/' + m.id);
      changed = true;
    }
  }
  return changed;
}

module.exports = {
  MAX_RESERVES, eligibleTeamForRegistration, joinReserve, leaveReserve, reserveList, reservePlayerIds, reservesAllowed, replacementFor, hostLinkWatch, busyPlayerIds,
  fundPrize, prizeTotal, releasePrize, payUnpaidPrizes, correctResult, correctableResults, completeTournament, staffConflict, groupStageStuck, championPlayerIds, playedPlayerIds, playerEntry,
  FORMAT_LABELS,
  PRIZE_PRESETS,
  normalizePrizeSplit,
  prizeRows,
  prizeMoney,
  prizeSplitTotal,
  placePrizeAmounts,
  presetSplit,
  placeLabel,
  ordinal,
  parseFirstTo,
  firstToFor,
  lateJoinOpen,
  lateJoinEndsAt,
  lateJoinEntrant,
  closeLateJoins,
  waitingNodes,
  NO_SHOW_CLAIM_MINUTES,
  bracketOrder,
  roundLabel,
  eliminationStages,
  placeQualifiersApart,
  ensureTournament,
  formatLabel,
  lossLimit,
  isEliminationFormat,
  isLadderFormat,
  entrantRecord,
  entrantPlayerIds,
  entrantCaptainId,
  entrantName,
  activeEntrants,
  registeredPlayerIds,
  standings,
  registerEntrant,
  checkInEntrant,
  setManualSeed,
  removeEntrantBeforeStart,
  reopenRegistration,
  openCheckIn,
  startTournament,
  parseStartsAt,
  applySchedule,
  extendScheduleForOutage,
  rescheduleTournament,
  withdrawEntrant,
  syncTournament,
  syncAllTournaments,
  bracketMatchById,
  forceBracketWinner,
  queueLadderEntrant,
  leaveLadderQueue,
  pauseTournament,
  resumeTournament,
  disqualifyEntrant,
  finalizeTournament,
  cancelTournament
};
