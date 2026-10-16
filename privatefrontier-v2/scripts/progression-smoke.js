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
  for (const u of db.users) appendLedger(db, { legacySeed: true, userId: u.id, amountCents: 10000, type: 'test_credit', note: 'Seed' });
  // These tests play many matches back to back; the one-match limit has its own test in v9-smoke.
  db.settings.shop = { normalMatchLimit: 50 };
  normalizeDb(db); db.settings.finance={...(db.settings.finance||{}),legacyTokensUsable:true}; // these tests cover the legacy Token-match mechanics
  return db;
}
function playOneVsOne(db, a, b, winner) {
  const created = _test.createMatch(db, a, { mode: '1v1', region: 'EU', ruleset: 'Standard', firstTo: 5, entryCents: 100, platformPreference: 'both', visibility: 'public', spectatorVisible: '1' });
  assert.ok(created.match, created.error);
  const m = created.match;
  m.joinerId = b.id; m.joinerPlayerIds = [b.id]; m.status = 'active';
  appendLedger(db, { legacySeed: true, userId: b.id, amountCents: -100, type: 'match_lock', matchId: m.id, note: 'Entry locked' });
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
  process.env.BLOXLINK_API_KEY = 'test'; process.env.DISCORD_GUILD_ID = '900000000000000001';
  try {
    assert.match(_test.createMatch(db, a, { mode: '1v1', region: 'EU', ruleset: 'Standard', firstTo: 5, entryCents: 100 }).error, /Link your Roblox account/);
    a.connections.roblox = { connected: true, userId: '1', username: 'AlphaRBX' };
    assert.ok(_test.createMatch(db, a, { mode: '1v1', region: 'EU', ruleset: 'Standard', firstTo: 5, entryCents: 100 }).match, 'linked players can play');
  } finally { delete process.env.BLOXLINK_API_KEY; delete process.env.DISCORD_GUILD_ID; }
  assert.ok(userBalance(db, a.id) < before);
})();

(function testOneLinkPerExternalAccount() {
  const db = seed(), [a, b] = db.users;
  const linked = require('../lib/connections');
  const account = { userId: '777', username: 'Shared', displayName: 'Shared', profileUrl: 'https://www.roblox.com/users/777/profile' };
  assert.ok(linked.applyLink(db, a, 'roblox', account).connection);
  assert.match(linked.applyLink(db, b, 'roblox', account).error, /already linked to another/i, 'one Roblox account cannot back two players');
})();

(async function testXLinking() {
  const linked = require('../lib/connections');
  const env = { X_CLIENT_ID: 'x-client', X_CLIENT_SECRET: 'x-secret', PUBLIC_URL: 'https://tokenblox.example', TWITCH_CLIENT_ID: 't-client', TWITCH_CLIENT_SECRET: 't-secret' };
  const req = { headers: {}, socket: {} };
  assert.ok(linked.configured('x', env) && !linked.configured('x', {}), 'X is on only with both keys');
  const started = linked.startLink('x', req, env);
  const url = new URL(started.url);
  assert.equal(url.origin + url.pathname, 'https://x.com/i/oauth2/authorize');
  assert.equal(url.searchParams.get('scope'), 'users.read tweet.read');
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(url.searchParams.get('redirect_uri'), 'https://tokenblox.example/connections/x/callback');
  const verifier = started.cookieValue.split('.')[2];
  assert.ok(verifier.length >= 43, 'PKCE verifier kept for the callback');
  const calls = [];
  const fakeX = async (u, opts) => {
    calls.push({ u, opts });
    if (u.includes('/oauth2/token')) return { ok: true, json: async () => ({ access_token: 'xtoken' }) };
    return { ok: true, json: async () => ({ data: { id: '1234567890', username: 'TokenFan_1', name: 'Token Fan', profile_image_url: 'https://pbs.twimg.com/profile_images/1/a.jpg', created_at: '2015-03-01T10:00:00.000Z' } }) };
  };
  const acct = await linked.finishLink('x', req, 'the-code', verifier, env, fakeX);
  assert.deepEqual([acct.userId, acct.username, acct.profileUrl], ['1234567890', 'TokenFan_1', 'https://x.com/TokenFan_1']);
  assert.equal(calls[0].opts.headers.authorization, 'Basic ' + Buffer.from('x-client:x-secret').toString('base64'), 'X keys go in the Basic auth header');
  assert.equal(calls[0].opts.body.get('code_verifier'), verifier);
  assert.equal(calls[0].opts.body.get('client_secret'), null, 'the secret is never put in the form body for X');
  assert.equal(calls[1].opts.headers.authorization, 'Bearer xtoken');
  const odd = async (u) => (u.includes('/oauth2/token') ? { ok: true, json: async () => ({ access_token: 't' }) } : { ok: true, json: async () => ({ data: { id: '1', username: '<script>' } }) });
  await assert.rejects(linked.finishLink('x', req, 'c', verifier, env, odd), /unexpected account/, 'odd X answers are refused');
  // Twitch keeps sending its secret in the form body, without Basic auth.
  const twitchCalls = [];
  await linked.finishLink('twitch', req, 'c', '', env, async (u, opts) => { twitchCalls.push(opts); return u.includes('token') ? { ok: true, json: async () => ({ access_token: 't' }) } : { ok: true, json: async () => ({ data: [{ id: '9', login: 'streamer' }] }) }; });
  assert.equal(twitchCalls[0].body.get('client_secret'), 't-secret');
  assert.equal(twitchCalls[0].headers.authorization, undefined);
  const db = seed(), [a, b] = db.users;
  assert.ok(linked.applyLink(db, a, 'x', acct).connection);
  assert.match(linked.applyLink(db, b, 'x', acct).error, /already linked to another/i, 'one X account cannot back two players');
})().catch((err) => { console.error(err); process.exitCode = 1; });

