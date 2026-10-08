const assert = require('node:assert/strict');
const { defaultDb, normalizeDb, appendLedger, userBalance } = require('../lib/store');
const { _test } = require('../lib/v9');
const progression = require('../lib/progression');

function user(id, username) {
  return { id, username, displayName: username, discordId: '40000000000000' + id.replace(/\D/g, '').padStart(4, '0'), accountStanding: 'good', platformPreference: 'both', mainRegion: 'EU', acceptableRegions: [], connections: {}, streamerMode: {}, notificationPreferences: {} };
}
function seed() {
  const db = defaultDb();
  db.users = [user('usr_1', 'Alpha'), user('usr_2', 'Bravo'), user('usr_3', 'Charlie')];
  for (const u of db.users) appendLedger(db, { userId: u.id, amountCents: 10000, type: 'test_credit', note: 'Seed' });
  return normalizeDb(db);
}
function playOneVsOne(db, a, b, winner) {
  const created = _test.createMatch(db, a, { mode: '1v1', region: 'EU', ruleset: 'Standard', firstTo: 5, entryCents: 100, platformPreference: 'both', visibility: 'public', spectatorVisible: '1' });
  assert.ok(created.match, created.error);
  const m = created.match;
  m.joinerId = b.id; m.joinerPlayerIds = [b.id]; m.status = 'active';
  appendLedger(db, { userId: b.id, amountCents: -100, type: 'match_lock', matchId: m.id, note: 'Entry locked' });
  assert.equal(_test.settle(db, m, winner.id, 'players', 'test'), true);
  return m;
}

(function testRatingMovesAndPlacement() {
  const db = seed(), [a, b] = db.users;
  assert.equal(progression.tierFor(a).key, 'unranked', 'new players are unranked');
  const m = playOneVsOne(db, a, b, a);
  assert.ok(m.ratingApplied, 'settling applies the rating once');
  assert.ok(a.rating > 1000 && b.rating < 1000, 'winner gains, loser drops');
  assert.equal(a.rating - 1000, 1000 - b.rating, 'equal ratings move by the same amount');
  const before = a.rating;
  assert.equal(progression.applyRating(db, m), false, 'a match is never rated twice');
  assert.equal(a.rating, before);
  for (let i = 0; i < 4; i++) playOneVsOne(db, a, b, a);
  assert.notEqual(progression.tierFor(a).key, 'unranked', 'ranked after 5 placement matches');
  assert.ok(progression.tierFor(a).rating > progression.tierFor(b).rating);
})();

(function testTiers() {
  const u = { rating: 1520, ratedMatches: 9 };
  assert.equal(progression.tierFor(u).name, 'Diamond');
  assert.equal(progression.tierFor({ rating: 1100, ratedMatches: 5 }).name, 'Gold');
  assert.equal(progression.tierFor({ rating: 850, ratedMatches: 5 }).name, 'Bronze');
  assert.equal(progression.tierFor({ rating: 1800, ratedMatches: 30 }).next, null, 'Champion is the top tier');
})();

(function testAchievementsUnlockLockerItems() {
  const db = seed(), [a, b] = db.users;
  playOneVsOne(db, a, b, a);
  assert.ok((a.achievements || []).some((x) => x.id === 'first_win'), 'first win is recorded');
  assert.ok(a.ownedTitles.includes('challenger'), 'and unlocks the Challenger title');
  assert.ok(db.notifications.some((n) => n.userId === a.id && /Achievement unlocked/.test(n.title)));
  assert.ok(!(b.achievements || []).some((x) => x.id === 'first_win'), 'the loser does not get it');
})();

(function testReliability() {
  const db = seed(), [a, b] = db.users;
  assert.equal(progression.reliability(db, a.id).score, null, 'too few matches to judge');
  for (let i = 0; i < 3; i++) playOneVsOne(db, a, b, b);
  assert.equal(progression.reliability(db, a.id).score, 100);
  db.matches.push({ id: 'mat_noshow', status: 'cancelled', cancelReason: 'Ready check expired before both players confirmed', creatorId: a.id, creatorPlayerIds: [a.id], joinerId: b.id, joinerPlayerIds: [b.id], readyUserIds: [b.id] });
  assert.ok(progression.reliability(db, a.id).score < 100, 'a no-show lowers reliability');
  assert.equal(progression.reliability(db, b.id).score, 100, 'the player who was ready is not penalised');
})();

