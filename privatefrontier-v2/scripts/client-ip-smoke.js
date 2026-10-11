'use strict';
// Real visitor addresses behind Cloudflare and Railway, end to end: boots server.js (in a
// throw-away folder, on the preview dummy data) in Cloudflare mode and sends requests the way
// Cloudflare + Railway would, and the way someone calling the Railway address directly with
// forged headers would. data/ is never touched.
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');

const APP = path.join(__dirname, '..');
const SECRET = 'edge-' + require('crypto').randomBytes(18).toString('hex');
const BOT_KEY = 'client-ip-smoke-bot-key-0123456789abcdef';
const boxes = [], children = new Set();
process.on('exit', () => {
  for (const c of children) try { c.kill(); } catch {}
  for (const b of boxes) { try { fs.unlinkSync(path.join(b, 'node_modules')); } catch {} fs.rmSync(b, { recursive: true, force: true }); }
});
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function makeBox(mutate) {
  const box = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-client-ip-'));
  boxes.push(box);
  for (const item of ['server.js', 'package.json', 'lib', 'public']) fs.cpSync(path.join(APP, item), path.join(box, item), { recursive: true });
  fs.mkdirSync(path.join(box, 'data'));
  fs.symlinkSync(path.join(APP, 'node_modules'), path.join(box, 'node_modules'), 'junction');
  const seeded = require(path.join(APP, 'preview', 'seed.js'))(box);
  if (mutate) mutate(seeded.db, seeded.ids);
  fs.writeFileSync(path.join(box, 'data', 'db.json'), JSON.stringify(seeded.db));
  return { box, ...seeded, dbFile: path.join(box, 'data', 'db.json') };
}

// Stand-ins for Discord and Twitch, loaded into the server (node --require) so the real sign-in
// and link callbacks run with no network. The code "id:<discordId>:<name>" picks who signs in;
// Twitch answers after FAKE_TWITCH_DELAY_MS.
const FAKE_PROVIDERS = `
const json = (status, value) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
globalThis.fetch = async (url, opts = {}) => {
  const u = String(url);
  if (u === 'https://discord.com/api/oauth2/token') return json(200, { access_token: 'tok:' + new URLSearchParams(String(opts.body || '')).get('code'), token_type: 'Bearer' });
  if (u.startsWith('https://discord.com/api/v10/')) {
    const [, discordId, username] = String(opts.headers?.authorization || '').replace(/^Bearer tok:/, '').split(':');
    if (u.endsWith('/users/@me')) return json(200, { id: discordId, username, global_name: username, avatar: null });
    if (/\\/users\\/@me\\/guilds\\/\\d+\\/member$/.test(u)) return json(200, { roles: [], pending: false });
  }
  if (u.startsWith('https://id.twitch.tv/') || u.startsWith('https://api.twitch.tv/')) {
    await new Promise((r) => setTimeout(r, Number(process.env.FAKE_TWITCH_DELAY_MS || 0)));
    if (u === 'https://id.twitch.tv/oauth2/token') return json(200, { access_token: 'tw' });
    if (u === 'https://api.twitch.tv/helix/users') return json(200, { data: [{ id: '777001', login: 'twitchy', display_name: 'Twitchy', profile_image_url: null }] });
  }
  throw new Error('no network in tests: ' + u);
};
`;

async function boot(box, env, { fakeProviders = false } = {}) {
  const port = 4700 + Math.floor(Math.random() * 800);
  if (fakeProviders) fs.writeFileSync(path.join(box, 'fake-providers.js'), FAKE_PROVIDERS);
  const child = spawn(process.execPath, fakeProviders ? ['--require', './fake-providers.js', 'server.js'] : ['server.js'], { cwd: box, stdio: 'ignore', env: { PATH: process.env.PATH, PORT: String(port), NODE_ENV: 'development', PF_QUIET_SECURITY_LOG: '1', PF_EVENT_SAVE_MS: '0', BOT_API_KEY: BOT_KEY, ...env } });
  children.add(child);
  for (let i = 0; i < 80; i++) {
    await wait(200);
    try { if ((await send(port, 'GET', '/healthz')).status === 200) return { port, child }; } catch {}
  }
  throw new Error('server did not start');
}
function stop(child) { children.delete(child); child.kill(); }

function send(port, method, pathname, headers = {}, body = null) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: pathname, agent: false, headers: { ...(body ? { 'content-type': 'application/x-www-form-urlencoded', 'content-length': Buffer.byteLength(body) } : {}), ...headers } }, (res) => {
      let data = ''; res.setEncoding('utf8'); res.on('data', (c) => { data += c; }); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}
const readDb = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const edge = (ip, extra = {}) => ({ 'x-tokenblox-edge': SECRET, 'cf-connecting-ip': ip, 'x-real-ip': '172.68.10.10', ...extra });

