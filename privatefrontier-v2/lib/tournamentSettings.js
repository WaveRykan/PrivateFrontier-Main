// Reads the admin tournament form into clean settings. Used when staff create a tournament,
// when they edit one, and when a saved template is turned into a new tournament.
const tournamentEngine = require('./tournaments');
const { enabledGames } = require('./store');

const FORMATS = ['single_elimination', 'double_elimination', 'round_robin', 'swiss', 'most_wins', 'points_race', 'groups_bracket'];

const list = (value) => (value === undefined || value === null ? [] : [].concat(value));
const text = (value, max) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const int = (value, min, max, fallback) => {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.round(n))) : fallback;
};
const tokensToCents = (value) => Math.round(Number(String(value ?? '').replace(',', '.')) * 100);

// Prize rows arrive as parallel lists prizeFrom[] / prizeTo[] / prizeAmount[] (Tokens per place).
function parsePrizeRows(body) {
  const from = list(body.prizeFrom), to = list(body.prizeTo), amount = list(body.prizeAmount);
  const rows = [];
  for (let i = 0; i < Math.max(from.length, to.length, amount.length); i++) {
    if (String(from[i] ?? '').trim() === '' && String(amount[i] ?? '').trim() === '') continue;
    rows.push({ from: Number(from[i]), to: Number(String(to[i] ?? '').trim() === '' ? from[i] : to[i]), amountCents: tokensToCents(amount[i]) });
  }
  return rows;
}

function validatePrizeSplit(rows, poolCents, maxEntrants) {
  if (!rows.length) return { split: [] };
  for (const row of rows) {
    if (!Number.isInteger(row.from) || !Number.isInteger(row.to) || row.from < 1 || row.to < row.from) return { error: 'Every prize row needs a place range like 1 to 1 or 3 to 4.' };
    if (!Number.isFinite(row.amountCents) || row.amountCents < 0) return { error: 'Prize amounts must be 0 or more Tokens.' };
    if (row.to > maxEntrants) return { error: 'A prize row pays ' + tournamentEngine.placeLabel(row.from, row.to) + ' place, but only ' + maxEntrants + ' entrants can take part.' };
  }
  const sorted = rows.slice().sort((a, b) => a.from - b.from);
  if (sorted[0].from !== 1) return { error: 'The prize split must start at 1st place.' };
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i].from <= sorted[i - 1].to) return { error: 'Prize rows overlap at ' + tournamentEngine.ordinal(sorted[i].from) + ' place.' };
    if (sorted[i].from !== sorted[i - 1].to + 1) return { error: 'Prize rows skip ' + tournamentEngine.placeLabel(sorted[i - 1].to + 1, sorted[i].from - 1) + ' place. Add a row (it can be 0 Tokens).' };
  }
  const total = tournamentEngine.prizeSplitTotal(sorted);
  if (total !== poolCents) {
    const fmt = (c) => String(Math.round(c) / 100);
    return { error: 'The prize split adds up to ' + fmt(total) + ' Tokens but the prize pool is ' + fmt(poolCents) + ' Tokens. Make them match.' };
  }
  return { split: tournamentEngine.normalizePrizeSplit(sorted) };
}

