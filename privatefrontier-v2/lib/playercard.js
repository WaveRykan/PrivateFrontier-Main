// Player card (the pop-up you get when clicking a username), Compare, and player search.
// Everything is computed from settled matches and the Token ledger, so it is always current.
// Profit counts what each player really put in and got back (entryOf / payoutOf).
const { matchPlayerIds, streakOf, memo } = require('./store');
const progression = require('./progression');
const shop = require('./shop');

const DAY_MS = 86400000;

function monthStartMs(nowMs = Date.now()) {
  const d = new Date(nowMs);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
}

function isVip(user, nowMs = Date.now()) {
  return Boolean(user && Date.parse(user.vipUntil || 0) > nowMs);
}

function sideOf(match, userId) {
  const creators = Array.isArray(match.creatorPlayerIds) && match.creatorPlayerIds.length ? match.creatorPlayerIds : [match.creatorId];
  if (creators.includes(userId)) return 'creator';
  const joiners = Array.isArray(match.joinerPlayerIds) && match.joinerPlayerIds.length ? match.joinerPlayerIds : (match.joinerId ? [match.joinerId] : []);
  return joiners.includes(userId) ? 'joiner' : null;
}

function winnersOf(match) {
  return Array.isArray(match.winnerPlayerIds) && match.winnerPlayerIds.length ? match.winnerPlayerIds : (match.winnerId ? [match.winnerId] : []);
}

// What the player really got: a cash-prize match pays Real Money (match.cashPayouts, 1 Token =
// $1), a Token match pays winnerPayouts.
function payoutOf(match, userId) {
  if (!winnersOf(match).includes(userId)) return 0;
  const cash = match.prizeCurrency === 'USD';
  const own = ((cash ? match.cashPayouts : match.winnerPayouts) || []).find((x) => x.userId === userId);
  if (own) return Number(own.amountCents || 0);
  if (cash) return 0;
  const winners = winnersOf(match).length || 1;
  return Math.floor(Number(match.prizeCents || 0) / winners);
}

// What the player really put in: their cash stake in a cash-prize match; in a Token match nothing
// for a covered teammate and both entries for the captain who covered them (2v2 Cover).
function entryOf(match, userId) {
  if (match.prizeCurrency === 'USD') return Number(match.cashStakes?.[userId]?.totalCents || 0);
  const cover = match.coveredBy || {};
  if (cover[userId]) return 0;
  return Number(match.entryCents || 0) * (1 + Object.values(cover).filter((x) => x === userId).length);
}

function settledMatchesFor(db, userId, sinceMs = 0, idx = null) {
  return (idx ? (idx.matchesByUser.get(userId) || []) : (db.matches || []))
    .filter((m) => m.status === 'settled' && matchPlayerIds(m).includes(userId) && Date.parse(m.settledAt || m.createdAt || 0) >= sinceMs)
    .sort((a, b) => Date.parse(a.settledAt || a.createdAt || 0) - Date.parse(b.settledAt || b.createdAt || 0));
}