async function cloudflareOnly() {
  const { box, sessions, ids, dbFile } = makeBox();
  const { port, child } = await boot(box, { TRUST_PROXY: 'cloudflare', CF_EDGE_SECRET: SECRET, CF_EDGE_REQUIRED: '1', PUBLIC_URL: 'https://tokenblox.example',
    DISCORD_CLIENT_ID: '100000000000000999', DISCORD_CLIENT_SECRET: 'discord-secret', DISCORD_GUILD_ID: '900000000000000001', DISCORD_REDIRECT_URI: 'https://tokenblox.example/auth/discord/callback',
    TWITCH_CLIENT_ID: 'twitch-id', TWITCH_CLIENT_SECRET: 'twitch-secret', X_CLIENT_ID: 'x-id', X_CLIENT_SECRET: 'x-secret' });
  try {
    // Straight to the Railway address: sent to the normal address, or refused.
    const direct = await send(port, 'GET', '/login', { host: 'tokenblox-production.up.railway.app' });
    assert.equal(direct.status, 308); assert.equal(direct.headers.location, 'https://tokenblox.example/login');
    const sameHost = await send(port, 'GET', '/login', { host: 'tokenblox.example' });
    assert.equal(sameHost.status, 403, 'no redirect loop when the Cloudflare rule is missing');
    const forgedPost = await send(port, 'POST', '/logout', { 'cf-connecting-ip': '9.9.9.9' }, 'a=1');
    assert.equal(forgedPost.status, 403, 'a POST around Cloudflare is refused');
    const wrongSecret = await send(port, 'GET', '/login', { host: 'tokenblox.example', 'x-tokenblox-edge': SECRET + 'x', 'cf-connecting-ip': '9.9.9.9' });
    assert.equal(wrongSecret.status, 403, 'a wrong edge secret is refused');
    // TokenBlox Bot and Railway's health check still work without Cloudflare.
    assert.equal((await send(port, 'GET', '/healthz')).status, 200);
    const bot = await send(port, 'GET', '/api/bot/me?discordId=' + ids.vortex.discordId, { authorization: 'Bearer ' + BOT_KEY });
    assert.equal(bot.status, 200, 'the bot API works over the private network');
    const badBot = await send(port, 'GET', '/api/bot/me?discordId=1', { authorization: 'Bearer wrong' });
    assert.equal(badBot.status, 401, 'the bot API still needs its key');
    // Players always arrive through Cloudflare, so sign-in and every callback keep working.
    const host = { host: 'tokenblox.example' };
    const signIn = await send(port, 'GET', '/auth/discord', edge('203.0.113.12', host));
    assert.equal(signIn.status, 303); assert.match(signIn.headers.location, /^https:\/\/discord\.com\/oauth2\/authorize\?/, 'Discord sign-in starts');
    // Login keeps where the guest was going (Create match, a tournament...), only as a path on this site.
    const withNext = await send(port, 'GET', '/auth/discord?next=%2Fmatches%2Fcreate', edge('203.0.113.12', host));
    assert.match([].concat(withNext.headers['set-cookie'] || []).join(' | '), /pf_oauth_next=%2Fmatches%2Fcreate; HttpOnly/, 'Login remembers the intended page');
    for (const bad of ['%2F%2Fevil.example', 'https%3A%2F%2Fevil.example', '%2Flogout']) {
      const r = await send(port, 'GET', '/auth/discord?next=' + bad, edge('203.0.113.12', host));
      assert.match([].concat(r.headers['set-cookie'] || []).join(' | '), /pf_oauth_next=; /, 'Login never returns to ' + decodeURIComponent(bad));
    }
    const discordBack = await send(port, 'GET', '/auth/discord/callback?code=abc&state=nope', edge('203.0.113.12', host));
    assert.equal(discordBack.status, 303); assert.match(decodeURIComponent(discordBack.headers.location), /^\/login\?message=Discord sign-in expired/, 'the Discord callback is handled by the app (not refused)');
    for (const cb of ['/connections/twitch/callback?code=a&state=b', '/connections/x/callback?code=a&state=b']) {
      const r = await send(port, 'GET', cb, edge('203.0.113.12', host));
      assert.equal(r.status, 303); assert.match(r.headers.location, /^\/\?popup=login_required&popupRef=/, cb + ' reaches the app (guests see Login Required, never a forced sign-in)');
    }
    const loggedInCb = await send(port, 'GET', '/connections/twitch/callback?code=a&state=b', edge('203.0.113.12', { ...host, cookie: 'pf_session=' + sessions.player }));
    assert.match(decodeURIComponent(loggedInCb.headers.location || ''), /That Twitch sign-in expired/, 'a signed-in Twitch callback is handled');
    const twStart = await send(port, 'GET', '/connections/twitch/connect?from=settings', edge('203.0.113.12', { ...host, cookie: 'pf_session=' + sessions.player }));
    assert.match(twStart.headers.location || '', /^https:\/\/id\.twitch\.tv\/oauth2\/authorize\?.*redirect_uri=https%3A%2F%2Ftokenblox\.example%2Fconnections%2Ftwitch%2Fcallback/, 'Twitch connect uses the public callback');
    assert.equal((await send(port, 'GET', '/onboarding', edge('203.0.113.12', { ...host, cookie: 'pf_session=' + sessions.player }))).status, 303, 'setup pages are reachable (finished players go on)');
    assert.equal((await send(port, 'HEAD', '/healthz')).status, 200, 'HEAD health checks work too');
    // The edge secret never leaves the server.
    assert.ok(!JSON.stringify(signIn.headers).includes(SECRET) && !String(signIn.body).includes(SECRET));
    // Through our Cloudflare: the visitor's own address is used.
    assert.equal((await send(port, 'GET', '/login', edge('203.0.113.10', { host: 'tokenblox.example' }))).status, 200);
    const csrf = await send(port, 'POST', '/logout', edge('203.0.113.10', { host: 'tokenblox.example', origin: 'https://evil.example' }), 'a=1');
    assert.equal(csrf.status, 403);
    let db = readDb(dbFile);
    assert.ok(db.securityEvents.some((e) => e.type === 'csrf_blocked' && e.ip === '203.0.113.10'), 'events record the real visitor address');
    const page = await send(port, 'GET', '/matches', edge('203.0.113.11', { host: 'tokenblox.example', cookie: 'pf_session=' + sessions.player }));
    assert.equal(page.status, 200);
    db = readDb(dbFile);
    const vortex = db.users.find((u) => u.id === ids.vortex.id);
    assert.equal(vortex.lastIp, '203.0.113.11', 'a player\'s address is their own, not Railway\'s');
    assert.ok(!(vortex.knownIps || []).some((ip) => ip.startsWith('100.64.') || ip === '127.0.0.1'), 'internal addresses are never stored');
  } finally { stop(child); }
}