(async function testBloxlinkRoblox() {
  const linked = require('../lib/connections');
  const KEY = 'test-bloxlink-key-123';
  const env = { BLOXLINK_API_KEY: KEY, DISCORD_GUILD_ID: '900000000000000001' };
  assert.ok(linked.configured('roblox', env), 'Roblox is on with a Bloxlink key and the server ID');
  assert.ok(!linked.configured('roblox', { BLOXLINK_API_KEY: KEY }), 'the server ID is needed too');
  assert.ok(!linked.configured('roblox', { ROBLOX_CLIENT_ID: 'a', ROBLOX_CLIENT_SECRET: 'b' }), 'old Roblox OAuth keys no longer switch it on');
  const calls = [];
  const answer = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
  const fake = (bloxlink) => async (url, opts) => {
    calls.push({ url, opts });
    if (url.includes('api.blox.link')) return bloxlink(url, opts);
    if (url.includes('users.roblox.com')) return answer(200, { id: 55501, name: 'JinxBlox', displayName: 'Jinx', created: '2019-05-01T00:00:00Z' });
    return answer(200, { data: [{ imageUrl: 'https://tr.rbxcdn.com/abc/150/150/AvatarHeadshot/Png' }] });
  };
  const found = await linked.lookupBloxlink('100000000000000042', env, fake(() => answer(200, { robloxID: '55501', resolved: {} })));
  assert.equal(calls[0].url, 'https://api.blox.link/v4/public/guilds/900000000000000001/discord-to-roblox/100000000000000042');
  assert.equal(calls[0].opts.headers.Authorization, KEY, 'the key is sent as-is in the Authorization header');
  assert.deepEqual([found.account.userId, found.account.username, found.account.profileUrl, found.account.verifiedVia], ['55501', 'JinxBlox', 'https://www.roblox.com/users/55501/profile', 'bloxlink']);
  assert.equal(found.account.avatarUrl, 'https://tr.rbxcdn.com/abc/150/150/AvatarHeadshot/Png');
  assert.equal((await linked.lookupBloxlink('100000000000000042', env, fake(() => answer(404, { error: 'User not found' })))).notVerified, true, 'not verified with Bloxlink');
  for (const [status, kind] of [[401, 'auth'], [429, 'rate'], [500, 'upstream']]) {
    const err = await linked.lookupBloxlink('100000000000000042', env, fake(() => answer(status, { error: 'x' }))).catch((e) => e);
    assert.ok(err instanceof linked.LinkError && err.kind === kind, status + ' → ' + kind);
    assert.ok(!String(err.message).includes(KEY), 'the key never appears in a message');
  }
  const down = await linked.lookupBloxlink('100000000000000042', env, async () => { throw new Error('ECONNRESET ' + KEY); }).catch((e) => e);
  assert.equal(down.kind, 'network'); assert.ok(!down.message.includes(KEY));
  await assert.rejects(linked.lookupBloxlink('not-a-discord-id', env, fake(() => answer(200, {}))), /Sign in with Discord again/);
  await assert.rejects(linked.lookupBloxlink('100000000000000042', env, fake(() => answer(200, { robloxID: '12; DROP' }))), /unexpected Roblox account/);
  // Roblox answering for a different account, or a picture from another host, is not trusted.
  const wrongUser = async (url) => (url.includes('blox.link') ? answer(200, { robloxID: '55501' }) : url.includes('users.roblox') ? answer(200, { id: 1, name: 'Someone' }) : answer(200, {}));
  await assert.rejects(linked.lookupBloxlink('100000000000000042', env, wrongUser), /different account/);
  const oddPicture = async (url) => (url.includes('blox.link') ? answer(200, { robloxID: '55501' }) : url.includes('users.roblox') ? answer(200, { id: 55501, name: 'JinxBlox' }) : answer(200, { data: [{ imageUrl: 'https://evil.example/x.png' }] }));
  assert.equal((await linked.lookupBloxlink('100000000000000042', env, oddPicture)).account.avatarUrl, null);
  // Duplicates and the 24-hour wait after unlinking still apply to Bloxlink links.
  const db = seed(), [a, b] = db.users;
  assert.ok(linked.applyLink(db, a, 'roblox', found.account).connection);
  assert.equal(a.connections.roblox.verifiedVia, 'bloxlink');
  assert.match(linked.applyLink(db, b, 'roblox', found.account).error, /already linked to another/i);
  b.connections.roblox = { connected: false, previousUserId: '777', relinkAvailableAt: new Date(Date.now() + 3600000).toISOString() };
  assert.match(linked.applyLink(db, b, 'roblox', { ...found.account, userId: '888' }).error, /24-hour wait/);
})().catch((err) => { console.error(err); process.exitCode = 1; });

