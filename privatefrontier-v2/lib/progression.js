// Player progression: skill rating with rank tiers, reliability, and achievements that unlock
// profile items. Everything is derived from settled matches, so it can be rebuilt at any time.
const { notify, userStats, matchPlayerIds } = require('./store');

const START_RATING = 1000;
const PLACEMENT_MATCHES = 5;
const TIERS = [
  { key: 'bronze', name: 'Bronze', min: 0 },
  { key: 'silver', name: 'Silver', min: 900 },
  { key: 'gold', name: 'Gold', min: 1100 },
  { key: 'platinum', name: 'Platinum', min: 1300 },
  { key: 'diamond', name: 'Diamond', min: 1500 },
  { key: 'champion', name: 'Champion', min: 1700 }
];

function ratingOf(user) {
  return Number.isFinite(Number(user?.rating)) ? Number(user.rating) : START_RATING;
}

function tierFor(user) {
  const played = Number(user?.ratedMatches || 0);
  if (played < PLACEMENT_MATCHES) return { key: 'unranked', name: 'Unranked', placement: played, needed: PLACEMENT_MATCHES };
  const rating = ratingOf(user);
  let tier = TIERS[0];
  for (const t of TIERS) if (rating >= t.min) tier = t;
  const next = TIERS[TIERS.indexOf(tier) + 1] || null;
  return { key: tier.key, name: tier.name, rating, next: next ? { name: next.name, at: next.min } : null };
}

function winnersOf(match) {
  return Array.isArray(match.winnerPlayerIds) && match.winnerPlayerIds.length ? match.winnerPlayerIds : (match.winnerId ? [match.winnerId] : []);
}

// Elo on side averages. New players move faster (K 40 for their first 10 rated matches).
function applyRating(db, match) {
  if (match.ratingApplied || match.status !== 'settled') return false;
  const players = matchPlayerIds(match);
  const winners = winnersOf(match).filter((uid) => players.includes(uid));
  const losers = players.filter((uid) => !winners.includes(uid));
  if (!winners.length || !losers.length) return false;
  const userById = (uid) => (db.users || []).find((u) => u.id === uid);
  const avg = (ids) => ids.reduce((sum, uid) => sum + ratingOf(userById(uid)), 0) / ids.length;
  const expectedWin = 1 / (1 + Math.pow(10, (avg(losers) - avg(winners)) / 400));
  const deltas = {};
  const apply = (uid, won) => {
    const user = userById(uid);
    if (!user) return;
    const k = Number(user.ratedMatches || 0) < 10 ? 40 : 24;
    const delta = Math.round(k * (won ? 1 - expectedWin : -(1 - expectedWin)));
    user.rating = Math.max(100, ratingOf(user) + delta);
    user.ratedMatches = Number(user.ratedMatches || 0) + 1;
    user.ratingHistory = [...(Array.isArray(user.ratingHistory) ? user.ratingHistory : []), { matchId: match.id, delta, rating: user.rating, at: match.settledAt || new Date().toISOString() }].slice(-30);
    deltas[uid] = delta;
  };
  winners.forEach((uid) => apply(uid, true));
  losers.forEach((uid) => apply(uid, false));
  match.ratingApplied = true;
  match.ratingDeltas = deltas;
  return true;
}

// How dependable a player is: finished matches versus no-shows and lost staff decisions.
function reliability(db, userId) {
  let finished = 0, noShows = 0, staffLosses = 0;
  for (const m of db.matches || []) {
    // Removed for not pressing Ready in time (lib/v9.js removeUnreadyJoiners): a no-show.
    noShows += (m.readyKicks || []).filter((k) => (k.userIds || []).includes(userId)).length;
    if (!matchPlayerIds(m).includes(userId)) continue;
    if (m.status === 'settled') {
      finished++;
      if (['staff', 'evidence-timeout'].includes(String(m.settledBy || '')) && !winnersOf(m).includes(userId)) staffLosses++;
    } else if (m.status === 'cancelled' && /ready check expired/i.test(String(m.cancelReason || '')) && !(m.readyUserIds || []).includes(userId)) {
      noShows++;
    }
  }
  if (finished + noShows < 3) return { score: null, finished, noShows, staffLosses, label: 'New player' };
  const score = Math.max(0, Math.min(100, Math.round(100 * (finished - staffLosses * 0.5) / (finished + noShows * 2))));
  return { score, finished, noShows, staffLosses, label: score >= 90 ? 'Very reliable' : score >= 75 ? 'Reliable' : score >= 50 ? 'Sometimes misses matches' : 'Often misses matches' };
}

// Counts the roster that won (stored when the tournament completed), never the team's current
// members: a player who joins a champion team later did not win anything.
function championships(db, userId) {
  const { championPlayerIds } = require('./tournaments');
  let count = 0;
  for (const t of db.tournaments || []) {
    if (t.status !== 'completed' || !t.championEntrantId) continue;
    if (t.championEntrantId === userId) { count++; continue; }
    if (championPlayerIds(db, t).includes(userId)) count++;
  }
  return count;
}