async function cloudflareWithoutLock() {
  const { box, sessions, ids, dbFile } = makeBox((db) => {
    db.bannedIps = [
      { id: 'ban_internal', ip: '100.64.0.8', userId: 'usr_old', createdAt: new Date().toISOString() },
      { id: 'ban_real', ip: '198.51.100.40', userId: 'usr_old', createdAt: new Date().toISOString() }
    ];
  });
  const { port, child } = await boot(box, { TRUST_PROXY: 'cloudflare', CF_EDGE_SECRET: SECRET });
  try {
    // Forged headers straight at Railway: none of them counts (not even X-Real-IP); the
    // request is the internal hop that delivered it.
    await send(port, 'POST', '/logout', { 'cf-connecting-ip': '9.9.9.9', 'x-real-ip': '198.51.100.20', 'x-forwarded-for': '198.51.100.21', origin: 'https://evil.example' }, 'a=1');
    let db = readDb(dbFile);
    assert.ok(db.securityEvents.some((e) => e.type === 'csrf_blocked' && e.ip === '127.0.0.1'), 'a direct request is the internal hop');
    assert.ok(!db.securityEvents.some((e) => ['9.9.9.9', '198.51.100.20', '198.51.100.21'].includes(e.ip)), 'no forged address is recorded');
    // Framing a victim: failed bot-key attempts sent "as" a victim's address do not block them.
    for (let i = 0; i < 12; i++) await send(port, 'GET', '/api/bot/me?discordId=1', { authorization: 'Bearer wrong', 'x-real-ip': '203.0.113.200', 'cf-connecting-ip': '203.0.113.200' });
    assert.equal((await send(port, 'GET', '/login', edge('203.0.113.200'))).status, 200, 'the victim is not blocked');
    db = readDb(dbFile);
    assert.ok(!db.securityEvents.some((e) => e.ip === '203.0.113.200'), 'nothing is recorded against the victim');
    // Rate limits follow the real visitor: forged headers do not give a fresh budget...
    // (Direct requests all arrive from the internal hop, so guests there share one pool that
    // is 50 times larger than a single visitor's.)
    let last;
    for (let i = 0; i < 20 * 50 + 1; i++) last = await send(port, 'GET', '/auth/discord', { 'cf-connecting-ip': '9.9.9.' + (i % 250), 'x-real-ip': '198.51.100.' + (30 + (i % 200)) });
    assert.equal(last.status, 429, 'changing a forged header does not reset the limit');
    // ...while two real visitors behind Cloudflare each have their own.
    for (let i = 0; i < 21; i++) last = await send(port, 'GET', '/auth/discord', edge('203.0.113.50'));
    assert.equal(last.status, 429);
    assert.notEqual((await send(port, 'GET', '/auth/discord', edge('203.0.113.51'))).status, 429, 'another visitor is not limited by the first one');
    // Bans: an old ban on Railway's internal address blocks nobody; a real address ban works.
    assert.equal((await send(port, 'GET', '/matches', edge('198.51.100.41', { cookie: 'pf_session=' + sessions.player }))).status, 200);
    assert.equal((await send(port, 'GET', '/matches', edge('198.51.100.40', { cookie: 'pf_session=' + sessions.player }))).status, 403, 'a banned real address stays banned');
    assert.equal((await send(port, 'GET', '/matches', { cookie: 'pf_session=' + sessions.player, 'x-real-ip': '198.51.100.40' })).status, 200, 'forging a banned address does nothing');
    assert.equal((await send(port, 'GET', '/matches', { cookie: 'pf_session=' + sessions.rival })).status, 200, 'internal traffic is never caught by an internal-address ban');
    void ids;
  } finally { stop(child); }
}