// Win/loss, Token and streak numbers for one player over a period ("all" or "month").
function playerStats(db, userId, period = 'all', idx = null) {
  const user = (db.users || []).find((u) => u.id === userId);
  const statsSince = Date.parse(user?.statsResetAt || 0) || 0, earningsSince = Date.parse(user?.earningsResetAt || 0) || 0;
  const since = Math.max(period === 'month' ? monthStartMs() : 0, statsSince);
  const list = settledMatchesFor(db, userId, Math.min(since, Math.max(period === 'month' ? monthStartMs() : 0, earningsSince)), idx);
  const protectedIds = new Set(user?.streakProtectedMatchIds || []);
  let wins = 0, losses = 0, playedCents = 0, earnedCents = 0, tournamentRoundWins = 0, run = 0, best = 0;
  for (const m of list) {
    const at = Date.parse(m.settledAt || m.createdAt || 0);
    const won = winnersOf(m).includes(userId);
    const tournament = Boolean(m.tournamentId || m.source === 'tournament');
    if (at >= since) {
      if (won) { wins++; run++; best = Math.max(best, run); } else { losses++; if (!protectedIds.has(m.id)) run = 0; }
      if (tournament && won) tournamentRoundWins++;
    }
    if (tournament || at < Math.max(period === 'month' ? monthStartMs() : 0, earningsSince)) continue;
    playedCents += entryOf(m, userId);
    earnedCents += payoutOf(m, userId);
  }
  if (period !== 'month') { const s = streakOf(db, userId, idx); run = s.current; best = s.best; }
  const matches = wins + losses;
  const tournamentEarnedCents = (idx ? (idx.ledgerByUser.get(userId) || []) : (db.ledger || []))
    .filter((e) => e.userId === userId && e.type === 'tournament_prize' && Date.parse(e.createdAt || 0) >= Math.max(period === 'month' ? monthStartMs() : 0, earningsSince))
    .reduce((sum, e) => sum + Math.max(0, Number(e.amountCents || 0)), 0);
  const profitCents = earnedCents - playedCents;
  return {
    matches, wins, losses,
    winRate: matches ? Math.round((wins / matches) * 1000) / 10 : 0,
    playedCents, earnedCents, profitCents,
    avgEntryCents: matches ? Math.round(playedCents / matches) : 0,
    avgProfitCents: matches ? Math.round(profitCents / matches) : 0,
    currentStreak: run, bestStreak: best,
    tournamentEarnedCents, tournamentRoundWins
  };
}

// Position on the Rating leaderboard among ranked players (null while still in placement).
// A player's rank is their place on the rating leaderboard (#1 = highest rating). Players still
// in their placement matches, staff, banned and hidden players have no rank (null). Same players
// and order as the rating leaderboard (lib/html.js buildLeaderboardRows), so #N matches its row.
function rankPosition(db, user) {
  const order = memo(db, 'rankPositions', () => {
    const ranked = (db.users || []).filter((u) => !u.isAdmin && !u.bannedAt && !u.leaderboardHiddenAt && !u.profileHiddenAt && progression.tierFor(u).key !== 'unranked');
    ranked.sort((a, b) => progression.ratingOf(b) - progression.ratingOf(a) || String(a.username).localeCompare(String(b.username)));
    return new Map(ranked.map((u, i) => [u.id, i + 1]));
  });
  return order.get(user?.id) || null;
}

// Head-to-head between the viewer and another player (opposite sides only).
function headToHead(db, viewerId, targetId) {
  let wins = 0, losses = 0, profitCents = 0;
  for (const m of db.matches || []) {
    if (m.status !== 'settled') continue;
    const a = sideOf(m, viewerId), b = sideOf(m, targetId);
    if (!a || !b || a === b) continue;
    const won = winnersOf(m).includes(viewerId);
    if (won) wins++; else losses++;
    if (!(m.tournamentId || m.source === 'tournament')) profitCents += payoutOf(m, viewerId) - entryOf(m, viewerId);
  }
  return { wins, losses, matches: wins + losses, profitCents };
}

function robloxOf(user) {
  const c = user?.connections?.roblox;
  if (!c || !c.connected || !c.username) return null;
  const url = c.profileUrl && /^https:\/\/www\.roblox\.com\//.test(c.profileUrl) ? c.profileUrl : 'https://www.roblox.com/users/' + encodeURIComponent(String(c.userId || '')) + '/profile';
  return { username: c.username, profileUrl: url };
}

function cosmeticsOf(user) {
  const c = user?.profileCosmetics || {};
  return { avatar: c.avatar || 'default', border: c.border || 'none', title: c.title || 'newbie', background: c.background || 'none' };
}
const artOf = (user) => shop.avatarArt(cosmeticsOf(user).avatar);