const ACHIEVEMENTS = [
  { id: 'first_win', name: 'First win', hint: 'Win your first match', test: (s) => s.wins >= 1, unlocks: { title: ['challenger'] } },
  { id: 'ten_wins', name: '10 wins', hint: 'Win 10 matches', test: (s) => s.wins >= 10, unlocks: { title: ['veteran'], border: ['cyan'] } },
  { id: 'fifty_wins', name: '50 wins', hint: 'Win 50 matches', test: (s) => s.wins >= 50, unlocks: { title: ['elite'], border: ['gold'] } },
  { id: 'gold_rank', name: 'Gold rank', hint: 'Reach Gold rank', test: (s, u) => tierFor(u).key !== 'unranked' && ratingOf(u) >= 1100, unlocks: { avatar: ['gold'] } },
  { id: 'diamond_rank', name: 'Diamond rank', hint: 'Reach Diamond rank', test: (s, u) => tierFor(u).key !== 'unranked' && ratingOf(u) >= 1500, unlocks: { avatar: ['emerald'], border: ['diamond'] } },
  { id: 'champion', name: 'Tournament champion', hint: 'Win a tournament', test: (s, u, db) => championships(db, u.id) > 0, unlocks: { title: ['champion'], border: ['scarlet'] } }
];
const LOCKER_FIELD = { avatar: 'ownedAvatars', title: 'ownedTitles', border: 'ownedBorders' };

function checkAchievements(db, user, { silent = false } = {}) {
  if (!user || user.isAdmin) return [];
  user.achievements = Array.isArray(user.achievements) ? user.achievements : [];
  const stats = userStats(db, user.id);
  const unlocked = [];
  for (const a of ACHIEVEMENTS) {
    if (user.achievements.some((x) => x.id === a.id) || !a.test(stats, user, db)) continue;
    user.achievements.push({ id: a.id, at: new Date().toISOString() });
    const items = [];
    for (const [type, list] of Object.entries(a.unlocks || {})) {
      const field = LOCKER_FIELD[type];
      user[field] = Array.isArray(user[field]) ? user[field] : [];
      for (const item of list) if (!user[field].includes(item)) { user[field].push(item); items.push(item + ' ' + type); }
    }
    unlocked.push(a);
    if (!silent) notify(db, user.id, 'achievement', 'Achievement unlocked: ' + a.name, items.length ? 'New profile items: ' + items.join(', ') + '. Equip them from your profile.' : 'Nice work.', '/profile');
  }
  return unlocked;
}

// A Streak Shield is used up automatically when a player with a streak loses: the loss does
// not reset their streak. Shields are bought in the Shop (user.streakShields).
function useStreakShields(db, match) {
  const winners = new Set(Array.isArray(match.winnerPlayerIds) && match.winnerPlayerIds.length ? match.winnerPlayerIds : [match.winnerId]);
  for (const uid of matchPlayerIds(match)) {
    if (winners.has(uid)) continue;
    const user = (db.users || []).find((u) => u.id === uid);
    if (!user || Number(user.streakShields || 0) <= 0) continue;
    user.streakProtectedMatchIds = Array.isArray(user.streakProtectedMatchIds) ? user.streakProtectedMatchIds : [];
    if (user.streakProtectedMatchIds.includes(match.id)) continue;
    const before = streakOf(db, uid, match.id);
    if (before < 1) continue;
    user.streakShields = Number(user.streakShields) - 1;
    user.streakProtectedMatchIds.push(match.id);
    user.streakProtectedMatchIds = user.streakProtectedMatchIds.slice(-200);
    notify(db, uid, 'achievement', 'Streak Shield used', 'You lost, but your ' + before + '-win streak is safe. ' + (user.streakShields ? user.streakShields + ' shield' + (user.streakShields === 1 ? '' : 's') + ' left.' : 'That was your last shield.'), '/shop?tab=tools');
  }
}

// Streak right before the given match (that match left out).
function streakOf(db, uid, excludeMatchId) {
  const user = (db.users || []).find((u) => u.id === uid);
  const protectedIds = new Set(user?.streakProtectedMatchIds || []);
  const since = Date.parse(user?.statsResetAt || 0) || 0;
  const list = (db.matches || []).filter((m) => m.status === 'settled' && m.id !== excludeMatchId && matchPlayerIds(m).includes(uid) && Date.parse(m.settledAt || m.createdAt || 0) >= since)
    .sort((a, b) => Date.parse(a.settledAt || a.createdAt || 0) - Date.parse(b.settledAt || b.createdAt || 0));
  let run = 0;
  for (const m of list) {
    const won = (Array.isArray(m.winnerPlayerIds) && m.winnerPlayerIds.includes(uid)) || m.winnerId === uid;
    if (won) run++; else if (!protectedIds.has(m.id)) run = 0;
  }
  return run;
}

function onMatchSettled(db, match) {
  applyRating(db, match);
  useStreakShields(db, match);
  for (const uid of matchPlayerIds(match)) checkAchievements(db, (db.users || []).find((u) => u.id === uid));
}

// Recomputes every rating from scratch in settlement order, and quietly back-fills
// achievements. Used once when this feature first runs on existing data.
function rebuild(db) {
  for (const u of db.users || []) { u.rating = START_RATING; u.ratedMatches = 0; u.ratingHistory = []; }
  const settled = (db.matches || []).filter((m) => m.status === 'settled').sort((a, b) => Date.parse(a.settledAt || a.createdAt || 0) - Date.parse(b.settledAt || b.createdAt || 0));
  for (const m of settled) { m.ratingApplied = false; applyRating(db, m); }
  for (const u of db.users || []) checkAchievements(db, u, { silent: true });
  db.settings.progressionVersion = 1;
  return settled.length;
}

module.exports = { START_RATING, PLACEMENT_MATCHES, TIERS, ACHIEVEMENTS, ratingOf, tierFor, applyRating, reliability, championships, checkAchievements, onMatchSettled, rebuild };