// Behind a proxy whose visitor addresses are not visible (TRUST_PROXY not set up yet, or the
// Cloudflare header missing), every request comes from one internal address. That address
// must never become one budget for the whole site: signed-in players each get their own, and
// one busy player or guest never locks the others out. Internal addresses are never blocked.
async function sharedProxyAddress() {
  const { box, sessions, dbFile } = makeBox();
  const { port, child } = await boot(box, {});
  try {
    let last;
    for (let i = 0; i < 601; i++) last = await send(port, 'GET', '/no-such-page', { cookie: 'pf_session=' + sessions.player });
    assert.equal(last.status, 429, 'one player still has a page budget');
    assert.equal((await send(port, 'GET', '/matches', { cookie: 'pf_session=' + sessions.rival })).status, 200, 'another player on the same proxy address is not limited');
    assert.equal((await send(port, 'GET', '/login')).status, 200, 'guests on the same proxy address are not limited');
    for (let i = 0; i < 30; i++) await send(port, 'GET', '/no-such-page', { cookie: 'pf_session=' + sessions.player });
    assert.equal((await send(port, 'GET', '/login')).status, 200, 'repeated limits never block the shared address');
    const db = readDb(dbFile);
    assert.ok(!(db.securityEvents || []).some((e) => e.type === 'ip_blocked'), 'no block is reported for an internal address');
  } finally { stop(child); }
}