(function testRebuildIsRepeatable() {
  const db = seed(), [a, b] = db.users;
  playOneVsOne(db, a, b, a); playOneVsOne(db, b, a, b);
  const ratings = db.users.map(progression.ratingOf);
  progression.rebuild(db);
  assert.deepEqual(db.users.map(progression.ratingOf), ratings, 'rebuilding gives the same ratings');
  assert.equal(db.settings.progressionVersion, 1);
})();

(function testChallenges() {
  const db = seed(), [a, b, c] = db.users;
  const created = _test.createMatch(db, a, { mode: '1v1', region: 'EU', ruleset: 'Standard', firstTo: 5, entryCents: 200, platformPreference: 'both', visibility: 'public', challenge: '@Bravo' });
  assert.ok(created.match, created.error);
  assert.equal(created.match.visibility, 'private', 'a challenge is always private');
  assert.equal(created.match.invitedUserId, b.id, 'only the challenged player can join');
  assert.equal(created.match.challenge, true);
  assert.ok(db.notifications.some((n) => n.userId === b.id && n.title === 'You were challenged'));
  assert.match(_test.createMatch(db, a, { mode: '1v1', region: 'EU', ruleset: 'Standard', firstTo: 5, entryCents: 100, challenge: 'Alpha' }).error, /yourself/i);
  assert.match(_test.createMatch(db, a, { mode: '1v1', region: 'EU', ruleset: 'Standard', firstTo: 5, entryCents: 100, challenge: 'nobody_here' }).error, /cannot be challenged/i);
  assert.ok(c);
})();

(function testGamesAndRobloxRule() {
  const db = seed(), [a] = db.users;
  const m = _test.createMatch(db, a, { mode: '1v1', region: 'EU', ruleset: 'Standard', firstTo: 5, entryCents: 100, gameId: 'unknown-game' }).match;
  assert.equal(m.gameId, 'frontier', 'unknown games fall back to the default game');
  db.settings.games.push({ id: 'rivals', name: 'Rivals', platform: 'Roblox', enabled: true });
  assert.equal(_test.createMatch(db, a, { mode: '1v1', region: 'EU', ruleset: 'Standard', firstTo: 5, entryCents: 100, gameId: 'rivals' }).match.gameId, 'rivals');
  db.settings.requireRobloxForMatches = true;
  const before = userBalance(db, a.id);
  const ok = _test.createMatch(db, a, { mode: '1v1', region: 'EU', ruleset: 'Standard', firstTo: 5, entryCents: 100 });
  assert.ok(ok.match, 'the Roblox rule is not enforced while Roblox linking is switched off');
  process.env.ROBLOX_CLIENT_ID = 'test'; process.env.ROBLOX_CLIENT_SECRET = 'test';
  try {
    assert.match(_test.createMatch(db, a, { mode: '1v1', region: 'EU', ruleset: 'Standard', firstTo: 5, entryCents: 100 }).error, /Link your Roblox account/);
    a.connections.roblox = { connected: true, userId: '1', username: 'AlphaRBX' };
    assert.ok(_test.createMatch(db, a, { mode: '1v1', region: 'EU', ruleset: 'Standard', firstTo: 5, entryCents: 100 }).match, 'linked players can play');
  } finally { delete process.env.ROBLOX_CLIENT_ID; delete process.env.ROBLOX_CLIENT_SECRET; }
  assert.ok(userBalance(db, a.id) < before);
})();

(function testOneLinkPerExternalAccount() {
  const db = seed(), [a, b] = db.users;
  const linked = require('../lib/connections');
  const account = { userId: '777', username: 'Shared', displayName: 'Shared', profileUrl: 'https://www.roblox.com/users/777/profile' };
  assert.ok(linked.applyLink(db, a, 'roblox', account).connection);
  assert.match(linked.applyLink(db, b, 'roblox', account).error, /already linked to another/i, 'one Roblox account cannot back two players');
})();

console.log('PrivateFrontier progression + challenge smoke tests passed');
