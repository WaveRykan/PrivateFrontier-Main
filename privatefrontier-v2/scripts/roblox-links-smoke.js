'use strict';
// Roblox game identity and tournament private-server links (lib/robloxGames.js): the owner's
// Universe and Place IDs are confirmed by Roblox (faked here: no network), only the selected
// host can post a link, every supported link format and its edge cases, and the invitation code
// never reaches anyone outside the match and staff.
process.env.LEDGER_SECRET = process.env.LEDGER_SECRET || 'roblox-links-smoke-ledger-0123456789';
delete process.env.NODE_ENV;
const assert = require('node:assert/strict');
const store = require('../lib/store');
const T = require('../lib/tournaments');
const v9 = require('../lib/v9');
const rg = require('../lib/robloxGames');
const identity = require('../lib/identity');
const roles = require('../lib/roles');

let checks = 0;
const ok = (c, m) => { assert.ok(c, m); checks++; };
const iso = () => new Date().toISOString();
const user = (n, extra = {}) => ({ id: 'usr_' + String(n).padStart(4, '0'), username: 'P' + n, displayName: 'P' + n, discordId: '95000000000' + String(n).padStart(5, '0'), accountStanding: 'good', notificationPreferences: {}, createdAt: iso(), connections: { roblox: { connected: true, userId: String(8000 + n), username: 'Rbx' + n } }, ...extra });
const U = (db, n) => db.users.find((u) => u.id === 'usr_' + String(n).padStart(4, '0'));

// A fake Roblox: universe 100 ("Frontier", start place 1001) owns places 1001 and 1002;
// place 2001 belongs to universe 200; place 3001 does not exist.
function fakeRoblox({ fail = false } = {}) {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (fail) throw new Error('getaddrinfo ENOTFOUND');
    const json = (status, body) => ({ status, ok: status < 300, json: async () => body });
    let m = url.match(/\/v1\/games\?universeIds=(\d+)$/);
    if (m) return json(200, { data: m[1] === '100' ? [{ id: 100, rootPlaceId: 1001, name: 'Frontier' }] : m[1] === '200' ? [{ id: 200, rootPlaceId: 2001, name: 'Other Game' }] : [] });
    m = url.match(/\/universes\/v1\/places\/(\d+)\/universe$/);
    if (m) return { 1001: json(200, { universeId: 100 }), 1002: json(200, { universeId: 100 }), 2001: json(200, { universeId: 200 }) }[m[1]] || json(404, { errors: [{ message: 'Not found' }] });
    return json(404, {});
  };
  return { fetchImpl, calls };
}
const direct = async (fn) => fn(); // stand-in for security.serialize in tests
function world() {
  const db = store.defaultDb();
  db.users = [user(1), user(2), user(3), user(99, { username: 'Owner', isAdmin: true, staffRole: 'owner' }), user(98, { username: 'Moddy', isAdmin: true, staffRole: 'mod' })];
  store.normalizeDb(db);
  return db;
}
const frontier = (db) => db.settings.games.find((g) => g.id === 'frontier');
const runSync = (db, fake) => rg.sync(() => db, () => {}, { fetchImpl: fake.fetchImpl, serialize: direct });
const link = (db, v) => rg.checkTournamentLink(db, { gameId: 'frontier' }, v);