// Many signed-in players behind one PUBLIC address (a school, a LAN event, a mobile carrier):
// each player has their own request budget, so 30 open match rooms polling for a minute all
// work and the address is never blocked; one player who floods is limited alone. Guests behind
// one address still share its budget and get it blocked by repeated overflow, and a made-up or
// expired session cookie counts as a guest.
async function sharedPublicAddress() {
  const PLAYERS = 30, POLLS = 24; // an open match room polls /live every 2.5 s
  const hash = require(path.join(APP, 'lib', 'auth.js')).hashToken;
  const tokens = [];
  const { box, ids, dbFile } = makeBox((db, seededIds) => {
    const now = Date.now();
    db.matches.find((m) => m.id === seededIds.live1v1).spectatorVisible = true;
    for (let i = 0; i < PLAYERS; i++) {
      const id = 'usr_c' + i.toString(16).padStart(14, '0'), name = 'Crowd' + i;
      db.users.push({ id, username: name, displayName: name, discordId: String(600000000000000000n + BigInt(i)), discordUsername: name.toLowerCase(), isAdmin: false,
        createdAt: new Date(now - 30 * 86400000).toISOString(), onboarding: { completedAt: new Date(now - 29 * 86400000).toISOString(), platform: 'pc', region: 'EU' },
        connections: { roblox: { connected: true, userId: String(8000000 + i), username: name, connectedAt: new Date(now - 29 * 86400000).toISOString(), verifiedVia: 'bloxlink' } }, profileCosmetics: {}, knownIps: [] });
      const token = 'crowd-' + i + '-' + require('crypto').randomBytes(12).toString('hex');
      tokens.push(token);
      db.sessions.push({ id: 'ses_c' + i.toString(16), tokenHash: hash(token), userId: id, ip: null, userAgent: 'smoke', lastSeenAt: new Date(now).toISOString(), createdAt: new Date(now - 86400000).toISOString(), expiresAt: new Date(now + 6 * 86400000).toISOString() });
    }
    // An expired session of a real player: it must count as a guest.
    db.sessions.push({ id: 'ses_expired_smoke', tokenHash: hash('expired-smoke-session-token'), userId: seededIds.vortex.id, ip: null, userAgent: 'smoke', lastSeenAt: new Date(now - 9 * 86400000).toISOString(), createdAt: new Date(now - 10 * 86400000).toISOString(), expiresAt: new Date(now - 86400000).toISOString() });
  });
  const { port, child } = await boot(box, { TRUST_PROXY: 'cloudflare', CF_EDGE_SECRET: SECRET });
  const blockedText = /Too many blocked requests came from your network/;
  try {
    // 30 signed-in players, one match room each, one minute of polling (720 requests, more than
    // one address budget of 600) from one public address: every poll works.
    const SCHOOL = '198.51.100.90';
    const statuses = {};
    const live = '/matches/' + ids.live1v1 + '/live';
    await Promise.all(tokens.map(async (tok) => {
      for (let k = 0; k < POLLS; k++) {
        const r = await send(port, 'GET', live, edge(SCHOOL, { cookie: 'pf_session=' + tok, accept: 'application/json' }));
        statuses[r.status] = (statuses[r.status] || 0) + 1;
      }
    }));
    assert.deepEqual(statuses, { 200: PLAYERS * POLLS }, 'every signed-in player behind one public address gets their own budget: ' + JSON.stringify(statuses));
    assert.equal((await send(port, 'GET', '/login', edge(SCHOOL))).status, 200, 'the shared address is not limited or blocked for guests');

    // One signed-in player floods from a shared public address: only that player is limited.
    const LAN = '198.51.100.91';
    let last;
    for (let i = 0; i < 640; i++) last = await send(port, 'GET', '/no-such-page', edge(LAN, { cookie: 'pf_session=' + tokens[0] }));
    assert.equal(last.status, 429, 'a flooding signed-in player is still limited by their own budget');
    assert.doesNotMatch(last.body, blockedText);
    const mate = await send(port, 'GET', live, edge(LAN, { cookie: 'pf_session=' + tokens[1], accept: 'application/json' }));
    assert.equal(mate.status, 200, 'another signed-in player on the same address is not limited');
    const guest = await send(port, 'GET', '/login', edge(LAN));
    assert.equal(guest.status, 200, 'guests on that address are not limited or blocked by one player');
    assert.equal((await send(port, 'GET', '/matches', edge('203.0.113.91', { cookie: 'pf_session=' + tokens[0] }))).status, 429, 'the budget follows the player, not the address');
    let db = readDb(dbFile);
    assert.ok(!(db.securityEvents || []).some((e) => e.type === 'ip_blocked' && [SCHOOL, LAN].includes(e.ip)), 'no address is blocked because of signed-in players');

    // A made-up session cookie and an expired session count as guests: they share the address's
    // guest budget with a guest that sends no cookie at all.
    const CAFE = '198.51.100.93';
    for (let i = 0; i < 300; i++) last = await send(port, 'GET', '/no-such-page', edge(CAFE, { cookie: 'pf_session=' + require('crypto').randomBytes(16).toString('hex') }));
    assert.notEqual(last.status, 429);
    for (let i = 0; i < 300; i++) last = await send(port, 'GET', '/no-such-page', edge(CAFE, { cookie: 'pf_session=expired-smoke-session-token' }));
    assert.notEqual(last.status, 429);
    assert.equal((await send(port, 'GET', '/login', edge(CAFE))).status, 429, 'forged and expired cookies used up the shared guest budget');

    // Guests behind one public address share its budget, and repeated overflow blocks the
    // address as before (then even a signed-in player there is refused until the block ends).
    const HALL = '198.51.100.92';
    for (let i = 0; i < 600; i++) last = await send(port, 'GET', '/no-such-page', edge(HALL));
    assert.notEqual(last.status, 429);
    const other = await send(port, 'GET', '/login', edge(HALL));
    assert.equal(other.status, 429, 'a second guest on the same address shares the guest budget');
    assert.doesNotMatch(other.body, blockedText);
    for (let i = 0; i < 30; i++) last = await send(port, 'GET', '/login', edge(HALL));
    assert.equal(last.status, 429); assert.match(last.body, blockedText, 'repeated guest overflow blocks the address');
    const signedIn = await send(port, 'GET', live, edge(HALL, { cookie: 'pf_session=' + tokens[2], accept: 'application/json' }));
    assert.equal(signedIn.status, 429); assert.match(signedIn.body, blockedText, 'a blocked address is still refused first, signed in or not');
    db = readDb(dbFile);
    assert.ok((db.securityEvents || []).some((e) => e.type === 'ip_blocked' && e.ip === HALL), 'the guest block is recorded');
  } finally { stop(child); }
}