// `existing` is the tournament being edited (null when creating). Once a tournament has
// started, its format, team size, size and match rules are locked; texts and prizes can
// still change until it ends.
function parseTournamentSettings(db, body = {}, existing = null) {
  const started = Boolean(existing && !['open', 'full', 'checkin'].includes(String(existing.status)));
  const finished = Boolean(existing && ['completed', 'cancelled'].includes(String(existing.status)));
  if (finished) return { error: 'A finished tournament cannot be changed.' };
  const values = {};

  values.title = text(body.title, 60);
  if (!values.title) return { error: 'Give the tournament a title.' };
  values.gameMode = text(body.gameMode, 40);
  values.specification = text(body.specification, 60);
  values.description = String(body.description ?? '').trim().slice(0, 500);
  values.extraRules = String(body.extraRules ?? '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean).slice(0, 20).map((line) => line.slice(0, 300));

  const pick = (key, fallback) => (started ? existing[key] : fallback);
  const games = enabledGames(db);
  values.gameId = pick('gameId', games.some((g) => g.id === String(body.gameId || '')) ? String(body.gameId) : (existing?.gameId || games[0].id));
  values.format = pick('format', FORMATS.includes(String(body.format)) ? String(body.format) : (existing?.format || 'single_elimination'));
  values.mode = pick('mode', String(body.mode || existing?.mode || ''));
  if (!db.settings.modes.includes(values.mode)) return { error: 'Choose 1v1 or 2v2.' };
  // Entries are players in 1v1 and teams in 2v2, so the team size cannot change under them.
  if (!started && existing && (values.mode === '2v2') !== (existing.mode === '2v2')
    && ((existing.entrants || []).length || (existing.reserves || []).some((r) => ['reserve', 'checked_in'].includes(r.status)))) {
    return { error: 'Players or teams are already registered, so the team size cannot change. Remove them first, or create a new tournament.' };
  }
  values.region = pick('region', String(body.region || existing?.region || ''));
  if (!db.settings.regions.includes(values.region)) return { error: 'Choose a region.' };
  values.maxEntrants = pick('maxEntrants', int(body.maxEntrants ?? body.maxPlayers, 2, 128, 16));
  if (!started && existing && values.maxEntrants < (existing.entrants || []).length) return { error: existing.entrants.length + ' entrants are already registered, so the size cannot be smaller than that.' };
  if (values.mode === '2v2' && values.maxEntrants > 64) return { error: '2v2 tournaments support up to 64 teams.' };
  if (values.format === 'round_robin' && values.maxEntrants > 32) return { error: 'Round Robin is capped at 32 entrants to keep the number of matches reasonable.' };
  values.seeding = pick('seeding', ['registration', 'random', 'ranked', 'manual'].includes(String(body.seeding)) ? String(body.seeding) : 'registration');
  values.checkInRequired = pick('checkInRequired', String(body.checkInRequired || '') === '1');
  values.checkInLeadMinutes = pick('checkInLeadMinutes', int(body.checkInLeadMinutes, 5, 240, 15));
  values.spectatorVisible = String(body.spectatorVisible || '') === '1';

  // First to: the bracket (or the whole event), the group stage and an optional final.
  const groupsFormat = values.format === 'groups_bracket';
  const main = tournamentEngine.parseFirstTo(body.firstTo, 5);
  if (main.error) return { error: main.error };
  const groupFt = groupsFormat && String(body.firstToGroups ?? '').trim() ? tournamentEngine.parseFirstTo(body.firstToGroups, main.value) : null;
  if (groupFt?.error) return { error: 'Group stage: ' + groupFt.error };
  const hasFinal = ['single_elimination', 'groups_bracket'].includes(values.format);
  const finalFt = hasFinal && String(body.firstToFinal ?? '').trim() ? tournamentEngine.parseFirstTo(body.firstToFinal, main.value) : null;
  if (finalFt?.error) return { error: 'Final: ' + finalFt.error };
  if (started) {
    for (const key of ['firstTo', 'firstToLabel', 'firstToGroups', 'firstToGroupsLabel', 'firstToFinal', 'firstToFinalLabel']) values[key] = existing[key] ?? null;
  } else {
    values.firstTo = main.value; values.firstToLabel = main.label;
    values.firstToGroups = groupFt ? groupFt.value : null; values.firstToGroupsLabel = groupFt ? groupFt.label : null;
    values.firstToFinal = finalFt ? finalFt.value : null; values.firstToFinalLabel = finalFt ? finalFt.label : null;
  }
  values.readyMinutes = int(body.readyMinutes, 2, 30, 10);
  values.noShowForfeit = String(body.noShowForfeit || '') === '1';
  values.autoStartMatches = String(body.autoStartMatches || '') === '1';
  values.lateJoinMinutes = [0, 5, 10, 15, 30, 60].includes(Number(body.lateJoinMinutes)) ? Number(body.lateJoinMinutes) : (existing?.lateJoinMinutes ?? 10);
  values.replaceRules = String(body.replaceRules || '') === '1' && values.extraRules.length > 0;

  // Format options
  values.swissRounds = pick('swissRounds', int(body.swissRounds, 2, 10, 4));
  values.openDurationMinutes = pick('openDurationMinutes', int(body.openDurationMinutes, 0, 1440, 60));
  values.maxOpponentRepeats = int(body.maxOpponentRepeats, 1, 20, 2);
  values.repeatCooldownMinutes = int(body.repeatCooldownMinutes, 0, 1440, 10);
  values.pointsPerWin = pick('pointsPerWin', int(body.pointsPerWin, 0, 100, 3));
  values.pointsPerLoss = pick('pointsPerLoss', int(body.pointsPerLoss, 0, 100, 0));
  values.groupSize = pick('groupSize', int(body.groupSize, 3, 8, 4));
  values.advancePerGroup = pick('advancePerGroup', int(body.advancePerGroup, 1, 7, 2));
  if (groupsFormat && values.advancePerGroup >= values.groupSize) return { error: 'Players who advance per group must be fewer than the group size.' };
  // At least two players must reach the playoffs: with one group (no more entrants than the
  // group size) that means 2 or more advance. startTournament checks the real entrant count.
  if (groupsFormat && !started && values.advancePerGroup < 2 && values.maxEntrants <= values.groupSize) return { error: 'With at most ' + values.maxEntrants + ' entrants there is only one group, so at least 2 players must advance from it. Set "Advance per group" to 2 or more, or lower the group size.' };

  // Prizes: a pool and how it is split by place. Real Tokens (backed, set aside first) or Bonus
  // Tokens (promotional, owner only: lib/promo.js; checked when the prize is funded).
  values.prizeType = String(body.prizeType || existing?.prizeType || 'tokens') === 'bonus' ? 'bonus' : 'tokens';
  if (existing?.prizeAwardedAt && values.prizeType !== (existing.prizeType || 'tokens')) return { error: 'Prizes were already paid, so the prize type cannot change.' };
  values.prizeCents = tokensToCents(body.prizeTokens ?? 0);
  if (!Number.isFinite(values.prizeCents) || values.prizeCents < 0 || values.prizeCents > 100000000) return { error: 'The prize pool must be between 0 and 1,000,000 Tokens.' };
  let rows = parsePrizeRows(body);
  const preset = String(body.prizePreset || '');
  if (!rows.length && tournamentEngine.PRIZE_PRESETS[preset]) rows = tournamentEngine.presetSplit(preset, values.prizeCents);
  if (!rows.length && values.prizeCents > 0) rows = tournamentEngine.presetSplit('winner', values.prizeCents);
  const prize = validatePrizeSplit(values.prizeCents > 0 ? rows : [], values.prizeCents, values.maxEntrants);
  if (prize.error) return { error: prize.error };
  values.prizeSplit = prize.split;
  if (existing?.prizeAwardedAt && (values.prizeCents !== existing.prizeCents || JSON.stringify(values.prizeSplit) !== JSON.stringify(tournamentEngine.normalizePrizeSplit(existing.prizeSplit)))) {
    return { error: 'Prizes were already paid, so the prize pool cannot change.' };
  }

  if (!existing) {
    const schedule = tournamentEngine.parseStartsAt(body);
    if (schedule.error) return { error: schedule.error };
    values.startsAt = schedule.startsAt;
  }
  return { values, started };
}

// The form fields a template keeps, so "Create copy" fills the same form again.
function templateForm(body = {}) {
  const keep = ['title', 'gameId', 'format', 'mode', 'region', 'maxEntrants', 'seeding', 'checkInRequired', 'checkInLeadMinutes', 'spectatorVisible',
    'firstTo', 'firstToGroups', 'firstToFinal', 'gameMode', 'specification', 'description', 'extraRules', 'readyMinutes', 'noShowForfeit', 'autoStartMatches', 'lateJoinMinutes', 'replaceRules',
    'swissRounds', 'openDurationMinutes', 'maxOpponentRepeats', 'repeatCooldownMinutes', 'pointsPerWin', 'pointsPerLoss', 'groupSize', 'advancePerGroup',
    'prizeTokens', 'prizeFrom', 'prizeTo', 'prizeAmount', 'prizeType'];
  const form = {};
  for (const key of keep) if (body[key] !== undefined) form[key] = Array.isArray(body[key]) ? body[key].map((v) => String(v).slice(0, 2000)) : String(body[key]).slice(0, 2000);
  return form;
}

// Older templates stored plain fields instead of the form.
function legacyTemplateForm(template = {}) {
  return {
    title: template.title || template.name || 'Tournament', format: template.format, mode: template.mode, region: template.region,
    firstTo: String(template.firstTo || 5), maxEntrants: String(template.maxEntrants || 16), prizeTokens: String(template.prizeTokens || 0),
    seeding: template.seeding || 'registration', checkInRequired: template.checkInRequired ? '1' : '', checkInLeadMinutes: String(template.checkInLeadMinutes || 15),
    spectatorVisible: template.spectatorVisible ? '1' : '', swissRounds: String(template.swissRounds || 4), openDurationMinutes: String(template.openDurationMinutes ?? 60),
    maxOpponentRepeats: String(template.maxOpponentRepeats || 2), repeatCooldownMinutes: String(template.repeatCooldownMinutes ?? 10),
    pointsPerWin: String(template.pointsPerWin ?? 3), pointsPerLoss: String(template.pointsPerLoss ?? 0), groupSize: String(template.groupSize || 4),
    advancePerGroup: String(template.advancePerGroup || 2), noShowForfeit: '1', readyMinutes: '10', lateJoinMinutes: '10'
  };
}

module.exports = { FORMATS, parseTournamentSettings, parsePrizeRows, validatePrizeSplit, templateForm, legacyTemplateForm };
