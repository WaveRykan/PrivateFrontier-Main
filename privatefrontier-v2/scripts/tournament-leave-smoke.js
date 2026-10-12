'use strict';
// Leaving a tournament (live bug, October 2026) and its Discord announcement.
//
// The bug: withdrawEntrant removed the last entrant, then called registeredPlayerIds(), which runs
// ensureTournament(); its legacy migration rebuilds entrants from tournament.playerIds when entrants
// is empty, and playerIds still held the player who was leaving. So "You left the tournament" was
// shown, but the player stayed registered (1/16, Leave button still there, Discord still 1/16).
//
//   Part A (in memory): leaving as the only player, with several players, leave + register again,
//   a full tournament reopening, 2v2 team withdrawals (by either member), staff removal, the legacy
//   migration still working for old tournaments, and the Discord announcement's count.
//   Part B (real server in a throw-away folder + Chromium): the owner creates a 1v1 Groups → Bracket
//   tournament with 16 slots on the website (Discord announcements Live, a stand-in bot polling the
//   real bot API), a player registers and leaves through the page, the page shows 0/16 and the
//   Register button at once and after a reload and navigating away, they register again, and the
//   announcement is posted on creation and edited for each join, leave and the start.
//
//   node scripts/tournament-leave-smoke.js
process.env.PF_TEST_DISCORD_EDIT_GAP_MS = '0';
const assert = require('node:assert/strict');
const { defaultDb, normalizeDb } = require('../lib/store');
const T = require('../lib/tournaments');
const discord = require('../lib/discord');
const settingsParser = require('../lib/tournamentSettings');
const { sandbox, startServer, stopServer, randomPort, client, wait } = require('./perf/harness');

let checks = 0;
const ok = (c, m) => { assert.ok(c, m); checks++; };
const eq = (a, b, m) => { assert.deepEqual(a, b, m); checks++; };
const DAY = 86400000;
const person = (n, username, extra = {}) => ({ id: 'usr_00000000000000' + String(n).padStart(2, '0'), username, displayName: username, discordId: '94000000000000' + String(n).padStart(4, '0'), accountStanding: 'good', platformPreference: 'both', mainRegion: 'EU', acceptableRegions: ['EU'], connections: { roblox: { connected: true, userId: String(78000 + n), username: username + 'RBX' } }, onboarding: { completedAt: new Date(Date.now() - 30 * DAY).toISOString(), platform: 'pc', region: 'EU' }, notificationPreferences: {}, streamerMode: {}, createdAt: new Date(Date.now() - 40 * DAY).toISOString(), ...extra });
const OWNER = person(1, 'Boss', { isAdmin: true, staffRole: 'owner' });
const P = [2, 3, 4, 5].map((n, i) => person(n, ['Alpha', 'Bravo', 'Charlie', 'Delta'][i]));
const TEAMS = [
  { id: 'team_aa000000000001', name: 'Reef Alpha', tag: 'RA', ownerId: P[0].id, memberIds: [P[0].id, P[1].id], createdAt: new Date(Date.now() - 20 * DAY).toISOString() },
  { id: 'team_bb000000000002', name: 'Reef Bravo', tag: 'RB', ownerId: P[2].id, memberIds: [P[2].id, P[3].id], createdAt: new Date(Date.now() - 20 * DAY).toISOString() }
];
const CHANNEL = '1234567890123456789';
const FORM = { title: 'Leave Test Cup', format: 'groups_bracket', mode: '1v1', region: 'EU', maxEntrants: '16', groupSize: '4', advancePerGroup: '2', firstTo: '5', seeding: 'registration', prizeType: 'none' };