// Anti-spam cooldowns: repeating the same action too fast is refused with a short message, other
// players are not affected, and the test-only switch never works in production.
async function actionCooldowns() {
  for (const env of [{}, { NODE_ENV: 'production', PF_TEST_NO_COOLDOWNS: '1', LEDGER_SECRET: 'cooldown-test-ledger-secret-0123456789' }]) {
    const { box, sessions, ids } = makeBox();
    const { port, child } = await boot(box, env);
    try {
      const chat = (who, text) => send(port, 'POST', '/matches/' + ids.live1v1 + '/chat', { cookie: 'pf_session=' + sessions[who], referer: 'http://127.0.0.1:' + port + '/matches/' + ids.live1v1, host: '127.0.0.1:' + port, origin: 'http://127.0.0.1:' + port }, 'message=' + encodeURIComponent(text));
      const first = await chat('player', 'gl hf');
      assert.ok(!/Slow%20down/.test(first.headers.location || ''), 'the first message goes through: ' + first.headers.location);
      const second = await chat('player', 'spam');
      assert.match(second.headers.location || '', /^\/matches\/mat_[a-f0-9]+\?msg=Slow%20down/, 'a second message right away is refused (' + (env.NODE_ENV || 'development') + ')');
      // Only match tickets are opened on the website (the rest go to Discord): Jinx played the disputed match.
      const ticket = (n) => send(port, 'POST', '/support', { cookie: 'pf_session=' + sessions.rival, host: '127.0.0.1:' + port, origin: 'http://127.0.0.1:' + port }, 'category=match_issue&matchLink=' + encodeURIComponent('/matches/' + ids.disputed) + '&details=' + encodeURIComponent('Cooldown test ticket number ' + n));
      await ticket(1);
      const again = await ticket(2);
      assert.equal(again.status, 400);
      assert.match(again.body, /You already have an open ticket/, 'only one open ticket at a time');
    } finally { stop(child); }
  }
}