function cardData(db, viewer, target, period = 'all') {
  const tier = progression.tierFor(target);
  const marked = (db.playerMarkers || []).some((x) => x.ownerUserId === viewer.id && x.targetUserId === target.id);
  return {
    username: target.username,
    displayName: target.displayName || target.username,
    self: viewer.id === target.id,
    vip: isVip(target),
    role: require('./roles').roleOf(target),
    vipStyle: shop.vipNameStyle(target),
    joinedAt: target.createdAt || null,
    cosmetics: cosmeticsOf(target),
    avatarArt: artOf(target),
    backgroundCss: shop.backgroundCss(cosmeticsOf(target).background || 'none'),
    backgroundFx: shop.backgroundFx(cosmeticsOf(target).background || 'none'),
    tier: { key: tier.key, name: tier.name, rating: tier.key === 'unranked' ? null : tier.rating, placement: tier.placement ?? null, needed: tier.needed ?? null },
    rank: rankPosition(db, target),
    discord: target.discordId ? { id: target.discordId } : null,
    roblox: robloxOf(target),
    period: period === 'month' ? 'month' : 'all',
    stats: playerStats(db, target.id, period),
    versus: viewer.id === target.id ? null : headToHead(db, viewer.id, target.id),
    marked,
    viewerVip: isVip(viewer)
  };
}

function compareData(db, viewer, target) {
  const pack = (u) => {
    const s = playerStats(db, u.id, 'all');
    return { username: u.username, displayName: u.displayName || u.username, cosmetics: cosmeticsOf(u), avatarArt: artOf(u), vip: isVip(u), rank: rankPosition(db, u), tier: progression.tierFor(u).name, winRate: s.winRate, profitCents: s.profitCents, wins: s.wins, bestStreak: s.bestStreak, currentStreak: s.currentStreak, matches: s.matches };
  };
  return { you: pack(viewer), them: pack(target) };
}

// Search everyone by site username, display name, Discord username or ID, or Roblox username.
// Exact matches come first, then names that start with the search, then the rest. Inside each
// group the strongest player is listed first (rating, then wins), so when several people share
// a display name the best one is on top.
function searchPlayers(db, rawQuery, { limit = 10, includeHidden = false } = {}) {
  const q = String(rawQuery || '').trim().replace(/^@/, '').toLowerCase().slice(0, 40);
  if (!q) return [];
  const results = [];
  for (const u of db.users || []) {
    if (u.bannedAt || (!includeHidden && u.profileHiddenAt)) continue;
    const fields = [
      ['username', u.username], ['display name', u.displayName], ['Discord', u.discordUsername], ['Discord', u.discordGlobalName],
      ['Roblox', robloxOf(u)?.username]
    ];
    let bestScore = 0, matchedOn = '';
    for (const [label, value] of fields) {
      const v = String(value || '').toLowerCase();
      if (!v) continue;
      const score = v === q ? 3 : v.startsWith(q) ? 2 : v.includes(q) ? 1 : 0;
      if (score > bestScore) { bestScore = score; matchedOn = label; }
    }
    // Discord IDs only match in full or by their start (6+ digits), never in the middle.
    if (/^\d{6,}$/.test(q) && u.discordId && String(u.discordId).startsWith(q)) {
      const score = String(u.discordId) === q ? 3 : 2;
      if (score > bestScore) { bestScore = score; matchedOn = 'Discord ID'; }
    }
    if (!bestScore) continue;
    results.push({ user: u, matchedOn, score: bestScore, rating: progression.tierFor(u).key === 'unranked' ? 0 : progression.ratingOf(u) });
  }
  // Stats (a scan of the player's matches) only for the few names that can reach the list,
  // from the shared index: typing in the search box stays cheap however big the site gets.
  results.sort((a, b) => b.score - a.score || b.rating - a.rating || String(a.user.username).localeCompare(String(b.user.username)));
  const idx = require('./store').statsIndex(db);
  const top = results.slice(0, Math.max(limit * 3, limit + 10));
  for (const r of top) { r.stats = playerStats(db, r.user.id, 'all', idx); r.strength = r.rating * 1000 + r.stats.wins; }
  top.sort((a, b) => b.score - a.score || b.strength - a.strength || String(a.user.username).localeCompare(String(b.user.username)));
  return top.slice(0, limit);
}

module.exports = { DAY_MS, monthStartMs, isVip, playerStats, rankPosition, headToHead, cardData, compareData, searchPlayers, robloxOf };