function world() {
  const db = defaultDb();
  db.users.push(OWNER, ...P.map((p) => ({ ...p })));
  db.teams = TEAMS.map((t) => ({ ...t, memberIds: [...t.memberIds] }));
  normalizeDb(db);
  return db;
}
function cup(db, form = FORM) {
  const parsed = settingsParser.parseTournamentSettings(db, form, null);
  if (parsed.error) throw new Error(parsed.error);
  const t = { id: 'trn_' + require('crypto').randomBytes(6).toString('hex'), ...parsed.values, ruleset: 'Standard', maxPlayers: parsed.values.maxEntrants, status: 'open', playerIds: [], teamIds: [], entrants: [], bracketStages: [], matchIds: [], prizeTransactionIds: [], createdAt: new Date().toISOString(), createdByUserId: OWNER.id };
  T.ensureTournament(t);
  db.tournaments.push(t);
  return t;
}
const U = (db, p) => db.users.find((u) => u.id === p.id);
const count = (t) => t.entrants.filter((e) => e.status !== 'withdrawn').length;
const discordCount = (db, t) => discord.status ? require('../lib/discordTournaments').tournamentMessage(db, t).embeds[0].fields.find((f) => /^(Players|Teams)$/.test(f.name)).value : '';

(async () => {
  // ---------------- Part A: the engine ----------------
  {
    const db = world();
    const t = cup(db);
    eq([t.format, t.mode, t.maxEntrants, count(t)], ['groups_bracket', '1v1', 16, 0], '1v1 Groups → Bracket, 16 slots, empty');
    ok(T.registerEntrant(db, t, U(db, P[0])).entrant, 'Alpha registers');
    eq([count(t), t.playerIds, discordCount(db, t)], [1, [P[0].id], '1 / 16 players'], '1/16');
    const left = T.withdrawEntrant(db, t, U(db, P[0]));
    ok(!left.error, 'Alpha leaves');
    eq([count(t), t.entrants, t.playerIds], [0, [], []], 'the only player left: 0/16, no entrant, no player id (the bug kept 1/16)');
    T.ensureTournament(t);
    eq([t.entrants.length, T.registeredPlayerIds(db, t)], [0, []], 'ensureTournament does not register the player again');
    eq(discordCount(db, t), '0 / 16 players', 'the Discord announcement shows 0 / 16');
    ok(/not registered/.test(T.withdrawEntrant(db, t, U(db, P[0])).error || ''), 'leaving twice is refused');
    ok(T.registerEntrant(db, t, U(db, P[0])).entrant && count(t) === 1, 'Alpha can register again');
    ok(!T.withdrawEntrant(db, t, U(db, P[0])).error && count(t) === 0, 'and leave again');

    for (const p of P.slice(0, 3)) ok(T.registerEntrant(db, t, U(db, p)).entrant, p.username + ' registers');
    ok(!T.withdrawEntrant(db, t, U(db, P[1])).error, 'Bravo (in the middle) leaves');
    eq([t.entrants.map((e) => e.id), t.playerIds, t.entrants.map((e) => e.registrationIndex)], [[P[0].id, P[2].id], [P[0].id, P[2].id], [0, 1]], 'several players: only Bravo is gone, the order is kept');
    for (const p of [P[0], P[2]]) ok(!T.withdrawEntrant(db, t, U(db, p)).error, p.username + ' leaves');
    eq([count(t), t.playerIds], [0, []], 'everyone left: 0/16');

    const small = cup(db, { ...FORM, title: 'Two Slot Cup', format: 'single_elimination', maxEntrants: '2' });
    T.registerEntrant(db, small, U(db, P[0])); T.registerEntrant(db, small, U(db, P[1]));
    eq(small.status, 'full', 'two of two: full');
    ok(!T.withdrawEntrant(db, small, U(db, P[1])).error && small.status === 'open' && count(small) === 1, 'a full tournament reopens when someone leaves');
    ok(!T.withdrawEntrant(db, small, U(db, P[0])).error && count(small) === 0 && small.status === 'open', 'and the last player can leave it too');

    // 2v2: either member can withdraw the team; the last team leaving empties it.
    const duo = cup(db, { ...FORM, title: 'Duo Cup', mode: '2v2' });
    ok(T.registerEntrant(db, duo, U(db, P[0]), TEAMS[0].id).entrant, 'Reef Alpha registers');
    ok(T.registerEntrant(db, duo, U(db, P[2]), TEAMS[1].id).entrant, 'Reef Bravo registers');
    eq([count(duo), [...duo.playerIds].sort(), discordCount(db, duo)], [2, P.map((p) => p.id).sort(), '2 / 16 teams'], '2 teams, 4 players');
    ok(!T.withdrawEntrant(db, duo, U(db, P[1])).error, 'Bravo (not the team owner) withdraws Reef Alpha');
    eq([duo.entrants.map((e) => e.id), duo.teamIds, [...duo.playerIds].sort()], [[TEAMS[1].id], [TEAMS[1].id], [P[2].id, P[3].id].sort()], 'only Reef Bravo is left');
    ok((db.notifications || []).some((n) => n.userId === P[0].id && /withdrew your team/.test(n.body || n.text || n.message || '')), 'the teammate is told');
    ok(!T.withdrawEntrant(db, duo, U(db, P[3])).error, 'Delta withdraws Reef Bravo');
    T.ensureTournament(duo);
    eq([count(duo), duo.teamIds, duo.playerIds, discordCount(db, duo)], [0, [], [], '0 / 16 teams'], '2v2: the last team leaving empties it');
    ok(T.registerEntrant(db, duo, U(db, P[0]), TEAMS[0].id).entrant && count(duo) === 1, 'a team can register again');

    // Staff removal had the same problem.
    const solo = cup(db, { ...FORM, title: 'Solo Cup' });
    T.registerEntrant(db, solo, U(db, P[0]));
    ok(!T.removeEntrantBeforeStart(db, solo, P[0].id, 'Testing removal', OWNER.id).error, 'staff remove the only player');
    T.ensureTournament(solo);
    eq([count(solo), solo.playerIds], [0, []], 'staff removal of the last player: 0/16');

    // The legacy migration still works: an old tournament that only has playerIds.
    const legacy = { id: 'trn_legacy000001', title: 'Old Cup', mode: '1v1', format: 'single_elimination', status: 'open', playerIds: [P[0].id, P[1].id], createdAt: new Date().toISOString() };
    T.ensureTournament(legacy);
    eq([legacy.entrants.map((e) => e.id), legacy.entrants.map((e) => e.status)], [[P[0].id, P[1].id], ['registered', 'registered']], 'old tournaments still get their entrants from playerIds');
    ok(!T.withdrawEntrant(db, legacy, U(db, P[0])).error && !T.withdrawEntrant(db, legacy, U(db, P[1])).error, 'both leave the old tournament');
    T.ensureTournament(legacy);
    eq([legacy.entrants.length, legacy.playerIds], [0, []], 'and they stay gone');

    // Discord: the announcement is posted when registration opens and edited on every change.
    db.settings.discord = { mode: 'live', tournamentChannelId: CHANNEL, giveawayChannelId: '', testChannelId: '' };
    const live = cup(db, { ...FORM, title: 'Announced Cup' });
    const postOf = () => discord.outbox(db).posts.find((p) => p.id === live.id);
    const first = postOf();
    ok(first && first.channelId === CHANNEL && first.message.embeds[0].fields.some((f) => f.value === '0 / 16 players'), 'posted to the tournaments channel when registration opens, 0 / 16');
    ok(discord.linked(db, 'tournament', live.id, { token: first.token, channelId: CHANNEL, messageId: '2234567890123456789', hash: first.hash }).ok, 'the bot links its message');
    const editOf = () => { const e = discord.outbox(db).edits.find((x) => x.id === live.id); if (e) discord.edited(db, 'tournament', live.id, { messageId: e.messageId, hash: e.hash, final: e.final }); return e; };
    eq(editOf(), undefined, 'nothing to edit while nothing changed');
    T.registerEntrant(db, live, U(db, P[0]));
    ok(editOf()?.message.embeds[0].fields.some((f) => f.value === '1 / 16 players'), 'edited on join: 1 / 16');
    T.withdrawEntrant(db, live, U(db, P[0]));
    ok(editOf()?.message.embeds[0].fields.some((f) => f.value === '0 / 16 players'), 'edited on leave: 0 / 16');
    db.settings.discord.mode = 'off';
    eq(discord.outbox(db).posts.length + discord.outbox(db).edits.length, 0, 'mode Off: nothing is posted or edited');
    console.log('Part A passed (' + checks + ' checks)');
  }

  // ---------------- Part B: real server + Chromium ----------------
  const { chromium, exe } = require('./perf/browser')('tournament leave check');
  const box = sandbox('tb-trn-leave-');
  const port = randomPort();
  const db = world();
  db.settings.discord = { mode: 'live', tournamentChannelId: CHANNEL, giveawayChannelId: '', testChannelId: '' };
  const auth = require(require('path').join(box.dir, 'lib', 'auth.js'));
  const sessions = { owner: auth.createSession(db, OWNER.id, { ip: '127.0.0.1', userAgent: 'leave-smoke' }), alpha: auth.createSession(db, P[0].id, { ip: '127.0.0.1', userAgent: 'leave-smoke' }) };
  require('fs').writeFileSync(box.dbFile, JSON.stringify(db, null, 2));
  const server = await startServer(box.dir, port, { PF_TEST_NO_COOLDOWNS: '1', PF_TEST_DISCORD_EDIT_GAP_MS: '0', PUBLIC_URL: 'http://127.0.0.1:' + port });
  const request = client(port);
  const BOT = { authorization: 'Bearer perf-test-bot-key-0123456789abcdef0123' };
  const live = () => JSON.parse(require('fs').readFileSync(box.dbFile, 'utf8'));
  const botJson = (pathname, body) => new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = require('http').request({ host: '127.0.0.1', port, method: 'POST', path: pathname, headers: { ...BOT, 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } }, (res) => { let b = ''; res.on('data', (c) => { b += c; }); res.on('end', () => resolve({ status: res.statusCode, body: b })); });
    req.on('error', reject); req.end(data);
  });
  // A stand-in for TokenBlox Bot: polls the real bot API and reports what it "posted".
  const bot = { posts: [], edits: [] };
  const poll = async () => {
    const r = await request('GET', '/api/bot/discord/outbox', null, null, BOT);
    const out = JSON.parse(r.body);
    for (const p of out.posts || []) {
      bot.posts.push(p);
      const messageId = String(3234567890123456789n + BigInt(bot.posts.length));
      eq((await botJson('/api/bot/discord/announce/tournament/' + p.id + '/link', { token: p.token, channelId: p.channelId, messageId, hash: p.hash })).status, 200, 'bot: announcement linked');
    }
    for (const e of out.edits || []) { bot.edits.push(e); eq((await botJson('/api/bot/discord/announce/tournament/' + e.id + '/edited', { messageId: e.messageId, hash: e.hash, final: e.final })).status, 200, 'bot: edit confirmed'); }
    return out;
  };
  const browser = await chromium.launch({ executablePath: exe, args: ['--no-sandbox'] });
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const url = 'http://127.0.0.1:' + port;
    await context.addCookies([{ name: 'pf_session', value: sessions.owner, url }]);
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));

    // The owner creates the tournament on the website.
    const created = await request('POST', '/admin/tournaments', sessions.owner, FORM);
    eq(created.status, 303, 'created: ' + decodeURIComponent(created.location));
    const tid = (created.location.match(/trn_[a-f0-9]+/) || [])[0];
    ok(tid && /Tournament created\./.test(decodeURIComponent(created.location)), 'Tournament created');
    ok(/will be posted in Discord once TokenBlox Bot is online \(bot status: Not seen\)/.test(decodeURIComponent(created.location)), 'the owner is told when it will appear in Discord');
    await poll();
    const post = bot.posts.find((p) => p.id === tid);
    ok(post && post.channelId === CHANNEL && post.message.embeds[0].fields.some((f) => f.value === '0 / 16 players'), 'the bot gets the announcement for the tournaments channel as soon as registration is open');

    // Alpha registers and leaves through the page.
    await context.clearCookies();
    await context.addCookies([{ name: 'pf_session', value: sessions.alpha, url }]);
    await page.goto(url + '/tournaments/' + tid);
    const panel = () => page.locator('.td-action').first().innerText();
    const players = () => page.locator('.td-stat').nth(1).innerText();
    ok(/FREE TO ENTER/.test(await panel()) && /0\/16/.test(await players()), 'page: 0/16, Register now');
    await Promise.all([page.waitForURL(/msg=/), page.locator('.td-action button[type=submit]').click()]);
    ok(/YOU ARE REGISTERED/.test(await panel()) && /1\/16/.test(await players()), 'page: registered, 1/16');
    await poll();
    ok(bot.edits.some((e) => e.id === tid && e.message.embeds[0].fields.some((f) => f.value === '1 / 16 players')), 'Discord edit: 1 / 16');
    await page.locator('form[action$="/withdraw"] button').click();
    await Promise.all([page.waitForURL(/msg=You%20left|msg=You+left/), page.locator('dialog.pf-confirm button[value=ok]').click()]);
    const after = await panel();
    ok((await page.locator('body').innerText()).includes('You left the tournament. Your slot is open again.'), 'page: "You left the tournament"');
    ok(!/YOU ARE REGISTERED/.test(after) && /FREE TO ENTER/.test(after) && /Register now/.test(after), 'page: the Register button is back at once (the bug kept "YOU ARE REGISTERED")');
    ok(/0\/16/.test(await players()) && !(await page.locator('form[action$="/withdraw"]').count()), 'page: 0/16 and no Leave button');
    await page.reload();
    ok(/FREE TO ENTER/.test(await panel()) && /0\/16/.test(await players()), 'after a reload: still 0/16');
    await page.goto(url + '/tournaments');
    await page.goto(url + '/tournaments/' + tid);
    ok(/FREE TO ENTER/.test(await panel()) && /0\/16/.test(await players()), 'after navigating away and back: still 0/16');
    const d1 = live().tournaments.find((t) => t.id === tid);
    eq([d1.entrants.length, d1.playerIds], [0, []], 'stored: no entrant, no player id');
    await poll();
    ok(bot.edits.some((e) => e.id === tid && e.message.embeds[0].fields.some((f) => f.value === '0 / 16 players')), 'Discord edit: back to 0 / 16');

    // Register again, then the owner starts it: the announcement shows the start.
    await Promise.all([page.waitForURL(/msg=/), page.locator('.td-action button[type=submit]').click()]);
    ok(/YOU ARE REGISTERED/.test(await panel()) && /1\/16/.test(await players()), 'registers again normally');
    await poll();
    const bravoSession = (() => { const d = live(); const s = auth.createSession(d, P[1].id, { ip: '127.0.0.1', userAgent: 'leave-smoke' }); require('fs').writeFileSync(box.dbFile, JSON.stringify(d, null, 2)); return s; })();
    await wait(300);
    await request('POST', '/tournaments/' + tid + '/join', bravoSession, {});
    eq(live().tournaments.find((t) => t.id === tid).entrants.length, 2, 'Bravo joins too: 2/16');
    await poll();
    const started = await request('POST', '/admin/tournaments/' + tid + '/start', sessions.owner, {});
    ok(started.status === 303 && live().tournaments.find((t) => t.id === tid).status === 'running', 'the owner starts it: ' + decodeURIComponent(started.location));
    await poll();
    ok(bot.edits.some((e) => e.id === tid && e.message.embeds[0].fields.some((f) => f.name === 'Start' && /^Started /.test(f.value))), 'Discord edit: the tournament started');
    eq(errors, [], 'no page errors');
  } finally {
    await browser.close();
    await stopServer(server);
    box.cleanup();
  }
  console.log('TokenBlox tournament leave checks passed (' + checks + ' checks)');
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