// The real Discord sign-in (fake Discord): staff can sign in again from a network the owner
// banned (everyone else is still refused there), and signing in again from the same browser is
// not reported as a new device. A Twitch link that waits on the network keeps every change saved
// meanwhile, even when the shared data was reloaded during the wait.
async function signInAndLinking() {
  const BANNED = '203.0.113.77';
  const { box, ids, sessions, dbFile } = makeBox((db, seededIds) => {
    db.bannedIps = [{ id: 'ban_signin_smoke', ip: BANNED, userId: seededIds.jinx.id, createdAt: new Date().toISOString() }];
  });
  const { port, child } = await boot(box, { TRUST_PROXY: 'cloudflare', CF_EDGE_SECRET: SECRET,
    DISCORD_CLIENT_ID: '100000000000000999', DISCORD_CLIENT_SECRET: 'discord-secret', DISCORD_GUILD_ID: '900000000000000001', DISCORD_REDIRECT_URI: 'http://127.0.0.1/auth/discord/callback',
    TWITCH_CLIENT_ID: 'twitch-id', TWITCH_CLIENT_SECRET: 'twitch-secret', TWITCH_REDIRECT_URI: 'http://127.0.0.1/connections/twitch/callback', FAKE_TWITCH_DELAY_MS: '1200' }, { fakeProviders: true });
  const signIn = async (who, headers) => {
    const start = await send(port, 'GET', '/auth/discord', headers);
    if (start.status !== 303 || !/^https:\/\/discord\.com\//.test(start.headers.location || '')) return { start, cb: start, token: null };
    const state = new URL(start.headers.location).searchParams.get('state');
    const cb = await send(port, 'GET', '/auth/discord/callback?code=' + encodeURIComponent('id:' + who.discordId + ':' + who.username) + '&state=' + state, { ...headers, cookie: [headers.cookie, 'pf_oauth_state=' + state].filter(Boolean).join('; ') });
    const token = ([].concat(cb.headers['set-cookie'] || []).join('\n').match(/pf_session=([^;]+)/) || [])[1] || null;
    return { start, cb, token };
  };
  const count = (type, userId) => (readDb(dbFile).securityEvents || []).filter((e) => e.type === type && e.userId === userId).reduce((n, e) => n + (e.count || 1), 0);
  const newSignInNotes = (userId) => readDb(dbFile).notifications.filter((n) => n.userId === userId && n.title === 'New sign-in').length;
  try {
    // A banned network: the owner (staff) can still sign in through Discord...
    const ua = { 'user-agent': 'Smoke browser A' };
    const owner = await signIn(ids.admin, edge(BANNED, ua));
    assert.equal(owner.start.status, 303, 'Discord sign-in starts from a banned network');
    assert.equal(owner.cb.status, 303); assert.ok(owner.token && !/^\/login/.test(owner.cb.headers.location || ''), 'staff sign in from a banned network: ' + owner.cb.headers.location);
    // ...a player is still refused there by the callback's own check, and other pages stay closed.
    const player = await signIn(ids.vortex, edge(BANNED, ua));
    assert.equal(player.cb.status, 403); assert.match(player.cb.body, /Access from this network is restricted/); assert.equal(player.token, null);
    assert.ok(count('banned_network_signin', ids.vortex.id) >= 1, 'the refused sign-in is recorded');
    assert.equal((await send(port, 'GET', '/matches', edge(BANNED, ua))).status, 403, 'a banned network still cannot open other pages');

    // Signing in again from the same browser is a known device (no "New sign-in" alert).
    const browser = edge('198.51.100.30', ua);
    const first = await signIn(ids.vortex, browser);
    assert.ok(first.token, 'the player signs in');
    const notesBefore = newSignInNotes(ids.vortex.id);
    const again = await signIn(ids.vortex, { ...browser, cookie: 'pf_session=' + first.token });
    assert.ok(again.token && again.token !== first.token, 'a new session replaces the old one');
    assert.equal(newSignInNotes(ids.vortex.id), notesBefore, 'the same browser signing in again is not a new device');
    const staffBrowser = edge('198.51.100.31', ua);
    const s1 = await signIn(ids.admin, staffBrowser);
    const newBefore = count('staff_signin_new_device', ids.admin.id), knownBefore = count('staff_signin', ids.admin.id);
    await signIn(ids.admin, { ...staffBrowser, cookie: 'pf_session=' + s1.token });
    assert.equal(count('staff_signin_new_device', ids.admin.id), newBefore, 'staff signing in again from the same browser raise no new-device event');
    assert.equal(count('staff_signin', ids.admin.id), knownBefore + 1);

    // Twitch link: while the callback waits on Twitch, a failing POST drops the shared data and
    // another player saves a change. The callback must not write its old copy over that change.
    const vortex = { cookie: 'pf_session=' + sessions.player };
    const startLink = await send(port, 'GET', '/connections/twitch/connect', vortex);
    const state = new URL(startLink.headers.location).searchParams.get('state');
    const link = decodeURIComponent(([].concat(startLink.headers['set-cookie'] || []).join('\n').match(/pf_link=([^;]+)/) || [])[1] || '');
    const callback = send(port, 'GET', '/connections/twitch/callback?code=abc&state=' + state, { cookie: vortex.cookie + '; pf_link=' + encodeURIComponent(link) });
    await wait(300);
    assert.equal((await send(port, 'POST', '/api/bot/support/create', { authorization: 'Bearer ' + BOT_KEY, 'content-type': 'application/json' }, '{not json')).status, 400);
    const saved = await send(port, 'POST', '/settings/notifications', { cookie: 'pf_session=' + sessions.rival }, 'support=1');
    assert.match(decodeURIComponent(saved.headers.location || ''), /Notification preferences saved/);
    const done = await callback;
    assert.match(decodeURIComponent(done.headers.location || ''), /Twitch account @twitchy connected/);
    const db = readDb(dbFile);
    assert.equal(db.users.find((u) => u.id === ids.jinx.id).notificationPreferences.matches, false, 'a change saved during the Twitch wait is kept');
    assert.ok(db.users.find((u) => u.id === ids.vortex.id).connections.twitch.connected, 'the Twitch account is linked');
  } finally { stop(child); }
}

// Requests that only scanners or hand-made clients send: a player whose username is also a
// scanner word ("Actuator") keeps a working profile, a broken Host header is a 400 (never a
// server error), and made-up session cookies share their network's limit on waiting actions.
async function oddRequests() {
  const { box, sessions, dbFile } = makeBox((db) => { db.users.find((u) => u.username === 'Kaiju').username = 'Actuator'; });
  const { port, child } = await boot(box, { TRUST_PROXY: 'cloudflare', CF_EDGE_SECRET: SECRET });
  try {
    const player = edge('198.51.100.70', { cookie: 'pf_session=' + sessions.player });
    for (let i = 0; i < 15; i++) for (const p of ['/players/Actuator', '/api/players/Actuator/card']) assert.equal((await send(port, 'GET', p, player)).status, 200, p + ' opens');
    assert.equal((await send(port, 'GET', '/matches', player)).status, 200, 'viewing that profile never blocks the viewer');
    assert.equal((await send(port, 'GET', '/actuator/health')).status, 404, 'scanner paths are still refused');
    const raw = (head) => new Promise((resolve) => {
      const s = require('net').connect(port, '127.0.0.1');
      let d = '';
      s.on('data', (c) => { d += c; });
      s.on('close', () => resolve(d.split('\r\n')[0]));
      s.on('error', () => resolve(d.split('\r\n')[0]));
      s.write(head);
    });
    for (const host of ['bad host', 'x:99999', '[::1']) assert.match(await raw('GET /login HTTP/1.1\r\nHost: ' + host + '\r\nConnection: close\r\n\r\n'), / 400 /, 'a broken Host header (' + host + ') is a bad request');
    assert.equal((await send(port, 'GET', '/login')).status, 200, 'the site keeps working');
    // Slow actions (the body never finishes) hold a waiting slot: one network gets 10 at most,
    // with or without made-up session cookies.
    const slow = (cookie) => new Promise((resolve) => {
      const s = require('net').connect(port, '127.0.0.1');
      const t = setTimeout(() => { resolve({ admitted: true, s }); }, 1500);
      s.on('data', (d) => { clearTimeout(t); resolve({ admitted: false, status: String(d).split('\r\n')[0], s }); });
      s.on('error', () => {});
      s.write('POST /matches/create HTTP/1.1\r\nHost: 127.0.0.1:' + port + '\r\nContent-Type: application/x-www-form-urlencoded\r\nContent-Length: 1000\r\n' + (cookie ? 'Cookie: pf_session=' + cookie + '\r\n' : '') + '\r\nmode=1v1');
    });
    const made = await Promise.all(Array.from({ length: 15 }, () => slow(require('crypto').randomBytes(16).toString('hex'))));
    for (const r of made) r.s.destroy();
    assert.equal(made.filter((r) => r.admitted).length, 10, 'made-up cookies do not get extra waiting slots');
    assert.ok(made.filter((r) => !r.admitted).every((r) => / 429 /.test(r.status)), 'the rest are told to wait');
    const db = readDb(dbFile);
    assert.ok(!(db.securityEvents || []).some((e) => e.type === 'error_burst'), 'no server-error alert');
  } finally { stop(child); }
}

// A country where the owner switched the website off (verified Cloudflare country): only the
// wallet page, the withdrawal steps and balance corrections stay open there, not tips, gift card
// redeem, buying or order pages. Kinguin's webhook (its own secret) is not a visitor.
async function siteBlockedCountry() {
  const { box, sessions } = makeBox((db, ids) => {
    db.settings.countries = { byCountry: { FR: { site: false } } };
    db.finance = db.finance || {};
    db.finance.adjustments = [...(db.finance.adjustments || []), { id: 'adj_0123456789abcdef', userId: ids.vortex.id, balanceType: 'tokens', direction: 'debit', amountCents: 500, appliedCents: 500, reasonCode: 'other', reasonText: 'Client IP smoke correction', status: 'done', byUserId: ids.admin.id, createdAt: new Date().toISOString() }];
  });
  const kinguinSecret = 'client-ip-smoke-kinguin-secret-0123456789';
  const { port, child } = await boot(box, { TRUST_PROXY: 'cloudflare', CF_EDGE_SECRET: SECRET, KINGUIN_WEBHOOK_SECRET: kinguinSecret });
  try {
    const fr = edge('198.51.100.80', { 'cf-ipcountry': 'FR', cookie: 'pf_session=' + sessions.player });
    assert.equal((await send(port, 'GET', '/matches', fr)).status, 451);
    assert.equal((await send(port, 'GET', '/wallet', fr)).status, 200, 'the wallet page stays open');
    const adj = await send(port, 'GET', '/wallet/adjustments/adj_0123456789abcdef', fr);
    assert.ok(adj.status === 200 && adj.body.includes('action="/support"'), 'the balance correction page and its appeal form stay open (' + adj.status + ')');
    assert.equal((await send(port, 'GET', '/wallet/orders/ord_0123456789abcdef', fr)).status, 451, 'order pages are closed in a blocked country');
    const hook = edge('198.51.100.81', { 'cf-ipcountry': 'FR', 'content-type': 'application/json', 'x-event-name': 'order.status', 'x-event-secret': kinguinSecret });
    assert.equal((await send(port, 'POST', '/api/kinguin/webhook', hook, JSON.stringify({ orderId: 'K1', orderExternalId: 'kgo_0000000000000000', status: 'completed', updatedAt: '2026-10-11T00:00:00+00:00' }))).status, 204, 'a Kinguin webhook from a blocked country still arrives');
    for (const p of ['/wallet/withdraw', '/wallet/payout-method']) assert.notEqual((await send(port, 'POST', p, fr, 'amount=1')).status, 451, p + ' stays open');
    for (const p of ['/wallet/tip', '/wallet/redeem', '/wallet/buy', '/wallet/token-request']) assert.equal((await send(port, 'POST', p, fr, 'code=x')).status, 451, p + ' is closed in a blocked country');
    assert.equal((await send(port, 'GET', '/walletx', fr)).status, 451);
  } finally { stop(child); }
}

(async () => {
  await cloudflareOnly();
  await cloudflareWithoutLock();
  await sharedProxyAddress();
  await sharedPublicAddress();
  await actionCooldowns();
  await signInAndLinking();
  await oddRequests();
  await siteBlockedCountry();
  console.log('TokenBlox client IP tests passed');
})().catch((err) => {
  console.error(err);
  process.exitCode = 1;
  for (const c of children) try { c.kill(); } catch {}
});