(async function testMandatorySetup() {
  const ob = require('../lib/onboarding');
  const shop = require('../lib/shop');
  // Players from before mandatory setup are never held back; new ones are; staff never.
  const old = defaultDb();
  old.users.push({ id: 'usr_old1', username: 'OldTimer', discordId: '100000000000000071', createdAt: new Date(0).toISOString(), onboarding: { completedAt: null } });
  old.settings.shop = { unlinkCents: 200 };
  normalizeDb(old);
  const oldTimer = old.users[0];
  assert.ok(oldTimer.onboarding.grandfatheredAt && !ob.needsSetup(oldTimer), 'existing players keep using TokenBlox');
  old.users.push({ id: 'usr_new1', username: 'Newcomer', discordId: '100000000000000072', createdAt: new Date().toISOString() });
  normalizeDb(old);
  const newcomer = old.users[1];
  assert.ok(ob.needsSetup(newcomer), 'a player who signs up afterwards must finish setup');
  assert.ok(!ob.needsSetup({ ...newcomer, isAdmin: true }), 'staff are never locked out');
  assert.equal(shop.shopSettings(old).unlinkCents, 300, 'the old 2 Token unlink price becomes 3 Tokens');
  const custom = defaultDb(); custom.settings.shop = { unlinkCents: 500 }; normalizeDb(custom);
  assert.equal(shop.shopSettings(custom).unlinkCents, 500, 'a price staff chose is kept');
  assert.equal(shop.shopSettings(normalizeDb(defaultDb())).unlinkCents, 300, 'new sites start at 3 Tokens');
  // What stays open during setup.
  for (const p of ['/onboarding', '/onboarding/roblox/confirm', '/support', '/support/sup_1', '/rules', '/terms', '/privacy', '/logout']) assert.ok(ob.setupAllowed(p), p + ' stays open');
  for (const p of ['/dashboard', '/matches', '/wallet', '/shop', '/settings', '/admin', '/onboardingX', '/supportive']) assert.ok(!ob.setupAllowed(p), p + ' waits for setup');
  // Steps and completion: no platform & region step any more, only Roblox (now or Later).
  assert.equal(ob.step(newcomer), 3);
  assert.equal(ob.maybeComplete(old, newcomer, new Date().toISOString()), false, 'Roblox is still missing');
  const later = { ...newcomer, onboarding: { robloxDeferredAt: new Date().toISOString() } };
  assert.equal(ob.maybeComplete(old, later, new Date().toISOString()), true, 'Later finishes setup');
  assert.ok(!later.connections?.roblox?.connected && ob.ROBLOX_FREE_ACTIONS.test('/settings/identity') && !ob.ROBLOX_FREE_ACTIONS.test('/matches/create') && !ob.ROBLOX_FREE_ACTIONS.test('/tournaments/trn_1/join') && !ob.ROBLOX_FREE_ACTIONS.test('/wallet/buy'), 'Later players can change settings but not play, join tournaments or buy');
  assert.equal(ob.safeReturn('/matches/create'), '/matches/create');
  for (const bad of ['//evil.example', 'https://evil.example', '/auth/discord', '/onboarding', '/logout']) assert.equal(ob.safeReturn(bad), '', bad + ' is never a return path');
  newcomer.connections.roblox = { connected: true, userId: '1', username: 'NewRBX' };
  assert.equal(ob.maybeComplete(old, newcomer, new Date().toISOString()), true);
  assert.ok(!ob.needsSetup(newcomer));
  // Bloxlink results: taken accounts are spotted; errors (not "not verified") allow skipping.
  const env = { BLOXLINK_API_KEY: 'k', DISCORD_GUILD_ID: '900000000000000001' };
  const answer = (status, body) => ({ ok: status < 300, status, json: async () => body });
  const fakeFor = (id) => async (url) => (url.includes('blox.link') ? (id ? answer(200, { robloxID: id }) : answer(404, { error: 'User not found' })) : url.includes('/v1/users/') && !url.includes('avatar') ? answer(200, { id: Number(id), name: 'Some_' + id }) : answer(200, { data: [] }));
  const other = { id: 'usr_x', discordId: '100000000000000073', onboarding: {}, connections: {} };
  old.users.push(other);
  const savedEnv = { ...process.env }; Object.assign(process.env, env);
  try {
    assert.equal((await ob.lookup(old, other, env, fakeFor('1'))).state, 'taken', 'a Roblox account already connected elsewhere is shown as taken');
    assert.equal((await ob.lookup(old, other, env, fakeFor('2'))).state, 'found');
    const nv = await ob.lookup(old, other, env, fakeFor(null));
    assert.equal(nv.state, 'not_verified');
    other.onboarding.roblox = nv;
    assert.equal(ob.canDefer(other), true, 'Later is always offered (owner decision)');
    const failed = await ob.lookup(old, other, env, async () => answer(503, {}));
    assert.equal(failed.state, 'error');
    other.onboarding.roblox = failed;
    assert.equal(ob.canDefer(other), true, 'when Bloxlink fails the player is never stuck');
    other.onboarding.roblox = { ...failed, discordId: '999' };
    assert.equal(ob.storedResult(other), null, 'a result for another Discord account is ignored');
  } finally { for (const k of Object.keys(env)) if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
  assert.equal((await ob.lookup(old, other, {}, fakeFor('2'))).state, 'unavailable', 'without the Bloxlink key Roblox is reported unavailable');
})().catch((err) => { console.error(err); process.exitCode = 1; });

(function testStaffConnectionControls() {
  const linked = require('../lib/connections');
  const ob = require('../lib/onboarding');
  const soon = new Date(Date.now() + 3600000).toISOString(), past = new Date(Date.now() - 1000).toISOString();
  const u = { id: 'usr_c1', username: 'Blocked', discordId: '100000000000000081', connections: { roblox: { connected: true, userId: '42', username: 'R42' } }, connectionBlocks: {} };
  assert.equal(linked.activeBlock(u, 'roblox'), null);
  u.connectionBlocks.roblox = { until: past, reason: 'old' };
  assert.equal(linked.activeBlock(u, 'roblox'), null, 'an expired timeout no longer blocks');
  u.connectionBlocks.roblox = { until: soon, reason: 'Wrong account' };
  assert.equal(linked.activeBlock(u, 'roblox').scope, 'roblox');
  assert.equal(linked.activeBlock(u, 'twitch'), null, 'other services stay open');
  u.connectionBlocks.all = { until: null, reason: 'Abuse' };
  assert.equal(linked.activeBlock(u, 'twitch').scope, 'all', 'an all-accounts block covers every service');
  assert.match(linked.blockMessage(linked.activeBlock(u, 'x'), 'X'), /connecting accounts\. Reason: Abuse/);
  assert.match(linked.blockMessage({ scope: 'roblox', until: soon, reason: 'Wrong account' }, 'Roblox'), /connecting Roblox until .* UTC\. Reason: Wrong account/);
  // Staff disconnect: no relink wait for the player, the old ID is kept for staff.
  const before = linked.staffDisconnect(u, 'roblox', { id: 'usr_staff' }, 'Wrong account');
  assert.equal(before.username, 'R42');
  assert.deepEqual([u.connections.roblox.connected, u.connections.roblox.previousUserId, u.connections.roblox.relinkAvailableAt, u.connections.roblox.disconnectedByUserId], [false, '42', null, 'usr_staff']);
  assert.equal(linked.staffDisconnect(u, 'roblox', { id: 'usr_staff' }, 'again'), null, 'nothing to disconnect twice');
  // A new player blocked from Roblox can still finish setup.
  const newbie = { id: 'usr_c2', discordId: '100000000000000082', onboarding: {}, connections: {}, connectionBlocks: { roblox: { until: null, reason: 'x' } } };
  const saved = { k: process.env.BLOXLINK_API_KEY, g: process.env.DISCORD_GUILD_ID };
  process.env.BLOXLINK_API_KEY = 'k'; process.env.DISCORD_GUILD_ID = '900000000000000001';
  try { assert.equal(ob.canDefer(newbie), true, 'staff blocks never trap a player in setup'); }
  finally { if (saved.k === undefined) delete process.env.BLOXLINK_API_KEY; else process.env.BLOXLINK_API_KEY = saved.k; if (saved.g === undefined) delete process.env.DISCORD_GUILD_ID; else process.env.DISCORD_GUILD_ID = saved.g; }
})();

(function testPlayerCardAndSearch() {
  const card = require('../lib/playercard');
  const db = seed(), [a, b, c] = db.users;
  playOneVsOne(db, a, b, a); playOneVsOne(db, a, b, a); playOneVsOne(db, b, a, b);
  const s = card.playerStats(db, a.id);
  assert.equal(s.matches, 3); assert.equal(s.wins, 2); assert.equal(s.losses, 1);
  assert.equal(s.playedCents, 300, 'played counts every entry');
  assert.equal(s.earnedCents, 360, 'earned counts the two 1.8-Token payouts');
  assert.equal(s.profitCents, 60);
  assert.equal(s.bestStreak, 2); assert.equal(s.currentStreak, 0);
  const h = card.headToHead(db, a.id, b.id);
  assert.deepEqual([h.wins, h.losses, h.profitCents], [2, 1, 60], 'you-vs-them record and profit');
  const data = card.cardData(db, b, a, 'all');
  assert.equal(data.versus.wins, 1, 'card head-to-head is from the viewer side');
  assert.equal(data.discord.id, a.discordId);
  // Same display name: the stronger player is listed first. Discord ID and Roblox name match too.
  a.displayName = 'Shadow'; c.displayName = 'Shadow';
  assert.deepEqual(card.searchPlayers(db, 'shadow').map((r) => r.user.id), [a.id, c.id], 'best player first for a shared display name');
  assert.equal(card.searchPlayers(db, b.discordId)[0].user.id, b.id, 'search by Discord ID');
  assert.equal(card.searchPlayers(db, b.discordId.slice(3, 9)).length, 0, 'Discord IDs never match in the middle');
  b.connections.roblox = { connected: true, userId: '42', username: 'BravoBlocks' };
  assert.equal(card.searchPlayers(db, 'bravoblocks')[0].matchedOn, 'Roblox', 'search by Roblox username');
  b.discordUsername = 'bravo.discord';
  assert.equal(card.searchPlayers(db, 'bravo.disc')[0].matchedOn, 'Discord', 'search by Discord username');
})();

(function testShopVipAndTips() {
  const shop = require('../lib/shop');
  const db = seed(), [a, b] = db.users;
  const old = new Date(Date.now() - 30 * 86400000).toISOString();
  a.createdAt = old; b.createdAt = old;
  // 10 of each type from Common to Legendary, plus 5 animated Mythical ones.
  for (const type of ['avatar', 'title', 'border', 'background']) {
    assert.equal(shop.ITEMS.filter((x) => x.type === type && x.rarity !== 'mythical').length, 10, '10 ' + type + 's up to Legendary');
    assert.equal(shop.ITEMS.filter((x) => x.type === type && x.rarity === 'mythical').length, 5, '5 Mythical ' + type + 's');
  }
  assert.ok(shop.ITEMS.filter((x) => x.type !== 'background' && x.rarity !== 'mythical').every((x) => x.priceCents >= 50 && x.priceCents <= 500), 'prices stay between 0.5 and 5 Tokens');
  assert.ok(shop.ITEMS.filter((x) => x.type !== 'background' && x.rarity === 'mythical').every((x) => x.priceCents >= 600 && x.priceCents <= 1000), 'Mythical items cost 6 to 10 Tokens');
  // Backgrounds were asked for at 1 to 10 Tokens (Mythical 12 to 15).
  assert.ok(shop.ITEMS.filter((x) => x.type === 'background' && x.rarity !== 'mythical').every((x) => x.priceCents >= 100 && x.priceCents <= 1000), 'backgrounds cost 1 to 10 Tokens');
  assert.ok(shop.ITEMS.filter((x) => x.type === 'background' && x.rarity === 'mythical').every((x) => x.priceCents >= 1200 && x.priceCents <= 1500 && shop.backgroundFx(x.id).includes('fx-mythical')), 'Mythical backgrounds move');
  assert.ok(shop.ITEMS.filter((x) => x.type === 'avatar' && x.rarity === 'mythical').every((x) => /class="blox-art fx-mythical"/.test(shop.avatarArt(x.id)) && /class="fx-/.test(shop.avatarArt(x.id))), 'Mythical avatars have moving parts');
  assert.ok(/fx-mythical/.test(shop.titleHtml('storm_bringer')) && /fx-legendary/.test(shop.titleHtml('legend')) && /rarity-starter/.test(shop.titleHtml('newbie')), 'titles carry their rarity and effect');
  assert.equal(shop.rarityLabel('title', 'challenger').name, 'Achievement');
  assert.equal(shop.rarityLabel('title', 'hellfire').name, 'Mythical');
  assert.ok(shop.ITEMS.filter((x) => x.type === 'avatar').every((x) => shop.avatarArt(x.id).startsWith('<svg')), 'every avatar has artwork');
  // Featured items are cheaper today; everything else is full price.
  const featured = shop.featuredItems();
  assert.equal(featured.length, 3);
  assert.ok(shop.priceFor(featured[0]).priceCents < featured[0].priceCents);
  // The shop rotates daily: pick an item that is on sale today but not featured.
  const plain = shop.ITEMS.find((x) => shop.onSale(x, Date.now(), db) && !featured.some((f) => f.type === x.type && f.id === x.id));
  assert.equal(shop.priceFor(plain).priceCents, plain.priceCents);
  // Buying puts the item in the locker once and records the spend.
  const before = userBalance(db, a.id);
  const bought = shop.buyItem(db, a, plain.type, plain.id);
  assert.ok(bought.ok, bought.error);
  assert.ok(a[shop.LOCKER_FIELD[plain.type]].includes(plain.id));
  assert.equal(userBalance(db, a.id), before - plain.priceCents);
  assert.match(shop.buyItem(db, a, plain.type, plain.id).error, /already own/);
  assert.match(shop.buyItem(db, a, 'title', 'not_real').error, /not in the shop/);
  // Shop rotation: one reset for everyone at 00:00 Israel time (21:00 UTC in summer, 22:00 in winter).
  const iso = (ms) => new Date(ms).toISOString();
  assert.equal(shop.nextResetIso(Date.parse('2026-10-09T20:59:00Z'), db), '2026-10-09T21:00:00.000Z');
  assert.equal(shop.nextResetIso(Date.parse('2026-10-09T21:00:01Z'), db), '2026-10-10T21:00:00.000Z');
  assert.equal(shop.nextResetIso(Date.parse('2026-12-01T05:00:00Z'), db), '2026-12-01T22:00:00.000Z');
  db.settings.shop = { ...(db.settings.shop || {}), rotation: { timezone: 'America/New_York', resetTime: '18:30', everyDays: 3 } };
  const w = shop.rotationWindow(Date.parse('2026-10-09T12:00:00Z'), db);
  assert.equal(w.endMs - w.startMs, 3 * 86400000, 'every 3 days');
  assert.equal(iso(w.endMs).slice(11, 16), '22:30', '18:30 New York time is 22:30 UTC in October');
  // Every tab shows exactly 10 items (5 × 2): "always" items first, then a random pick, the same
  // for everyone in one window. Stickers rotate too.
  const rot = { items: { 'title:rookie': { status: 'always' }, 'title:grinder': { status: 'off' }, 'title:tactician': { status: 'rotation', priceCents: 990 }, 'sticker:gg': { status: 'off' } }, featured: ['title:rookie'] };
  db.settings.shop.rotation = rot;
  const t0 = Date.parse('2026-10-09T12:00:00Z'), l1 = shop.lineup(t0, db), l2 = shop.lineup(t0 + 3600000, db);
  assert.deepEqual([...l1.onSale].sort(), [...l2.onSale].sort(), 'same shop all day');
  for (const t of shop.ROTATION_TYPES) assert.equal(l1.byType[t].length, Math.min(shop.SHOP_SLOTS, shop.catalog(t).filter((x) => !(rot.items[t + ':' + x.id]?.status === 'off')).length), '10 ' + t + 's a day');
  assert.equal(l1.byType.avatar.length, 10, 'avatars: 10 of 15');
  assert.ok(l1.onSale.has('title:rookie') && !l1.onSale.has('title:grinder'), 'always on sale / off sale');
  assert.deepEqual(l1.featured.map((x) => x.id), ['rookie'], 'staff pinned the featured item');
  const notToday = shop.ITEMS.find((x) => x.type === 'avatar' && !l1.onSale.has('avatar:' + x.id) && !shop.owns(b, x));
  assert.match(shop.buyItem(db, b, 'avatar', notToday.id, t0).error, /not in the shop right now/, 'items outside the rotation cannot be bought');
  assert.match(shop.buyItem(db, b, 'title', 'grinder', t0).error, /not in the shop right now/, 'off-sale items cannot be bought');
  assert.match(shop.buySticker(db, b, 'gg').error, /not in the shop right now/, 'off-sale stickers cannot be bought');
  assert.equal(shop.priceFor(shop.findItem('title', 'tactician'), t0, db).priceCents, 990, 'staff price override');
  db.settings.shop.rotation = { ...rot, shuffle: 1 };
  assert.notDeepEqual([...shop.lineup(t0, db).onSale].sort().join(), [...l1.onSale].sort().join(), 'Shuffle now picks a new shop');
  delete db.settings.shop.rotation;
  // Tips need VIP.
  assert.equal(shop.sendTip(db, a, b, 100).code, 'vip');
  assert.ok(shop.buyVip(db, a).ok);
  const firstUntil = Date.parse(a.vipUntil);
  assert.ok(shop.isVip(a));
  shop.buyVip(db, a);
  assert.ok(Date.parse(a.vipUntil) - firstUntil >= 29 * 86400000, 'buying VIP again adds another 30 days');
  assert.match(shop.sendTip(db, a, a, 100).error, /yourself/);
  assert.match(shop.sendTip(db, a, b, 10).error, /smallest tip/);
  assert.match(shop.sendTip(db, a, b, 100, { sharedNetwork: true }).error, /Tips between these accounts are not allowed/);
  a.createdAt = new Date().toISOString();
  assert.match(shop.sendTip(db, a, b, 100).error, /New accounts/);
  a.createdAt = old;
  const bBefore = userBalance(db, b.id);
  assert.ok(shop.sendTip(db, a, b, 150).ok);
  assert.equal(userBalance(db, b.id), bBefore + 150, 'the tip arrives');
  assert.ok(db.notifications.some((n) => n.userId === b.id && n.type === 'tip_received'));
  appendLedger(db, { legacySeed: true, userId: a.id, amountCents: 10000, type: 'test_credit', note: 'More' });
  assert.ok(shop.sendTip(db, a, b, 4850).ok, 'up to the daily limit');
  assert.match(shop.sendTip(db, a, b, 50).error, /tip limit/, '50 Tokens a day at most');
  // VIP reminder fires once, 3 days before the end.
  a.vipUntil = new Date(Date.now() + 2 * 86400000).toISOString();
  assert.equal(shop.vipReminders(db), true);
  assert.equal(shop.vipReminders(db), false, 'only one reminder per VIP period');
})();

// Rank = place on the rating leaderboard: same players and order as the leaderboard rows.
{
  const card = require('../lib/playercard');
  const P = progression.PLACEMENT_MATCHES, mk = (id, rating, extra = {}) => ({ id, username: id, rating, ratedMatches: P, ...extra });
  const db = { users: [mk('usr_a', 1300), mk('usr_b', 1500), mk('usr_c', 1200), mk('usr_hidden', 1400, { profileHiddenAt: new Date().toISOString() }), mk('usr_lbhidden', 1350, { leaderboardHiddenAt: new Date().toISOString() }), mk('usr_banned', 1600, { bannedAt: new Date().toISOString() }), mk('usr_staff', 1700, { isAdmin: true }), mk('usr_new', 2000, { ratedMatches: P - 1 }), mk('usr_tie', 1200)] };
  const ranks = Object.fromEntries(db.users.map((u) => [u.id, card.rankPosition(db, u)]));
  assert.deepEqual([ranks.usr_b, ranks.usr_a, ranks.usr_c, ranks.usr_tie], [1, 2, 3, 4], 'highest rating is #1; ties by username');
  for (const id of ['usr_hidden', 'usr_lbhidden', 'usr_banned', 'usr_staff', 'usr_new']) assert.equal(ranks[id], null, id + ' has no rank');
}

// Tournament results in match history: display only (red -0.00 for a defeat, green + the real
// prize on the player's last match of a tournament they won, +0.00 otherwise). Never the ledger.
(function tournamentHistoryRows() {
  const v = require('../lib/v9html');
  const t0 = Date.now();
  const m = (id, winner, mins) => ({ id, tournamentId: 'trn_t', source: 'tournament', status: 'settled', mode: '1v1', creatorId: 'usr_a', joinerId: 'usr_b', creatorPlayerIds: ['usr_a'], joinerPlayerIds: ['usr_b'], winnerPlayerIds: [winner], winnerId: winner, settledAt: new Date(t0 + mins * 60000).toISOString() });
  const db = { matches: [m('mat_1', 'usr_a', 1), m('mat_2', 'usr_a', 2)], ledger: [{ userId: 'usr_a', tournamentId: 'trn_t', type: 'tournament_prize', amountCents: 1250 }, { userId: 'usr_b', tournamentId: 'trn_t', type: 'tournament_prize', amountCents: 300 }] };
  const before = JSON.stringify(db.ledger);
  assert.deepEqual(v.tournamentRowResult(db, db.matches[1], 'usr_a', { key: 'won' }), { tag: 'Victory', amount: '+12.50', cls: 'up' }, 'the real prize on the winning last match');
  assert.deepEqual(v.tournamentRowResult(db, db.matches[0], 'usr_a', { key: 'won' }), { tag: 'Victory', amount: '+0.00', cls: 'up' }, 'no invented winnings on earlier wins');
  assert.deepEqual(v.tournamentRowResult(db, db.matches[1], 'usr_b', { key: 'lost' }), { tag: 'Defeat', amount: '-0.00', cls: 'down' }, 'a defeat is a red -0.00 even when a prize was won');
  assert.equal(v.tournamentRowResult(db, { ...db.matches[0], tournamentId: null, source: 'challenge' }, 'usr_a', { key: 'won' }), null, 'normal matches keep their real amounts');
  assert.equal(JSON.stringify(db.ledger), before, 'the ledger is never touched');
})();

// Bug fix: when a 2v2 joining side is removed for not pressing Ready in time, only the players
// who had not pressed Ready count as no-shows.
(function testReadyKickCountsOnlyUnready() {
  const v9 = require('../lib/v9');
  const db = seed();
  db.users.push(user('usr_4', 'Delta'));
  db.teams = [
    { id: 'team_a', name: 'A Team', ownerId: 'usr_1', memberIds: ['usr_1', 'usr_2'], roles: { usr_1: 'owner', usr_2: 'member' }, activity: [], maxMembers: 5 },
    { id: 'team_b', name: 'C Team', ownerId: 'usr_3', memberIds: ['usr_3', 'usr_4'], roles: { usr_3: 'owner', usr_4: 'member' }, activity: [], maxMembers: 5 }
  ];
  const a = db.users[0];
  for (let round = 1; round <= 3; round++) {
    const m = _test.createMatch(db, a, { mode: '2v2', region: 'EU', ruleset: 'Standard', firstTo: 5, entryPreset: 'free', platformPreference: 'both', visibility: 'public', rosterChoice: 'team_a|usr_2' }).match;
    assert.ok(m, 'match ' + round);
    m.joinerId = 'usr_3'; m.joinerPlayerIds = ['usr_3', 'usr_4']; m.joinerTeamId = 'team_b'; m.status = 'ready';
    m.readyUserIds = ['usr_1', 'usr_2', 'usr_3']; m.readyExpiresAt = new Date(Date.now() - 1000).toISOString();
    assert.equal(v9.applyDeadlines(db, m), true);
    assert.equal(m.status, 'waiting', 'the whole joining side is still removed');
    assert.deepEqual(m.readyKicks.map((k) => k.userIds), [['usr_4']], 'only the player who did not press Ready is recorded');
    _test.refund(db, m, 'cleanup');
  }
  assert.equal(progression.reliability(db, 'usr_3').noShows, 0, 'the captain who pressed Ready is not a no-show');
  assert.equal(progression.reliability(db, 'usr_4').noShows, 3);
})();

// Bug fix: the player card, Compare and head-to-head count what each player really put in and got
// back: a cash-prize match's stake and Real Money prize (cashStakes / cashPayouts), and 2v2 Cover
// (the captain paid both entries, the covered teammate nothing), like the Token ledger (userStats).
(function testPlayerCardRealEntries() {
  const card = require('../lib/playercard'), journal = require('../lib/journal'), cash = require('../lib/cash');
  const { userStats } = require('../lib/store');
  { // Cash-prize 1v1: $5 each, 10% fee, the winner gets $9.
    const db = seed(), [a, b] = db.users;
    for (const u of [a, b]) journal.post(db, { kind: 'test_cash', lines: [{ account: 'provider:testpay:settled', currency: 'USD', amount: 1000 }, { account: 'player:' + u.id + ':cash:available', currency: 'USD', amount: -1000 }] });
    const m = _test.createMatch(db, a, { mode: '1v1', region: 'EU', ruleset: 'Standard', firstTo: 5, prizeType: 'cash', cashEntryDollars: '5' }, { testCash: true }).match;
    m.joinerId = b.id; m.joinerPlayerIds = [b.id]; m.status = 'active'; m.startedAt = new Date().toISOString();
    assert.ok(cash.lockStake(db, m, b, m.entryCents, { testOverride: true }).ok);
    assert.equal(_test.settle(db, m, a.id, 'players', 'test'), true);
    const w = card.playerStats(db, a.id), l = card.playerStats(db, b.id);
    assert.deepEqual([w.playedCents, w.earnedCents, w.profitCents], [500, 900, 400], 'winner: paid $5, got $9');
    assert.deepEqual([l.playedCents, l.earnedCents, l.profitCents], [500, 0, -500], 'loser: paid $5');
    assert.equal(card.headToHead(db, a.id, b.id).profitCents, 400);
    assert.equal(card.cardData(db, a, b).versus.profitCents, 400, 'card head-to-head from the winner side');
    const cmp = card.compareData(db, a, b);
    assert.deepEqual([cmp.you.profitCents, cmp.them.profitCents], [400, -500]);
  }
  { // Token 2v2 Cover: the captain paid 2 entries and got the whole 3.6-Token prize.
    const db = seed();
    db.users.push(user('usr_4', 'Delta'));
    for (const id of ['usr_4']) appendLedger(db, { legacySeed: true, userId: id, amountCents: 10000, type: 'test_credit', note: 'Seed' });
    db.teams = [
      { id: 'team_a', name: 'A Team', ownerId: 'usr_1', memberIds: ['usr_1', 'usr_2'], roles: { usr_1: 'owner', usr_2: 'member' }, activity: [], maxMembers: 5 },
      { id: 'team_b', name: 'C Team', ownerId: 'usr_3', memberIds: ['usr_3', 'usr_4'], roles: { usr_3: 'owner', usr_4: 'member' }, activity: [], maxMembers: 5 }
    ];
    const [a, b] = db.users;
    const m = _test.createMatch(db, a, { mode: '2v2', region: 'EU', ruleset: 'Standard', firstTo: 5, entryCents: 100, platformPreference: 'both', visibility: 'public', rosterChoice: 'team_a|usr_2', teammateEntry: 'cover' }).match;
    assert.ok(m && m.coveredBy && m.coveredBy.usr_2 === a.id);
    m.joinerId = 'usr_3'; m.joinerPlayerIds = ['usr_3', 'usr_4']; m.joinerTeamId = 'team_b'; m.status = 'active';
    for (const id of ['usr_3', 'usr_4']) appendLedger(db, { legacySeed: true, userId: id, amountCents: -100, type: 'match_lock', matchId: m.id, note: 'Entry locked' });
    assert.equal(_test.settle(db, m, a.id, 'players', 'test'), true);
    const cap = card.playerStats(db, a.id), mate = card.playerStats(db, b.id);
    assert.deepEqual([cap.playedCents, cap.earnedCents, cap.profitCents], [200, 360, 160], 'captain: paid both entries');
    assert.deepEqual([mate.playedCents, mate.earnedCents, mate.profitCents], [0, 0, 0], 'covered teammate: paid nothing');
    assert.equal(cap.profitCents, userStats(db, a.id).profitCents, 'same as the Token ledger');
    assert.equal(mate.profitCents, userStats(db, b.id).profitCents);
    assert.equal(card.headToHead(db, a.id, 'usr_3').profitCents, 160);
    assert.equal(card.headToHead(db, b.id, 'usr_3').profitCents, 0);
  }
})();

// Social hunt B4: "Tournament champion" goes to the roster that won, never to a player who joins
// the team afterwards (also for tournaments completed before the roster was stored).
(function teamChampionIsTheRosterThatPlayed() {
  const tournaments = require('../lib/tournaments');
  const db = seed();
  for (const [id, name] of [['usr_4', 'Delta'], ['usr_5', 'Echo']]) { db.users.push(user(id, name)); appendLedger(db, { legacySeed: true, userId: id, amountCents: 10000, type: 'test_credit', note: 'Seed' }); }
  normalizeDb(db);
  db.users.forEach((u, i) => { u.connections = { roblox: { connected: true, userId: String(7100 + i), username: 'Rbx' + u.username } }; }); // sign-up needs Roblox when linking is on
  db.teams = [
    { id: 'team_a', name: 'Alpha Team', ownerId: 'usr_1', memberIds: ['usr_1', 'usr_2'], roles: { usr_1: 'owner', usr_2: 'member' }, activity: [], maxMembers: 2 },
    { id: 'team_b', name: 'Charlie Team', ownerId: 'usr_3', memberIds: ['usr_3', 'usr_4'], roles: { usr_3: 'owner', usr_4: 'member' }, activity: [], maxMembers: 2 }
  ];
  const t = { id: 'trn_champ', title: 'Duo Cup', format: 'single_elimination', mode: '2v2', region: 'EU', ruleset: 'Standard', firstTo: 5, maxEntrants: 2, maxPlayers: 2, prizeCents: 0, seeding: 'registration', status: 'open', playerIds: [], teamIds: [], entrants: [], bracketStages: [], matchIds: [], prizeTransactionIds: [], createdAt: new Date().toISOString() };
  tournaments.ensureTournament(t); db.tournaments.push(t);
  assert.ok(tournaments.registerEntrant(db, t, db.users[0], 'team_a').entrant);
  assert.ok(tournaments.registerEntrant(db, t, db.users[2], 'team_b').entrant);
  assert.ok(tournaments.startTournament(db, t, 'usr_admin').tournament);
  const final = db.matches.find((m) => m.tournamentId === t.id);
  final.status = 'settled'; final.winnerId = final.creatorTeamId === 'team_a' ? final.creatorId : final.joinerId; final.winnerPlayerIds = ['usr_1', 'usr_2']; final.settledAt = new Date().toISOString();
  tournaments.syncTournament(db, t);
  assert.equal(t.status, 'completed'); assert.equal(t.championEntrantId, 'team_a');
  // Bravo leaves the winning team and Echo joins it.
  const team = db.teams[0];
  team.memberIds = ['usr_1', 'usr_5']; delete team.roles.usr_2; team.roles.usr_5 = 'member';
  const [alpha, bravo, charlie] = db.users;
  const echo = db.users.find((u) => u.id === 'usr_5');
  playOneVsOne(db, charlie, echo, charlie);
  assert.ok(!(echo.achievements || []).some((x) => x.id === 'champion'), 'a player who joined the team later is not a champion');
  assert.ok(!(echo.ownedTitles || []).includes('champion') && !(echo.ownedBorders || []).includes('scarlet'), 'and gets no champion title or border');
  assert.equal(progression.championships(db, 'usr_5'), 0);
  assert.equal(progression.championships(db, 'usr_2'), 1, 'the player who won keeps the title after leaving');
  assert.equal(progression.championships(db, 'usr_1'), 1);
  // Social A1: the public profile's tournament history follows the rosters that played too, for
  // the champion and the other teams alike.
  const v9html = require('../lib/v9html');
  db.users.push(user('usr_6', 'Foxtrot'));
  db.teams[1].memberIds = ['usr_3', 'usr_6']; delete db.teams[1].roles.usr_4; db.teams[1].roles.usr_6 = 'member'; // Delta leaves Charlie Team, Foxtrot joins
  const [delta, fox] = ['usr_4', 'usr_6'].map((uid) => db.users.find((u) => u.id === uid));
  const history = (u) => (v9html.profilePage(db, alpha, u).match(/<section class="panel profile-tournament-history">[\s\S]*?<\/section>/) || [''])[0].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
  const profiles = () => {
    assert.equal(history(echo), '', 'joining the champion team later adds no tournament to the profile');
    assert.match(history(bravo), /1 championship .*Duo Cup.* CHAMPION/, 'the player who won and left keeps the championship');
    assert.equal(history(fox), '', 'joining the runner-up team later adds nothing either');
    assert.match(history(delta), /0 championships .*Duo Cup.* #2/, 'the runner-up who left keeps the entry');
    assert.match(history(alpha), /1 championship .*CHAMPION/);
  };
  profiles();
  delete t.championPlayerIds; // completed before the roster was stored
  assert.equal(progression.championships(db, 'usr_5'), 0, 'older tournaments use the roster that played');
  assert.equal(progression.championships(db, 'usr_2'), 1);
  profiles();
  void bravo;
})();

console.log('TokenBlox progression + challenge smoke tests passed');