(async () => {
  // ---- 1. Admin input: four different numbers, never mixed up ----
  {
    ok(rg.parseInput({ robloxUniverseId: 'abc' }).error, 'a Universe ID must be a number');
    ok(/Universe ID too/.test(rg.parseInput({ robloxUniverseId: '', robloxPlaceIds: '1001' }).error), 'Place IDs need the Universe ID they belong to');
    ok(rg.parseInput({ robloxUniverseId: '100', robloxPlaceIds: '1001, x' }).error, 'Place IDs must be numbers');
    ok(rg.parseInput({ robloxUniverseId: '100', robloxPlaceIds: Array.from({ length: 21 }, (_, i) => 5000 + i).join(',') }).error, 'at most 20 places');
    const p = rg.parseInput({ robloxUniverseId: ' 100 ', robloxPlaceIds: '1001,1002  1002;2001' });
    ok(p.universeId === '100' && p.placeIds.join() === '1001,1002,2001', 'commas, spaces and duplicates handled');
    ok(rg.identity({ robloxPlaceId: '555' }).placeIds.join() === '555', 'an older single place ID is still read');
  }

  // ---- 2. Nothing is accepted before Roblox confirms the identity ----
  const db = world();
  const g = frontier(db);
  ok(link(db, 'https://www.roblox.com/games/1001/Frontier?privateServerLinkCode=HOSTCODE0001').code === 'unconfigured', 'no identity: links refused, staff told where to set it up');
  rg.setIdentity(g, rg.parseInput({ robloxUniverseId: '100', robloxPlaceIds: '1002, 2001, 3001' }));
  ok(rg.status(g).state === 'pending' && link(db, 'https://www.roblox.com/games/1001?privateServerLinkCode=HOSTCODE0001').code === 'pending', 'saved but not yet confirmed: refused (pending)');

  // ---- 3. The server tick asks Roblox (read-only public endpoints) ----
  const fake = fakeRoblox();
  ok((await runSync(db, fake)).checked === 1, 'one game checked');
  ok(fake.calls.every((u) => /^https:\/\/(games|apis)\.roblox\.com\//.test(u)), 'only Roblox\'s public game and place endpoints are called');
  const st = rg.status(g);
  ok(st.state === 'verified' && st.name === 'Frontier', 'universe confirmed with its Roblox name');
  ok(st.places.sort().join() === '1001,1002', 'accepted: the start place from Roblox (1001) and the confirmed place 1002');
  ok(st.detail['2001'].status === 'other_universe' && st.detail['3001'].status === 'not_found', 'a place of another experience and an unknown place are refused and shown');
  ok((await runSync(db, fake)).checked === 0, 'nothing to ask again until something changes');

  // ---- 4. Supported link formats and edge cases ----
  const good = link(db, 'https://www.roblox.com/games/1001/Frontier-Battle?privateServerLinkCode=HOSTCODE0001&utm=x');
  ok(good.url === 'https://www.roblox.com/games/1001?privateServerLinkCode=HOSTCODE0001' && good.placeId === '1001', 'games link accepted and stored as just the place and the code');
  ok(link(db, 'https://roblox.com/games/1001?privateServerLinkCode=OTHERHOST-CODE_02').url, 'a different host\'s own invitation code is accepted too');
  ok(link(db, 'https://web.roblox.com/games/1002/Lobby/?privateServerLinkCode=HOSTCODE0003').url, 'a second confirmed place of the same experience is accepted');
  ok(link(db, 'https://www.roblox.com/games/2001/Other?privateServerLinkCode=HOSTCODE0001').code === 'other_game', 'a place of another experience is refused');
  ok(link(db, 'https://www.roblox.com/games/3001?privateServerLinkCode=HOSTCODE0001').code === 'other_game', 'a place Roblox does not know is refused');
  ok(link(db, 'https://www.roblox.com/games/100?privateServerLinkCode=HOSTCODE0001').code === 'other_game', 'the Universe ID used as a place is refused');
  ok(link(db, 'https://www.roblox.com/games/8001?privateServerLinkCode=HOSTCODE0001').code === 'other_game', 'a player\'s Roblox user ID used as a place is refused');
  const share = link(db, 'https://www.roblox.com/share?code=0123456789abcdef0123456789abcdef&type=Server');
  ok(share.code === 'share' && /cannot be checked/.test(share.error) && /privateServerLinkCode/.test(share.error), 'share links are refused with how to get the standard link');
  ok(link(db, 'https://www.roblox.com/share-links?code=0123456789abcdef&type=Server').code === 'share', 'the share-links page is refused the same way');
  ok(/no privateServerLinkCode/.test(link(db, 'https://www.roblox.com/games/1001/Frontier').error), 'a public game link (no code) is refused');
  ok(link(db, 'https://www.roblox.com/games/1001?privateServerLinkCode=short').error, 'a malformed invitation code is refused');
  ok(link(db, 'https://www.roblox.com/games/1001?privateServerLinkCode=bad%20code%3Cx%3E').error, 'an invitation code with odd characters is refused');
  ok(link(db, 'http://www.roblox.com/games/1001?privateServerLinkCode=HOSTCODE0001').error, 'http is refused');
  for (const bad of ['https://www.roblox.com.evil.example/games/1001?privateServerLinkCode=HOSTCODE0001', 'https://evil.example/games/1001?privateServerLinkCode=HOSTCODE0001', 'https://ro.blox.com/Ebh5?privateServerLinkCode=HOSTCODE0001', 'javascript:alert(1)', 'not a link', ''])
    ok(link(db, bad).error, 'refused: ' + (bad || '(empty)'));
  ok(link(db, 'https://www.roblox.com/users/8001/profile?privateServerLinkCode=HOSTCODE0001').error, 'a profile link is refused');
  ok(link(db, 'https://www.roblox.com/games/1001/a/b?privateServerLinkCode=HOSTCODE0001').error, 'odd extra path parts are refused');

  // ---- 5. Changes, failures and Roblox outages ----
  rg.setIdentity(g, rg.parseInput({ robloxUniverseId: '100', robloxPlaceIds: '1002' }));
  ok(rg.status(g).state === 'pending' && link(db, 'https://www.roblox.com/games/1001?privateServerLinkCode=HOSTCODE0001').code === 'pending', 'a changed identity must be confirmed again (the old answer no longer counts)');
  const down = fakeRoblox({ fail: true });
  for (let i = 0; i < 4; i++) await runSync(db, down);
  ok(rg.status(g).state === 'pending' && /Could not reach Roblox/.test(g.robloxCheck.lastError), 'Roblox unreachable: still pending, tried again later');
  await runSync(db, down);
  ok(rg.status(g).state === 'failed' && link(db, 'https://www.roblox.com/games/1001?privateServerLinkCode=HOSTCODE0001').code === 'failed', 'after 5 failed tries: failed, links refused');
  ok(rg.requestCheck(g) && rg.status(g).state === 'pending', 'staff can ask for a new check');
  await runSync(db, fake);
  ok(rg.status(g).state === 'verified', 'confirmed again once Roblox answers');
  // A typo: the Place ID entered as the Universe ID.
  rg.setIdentity(g, rg.parseInput({ robloxUniverseId: '1001', robloxPlaceIds: '' }));
  await runSync(db, fake);
  ok(rg.status(g).state === 'failed' && /not a Place ID/.test(rg.status(g).error), 'a Place ID typed as the Universe ID is caught');
  // The identity changes while Roblox is being asked: the old answer is thrown away.
  rg.setIdentity(g, rg.parseInput({ robloxUniverseId: '100', robloxPlaceIds: '' }));
  const slow = { fetchImpl: async (u) => { rg.setIdentity(g, rg.parseInput({ robloxUniverseId: '200', robloxPlaceIds: '' })); return fake.fetchImpl(u); } };
  await runSync(db, slow);
  ok(rg.status(g).state === 'pending' && rg.identity(g).universeId === '200', 'an answer for an identity that changed meanwhile is not used');
  await runSync(db, fake);
  ok(rg.status(g).state === 'verified' && rg.status(g).places.join() === '2001', 'the new identity is checked on the next tick');
  // Test servers are never used in production.
  process.env.ROBLOX_GAMES_API_BASE = 'http://127.0.0.1:9'; process.env.NODE_ENV = 'production';
  rg.requestCheck(g); const prodFake = fakeRoblox(); await runSync(db, prodFake);
  ok(prodFake.calls.every((u) => u.startsWith('https://')), 'ROBLOX_GAMES_API_BASE is ignored in production');
  delete process.env.ROBLOX_GAMES_API_BASE; delete process.env.NODE_ENV;
  rg.setIdentity(g, rg.parseInput({ robloxUniverseId: '100', robloxPlaceIds: '1002' })); await runSync(db, fake);

  // ---- 6. Only the selected host posts the link, through the real route; the code stays private ----
  const t = { id: 'trn_links', title: 'Link Cup', gameId: 'frontier', format: 'single_elimination', mode: '1v1', region: 'EU', ruleset: 'Standard', firstTo: 3, maxEntrants: 2, prizeCents: 0, status: 'open', entrants: [], createdAt: iso(), startsAt: iso() };
  T.ensureTournament(t); db.tournaments.push(t);
  T.registerEntrant(db, t, U(db, 1)); T.registerEntrant(db, t, U(db, 2));
  T.startTournament(db, t);
  const m = db.matches.find((x) => x.tournamentId === t.id);
  ok(m && m.hostUserId, 'the tournament match has a randomly selected host');
  const hostN = m.hostUserId === U(db, 1).id ? 1 : 2, otherN = hostN === 1 ? 2 : 1;
  async function post(actor, value) {
    const out = {};
    const res = new (require('stream').PassThrough)(); res.writeHead = () => {}; res.resume();
    await v9.handle({ req: { method: 'POST', headers: {}, socket: {} }, res, url: new URL('http://x/matches/' + m.id + '/host-server'), pathname: '/matches/' + m.id + '/host-server', db,
      saveDb() {}, send() {}, sendJson() {}, redirect(r, loc) { out.msg = decodeURIComponent((String(loc).match(/msg=([^&]*)/) || [])[1] || ''); },
      parseBody: async () => ({ link: value }), requireUser: () => ({ user: actor }), requireAdmin: () => null,
      requirePermission: (rq, rs, d, key) => roles.can(d, actor, key) ? { user: actor } : null, botApiAuthorized: () => false });
    return out.msg;
  }
  ok(/Only the host TokenBlox picked/.test(await post(U(db, otherN), 'https://www.roblox.com/games/1001?privateServerLinkCode=OPPONENTCODE01')) && !m.hostServerUrl, 'the opponent cannot post a link');
  ok(/Only the host/.test(await post(U(db, 98), 'https://www.roblox.com/games/1001?privateServerLinkCode=STAFFCODE0001')) && !m.hostServerUrl, 'staff cannot post it either');
  ok(/cannot be checked/.test(await post(U(db, hostN), 'https://www.roblox.com/share?code=0123456789abcdef&type=Server')) && !m.hostServerUrl, 'the host\'s share link is refused with instructions');
  ok(/Server link saved/.test(await post(U(db, hostN), 'https://www.roblox.com/games/1001/Frontier?privateServerLinkCode=HOSTCODE0001')) && m.hostServerUrl === 'https://www.roblox.com/games/1001?privateServerLinkCode=HOSTCODE0001' && m.hostServerPlaceId === '1001', 'the host posts a confirmed link');
  ok(/different Roblox game/.test(await post(U(db, hostN), 'https://www.roblox.com/games/2001?privateServerLinkCode=HOSTCODE0009')) && m.hostServerUrl.endsWith('HOSTCODE0001'), 'a bad update keeps the good link');
  ok(/Server link saved/.test(await post(U(db, hostN), 'https://www.roblox.com/games/1002?privateServerLinkCode=HOSTCODE0002')) && m.hostServerUrl.endsWith('HOSTCODE0002'), 'the host can update the link');
  // Who receives the invitation code in the live match data (the match page embeds the same data).
  const sees = (viewer) => identity.liveControls(db, m, viewer).hostServerUrl;
  ok(sees(U(db, hostN)) && sees(U(db, otherN)), 'both players get the link');
  ok(sees(U(db, 98)), 'staff get the link');
  ok(sees(U(db, 3)) === null && identity.liveControls(db, m, U(db, 3)).hostServerPosted, 'a spectator only learns that a link exists, not the code');
  ok(!JSON.stringify(identity.liveControls(db, m, U(db, 3))).includes('HOSTCODE'), 'no invitation code anywhere in a spectator\'s data');
  m.spectatorVisible = true;
  const page = require('../lib/v9html').matchPage(db, U(db, 3), m, '');
  ok(!page.includes('HOSTCODE'), 'the spectator\'s match page has no invitation code');
  ok(require('../lib/v9html').matchPage(db, U(db, otherN), m, '').includes('HOSTCODE0002'), 'the opponent\'s match page has it');

  // ---- Regular match host links (owner decision, October 2026): any server of a game ----
  {
    const r = rg.regularServerLink;
    ok(r('https://www.roblox.com/share?code=0123456789abcdef&type=Server&utm=x').url === 'https://www.roblox.com/share?code=0123456789abcdef&type=Server', 'a private server share link (extras dropped)');
    ok(r('https://www.roblox.com/share?code=abc&type=ExperienceDetails').url === 'https://www.roblox.com/share?code=abc&type=ExperienceDetails', 'a game share link (public servers)');
    ok(r('https://www.roblox.com/games/1001/Frontier?privateServerLinkCode=HOSTCODE0001&x=1').url === 'https://www.roblox.com/games/1001?privateServerLinkCode=HOSTCODE0001', 'a private server game link, rebuilt');
    ok(r('https://roblox.com/games/1001/Frontier').url === 'https://www.roblox.com/games/1001' && r('https://roblox.com/games/1001').kind === 'public', 'the game page (public server)');
    for (const bad of ['https://www.roblox.com/users/123/profile', 'https://www.roblox.com/catalog/1/Hat', 'https://www.roblox.com/groups/5', 'https://www.roblox.com/share?code=abc&type=Profile', 'https://www.roblox.com/share?type=Server', 'https://ro.blox.com/Ebh5?af_dp=x', 'http://www.roblox.com/games/1', 'https://evil.example.com/games/1', 'https://user:pw@www.roblox.com/games/1', 'https://www.roblox.com:444/games/1', 'https://www.roblox.com/games/1?privateServerLinkCode=a"b', 'javascript:alert(1)', 'not a link', ''])
      ok(!r(bad).url && r(bad).error, 'refused: ' + bad);
    ok(rg.appLink('https://www.roblox.com/games/1001?privateServerLinkCode=HOSTCODE0001') === 'roblox://placeId=1001&linkCode=HOSTCODE0001', 'app link for a private server');
    ok(rg.appLink('https://www.roblox.com/games/1001') === 'roblox://placeId=1001', 'app link for a public server');
    ok(rg.appLink('https://www.roblox.com/share?code=abc&type=Server') === '' && rg.appLink('https://evil.example.com/games/1') === '', 'no app link for share links or anything invalid');
  }

  console.log('roblox links smoke passed (' + checks + ' checks)');
})().catch((err) => { console.error(err); process.exit(1); });
