'use strict';
// Full-site render test. Boots the real server.js on the preview dummy data inside a
// throwaway folder, then opens every major page as a guest, a player and an admin, and runs
// a few end-to-end flows (gift card redeem, notifications, TokenBlox Bot sync endpoints).
// It fails on an unexpected status code, a server error, a missing app shell, or visible
// text that means a template broke ("undefined", "NaN", "[object Object]", "Invalid Date").
// The real data/db.json is never touched.
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');

const APP = path.join(__dirname, '..');
const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-site-smoke-'));
const PORT = 3900 + Math.floor(Math.random() * 900);
const BOT_KEY = 'site-smoke-bot-key';
const LEDGER_SECRET = 'site-smoke-ledger-secret-' + Date.now();
const EDGE_SECRET = 'site-smoke-edge-secret-' + Date.now(); // stands in for Cloudflare (country checks)
process.env.LEDGER_SECRET = LEDGER_SECRET; // same seal key as the server, for the ledger check
let child = null;

function cleanup() {
  if (child && !child.killed) child.kill();
  const link = path.join(SANDBOX, 'node_modules');
  try { fs.unlinkSync(link); } catch { try { fs.rmdirSync(link); } catch {} }
  try { fs.rmSync(SANDBOX, { recursive: true, force: true }); } catch {}
}
process.on('exit', cleanup);

for (const item of ['server.js', 'package.json', 'lib', 'public']) fs.cpSync(path.join(APP, item), path.join(SANDBOX, item), { recursive: true });
fs.mkdirSync(path.join(SANDBOX, 'data'), { recursive: true });
fs.symlinkSync(path.join(APP, 'node_modules'), path.join(SANDBOX, 'node_modules'), 'junction');

const store = require(path.join(SANDBOX, 'lib', 'store.js'));
const dbFile = path.resolve(store.DB_FILE);
assert.ok(dbFile.startsWith(SANDBOX + path.sep), 'the smoke test must only ever write inside its sandbox');
const { db, sessions, ids } = require(path.join(APP, 'preview', 'seed.js'))(SANDBOX);
// VIP players may have up to 6 unfinished matches here, so the flows below can create several.
db.settings.shop = { ...(db.settings.shop || {}), vipMatchLimit: 6 };
// These page and flow checks spend the dummy (legacy) balances, so legacy Tokens are unfrozen
// here. The backed flow (buy → play → win → withdraw) is tested over HTTP in workflow-smoke.js.
db.settings.finance = { ...(db.settings.finance || {}), legacyTokensUsable: true };
{
  const jinx = db.users.find((u) => u.id === ids.jinx.id);
  jinx.connections = jinx.connections || {};
  jinx.connections.twitch = { connected: true, userId: '7001', username: 'jinx_streams', displayName: 'Jinx', profileUrl: 'https://twitch.tv/jinx_streams', connectedAt: new Date().toISOString(), verifiedVia: 'oauth' };
  jinx.connections.x = { connected: true, userId: '7002', username: 'JinxOnX', displayName: 'Jinx', profileUrl: 'https://x.com/JinxOnX', connectedAt: new Date().toISOString(), verifiedVia: 'oauth' };
}

// Players stay signed in (lib/auth.js): inactivity is never a reason to sign them out. A session
// made under the old rules (a 24-hour expiry, signed in 30 hours ago, quiet for 10 minutes) and one
// quiet for 30 days must both still work and be renewed for 400 days, with their cookie.
const renewToken = require(path.join(SANDBOX, 'lib', 'auth.js')).createSession(db, ids.vortex.id, {});
Object.assign(db.sessions.at(-1), { createdAt: new Date(Date.now() - 30 * 3600000).toISOString(), presentAt: new Date(Date.now() - 10 * 60000).toISOString(), expiresAt: new Date(Date.now() + 5 * 60000).toISOString() });
const idleToken = require(path.join(SANDBOX, 'lib', 'auth.js')).createSession(db, ids.vortex.id, {});
Object.assign(db.sessions.at(-1), { createdAt: new Date(Date.now() - 31 * 86400000).toISOString(), presentAt: new Date(Date.now() - 30 * 86400000).toISOString(), lastSeenAt: new Date(Date.now() - 30 * 86400000).toISOString(), expiresAt: new Date(Date.now() + 369 * 86400000).toISOString() });
// Jinx's locker holds items of every rarity, out of order: Customize must list them from the
// lowest rarity to the highest.
Object.assign(db.users.find((u) => u.id === ids.jinx.id), { ownedAvatars: ['myth_phoenix', 'blox_king', 'gold_core', 'blox_classic', 'starter_cap', 'blox_pirate'], ownedBorders: ['galaxy', 'myth_storm', 'steel', 'aurora'] });
const logoutToken = require(path.join(SANDBOX, 'lib', 'auth.js')).createSession(db, ids.vortex.id, {});
// A second owner session that never enters a two-step code: actions that need a fresh code are
// refused there even after the owner turned codes on (security review, October 2026).
sessions.adminNoCode = require(path.join(SANDBOX, 'lib', 'auth.js')).createSession(db, ids.admin.id, { ip: '127.0.0.1', userAgent: 'smoke' });
// Players a staff member will ban or suspend (their sessions must end at once).
for (const [who, username, discordId] of [['banned', 'BanTarget', '100000000000009101'], ['suspended', 'SuspendTarget', '100000000000009102'], ['later', 'LaterLinker', '100000000000009103']]) {
  const u = { id: 'usr_ba5e' + discordId.slice(-4), username, displayName: username, discordId, discordUsername: username.toLowerCase(), isAdmin: false, createdAt: new Date().toISOString(), onboarding: { completedAt: new Date().toISOString(), grandfatheredAt: new Date().toISOString() }, connections: {} };
  db.users.push(u);
  sessions[who] = require(path.join(SANDBOX, 'lib', 'auth.js')).createSession(db, u.id, { ip: '127.0.0.1', userAgent: 'smoke' });
  ids[who] = u;
}

// Older versions saved per-request page values into player records on every visit (and shared
// the maintenance settings object with them). A record written that way must be cleaned up.
Object.assign(db.users.find((u) => u.id === ids.vortex.id), { balanceCents: 999999, unreadNotificationsCount: 7, unreadMatchCount: 3, unreadSupportCount: 2, unreadTeamCount: 1, platformMaintenance: { enabled: false, message: 'stale copy' } });

// New players who have not finished account setup yet (mandatory setup is already live, so
// they are not grandfathered). Rookie is verified with Bloxlink, Fresh is not, and Bloxlink
// fails for Stormy.
db.settings.setupGateV1 = true;
const NEWBIES = { rookie: ['Rookie', '100000000000009001'], fresh: ['FreshFace', '100000000000009002'], stormy: ['Stormy', '100000000000009003'] };
for (const [who, [username, discordId]] of Object.entries(NEWBIES)) {
  const u = { id: 'usr_newbie' + discordId.slice(-4), username, displayName: username, discordId, discordUsername: username.toLowerCase(), isAdmin: false, createdAt: new Date().toISOString(), starterCreditAt: new Date().toISOString(), onboarding: { completedAt: null }, connections: {} };
  db.users.push(u);
  const e = store.appendLedger(db, { legacySeed: true, userId: u.id, amountCents: 10000, type: 'test_credit', note: 'Starting test balance' });
  delete e.seal; // the server seals the whole dummy ledger on its first load
  sessions[who] = require(path.join(SANDBOX, 'lib', 'auth.js')).createSession(db, u.id, { ip: '127.0.0.1', userAgent: 'smoke' });
  ids[who] = u;
}

// Jinx starts with Roblox linked (actions need it); the Bloxlink flow below disconnects and
// links it again.
db.users.find((u) => u.id === ids.jinx.id).connections.roblox = { connected: true, userId: '55501', username: 'JinxBlox', profileUrl: 'https://www.roblox.com/users/55501/profile', connectedAt: new Date().toISOString(), verifiedVia: 'bloxlink' };
// Players go by their Roblox username once Roblox is linked (the server does the same on start).
{
  const { useRobloxName } = require(path.join(SANDBOX, 'lib', 'connections.js'));
  for (const u of db.users) useRobloxName(db, u);
  for (const v of Object.values(ids)) if (v && v.id) { const u = db.users.find((x) => x.id === v.id); if (u) v.username = u.username; }
}

// A stand-in for api.blox.link and the Roblox APIs, so Roblox linking can be tested offline.
const BLOXLINK_KEY = 'site-smoke-bloxlink-key';
const GUILD_ID = '900000000000000001';
const bloxlinkCalls = [];
const fakeApis = http.createServer((req, res) => {
  const reply = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
  const m = req.url.match(/^\/v4\/public\/guilds\/(\d+)\/discord-to-roblox\/(\d+)$/);
  if (m) {
    bloxlinkCalls.push({ guild: m[1], discordId: m[2], key: req.headers.authorization });
    if (req.headers.authorization !== BLOXLINK_KEY || m[1] !== GUILD_ID) return reply(401, { error: 'Unauthorized' });
    if (m[2] === ids.jinx.discordId) return reply(200, { robloxID: '55501', resolved: {} });
    if (m[2] === ids.admin.discordId) return reply(200, { robloxID: String(ids.vortex.connections?.roblox?.userId || '4412093381'), resolved: {} });
    if (m[2] === NEWBIES.rookie[1]) return reply(200, { robloxID: '66601', resolved: {} });
    if (m[2] === NEWBIES.stormy[1]) return reply(500, { error: 'Internal error' });
    return reply(404, { error: 'User not found' });
  }
  const u = req.url.match(/^\/v1\/users\/(\d+)$/);
  if (u) return reply(200, { id: Number(u[1]), name: u[1] === '55501' ? 'JinxBlox' : u[1] === '66601' ? 'RookieRBX' : 'VortexRBX', displayName: 'Roblox ' + u[1], created: '2019-05-01T00:00:00Z' });
  if (req.url.startsWith('/v1/users/avatar-headshot')) return reply(200, { data: [{ imageUrl: 'https://tr.rbxcdn.com/smoke/150/150/AvatarHeadshot/Png' }] });
  reply(404, {});
});
// The fake Bloxlink/Roblox API gets a free port from the system (a fixed offset could collide
// with another test server and look like a network failure).
let FAKE_PORT = 0;
fs.writeFileSync(dbFile, JSON.stringify(db, null, 2));

function request(method, pathname, { who = null, form = null, json = null, headers = {}, delayBodyMs = 0 } = {}) {
  return new Promise((resolve, reject) => {
    const body = form ? new URLSearchParams(form).toString() : json ? JSON.stringify(json) : null;
    const req = http.request({
      host: '127.0.0.1', port: PORT, method, path: pathname,
      headers: {
        ...(who ? { cookie: 'pf_session=' + sessions[who] } : {}),
        ...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}),
        ...(json ? { 'content-type': 'application/json' } : {}),
        ...(body ? { 'content-length': Buffer.byteLength(body) } : {}),
        ...headers
      }
    }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on('error', reject);
    if (delayBodyMs) {
      req.flushHeaders();
      setTimeout(() => req.end(body || undefined), delayBodyMs);
      return;
    }
    if (body) req.write(body);
    req.end();
  });
}

async function waitForServer() {
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    try { if ((await request('GET', '/login')).status === 200) return; } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('server did not start on port ' + PORT);
}

function visibleText(html) {
  return html.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ');
}

const problems = [];
let pagesChecked = 0, flowsRun = 0;
async function page(who, pathname, expected = 200, check = null) {
  pagesChecked++;
  const res = await request('GET', pathname, { who });
  const label = (who || 'guest') + ' GET ' + pathname;
  if (res.status !== expected) { problems.push(`${label}: expected ${expected}, got ${res.status}${res.headers.location ? ' → ' + res.headers.location : ''}`); return res; }
  if (res.status === 200 && String(res.headers['content-type'] || '').includes('text/html')) {
    const text = visibleText(res.body);
    const broken = text.match(/\bundefined\b|\bNaN\b|\[object Object\]|Invalid Date/);
    if (broken) problems.push(`${label}: visible "${broken[0]}" near "${text.slice(Math.max(0, broken.index - 60), broken.index + 40).replace(/\s+/g, ' ').trim()}"`);
    // Fragments (the live attention list, a player's tools on Admin → Players) have no page shell.
    if (who && pathname !== '/admin/live' && !/^\/admin\/players\/[^/]+\/tools(\?|$)/.test(pathname) && !res.body.includes('class="sidebar"')) problems.push(`${label}: missing the signed-in app shell`);
    // Content-Security-Policy: every inline script carries this response's nonce, and the
    // template marker never leaks into the page.
    const policy = String(res.headers['content-security-policy'] || '');
    const nonce = (policy.match(/'nonce-([^']+)'/) || [])[1];
    if (pathname !== '/admin/live') {
      if (!nonce) problems.push(`${label}: no Content-Security-Policy nonce`);
      for (const tag of res.body.match(/<script\b[^>]*>/gi) || []) {
        if (/\bsrc=|application\/json/i.test(tag)) continue;
        if (!tag.includes('nonce="' + nonce + '"')) { problems.push(`${label}: inline script without the page nonce: ${tag.slice(0, 80)}`); break; }
      }
      if (/pfcsp[0-9a-f]{8}/.test(res.body)) problems.push(`${label}: CSP template marker leaked into the page`);
      if (/ on(click|change|submit|load|error)=/i.test(res.body)) problems.push(`${label}: inline event handler attribute (blocked by the CSP)`);
    }
  }
  if (check) {
    try { check(res); } catch (err) { problems.push(`${label}: ${err.message}`); }
  }
  return res;
}

(async () => {
  await new Promise((resolve, reject) => { fakeApis.once('error', reject); fakeApis.listen(0, '127.0.0.1', resolve); });
  FAKE_PORT = fakeApis.address().port;
  child = spawn(process.execPath, ['server.js'], {
    cwd: SANDBOX,
    stdio: ['ignore', 'ignore', 'pipe'],
    env: {
      PATH: process.env.PATH, NODE_ENV: 'development', PORT: String(PORT), BOT_API_KEY: BOT_KEY, LEDGER_SECRET, PF_QUIET_SECURITY_LOG: '1', PF_TEST_NO_COOLDOWNS: '1', CF_EDGE_SECRET: EDGE_SECRET, TESTPAY_WEBHOOK_SECRET: 'site-smoke-testpay-secret-0001',
      PUBLIC_URL: 'http://127.0.0.1:' + PORT,
      X_CLIENT_ID: 'site-smoke-x', X_CLIENT_SECRET: 'site-smoke-x-secret',
      TWITCH_CLIENT_ID: 'site-smoke-twitch', TWITCH_CLIENT_SECRET: 'site-smoke-twitch-secret',
      BLOXLINK_API_KEY: BLOXLINK_KEY, DISCORD_GUILD_ID: GUILD_ID,
      BLOXLINK_API_BASE: 'http://127.0.0.1:' + FAKE_PORT, ROBLOX_API_BASE: 'http://127.0.0.1:' + FAKE_PORT,
      // Release B2-0: `npm run test:appstore:shadow` runs this suite with change tracking checked.
      ...(process.env.PF_APPSTORE_SHADOW ? { PF_APPSTORE_SHADOW: process.env.PF_APPSTORE_SHADOW, PF_APPSTORE_SHADOW_REPORT: process.env.PF_APPSTORE_SHADOW_REPORT || '' } : {})
    }
  });
  let serverErrors = '';
  child.stderr.on('data', (d) => { serverErrors += d; });
  await waitForServer();

  // ---- Guest
  // The sign-in page no longer shows the decorative "System online" pill.
  await page(null, '/login', 200, (r) => assert.doesNotMatch(r.body, /system online|sys-pill/i));
  await page(null, '/dashboard', 303);
  await page(null, '/admin', 303);
  // No sign-in wall: guests see the site at once, with one Login button (Discord) in the top bar,
  // and can browse tournaments and the leaderboard. Everything else asks them to log in.
  await page(null, '/', 200, (r) => { assert.match(r.body, /class="button discord-login"[^>]*href="\/auth\/discord"/); assert.equal((r.body.match(/<span>Login<\/span>/g) || []).length, 1, 'one Login button in the top bar'); assert.match(r.body, /data-guest="1"/); assert.doesNotMatch(r.body, /data-signed-in/); assert.match(r.body, /href="\/tournaments"/); assert.match(r.body, /\/app\.js\?v=/); assert.doesNotMatch(r.body, /topbar-social/, 'no social icons until the owner adds real links'); });
  await page(null, '/tournaments', 200, (r) => assert.match(r.body, /data-guest="1"/));
  await page(null, '/tournaments?tab=past', 200);
  await page(null, '/tournaments/' + ids.tournament, 200, (r) => assert.doesNotMatch(r.body, /YOU ARE REGISTERED|Leave tournament/));
  await page(null, '/leaderboard', 200);
  for (const p of ['/matches', '/matches/create', '/wallet', '/profile', '/settings', '/history', '/players/' + ids.vortex.username, '/matches/' + ids.live1v1, '/admin/finance']) {
    const r = await request('GET', p);
    if (r.status !== 303 || !String(r.headers.location || '').startsWith('/?popup=login_required&popupRef=' + encodeURIComponent(p))) problems.push('guest ' + p + ' must stay restricted and show Login Required: ' + r.status + ' ' + r.headers.location);
  }
  {
    const fromLb = await request('GET', '/matches/create', { headers: { referer: 'http://127.0.0.1:' + PORT + '/leaderboard' } });
    if (fromLb.headers.location !== '/leaderboard?popup=login_required&popupRef=%2Fmatches%2Fcreate') problems.push('the Login Required pop-up opens on the page the guest was on: ' + fromLb.headers.location);
    const guestJoin = await request('POST', '/tournaments/' + ids.tournament + '/join', { form: {}, headers: { referer: 'http://127.0.0.1:' + PORT + '/tournaments/' + ids.tournament } });
    if (!String(guestJoin.headers.location || '').startsWith('/tournaments/' + ids.tournament + '?popup=login_required')) problems.push('guests cannot join tournaments: ' + guestJoin.headers.location);
    const guestApi = await request('GET', '/api/search/players?q=a', { headers: { accept: 'application/json' } });
    if (guestApi.status !== 401 || !/login_required/.test(guestApi.body)) problems.push('guest API calls get 401 Login Required: ' + guestApi.status);
    const guestPresence = await request('POST', '/session/presence', { headers: { accept: 'application/json' } });
    if (guestPresence.status !== 401) problems.push('presence never creates a session: ' + guestPresence.status);
  }
  await page(null, '/this-page-does-not-exist', 404, (r) => assert.match(r.body, /Page not found/));
  // Legal pages and rules are linked from every footer and readable without signing in.
  await page(null, '/terms', 200, (r) => { assert.match(r.body, /law of England and Wales/); assert.match(r.body, /18 years old/); });
  await page(null, '/privacy', 200, (r) => assert.match(r.body, /tokenbloxcontact@gmail\.com/));
  await page(null, '/rules', 200, (r) => { assert.match(r.body, /designated host&#039;s Roblox private server/); assert.match(r.body, /<h3>Game rules<\/h3>/); });

  // Session presence: a tab someone is using keeps the session alive (lib/auth.js).
  {
    const r = await request('POST', '/session/presence', { who: 'player', headers: { accept: 'application/json' } });
    if (r.status !== 200) problems.push('the presence heartbeat works for a signed-in player: ' + r.status);
    const renew = await request('POST', '/session/presence', { headers: { cookie: 'pf_session=' + renewToken, accept: 'application/json' } });
    const cookie = String(renew.headers['set-cookie'] || '');
    if (renew.status !== 200 || !/pf_session=/.test(cookie) || !/Max-Age=34560000/.test(cookie) || !/HttpOnly/.test(cookie) || !/SameSite=Lax/.test(cookie)) problems.push('a visit renews an old-rules player session and its cookie for 400 days: ' + renew.status + ' ' + cookie);
    const page30h = await request('GET', '/matches', { headers: { cookie: 'pf_session=' + renewToken, accept: 'text/html' } });
    if (page30h.status !== 200 || !/data-signed-in="1"/.test(page30h.body)) problems.push('a player signed in 30 hours ago is still signed in: ' + page30h.status);
    // Quiet for 30 days, then a plain page load (no heartbeat): still signed in, session and cookie renewed.
    const idle = await request('GET', '/matches', { headers: { cookie: 'pf_session=' + idleToken, accept: 'text/html' } });
    const idleCookie = String(idle.headers['set-cookie'] || '');
    if (idle.status !== 200 || !/data-signed-in="1"/.test(idle.body) || !/Max-Age=34560000/.test(idleCookie)) problems.push('a player away for 30 days is still signed in and renewed: ' + idle.status + ' ' + idleCookie);
    let idleSaved = false;
    for (let i = 0; i < 50 && !idleSaved; i++) {
      const d = JSON.parse(fs.readFileSync(dbFile, 'utf8')), hash = require('crypto').createHash('sha256').update(idleToken).digest('hex');
      const saved = d.sessions.find((x) => x.tokenHash === hash);
      idleSaved = Boolean(saved && Date.parse(saved.expiresAt) > Date.now() + 399 * 86400000);
      if (!idleSaved) await new Promise((r) => setTimeout(r, 200));
    }
    if (!idleSaved) problems.push('the renewed session expiry is saved');
    // Logout ends the session at once and clears the cookie.
    const out = await request('POST', '/logout', { headers: { cookie: 'pf_session=' + logoutToken } });
    if (!/pf_session=;[^,]*Max-Age=0/.test(String(out.headers['set-cookie'] || ''))) problems.push('logout clears the session cookie: ' + out.headers['set-cookie']);
    { const r3 = await request('GET', '/matches', { headers: { cookie: 'pf_session=' + logoutToken, accept: 'text/html' } }); if (/data-signed-in="1"/.test(r3.body)) problems.push('logout must end the session'); }
    await page('player', '/matches', 200, (r2) => { assert.match(r2.body, /data-signed-in="1"/); assert.doesNotMatch(r2.body, /discord-login/); });
    // A ban or a suspension ends the player's sessions at once.
    for (const who of ['banned', 'suspended']) { const r3 = await request('GET', '/matches', { who, headers: { accept: 'text/html' } }); if (r3.status !== 200 || !/data-signed-in="1"/.test(r3.body)) problems.push(who + ' target starts signed in: ' + r3.status); }
    await request('POST', '/admin/users/' + ids.banned.id + '/ban', { who: 'admin', form: { reason: 'Session test ban' } });
    await request('POST', '/admin/users/' + ids.suspended.id + '/standing', { who: 'admin', form: { standing: 'suspended', reason: 'Session test suspension', durationHours: '24' } });
    for (const who of ['banned', 'suspended']) { const r3 = await request('GET', '/matches', { who, headers: { accept: 'text/html' } }); if (/data-signed-in="1"/.test(r3.body)) problems.push('a ' + (who === 'banned' ? 'ban' : 'suspension') + ' must end the player session'); }
    { const d = JSON.parse(fs.readFileSync(dbFile, 'utf8')); for (const who of ['banned', 'suspended']) if (d.sessions.some((x) => x.userId === ids[who].id)) problems.push('the ' + who + ' player has no stored sessions left'); }
  }
  // Tournament results in match history are display only: red -0.00 for a defeat, green + for a
  // victory, and nothing in the ledger changes.
  {
    const ledgerBefore = JSON.stringify(JSON.parse(fs.readFileSync(dbFile, 'utf8')).ledger);
    const d0 = JSON.parse(fs.readFileSync(dbFile, 'utf8'));
    const mine = d0.matches.filter((m) => (m.tournamentId || m.source === 'tournament') && m.status === 'settled' && Date.now() - Date.parse(m.settledAt || m.createdAt || 0) < 86400000 && [m.creatorId, m.joinerId, ...(m.creatorPlayerIds || []), ...(m.joinerPlayerIds || [])].includes(ids.vortex.id));
    const wonAny = mine.some((m) => (m.winnerPlayerIds || [m.winnerId]).includes(ids.vortex.id)), lostAny = mine.some((m) => !(m.winnerPlayerIds || [m.winnerId]).includes(ids.vortex.id));
    if (!mine.length) problems.push('the test data should include tournament matches for the player');
    await page('player', '/history', 200, (r) => {
      if (lostAny) assert.match(r.body, /<span class="match-row-tag lost">Defeat<\/span><span class="match-row-net down">-0\.00<\/span>/, 'tournament defeat: red -0.00');
      if (wonAny) assert.match(r.body, /<span class="match-row-tag won">Victory<\/span><span class="match-row-net up">\+\d+\.\d\d<\/span>/, 'tournament victory: green +winnings');
    });
    if (JSON.stringify(JSON.parse(fs.readFileSync(dbFile, 'utf8')).ledger) !== ledgerBefore) problems.push('the match history display must never change the ledger');
  }
  // Social links: nothing until the owner saves a real https link; then an icon next to Login.
  {
    const smsg = (r) => decodeURIComponent(String(r.headers.location || '').replace(/^[^?]*\?msg=/, '').replace(/#.*$/, ''));
    const bad = await request('POST', '/admin/platform/social', { who: 'admin', form: { discord: 'javascript:alert(1)' } });
    if (!/full https:\/\/ link/.test(smsg(bad))) problems.push('only https social links are accepted: ' + smsg(bad));
    const mod = await request('POST', '/admin/platform/social', { who: 'mod', form: { discord: 'https://discord.gg/example' } });
    if (mod.status === 303 && /saved/.test(smsg(mod))) problems.push('only the owner can change the social links');
    const ok = await request('POST', '/admin/platform/social', { who: 'admin', form: { discord: 'https://discord.gg/tokenblox', x: '' } });
    if (!/saved/.test(smsg(ok))) problems.push('the owner can save social links: ' + smsg(ok));
    await page(null, '/', 200, (r) => { assert.match(r.body, /topbar-social[\s\S]*href="https:\/\/discord\.gg\/tokenblox"[^>]*rel="noopener noreferrer"/); assert.doesNotMatch(r.body, /social-x/); });
    // The Kinguin page (Wallet → Buy → Additional payment options): owner only, kinguin.net only.
    const badK = await request('POST', '/admin/platform/social', { who: 'admin', form: { discord: 'https://discord.gg/tokenblox', kinguin: 'https://kinguin.net.evil.example/x' } });
    if (!/Kinguin page must be/.test(smsg(badK))) problems.push('only kinguin.net links are accepted for the Kinguin page: ' + smsg(badK));
    const okK = await request('POST', '/admin/platform/social', { who: 'admin', form: { discord: 'https://discord.gg/tokenblox', kinguin: 'https://www.kinguin.net/listing/tokenblox' } });
    if (!/saved/.test(smsg(okK))) problems.push('the owner can save the Kinguin page: ' + smsg(okK));
    await page('player', '/wallet', 200, (r) => assert.match(r.body, /<a class="pay-option" href="https:\/\/www\.kinguin\.net\/listing\/tokenblox" target="_blank" rel="noopener">[\s\S]*?Additional payment options/, 'Additional payment options opens the Kinguin page'));
    await request('POST', '/admin/platform/social', { who: 'admin', form: { discord: 'https://discord.gg/tokenblox' } });
    await page('player', '/matches', 200, (r) => assert.match(r.body, /topbar-social/, 'next to the profile controls too'));
  }

  // ---- Player: every page in the navigation and the main detail pages
  const playerPages = [
    '/matches', '/matches?tab=ongoing', '/matches/create', '/matches/code',
    '/matches/' + ids.live1v1, '/matches/' + ids.ready2v2, '/matches/' + ids.settled,
    '/wallet', '/transactions?type=giftcards', '/leaderboard', '/referrals',
    '/profile', '/players/' + ids.vortex.username, '/players', '/teams', '/teams/create',
    '/tournaments', '/tournaments?tab=past', '/tournaments/' + ids.tournament,
    '/support', '/support/' + ids.supportOpen, '/support/' + ids.supportResolved,
    '/notifications', '/notifications?tab=unread', '/notifications?tab=tournaments',
    '/settings', '/settings/streamer', '/search?q=vortex', '/rules', '/history', '/history?tab=won'
  ];
  for (const p of playerPages) await page('player', p);
  // Signed-in players have a Home page at /dashboard (/ goes there, keeping its message); the logo
  // opens it. The sidebar lists Home only until Roblox is linked.
  {
    const d = await request('GET', '/dashboard?msg=Hi', { who: 'player' });
    if (d.status !== 200 || !/class="home-dashboard"/.test(d.body) || !d.body.includes('Hi')) problems.push('signed-in Home opens with its message: ' + d.status);
    const root = await request('GET', '/?msg=Hi', { who: 'player' });
    if (root.headers.location !== '/dashboard?msg=Hi') problems.push('signed-in / goes to Home: ' + root.headers.location);
    const later = await request('GET', '/matches', { who: 'later' });
    const laterNav = later.body.slice(later.body.indexOf('<nav class="sidebar-nav"'), later.body.indexOf('</nav>', later.body.indexOf('<nav class="sidebar-nav"')));
    if (!laterNav.includes('href="/dashboard"')) problems.push('a player without Roblox linked sees Home in the sidebar');
  }
  await page('player', '/matches', 200, (r) => {
    assert.match(r.body, /class="sidebar-brand" href="\/dashboard"/, 'the logo opens Home');
    for (const href of ['/matches', '/tournaments', '/leaderboard', '/teams', '/referrals', '/wallet', '/notifications', '/profile', '/settings', '/support']) {
      assert.ok(r.body.includes(`href="${href}"`), 'navigation links to ' + href);
    }
    assert.ok(!r.body.includes('href="/matchmaking"'), 'no Matchmaking links anywhere in the shell');
    assert.ok(r.body.includes('class="notif-menu"'), 'bell drop-down is present');
    const sidebar = r.body.slice(r.body.indexOf('<nav class="sidebar-nav"'), r.body.indexOf('</nav>', r.body.indexOf('<nav class="sidebar-nav"')));
    for (const gone of ['/dashboard', '/notifications', '/settings']) assert.ok(!sidebar.includes(`href="${gone}"`), 'sidebar does not list ' + gone + ' once Roblox is linked');
    assert.equal((sidebar.match(/class="nav-item/g) || []).length, (sidebar.match(/class="nav-icon"><svg/g) || []).length, 'every sidebar item has an icon');
    assert.ok(/class="nav-category"/.test(sidebar) && sidebar.includes('nav-tone-play'), 'coloured category names');
    assert.ok(/class="notif-settings" href="\/notifications"/.test(r.body), 'gear inside the notifications drop-down opens the inbox');
    assert.ok(/class="icon-btn topbar-settings" href="\/settings"/.test(r.body), 'Settings gear next to Sign out');
  });
  await page(null, '/terms', 200, (r) => assert.ok(!/Last updated/.test(r.body), 'no "Last updated" line'));
  await page('player', '/profile', 200, (r) => { assert.ok(r.body.includes('data-customize-random'), 'Randomize button in Customize'); assert.ok(!/value="competitor"/.test(r.body), 'the old free Competitor title is gone'); });
  await page('player', '/matches', 200, (r) => assert.ok(!/>Matchmaking</.test(r.body), 'no Matchmaking button on the Matches page'));
  // Customize lists every locker from the lowest rarity to the highest.
  await page('rival', '/profile', 200, (r) => {
    const order = ['nothing equipped', 'starter', 'common', 'uncommon', 'rare', 'epic', 'legendary', 'mythical', 'achievement'];
    for (const tab of ['avatars', 'borders']) {
      const part = r.body.split('data-customize-panel="' + tab + '"')[1].split('data-customize-panel=')[0];
      const ranks = [...part.matchAll(/class="cosmetic-rarity">([^<]+)</g)].map((x) => order.indexOf(x[1].toLowerCase()));
      assert.ok(ranks.length >= 4 && !ranks.includes(-1), tab + ': rarities found');
      assert.deepEqual(ranks, ranks.slice().sort((a, b) => a - b), tab + ' are sorted from the lowest rarity to the highest');
    }
  });
  // The match room keeps the left sidebar (no quick links in the top bar), and the Wallet shows
  // its six totals in one grid.
  await page('player', '/matches/' + ids.live1v1, 200, (r) => { assert.match(r.body, /<aside class="sidebar">/); assert.doesNotMatch(r.body, /topbar-quick/); });
  { const css = fs.readFileSync(path.join(APP, 'public', 'styles.css'), 'utf8'); assert.doesNotMatch(css, /:has\(\.mr-fit\)\s*>\s*\.sidebar\s*\{\s*display:\s*none/, 'the match room must not hide the sidebar'); }
  await page('player', '/wallet', 200, (r) => { const grid = r.body.split('class="cash-rows cash-grid wallet-totals"')[1].split('</dl>')[0]; assert.equal((grid.match(/<dt>/g) || []).length, 6, 'six totals in one row'); assert.match(grid, /Available to withdraw/); assert.ok(r.body.indexOf('wallet-totals') < r.body.indexOf('id="real-money"'), 'the totals sit above Withdraw'); assert.match(r.body, /class="wallet-head-bal"[^>]*>[\s\S]*?Tokens<\/span>/, 'Tokens next to Buy Tokens'); assert.match(r.body, /<details class="cash-how"><summary>How withdrawals work<\/summary>/, 'the withdrawal rules fold away'); assert.match(r.body, /<select name="type" aria-label="Show transactions" data-autosubmit><option value="all" selected>All transactions \(\d+\)<\/option>/, 'one Show drop-down instead of nine tabs'); assert.ok(!r.body.includes('transaction-tabs'), 'no tab row'); });
  await page('player', '/transactions?type=shop', 200, (r) => assert.match(r.body, /<option value="shop" selected>Shop \(\d+\)<\/option>/, 'the drop-down shows the chosen type'));
  await page('player', '/matchmaking', 303, (r) => assert.equal(r.headers.location, '/matches'));
  await page('player', '/admin', 403, (r) => assert.match(r.body, /staff only/));
  await page('player', '/matches/mat_ffffffffffffffff', 404, (r) => assert.match(r.body, /Match not found/));
  await page('player', '/support/sup_ffffffffffffffff', 404, (r) => assert.match(r.body, /Ticket not found/));
  await page('player', '/fonts/rubik-latin.woff2', 200, (r) => assert.equal(r.headers['content-type'], 'font/woff2'));
  await page('player', '/styles.css', 200, (r) => assert.ok(!r.body.includes('fonts.googleapis.com'), 'no webfont CDN'));

  // Performance audit (October 2026) frontend fixes, checked on the server's own pages.
  {
    // A 404 for a signed-in player keeps the full shell: balance, bell and the Wallet pop-up.
    const r = await request('GET', '/no-such-page-' + Date.now(), { who: 'player' });
    if (r.status !== 404 || !r.body.includes('id="tokenPop"') || !/class="[^"]*notification-badge/.test(r.body)) problems.push('a signed-in 404 page shows the full shell with the Wallet pop-up and the bell');
    if (/bluetooth/.test(String(r.headers?.['permissions-policy'] || ''))) problems.push('Permissions-Policy no longer names bluetooth (Chromium warns on every page)');
    // Each Token package card opens Buy with that package picked.
    const shop = await request('GET', '/shop?tab=tokens', { who: 'player' });
    const cards = [...shop.body.matchAll(/<a class="shop-token" href="([^"]+)"/g)].map((m) => m[1]);
    if (!cards.length || cards.some((h) => !/^\/wallet\?buy=1&amp;package=[\w-]+$/.test(h))) problems.push('every Shop Token package card links to its own package: ' + JSON.stringify(cards));
    // The match filters are named for screen readers, and the support form labels point at their fields.
    const m = await request('GET', '/matches', { who: 'player' });
    for (const name of ['mode', 'platform', 'entry', 'sort']) if (!new RegExp('<select name="' + name + '" aria-label=').test(m.body)) problems.push('matches filter ' + name + ' has an accessible name');
    // Region is a row of buttons like the owner's picture; the row is named for screen readers.
    if (!/<div class="lm-regions" role="group" aria-label="Region">/.test(m.body)) problems.push('matches region buttons have an accessible name');
    const sup = await request('GET', '/support', { who: 'player' });
    for (const id of ['supportMatchLink', 'supportEvidence', 'supportDetails']) if (!sup.body.includes('for="' + id + '"') || !sup.body.includes('id="' + id + '"')) problems.push('support form label is tied to #' + id);
    // The opening fade: set for a normal load, never for a reload (lib/html.js layout()).
    if (!/classList\.add\('pf-open'\)/.test(m.body) || !/type!=='reload'/.test(m.body)) problems.push('pages mark a normal load for the opening fade, and skip reloads');
    // Settings search: "Shop & VIP prices" opens the page that has that section.
    const saved = JSON.parse(fs.readFileSync(dbFile, 'utf8'));
    const entry = require(path.join(SANDBOX, 'lib', 'settingsIndex.js')).indexFor(saved, saved.users.find((u) => u.id === ids.admin.id)).find((x) => x.label === 'Shop & VIP prices');
    const href = entry && entry.href;
    const target = href ? await request('GET', href.split('#')[0], { who: 'admin' }) : null;
    if (!target || target.status !== 200 || !target.body.includes('id="' + href.split('#')[1] + '"')) problems.push('settings search "Shop & VIP prices" opens a page with that section: ' + href);
  }

  // ---- Admin: every admin tab and the staff view of a dispute
  const adminPages = ['/admin', '/admin/players', '/admin/players?filter=flagged&sort=name', '/admin/support', '/admin/support?stage=resolved',
    '/admin/tournaments', '/admin/gift-cards', '/admin/gift-cards?status=disabled', '/admin/platform', '/admin/audit', '/matches/' + ids.disputed];
  for (const p of adminPages) await page('admin', p, 200, p.startsWith('/admin') ? (r) => assert.ok(r.body.includes('class="admin-nav admin-nav-grid"'), 'admin tab bar') : null);
  await page('admin', '/admin/live', 200, (r) => assert.ok(r.body.includes('Needs attention') && !r.body.includes('<html'), 'live fragment only'));

  flowsRun++; // ---- Flow: two-step codes first (security review, October 2026). The owner's role, giveaway,
  // tournament prize, gift card and security changes need a fresh code, so the owner turns codes on
  // here, before those flows; the Finance flow below goes on with the same code.
  const mfaLib = require('../lib/mfa');
  let ownerMfaSecret = '';
  {
    const readLive = () => JSON.parse(fs.readFileSync(dbFile, 'utf8'));
    await page('mod', '/admin/finance', 403);
    await page('admin', '/admin/finance', 200, (r) => assert.ok(r.body.includes('Set up two-step codes') && r.body.includes('launch conditions'), 'the owner sees the finance page'));
    const early = await request('POST', '/admin/finance/settings', { who: 'admin', form: { withdrawMinCents: '25' } });
    if (!/two-step/.test(decodeURIComponent(early.headers.location || ''))) problems.push('finance changes must need a two-step code: ' + early.headers.location);
    const roleEarly = await request('POST', '/admin/roles/' + ids.helper.id + '/overrides', { who: 'admin', form: { ov_gift_cards: 'grant', reason: 'Smoke: gift card helper' } });
    if (!/two-step/.test(decodeURIComponent(roleEarly.headers.location || ''))) problems.push('role changes must need a two-step code: ' + roleEarly.headers.location);
    const giveawayEarly = await request('POST', '/admin/giveaways', { who: 'admin', form: { title: 'No code drop', prizeTokens: '3', winners: '1', minutes: '60', vipOnly: '1', reason: 'Smoke: no code yet' } });
    if (!/two-step/.test(decodeURIComponent(giveawayEarly.headers.location || ''))) problems.push('giveaways must need a two-step code: ' + giveawayEarly.headers.location);
    const modPost = await request('POST', '/admin/finance/grants', { who: 'mod', form: { username: ids.vortex.username, kind: 'cash', amount: '100000', reason: 'free money' } });
    if (modPost.status !== 403) problems.push('a moderator must not reach finance actions (' + modPost.status + ')');
    const start = await request('POST', '/admin/finance/mfa/start', { who: 'admin', form: {} });
    ownerMfaSecret = ((start.body.match(/fin-secret"><code>([A-Z2-7 ]+)<\/code>/) || [])[1] || '').replace(/\s+/g, '');
    if (!ownerMfaSecret) problems.push('the setup page should show the key');
    else {
      if (JSON.stringify(readLive().users).includes(ownerMfaSecret)) problems.push('the two-step key must never be stored in plain text');
      const wrong = await request('POST', '/admin/finance/mfa/confirm', { who: 'admin', form: { code: '000000' } });
      if (wrong.status !== 400) problems.push('a wrong setup code must be refused');
      const ok = await request('POST', '/admin/finance/mfa/confirm', { who: 'admin', form: { code: mfaLib.codeAt(ownerMfaSecret, mfaLib.stepAt()) } });
      if (ok.status !== 200 || !/fin-recovery/.test(ok.body)) problems.push('a right setup code should turn two-step codes on: ' + ok.status);
    }
  }

  flowsRun++; // ---- Flow: staff roles. Owner > Mod > Admin; each role only reaches what it is allowed
  await page('admin', '/admin/roles', 200, (r) => { assert.match(visibleText(r.body), /Roles and permissions/); assert.match(r.body, /role-tag role-owner/); assert.match(r.body, /Sentinel/); });
  await page('admin', '/admin/activity', 200, (r) => assert.match(visibleText(r.body), /Owner window/));
  await page('admin', '/admin/search?q=' + ids.vortex.username, 200, (r) => assert.ok(r.body.includes('@' + ids.vortex.username), 'staff search finds the player'));
  await page('mod', '/admin/players', 200, (r) => { assert.ok(!r.body.includes('href="/admin/roles"'), 'a Mod does not see the Roles tab'); assert.ok(r.body.includes('data-load-on-open="/admin/players/' + ids.vortex.id + '/tools?returnTo='), 'a closed row loads its tools when opened'); assert.ok(!/Grant from my budget/.test(r.body), 'closed rows carry no tools'); });
  // A row's tools: the same HTML as an open row, as a fragment, under the same permission.
  const toolsUrl = '/admin/players/' + ids.vortex.id + '/tools?returnTo=' + encodeURIComponent('/admin/players?open=' + ids.vortex.id);
  await page('mod', toolsUrl, 200, (r) => { assert.ok(!r.body.includes('<html'), 'tools fragment only'); assert.match(r.body, /Grant from my budget/, 'Mods grant backed Tokens only from a funded budget'); assert.ok(!/Remove legacy Tokens/.test(r.body), 'only the owner removes legacy Tokens'); assert.ok(r.body.includes('name="returnTo" value="/admin/players?open=' + ids.vortex.id + '"'), 'its forms return to the open row'); });
  await page('admin', toolsUrl, 200, (r) => assert.match(r.body, /Remove legacy Tokens/, 'the owner sees the owner tools'));
  await page('mod', '/admin/players/' + ids.vortex.id + '/tools?returnTo=' + encodeURIComponent('https://evil.example/'), 200, (r) => assert.ok(r.body.includes('name="returnTo" value="/admin/players?open=' + ids.vortex.id + '"') && !r.body.includes('evil.example'), 'a foreign return address is replaced'));
  await page('player', toolsUrl, 403);
  await page('mod', '/admin/players/usr_doesnotexist/tools', 404);
  await page('mod', '/admin/roles', 403);
  await page('mod', '/admin/activity', 403);
  await page('helper', '/admin/gift-cards', 403, (r) => assert.match(visibleText(r.body), /Not part of your role/));
  await page('helper', '/admin/players/' + ids.vortex.id + '/tools', 200, (r) => assert.ok(!/Adjust Tokens|Grant from my budget/.test(r.body), 'Admins cannot give money by default'));
  const helperMoney = await request('POST', '/admin/users/' + ids.vortex.id + '/tokens', { who: 'helper', form: { amountTokens: '50', reason: 'Trying to give money' } });
  if (helperMoney.status !== 403) problems.push('an Admin without the Tokens permission must not give Tokens: ' + helperMoney.status);
  const modOnOwner = await request('POST', '/admin/users/' + ids.admin.id + '/chat-restrict', { who: 'mod', form: { hours: '24', reason: 'Testing rank', returnTo: '/admin/players' } });
  if (!/ranked%20below%20you/.test(modOnOwner.headers.location || '')) problems.push('a Mod must not act on the owner: ' + (modOnOwner.headers.location || modOnOwner.status));
  const helperOnMod = await request('POST', '/admin/users/' + ids.mod.id + '/chat-restrict', { who: 'helper', form: { hours: '24', reason: 'Testing rank', returnTo: '/admin/players' } });
  if (!/ranked%20below%20you/.test(helperOnMod.headers.location || '')) problems.push('an Admin must not act on a Mod: ' + (helperOnMod.headers.location || helperOnMod.status));
  const grant = await request('POST', '/admin/roles/' + ids.helper.id + '/overrides', { who: 'admin', form: { ov_gift_cards: 'grant', reason: 'Smoke: gift card helper' } });
  if (grant.status !== 303) problems.push('the owner could not change one person\'s permissions: ' + grant.status);
  await page('helper', '/admin/gift-cards', 200);
  await request('POST', '/admin/roles/' + ids.helper.id + '/overrides', { who: 'admin', form: { ov_gift_cards: 'grant', ov_support: 'deny', reason: 'Smoke: no support for now' } });
  await page('helper', '/support/' + ids.supportOpen, 404);
  await page('helper', '/admin/support', 403);
  await request('POST', '/admin/roles/' + ids.helper.id + '/overrides', { who: 'admin', form: { ov_gift_cards: 'grant', reason: 'Smoke: support back on' } });
  await page('helper', '/admin/support', 200);
  // The open sample ticket is claimed by the owner account: other staff no longer see it (owner
  // decision, October 2026: after a claim only the player, the claimer and the owner).
  await page('helper', '/support/' + ids.supportOpen, 404);
  // 1 Token = $1: nobody can type Tokens into an account any more.
  const give = await request('POST', '/admin/users/' + ids.vortex.id + '/tokens', { who: 'mod', form: { amountTokens: '7', reason: 'Smoke test bonus', returnTo: '/admin/players' } });
  if (!/can%20no%20longer%20be%20added/.test(give.headers.location || '')) problems.push('a Mod must not be able to add Tokens: ' + give.headers.location);
  // Removing legacy Tokens needs a fresh two-step code (owner decision 13); the removal and its
  // reversal run in the Finance flow once the owner has a code.
  const takeEarly = await request('POST', '/admin/users/' + ids.vortex.id + '/tokens', { who: 'adminNoCode', form: { amountTokens: '-7', reason: 'Smoke test removal', returnTo: '/admin/players' } });
  if (!/two-step/.test(decodeURIComponent(takeEarly.headers.location || ''))) problems.push('removing legacy Tokens must need a two-step code: ' + takeEarly.headers.location);
  const giveAll = await request('POST', '/admin/users/' + ids.helper.id + '/cosmetics', { who: 'admin', form: { item: 'all:all', action: 'grant', returnTo: '/admin/players' } });
  if (!/now%20owns%20everything/.test(giveAll.headers.location || '')) problems.push('the owner could not give everything: ' + giveAll.headers.location);
  const giveOne = await request('POST', '/admin/users/' + ids.jinx.id + '/cosmetics', { who: 'mod', form: { item: 'title:legend', action: 'grant', returnTo: '/admin/players' } });
  if (!/Profile%20locker%20updated/.test(giveOne.headers.location || '')) problems.push('a Mod could not give a single item: ' + giveOne.headers.location);
  const modAll = await request('POST', '/admin/users/' + ids.jinx.id + '/cosmetics', { who: 'mod', form: { item: 'all:all', action: 'grant', returnTo: '/admin/players' } });
  if (!/Only%20the%20owner/.test(modAll.headers.location || '')) problems.push('only the owner can give everything at once');
  await page('admin', '/players/' + ids.jinx.username, 200, (r) => assert.match(r.body, /Give items/, 'staff see Give items on a profile'));
  const assign = await request('POST', '/admin/roles/assign', { who: 'admin', form: { username: ids.jinx.username, role: 'mod', reason: 'Smoke: new moderator' } });
  if (!/is%20now%20Mod/.test(assign.headers.location || '')) problems.push('the owner could not give a role: ' + (assign.headers.location || assign.status));
  await page('rival', '/admin/players', 200);
  await request('POST', '/admin/roles/' + ids.jinx.id + '/role', { who: 'admin', form: { role: 'none' } });
  await page('rival', '/admin', 403);

  flowsRun++; // ---- Flow: redeem the demo promo code as the player, while a slower request from the same
  // player is still uploading. The slow request must not save an old copy over the redemption.
  const before = (await request('GET', '/wallet', { who: 'player' })).body;
  const slow = request('POST', '/notifications/read-all', { who: 'player', form: { returnTo: '/notifications' }, delayBodyMs: 1200 });
  await new Promise((r) => setTimeout(r, 250));
  const redeem = await request('POST', '/wallet/redeem', { who: 'player', form: { code: 'launch-2026' } });
  await slow;
  if (redeem.status !== 303 || !/Gift%20card%20redeemed/.test(redeem.headers.location || '')) problems.push('player redeem: unexpected ' + redeem.status + ' ' + redeem.headers.location);
  const again = await request('POST', '/wallet/redeem', { who: 'player', form: { code: 'LAUNCH2026' } });
  if (!/already%20redeemed/.test(again.headers.location || '')) problems.push('second redeem of the same code was not refused');
  const after = (await request('GET', '/transactions?type=giftcards', { who: 'player' })).body;
  if (before === after || !after.includes('+5 Tokens')) problems.push('gift card transaction missing from the wallet (a slower overlapping request may have overwritten it)');

  flowsRun++; // ---- Flow: without VIP a player with an unfinished match cannot start another
  const limited = await request('POST', '/matches/create', { who: 'player', form: { mode: '1v1', region: 'EU', entryPreset: '100', firstTo: '5', ruleset: 'Standard', platformPreference: 'both', visibility: 'public' } });
  if (limited.status !== 303 || !/popup=match_limit/.test(limited.headers.location || '') || !/popupRef=%2Fmatches%2Fmat_/.test(limited.headers.location || '')) problems.push('the one-match limit should send the player back with the pop-up: ' + limited.status + ' ' + (limited.headers.location || ''));
  const vortexVip = await request('POST', '/admin/users/' + ids.vortex.id + '/vip', { who: 'admin', form: { days: '30', reason: 'Smoke test', returnTo: '/admin/users' } });
  if (vortexVip.status !== 303) problems.push('staff could not give VIP: ' + vortexVip.status);

  flowsRun++; // ---- Flow: create a match with a custom entry amount
  const created = await request('POST', '/matches/create', { who: 'player', form: { mode: '1v1', region: 'EU', entryPreset: 'custom', customEntryTokens: '2.25', firstTo: '5', ruleset: 'Standard', platformPreference: 'both', visibility: 'public', spectatorVisible: '1' } });
  if (created.status !== 303 || !/^\/matches\/mat_/.test(created.headers.location || '')) problems.push('custom entry match was not created: ' + created.status + ' ' + (created.headers.location || created.body.slice(0, 120)));
  else await page('player', created.headers.location.split('?')[0], 200, (r) => assert.match(visibleText(r.body), /2\.25 Tokens/, 'the match shows the custom entry'));
  const badCustom = await request('POST', '/matches/create', { who: 'player', form: { mode: '1v1', region: 'EU', entryPreset: 'custom', customEntryTokens: '', firstTo: '5', ruleset: 'Standard', platformPreference: 'both', visibility: 'public' } });
  if (badCustom.status !== 400 || !/Type how many Tokens/.test(badCustom.body) || !/value="custom" checked/.test(badCustom.body)) problems.push('an empty custom entry should come back with the form still filled in');
  flowsRun++; // ---- Flow: challenge a player; only they can accept or decline, and declining refunds
  const challenge = await request('POST', '/matches/create', { who: 'player', form: { mode: '1v1', region: 'EU', entryPreset: '100', firstTo: '5', ruleset: 'Standard', platformPreference: 'both', visibility: 'public', challenge: ids.jinx.username } });
  const challengePath = (challenge.headers.location || '').split('?')[0];
  if (challenge.status !== 303 || !/^\/matches\/mat_/.test(challengePath)) problems.push('challenge match was not created: ' + challenge.status + ' ' + (challenge.headers.location || ''));
  else {
    await page('rival', challengePath, 200, (r) => { assert.match(r.body, /Accept challenge/); assert.match(r.body, /decline-challenge/); });
    const wrongDecline = await request('POST', challengePath + '/decline-challenge', { who: 'player', form: {} });
    if (!/no%20longer%20open/.test(wrongDecline.headers.location || '')) problems.push('only the challenged player may decline');
    const decline = await request('POST', challengePath + '/decline-challenge', { who: 'rival', form: {} });
    if (!/Challenge%20declined/.test(decline.headers.location || '')) problems.push('challenged player could not decline: ' + decline.headers.location);
    await page('player', challengePath, 200, (r) => assert.match(visibleText(r.body), /declined the challenge/, 'the match explains it was declined'));
  }
  flowsRun++; // ---- Flow: join by code opens the private match, with clear errors for bad codes
  const priv = await request('POST', '/matches/create', { who: 'player', form: { mode: '1v1', region: 'EU', entryPreset: '100', firstTo: '3+2', ruleset: 'Standard', platformPreference: 'both', visibility: 'private' } });
  const privPath = (priv.headers.location || '').split('?')[0];
  if (priv.status !== 303 || !/^\/matches\/mat_/.test(privPath)) problems.push('private match was not created: ' + priv.status + ' ' + (priv.headers.location || ''));
  else {
    const privPage = (await request('GET', privPath, { who: 'player' })).body;
    const code = (privPage.match(/data-copy="([0-9A-F]{8})"/) || [])[1];
    if (!code) problems.push('the private code is not shown to the creator');
    else {
      if (!privPage.includes('/matches/code?code=' + code)) problems.push('the creator should get an invite link with the code');
      const bad = await request('POST', '/matches/code', { who: 'rival', form: { code: 'ABC' } });
      if (bad.status !== 400 || !/8 characters/.test(visibleText(bad.body))) problems.push('a short code should explain that codes have 8 characters');
      const wrong = await request('POST', '/matches/code', { who: 'rival', form: { code: '00000000' } });
      if (wrong.status !== 400 || !/No private match has this code/.test(visibleText(wrong.body))) problems.push('an unknown code should say so');
      const blocked = await request('POST', privPath + '/join', { who: 'rival', form: {} });
      if (!/code/.test(decodeURIComponent(blocked.headers.location || ''))) problems.push('joining a private match without its code should ask for the code');
      await page('rival', '/matches/code?code=' + code.slice(0, 4) + '-' + code.slice(4), 303);
      await page('rival', privPath, 200, (r) => assert.match(visibleText(r.body), /first to 3, win by 2/i, 'the match room explains 3+2'));
    }
    await request('POST', privPath + '/cancel-before-start', { who: 'player', form: {} });
  }
  await request('POST', '/admin/users/' + ids.vortex.id + '/vip', { who: 'admin', form: { days: '0', reason: 'Smoke test over', returnTo: '/admin/users' } });
  flowsRun++; // ---- Flow: Roblox through Bloxlink, Twitch and X: connect, refuse, disconnect, profiles
  await request('POST', '/admin/users/' + ids.jinx.id + '/connections/disconnect', { who: 'admin', form: { provider: 'roblox', reason: 'Smoke: start the Bloxlink flow unlinked' } });
  const msgOf = (r) => decodeURIComponent(String(r.headers.location || '').replace(/^[^?]*\?msg=/, '').replace(/#.*$/, ''));
  const link = await request('GET', '/connections/roblox/connect?from=profile', { who: 'player' });
  if (!/already connected/.test(msgOf(link))) problems.push('Vortex is already linked to Roblox: ' + msgOf(link));
  const linkPage = await request('GET', '/connections/roblox?from=profile', { who: 'player' });
  if (!/already connected/.test(msgOf(linkPage))) problems.push('the Roblox page also says Vortex is already linked: ' + msgOf(linkPage));
  await page('rival', '/settings', 200, (r) => assert.match(r.body, /href="\/connections\/roblox\?from=settings"/, 'Roblox Connect button when Bloxlink is on'));
  await page('mod', '/connections/roblox?from=settings', 200, (r) => { assert.match(r.body, /Verify your Roblox account with Bloxlink/); assert.match(r.body, /\/verify/); assert.match(r.body, /Check Again/); });
  await page('admin', '/connections/roblox?from=settings', 200, (r) => assert.match(r.body, /already in use/, 'a Roblox account used by someone else is shown as taken'));
  const dupConfirm = await request('POST', '/onboarding/roblox/confirm', { who: 'admin', form: { robloxId: String(ids.vortex.connections?.roblox?.userId || '4412093381'), from: 'settings' } });
  if (!/check your Roblox account again/.test(msgOf(dupConfirm))) problems.push('a taken Roblox account must never be connected: ' + msgOf(dupConfirm));
  const robloxPost = await request('POST', '/connections/roblox/connect?from=settings', { who: 'rival', form: {} });
  if (robloxPost.status !== 303 || robloxPost.headers.location !== '/connections/roblox?from=settings') problems.push('a POST to Roblox connect should open the confirmation page: ' + robloxPost.headers.location);
  await page('rival', '/connections/roblox?from=settings', 200, (r) => {
    assert.match(r.body, /@JinxBlox/); assert.match(r.body, /Is this the Roblox account you want to connect to your TokenBlox profile\?/);
    assert.match(r.body, />Confirm Account</); assert.match(r.body, />Try Again</); assert.match(r.body, /tr\.rbxcdn\.com/, 'the Roblox avatar is shown');
    assert.match(r.body, /Are you sure you want to connect this Roblox account\?/); assert.match(r.body, /disconnecting your Roblox account will cost 3 Tokens/); assert.match(r.body, />Go Back</); assert.match(r.body, /Confirm &amp; Connect/);
  });
  {
    const live = JSON.parse(fs.readFileSync(dbFile, 'utf8'));
    if (live.users.find((u) => u.id === ids.jinx.id).connections.roblox?.connected) problems.push('Roblox must not be connected before the player confirms');
  }
  const forced = await request('POST', '/onboarding/roblox/confirm', { who: 'rival', form: { robloxId: '55501', from: 'settings' }, headers: { origin: 'https://evil.example' } });
  if (forced.status !== 403) problems.push('a confirmation sent from another website must be refused (got ' + forced.status + ')');
  const verified = await request('POST', '/onboarding/roblox/confirm', { who: 'rival', form: { robloxId: '55501', from: 'settings' } });
  if (!/@JinxBlox connected/.test(msgOf(verified))) problems.push('a confirmed Bloxlink account should be connected: ' + msgOf(verified));
  ids.jinx.username = 'JinxBlox'; // the Roblox username is now Jinx's name
  if (!bloxlinkCalls.every((c) => c.key === BLOXLINK_KEY && c.guild === GUILD_ID)) problems.push('Bloxlink must get the key and the server ID');
  const replace = await request('POST', '/onboarding/roblox/confirm', { who: 'rival', form: { robloxId: '99999', from: 'settings' } });
  if (!/already have a different Roblox account connected/.test(msgOf(replace))) problems.push('a connected Roblox account must never be replaced silently: ' + msgOf(replace));
  {
    const live = JSON.parse(fs.readFileSync(dbFile, 'utf8'));
    const r = live.users.find((u) => u.id === ids.jinx.id).connections.roblox;
    if (!(r.connected && r.userId === '55501' && r.username === 'JinxBlox' && r.verifiedVia === 'bloxlink' && /rbxcdn\.com/.test(r.avatarUrl || ''))) problems.push('the Bloxlink link was not stored correctly: ' + JSON.stringify(r));
    if (JSON.stringify(live).includes(BLOXLINK_KEY)) problems.push('the Bloxlink key must never be stored in the database');
  }
  // Everyone sees a player's linked Roblox, Twitch and X accounts on their profile.
  await page('player', '/players/' + ids.jinx.username, 200, (r) => { for (const re of [/@JinxBlox/, /@jinx_streams/, /@JinxOnX/, /conn-icon conn-roblox/, /conn-icon conn-twitch/, /conn-icon conn-x/]) assert.match(r.body, re, 'public profile shows ' + re); });
  // Twitch: Connect goes to Twitch with our callback; Disconnect removes it from the profile.
  const tw = await request('GET', '/connections/twitch/connect?from=settings', { who: 'player' });
  const twUrl = new URL(tw.headers.location || 'http://x/');
  if (twUrl.origin + twUrl.pathname !== 'https://id.twitch.tv/oauth2/authorize' || twUrl.searchParams.get('redirect_uri') !== 'http://127.0.0.1:' + PORT + '/connections/twitch/callback' || twUrl.searchParams.get('client_id') !== 'site-smoke-twitch') problems.push('Twitch connect should go to Twitch sign-in with our callback: ' + tw.headers.location);
  if (String(tw.headers.location || '').includes('site-smoke-twitch-secret')) problems.push('the Twitch secret must never reach the browser');
  const twBad = await request('GET', '/connections/twitch/callback?code=abc&state=wrong', { who: 'player', headers: { cookie: 'pf_session=' + sessions.player + '; pf_link=twitch.other..settings' } });
  if (!/That Twitch sign-in expired/.test(msgOf(twBad))) problems.push('a Twitch callback with the wrong state must be refused: ' + msgOf(twBad));
  const twOff = await request('POST', '/connections/twitch/remove', { who: 'rival', form: { from: 'settings' } });
  if (!/Twitch account disconnected/.test(msgOf(twOff))) problems.push('Twitch disconnect failed: ' + msgOf(twOff));
  await page('player', '/players/' + ids.jinx.username, 200, (r) => { assert.doesNotMatch(r.body, /@jinx_streams/, 'a disconnected Twitch account is gone from the profile'); assert.match(r.body, /@JinxOnX/); });
  // X is switched on in this test server (fake keys): Connect goes to X's sign-in page.
  await page('player', '/settings', 200, (r) => { assert.match(r.body, /class="conn-icon conn-x"/, 'X row on Settings'); assert.match(r.body, /href="\/connections\/x\/connect\?from=settings"/, 'X Connect button when keys are set'); });
  const xLink = await request('GET', '/connections/x/connect?from=settings', { who: 'player' });
  if (xLink.status !== 303 || !/^https:\/\/x\.com\/i\/oauth2\/authorize\?/.test(xLink.headers.location || '') || !/code_challenge=/.test(xLink.headers.location || '')) problems.push('X connect should go to X sign-in with PKCE: ' + xLink.headers.location);
  if (!/pf_link=x\./.test(String(xLink.headers['set-cookie'] || ''))) problems.push('X connect should remember the sign-in in pf_link');
  const xBad = await request('GET', '/connections/x/callback?code=abc&state=wrong', { who: 'player', headers: { cookie: 'pf_session=' + sessions.player + '; pf_link=x.other.v.settings' } });
  if (!/That%20X%20sign-in%20expired/.test(xBad.headers.location || '')) problems.push('an X callback with the wrong state must be refused: ' + xBad.headers.location);
  const xRemove = await request('POST', '/connections/x/remove', { who: 'player', form: { from: 'settings' } });
  if (!/No%20X%20account%20is%20connected/.test(xRemove.headers.location || '')) problems.push('removing an unlinked X account should explain: ' + xRemove.headers.location);

  flowsRun++; // ---- Flow: staff disconnect linked accounts and block connecting (timeouts)
  {
    const balanceOf = (id) => JSON.parse(fs.readFileSync(dbFile, 'utf8')).ledger.filter((e) => e.userId === id).reduce((t, e) => t + e.amountCents, 0);
    const jinxOf = () => JSON.parse(fs.readFileSync(dbFile, 'utf8')).users.find((u) => u.id === ids.jinx.id);
    const ret = '/admin/players';
    await page('admin', '/admin/players?q=' + encodeURIComponent(ids.jinx.username) + '&open=' + ids.jinx.id, 200, (r) => { assert.match(r.body, /<h4>Linked accounts<\/h4>/); assert.match(r.body, /@JinxBlox/); });
    const noPerm = await request('POST', '/admin/users/' + ids.jinx.id + '/connections/disconnect', { who: 'helper', form: { provider: 'roblox', reason: 'Testing permissions', returnTo: ret } });
    if (noPerm.status !== 403) problems.push('an Admin without the Linked accounts permission must be refused (got ' + noPerm.status + ')');
    const upward = await request('POST', '/admin/users/' + ids.admin.id + '/connections/block', { who: 'mod', form: { provider: 'all', blockFor: '1h', reason: 'Trying upward', returnTo: ret } });
    if (!/ranked below you/.test(msgOf(upward))) problems.push('a Mod cannot block the owner: ' + msgOf(upward));
    const short = await request('POST', '/admin/users/' + ids.jinx.id + '/connections/disconnect', { who: 'admin', form: { provider: 'roblox', reason: 'no', returnTo: ret } });
    if (!/reason of at least 5/.test(msgOf(short))) problems.push('a reason is required: ' + msgOf(short));
    const before = balanceOf(ids.jinx.id);
    const off = await request('POST', '/admin/users/' + ids.jinx.id + '/connections/disconnect', { who: 'admin', form: { provider: 'roblox', blockFor: '24h', reason: 'Wrong Roblox account', returnTo: ret } });
    if (!/Disconnected Roblox @JinxBlox; blocked from connecting Roblox \(24 hours\)/.test(msgOf(off))) problems.push('staff disconnect + 24 hour block failed: ' + msgOf(off));
    let j = jinxOf();
    if (j.connections.roblox.connected) problems.push('Roblox should be disconnected by staff');
    if (balanceOf(ids.jinx.id) !== before) problems.push('a staff disconnect must not charge the player');
    const until = Date.parse(j.connectionBlocks?.roblox?.until || 0);
    if (!(until > Date.now() + 23 * 3600000 && until < Date.now() + 25 * 3600000)) problems.push('the Roblox block should last 24 hours');
    if (!j.notifications && !JSON.parse(fs.readFileSync(dbFile, 'utf8')).notifications.some((n) => n.userId === ids.jinx.id && /disconnected by staff/.test(n.title))) problems.push('the player is told about the disconnect');
    const blockedConnect = await request('GET', '/connections/roblox/connect?from=settings', { who: 'rival' });
    if (!/blocked you from connecting Roblox until .*Wrong Roblox account/.test(msgOf(blockedConnect))) problems.push('a blocked player cannot start connecting Roblox: ' + msgOf(blockedConnect));
    await page('rival', '/connections/roblox?from=settings', 200, (r) => assert.match(r.body, /Connecting Roblox is blocked/));
    const blockedConfirm = await request('POST', '/onboarding/roblox/confirm', { who: 'rival', form: { robloxId: '55501', from: 'settings' } });
    if (!/blocked you from connecting Roblox/.test(msgOf(blockedConfirm))) problems.push('a blocked player cannot confirm Roblox: ' + msgOf(blockedConfirm));
    await page('rival', '/settings', 200, (r) => assert.match(r.body, />Blocked until \d{4}-\d{2}-\d{2}</));
    // Permanent block on X; Twitch stays free.
    await request('POST', '/admin/users/' + ids.jinx.id + '/connections/disconnect', { who: 'admin', form: { provider: 'x', blockFor: 'permanent', reason: 'Impersonation account', returnTo: ret } });
    j = jinxOf();
    if (j.connections.x.connected || j.connectionBlocks?.x?.until !== null) problems.push('X should be disconnected and blocked until removed');
    const xBlocked = await request('GET', '/connections/x/connect?from=settings', { who: 'rival' });
    if (!/blocked you from connecting X\. Reason: Impersonation/.test(msgOf(xBlocked))) problems.push('a permanently blocked X connect must be refused: ' + msgOf(xBlocked));
    const twitchFree = await request('GET', '/connections/twitch/connect?from=settings', { who: 'rival' });
    if (!/^https:\/\/id\.twitch\.tv\//.test(twitchFree.headers.location || '')) problems.push('other services stay connectable: ' + twitchFree.headers.location);
    // Block everything, then lift the blocks.
    await request('POST', '/admin/users/' + ids.jinx.id + '/connections/block', { who: 'admin', form: { provider: 'all', blockFor: '1h', reason: 'Cooling off period', returnTo: ret } });
    const allBlocked = await request('GET', '/connections/twitch/connect?from=settings', { who: 'rival' });
    if (!/blocked you from connecting accounts until/.test(msgOf(allBlocked))) problems.push('an all-accounts timeout blocks Twitch too: ' + msgOf(allBlocked));
    for (const provider of ['all', 'roblox', 'x']) {
      const r = await request('POST', '/admin/users/' + ids.jinx.id + '/connections/unblock', { who: 'admin', form: { provider, returnTo: ret } });
      if (!/can connect .* again/.test(msgOf(r))) problems.push('unblocking ' + provider + ' failed: ' + msgOf(r));
    }
    await page('rival', '/connections/roblox?from=settings', 200, (r) => assert.doesNotMatch(r.body, /Connecting Roblox is blocked/, 'the block is gone'));
    const audit = JSON.parse(fs.readFileSync(dbFile, 'utf8')).auditLog.filter((e) => e.targetId === ids.jinx.id && /^connection_/.test(e.action)).map((e) => e.action);
    for (const act of ['connection_disconnected_by_staff', 'connection_blocked', 'connection_unblocked']) if (!audit.includes(act)) problems.push('missing audit entry ' + act);
  }

  flowsRun++; // ---- Flow: mandatory account setup with Roblox through Bloxlink
  {
    const gate = 'You need to complete your account setup before continuing.';
    for (const p of ['/dashboard', '/matches', '/shop', '/wallet', '/settings']) {
      const r = await request('GET', p, { who: 'rookie' });
      if (r.status !== 303 || msgOf(r) !== gate || !String(r.headers.location || '').startsWith('/onboarding')) problems.push('setup gate should stop ' + p + ': ' + r.status + ' ' + r.headers.location);
    }
    const blockedPost = await request('POST', '/matches/create', { who: 'rookie', form: { mode: '1v1' } });
    if (!String(blockedPost.headers.location || '').startsWith('/onboarding')) problems.push('actions must wait for setup too: ' + blockedPost.headers.location);
    const blockedJson = await request('GET', '/api/search/players?q=a', { who: 'rookie', headers: { accept: 'application/json' } });
    if (blockedJson.status !== 403 || !/complete your account setup/.test(blockedJson.body)) problems.push('JSON calls during setup should get a clear 403: ' + blockedJson.status);
    await page('rookie', '/support', 200);
    // Support (owner's layout 4): your request + rotating player tips in a right column; the real
    // limit is one open request (the old "up to 5" text is gone).
    await page('player', '/support', 200, (r) => {
      assert.ok(r.body.indexOf('class="sp-main"') < r.body.indexOf('<aside class="sp-side">'), 'the right column comes after the form');
      assert.match(r.body, /<section class="sp-card sp-tips" data-tips/, 'the tips box rotates');
      assert.equal((r.body.match(/<article class="sp-tip/g) || []).length, 8, 'eight player tips');
      assert.equal((r.body.match(/<article class="sp-tip[^"]*"(?! hidden)>/g) || []).length, 1, 'one tip shows at a time');
      assert.equal((r.body.match(/data-tip-dot="/g) || []).length, 8, 'a dot for every tip');
      assert.match(r.body, /of 1 open/, 'the request card shows the one-request limit');
      assert.ok(!/up to 5 open/.test(r.body), 'the wrong 5-request text is gone');
      assert.match(r.body, /class="sp-checklist"/, 'the quick checklist sits with the link fields');
    });
    await page('rookie', '/rules', 200);
    // After Discord: one screen, Connect Your Roblox Account, with Connect Now (recommended) or Later.
    // No platform or region choice any more.
    await page('rookie', '/onboarding', 200, (r) => { assert.match(r.body, /Connect Your Roblox Account/); assert.match(r.body, /Connect your Roblox account to unlock all features\./); assert.match(r.body, /Connect Now <span class="ob-rec">Recommended/); assert.match(r.body, />Later</); assert.doesNotMatch(r.body, /Platform &amp; region|name="platform"|name="region"/); assert.match(r.body, /Contact support/); assert.match(r.body, /Sign out/); assert.doesNotMatch(r.body, /class="roblox-banner"/, 'no banner on the Roblox step itself'); });
    if ((await request('POST', '/onboarding', { who: 'rookie', form: { platform: 'pc', region: 'EU' } })).status !== 404) problems.push('the platform & region step is gone');
    await page('rookie', '/onboarding?connect=1&next=%2Ftournaments', 200, (r) => { assert.match(r.body, /@RookieRBX/); assert.match(r.body, /Is this the Roblox account you want to connect/); });
    await page('rookie', '/onboarding?connect=1', 200, (r) => assert.match(r.body, /@RookieRBX/, 'a refresh keeps the saved progress'));
    const stillGated = await request('GET', '/dashboard', { who: 'rookie' });
    if (stillGated.status !== 303) problems.push('setup is not finished before Roblox is confirmed or Later chosen');
    const wrong = await request('POST', '/onboarding/roblox/confirm', { who: 'rookie', form: { robloxId: '12345', from: 'setup' } });
    if (!/check your Roblox account again/.test(msgOf(wrong))) problems.push('confirming an account Bloxlink did not return must fail: ' + msgOf(wrong));
    const balance = (d, id) => d.ledger.filter((e) => e.userId === id).reduce((t, e) => t + e.amountCents, 0);
    const before = balance(JSON.parse(fs.readFileSync(dbFile, 'utf8')), ids.rookie.id);
    const done = await request('POST', '/onboarding/roblox/confirm', { who: 'rookie', form: { robloxId: '66601', from: 'setup' } });
    if (!/^\/tournaments\?msg=/.test(done.headers.location || '') || !/connected/.test(msgOf(done))) problems.push('confirming Roblox should finish setup and return to where the player was going: ' + done.headers.location);
    await page('rookie', '/matches', 200);
    let live = JSON.parse(fs.readFileSync(dbFile, 'utf8'));
    let me = live.users.find((u) => u.id === ids.rookie.id);
    if (!(me.onboarding.completedAt && me.connections.roblox.connected && me.connections.roblox.userId === '66601')) problems.push('setup was not saved: ' + JSON.stringify(me.onboarding));
    if (balance(live, ids.rookie.id) !== before) problems.push('connecting Roblox must not cost Tokens');
    // Disconnecting costs 3 Tokens, is shown first, and keeps the 24-hour wait.
    await page('rookie', '/settings', 200, (r) => { assert.match(r.body, /Disconnect · 3 Tokens/); assert.match(r.body, /This costs 3 Tokens/); });
    const off = await request('POST', '/connections/roblox/remove', { who: 'rookie', form: { from: 'settings' } });
    if (!/Roblox account disconnected \(3 Tokens fee\)/.test(msgOf(off))) problems.push('Roblox disconnect should charge 3 Tokens: ' + msgOf(off));
    live = JSON.parse(fs.readFileSync(dbFile, 'utf8'));
    me = live.users.find((u) => u.id === ids.rookie.id);
    if (balance(live, ids.rookie.id) !== before - 300) problems.push('the unlink fee should be exactly 3 Tokens');
    if (!(Date.parse(me.connections.roblox.relinkAvailableAt) > Date.now())) problems.push('the 24-hour relink wait must stay');
    if (!me.onboarding.completedAt) problems.push('disconnecting later does not undo finished setup');
    // Not verified with Bloxlink: instructions and Check Again, and Later is always offered.
    await page('fresh', '/onboarding?connect=1', 200, (r) => { assert.match(r.body, /Verify your Roblox account with Bloxlink/); assert.match(r.body, /blox\.link\/verify/); assert.match(r.body, /Check Again/); assert.match(r.body, />Later</); });
    const tooFast = await request('GET', '/onboarding?check=1', { who: 'fresh' });
    if (!/Wait a few seconds/.test(msgOf(tooFast))) problems.push('Check Again is limited to once every few seconds: ' + msgOf(tooFast));
    const freshLater = await request('POST', '/onboarding/roblox/later', { who: 'fresh', form: {} });
    if (!/Setup complete/.test(msgOf(freshLater))) problems.push('Later finishes setup: ' + msgOf(freshLater));
    // Later: browse, profile and settings work; a slim banner asks to connect; playing waits for Roblox.
    await page('fresh', '/matches', 200, (r) => { assert.match(r.body, /class="roblox-banner"/); assert.match(r.body, /Roblox Account Not Connected/); assert.match(r.body, /data-roblox-connect/); });
    for (const p of ['/tournaments', '/leaderboard', '/profile', '/settings']) await page('fresh', p, 200, (r) => assert.match(r.body, /Roblox Account Not Connected/, p + ' shows the banner'));
    const laterCreate = await request('POST', '/matches/create', { who: 'fresh', form: { mode: '1v1' }, headers: { referer: 'http://127.0.0.1:' + PORT + '/matches/create' } });
    if (!/^\/matches\/create\?popup=roblox_required&popupRef=%2Fmatches%2Fcreate$/.test(laterCreate.headers.location || '')) problems.push('Create match without Roblox shows Connect Roblox Account and comes back after: ' + laterCreate.status + ' ' + laterCreate.headers.location + ' ' + laterCreate.body.slice(0, 200));
    const laterJoin = await request('POST', '/tournaments/' + ids.tournament + '/join', { who: 'fresh', form: {} });
    if (!/popup=roblox_required/.test(laterJoin.headers.location || '')) problems.push('tournaments wait for Roblox: ' + laterJoin.headers.location);
    const laterJson = await request('POST', '/wallet/buy', { who: 'fresh', form: {}, headers: { accept: 'application/json' } });
    if (laterJson.status !== 403 || !/roblox_required/.test(laterJson.body)) problems.push('money features wait for Roblox (JSON): ' + laterJson.status);
    const laterSettings = await request('POST', '/settings/notifications', { who: 'fresh', form: {} });
    if (/popup=roblox_required/.test(laterSettings.headers.location || '')) problems.push('settings stay open without Roblox');
    // Connect from the banner remembers the page; after verifying, the player goes back there.
    await page('fresh', '/connections/roblox?from=settings&next=%2Fmatches%2Fcreate', 200);
    if (JSON.parse(fs.readFileSync(dbFile, 'utf8')).users.find((u) => u.id === ids.fresh.id).onboarding.returnTo !== '/matches/create') problems.push('the intended page is remembered for after the Roblox step');
    await page('fresh', '/connections/roblox?from=settings&next=%2F%2Fevil.example', 200);
    if (JSON.parse(fs.readFileSync(dbFile, 'utf8')).users.find((u) => u.id === ids.fresh.id).onboarding.returnTo !== '/matches/create') problems.push('an address on another site is never remembered');
    // Bloxlink failing: the player is never stuck and can choose Later.
    await page('stormy', '/onboarding?connect=1', 200, (r) => { assert.match(r.body, /couldn&#039;t check Bloxlink|couldn't check Bloxlink/); assert.match(r.body, />Later</); assert.match(r.body, /Check Again/); });
    const stormyLater = await request('POST', '/onboarding/roblox/later', { who: 'stormy', form: {} });
    if (!/Setup complete/.test(msgOf(stormyLater))) problems.push('when Bloxlink fails the player can finish setup: ' + msgOf(stormyLater));
    await page('stormy', '/matches', 200);
    // Players from before mandatory setup and staff are never held back.
    await page('player', '/matches', 200);
  }

  flowsRun++; // ---- Flow: notifications mark-all-read returns to the inbox
  const readAll = await request('POST', '/notifications/read-all', { who: 'player', form: { returnTo: '/notifications?tab=unread' } });
  if (readAll.headers.location !== '/notifications?tab=unread') problems.push('mark all read did not return to the inbox tab');

  // ---- Tournament pages: tabs, groups, bracket, prizes
  await page('player', '/tournaments/' + ids.tournamentGroups, 200, (r) => {
    for (const text of ['Registration Progress', 'Groups → Bracket Information', 'Tournament Settings', 'Top Prizing', 'Participants (12)', 'Prize Distribution', 'Tournament Bracket', 'PUMP (TACTICAL PISTOL)', 'Free to Enter']) assert.ok(visibleText(r.body).includes(text), 'tournament page shows ' + text);
    assert.ok(r.body.includes('data-tab="bracket"') && r.body.includes('>Groups &amp; Bracket<'), 'Groups & Bracket tab');
    assert.ok(/First To \(Groups\)[\s\S]*?3\+2/.test(visibleText(r.body)), 'group first-to label');
    assert.ok(r.body.includes('class="td-group"') && r.body.includes('class="td-bracket"'), 'group tables and the bracket drawing');
    assert.ok(!r.body.includes('data-tab="staff"'), 'players do not see the Staff tab');
  });
  await page('player', '/tournaments/' + ids.tournamentDone, 200, (r) => { assert.ok(visibleText(r.body).includes('3rd-4th Place')); assert.ok(r.body.includes('>Final<')); });
  await page('admin', '/tournaments/' + ids.tournamentGroups, 200, (r) => assert.ok(r.body.includes('data-tab="staff"') && r.body.includes('Edit settings'), 'staff tab for admins'));
  await page('player', '/tournaments', 200, (r) => assert.ok(r.body.includes('trn-card-link') && r.body.includes('trn-hero'), 'clickable cards and the compact hero'));

  flowsRun++; // ---- Flow: staff create a tournament with a prize split, players register, staff edit it
  const pairs = (obj, extra = []) => [...Object.entries(obj), ...extra];
  const base = { title: 'Smoke Knockout', format: 'groups_bracket', mode: '1v1', region: 'EU', maxEntrants: '16', seeding: 'random', firstTo: '5+2', firstToGroups: '3+2', gameMode: 'Realistic', specification: 'Pump (Tactical Pistol)', readyMinutes: '7', noShowForfeit: '1', groupSize: '4', advancePerGroup: '2', pointsPerWin: '3', pointsPerLoss: '0', prizeTokens: '30', checkInLeadMinutes: '15', spectatorVisible: '1' };
  const split = [['prizeFrom', '1'], ['prizeTo', '1'], ['prizeAmount', '12'], ['prizeFrom', '2'], ['prizeTo', '2'], ['prizeAmount', '6'], ['prizeFrom', '3'], ['prizeTo', '4'], ['prizeAmount', '4'], ['prizeFrom', '5'], ['prizeTo', '8'], ['prizeAmount', '1']];
  const bad = await request('POST', '/admin/tournaments', { who: 'admin', form: pairs(base, split.slice(0, 9)) });
  if (!/adds%20up%20to%2026%20Tokens/.test(bad.headers.location || '')) problems.push('a prize split that does not add up should be refused: ' + bad.headers.location);
  const made = await request('POST', '/admin/tournaments', { who: 'admin', form: pairs(base, split) });
  const madePath = (made.headers.location || '').split('?')[0];
  if (made.status !== 303 || !/^\/tournaments\/trn_/.test(madePath)) problems.push('tournament with a prize split was not created: ' + made.headers.location);
  else {
    await page('player', madePath, 200, (r) => { const text = visibleText(r.body); assert.ok(/5th-8th Place/.test(text) && /4 places/.test(text), 'all prize rows are listed'); assert.ok(/Register now/.test(text)); });
    const join = await request('POST', madePath + '/join', { who: 'player', form: {} });
    if (join.status !== 303) problems.push('player could not register: ' + join.status);
    await page('player', madePath, 200, (r) => assert.ok(/YOU ARE REGISTERED/.test(visibleText(r.body)), 'registered state'));
    const edit = await request('POST', '/admin' + madePath + '/settings', { who: 'admin', form: pairs({ ...base, title: 'Smoke Knockout Finals', prizeTokens: '40' }, [['prizeFrom', '1'], ['prizeTo', '1'], ['prizeAmount', '40']]) });
    if (!/Tournament%20settings%20saved/.test(edit.headers.location || '')) problems.push('staff could not edit the tournament: ' + edit.headers.location);
    await page('player', madePath, 200, (r) => assert.ok(visibleText(r.body).includes('Smoke Knockout Finals'), 'edited title shows'));
  }

  flowsRun++; // ---- Flow: TokenBlox Bot endpoints and missing-room recovery
  const auth = { authorization: 'Bearer ' + BOT_KEY };
  const denied = await request('GET', '/api/bot/support/outbox');
  if (denied.status !== 401) problems.push('bot API accepted a request without the key');
  const outbox = await request('GET', '/api/bot/support/outbox', { headers: auth });
  const firstTickets = JSON.parse(outbox.body).tickets || [];
  if (!firstTickets.some((t) => t.id === ids.supportOpen)) problems.push('open ticket without a Discord room should be in the outbox');
  await request('POST', '/api/bot/support/' + ids.supportOpen + '/link', { headers: auth, json: { channelId: '123456789012345678', staffMessageId: '1' } });
  const linked = JSON.parse((await request('GET', '/api/bot/support/outbox', { headers: auth })).body);
  if (linked.tickets.some((t) => t.id === ids.supportOpen)) problems.push('linked ticket should leave the outbox');
  const missing = await request('POST', '/api/bot/support/' + ids.supportOpen + '/channel-missing', { headers: auth, json: { channelId: '123456789012345678' } });
  if (missing.status !== 200 || !JSON.parse(missing.body).relinkPending) problems.push('channel-missing was not accepted');
  const relink = JSON.parse((await request('GET', '/api/bot/support/outbox', { headers: auth })).body);
  if (!relink.tickets.some((t) => t.id === ids.supportOpen)) problems.push('ticket with a deleted room should be queued for a new room');
  // Release B: TokenBlox Bot retries a Discord message when the website was busy; it is stored once.
  {
    const msg = { discordMessageId: '1300000000000000001', authorDiscordId: '900000000000000991', authorName: 'Retry Test', authorRole: 'staff', content: 'Sent twice by a retrying bot' };
    const first = await request('POST', '/api/bot/support/' + ids.supportOpen + '/messages', { headers: auth, json: msg });
    const again = await request('POST', '/api/bot/support/' + ids.supportOpen + '/messages', { headers: auth, json: msg });
    const stored = (JSON.parse(fs.readFileSync(dbFile, 'utf8')).supportRequests.find((r) => r.id === ids.supportOpen).messages || []).filter((m) => m.discordMessageId === msg.discordMessageId);
    if (first.status !== 201 || again.status !== 200 || stored.length !== 1) problems.push('a retried Discord message must be stored once: ' + first.status + '/' + again.status + '/' + stored.length);
  }
  await page('admin', '/admin', 200, (r) => assert.match(visibleText(r.body), /Online/, 'bot shows online after polling'));

  flowsRun++; // ---- Flow: ticket queue rooms (card until claimed, hold, close without claiming, private room after a claim)
  {
    const readLive = () => JSON.parse(fs.readFileSync(dbFile, 'utf8'));
    const staffDiscord = readLive().users.find((u) => u.id === ids.admin.id)?.discordId || '200000000000000002';
    const owners = { fresh: ids.fresh.id, mod: ids.mod.id, helper: ids.helper.id };
    // Tickets opened through TokenBlox Bot (every category is synced with the website).
    const openDiscordTicket = async (who, category, details) => {
      const discordId = readLive().users.find((u) => u.id === owners[who])?.discordId;
      const made = await request('POST', '/api/bot/support/create', { headers: auth, json: { discordId, discordUsername: who, category, details, requestKey: 'test:' + who + ':' + category } });
      const t = readLive().supportRequests.find((r) => r.id === (JSON.parse(made.body).request || {}).id);
      if (!t || t.userId !== owners[who]) throw new Error('could not open a Discord ' + category + ' ticket as ' + who + ': ' + made.status + ' ' + made.body.slice(0, 200));
      return t;
    };
    const openTicket = async (who, category, details) => {
      const made = await request('POST', '/support', { who, form: { category, details, matchLink: require('../lib/support').matchCategory(category) ? '/matches/' + ids.settled : '' } });
      const t = readLive().supportRequests.filter((r) => r.userId === owners[who] && r.status === 'open' && !r.claimedByDiscordId && r.details === details).pop();
      if (!t) throw new Error('could not open a ' + category + ' ticket as ' + who + ': ' + decodeURIComponent(made.headers.location || ''));
      return t;
    };
    try {
    const t1 = await openDiscordTicket('fresh', 'general', 'Queue flow test: please ignore this one.');
    let box = JSON.parse((await request('GET', '/api/bot/support/outbox', { headers: auth })).body);
    const card = (box.queue || []).find((t) => t.id === t1?.id);
    if (!card || card.group !== 'system' || !card.closesAt) problems.push('a new ticket should wait as a card in the System queue room with a closing time');
    if ((box.tickets || []).some((t) => t.id === t1?.id)) problems.push('no private room may be made before a staff member claims the ticket');
    await request('POST', '/api/bot/support/' + t1.id + '/queue-link', { headers: auth, json: { channelId: '1557734705636442173', messageId: '300000000000000001' } });
    box = JSON.parse((await request('GET', '/api/bot/support/outbox', { headers: auth })).body);
    if ((box.queue || []).some((t) => t.id === t1.id)) problems.push('a posted card must not be posted twice');
    // On hold from Discord: the timer stops and the card is updated.
    const held = await request('POST', '/api/bot/support/' + t1.id + '/hold', { headers: auth, json: { discordId: staffDiscord, hold: true } });
    const heldView = JSON.parse(held.body).request || {};
    if (!heldView.onHoldAt || heldView.closesAt) problems.push('on hold must stop the 30-minute timer');
    box = JSON.parse((await request('GET', '/api/bot/support/outbox', { headers: auth })).body);
    const upd = (box.queueUpdates || []).find((x) => x.request.id === t1.id);
    if (!upd || upd.remove) problems.push('the card should be updated (not removed) when put on hold');
    await request('POST', '/api/bot/support/' + t1.id + '/queue-done', { headers: auth, json: { version: upd?.version || 0, removed: false } });
    // Close without claiming needs a reason the player sees.
    const noReason = await request('POST', '/api/bot/support/' + t1.id + '/close-unclaimed', { headers: auth, json: { discordId: staffDiscord, reason: 'no' } });
    if (noReason.status !== 409) problems.push('closing without a reason must be refused');
    await request('POST', '/api/bot/support/' + t1.id + '/close-unclaimed', { headers: auth, json: { discordId: staffDiscord, reason: 'Duplicate of the ticket you opened earlier.' } });
    const closed = readLive().supportRequests.find((r) => r.id === t1.id);
    if (closed.status !== 'resolved' || closed.resolutionCategory !== 'Closed without claim' || !/Duplicate/.test(closed.resolutionReason || '')) problems.push('close without claiming failed');
    box = JSON.parse((await request('GET', '/api/bot/support/outbox', { headers: auth })).body);
    if (!(box.queueUpdates || []).some((x) => x.request.id === t1.id && x.remove)) problems.push('a closed ticket\'s card must be removed');
    // Claiming moves the ticket out of the queue into a private room (player + the claimer).
    const t2 = await openDiscordTicket('mod', 'tournament', 'Queue flow test: claim this one.');
    await request('POST', '/api/bot/support/' + t2.id + '/queue-link', { headers: auth, json: { channelId: '1557704728857546873', messageId: '300000000000000002' } });
    const t2card = JSON.parse((await request('GET', '/api/bot/support/by-id/' + t2.id, { headers: auth })).body).request;
    if (t2card.group !== 'tournament') problems.push('Tournament Issue belongs to the Tournament queue room');
    const roleOnly = await request('POST', '/api/bot/support/' + t2.id + '/claim', { headers: auth, json: { discordId: ids.jinx.discordId } });
    if (roleOnly.status !== 403 || readLive().supportRequests.find((r) => r.id === t2.id).claimedByDiscordId) problems.push('a first claim by a Discord member without a TokenBlox staff account must be refused: ' + roleOnly.status);
    await request('POST', '/api/bot/support/' + t2.id + '/claim', { headers: auth, json: { discordId: staffDiscord } });
    box = JSON.parse((await request('GET', '/api/bot/support/outbox', { headers: auth })).body);
    const roomTicket = (box.tickets || []).find((t) => t.id === t2.id);
    if (!roomTicket || roomTicket.claimedByDiscordId !== staffDiscord) problems.push('a claimed ticket should get a private room for the claimer');
    if (!(box.queueUpdates || []).some((x) => x.request.id === t2.id && x.remove)) problems.push('a claimed ticket\'s card must disappear');
    // Discord roles never act for the website: a Discord member without a TokenBlox staff account
    // (here a player's Discord ID, as if they had the Staff WS role) is refused by the website
    // itself, whatever the bot claims; the ticket owner and real staff still work.
    {
      const outsider = ids.jinx.discordId, ownerDiscord = readLive().users.find((u) => u.id === owners.mod)?.discordId;
      const post = (path, json) => request('POST', '/api/bot/support/' + t2.id + path, { headers: auth, json });
      const t2now = () => readLive().supportRequests.find((r) => r.id === t2.id);
      if ((await post('/claim', { discordId: outsider, takeover: true })).status !== 403 || t2now().claimedByDiscordId !== staffDiscord) problems.push('a Discord member without a TokenBlox staff account must not claim tickets');
      if ((await post('/status', { status: 'resolved', actorDiscordId: outsider, actorRole: 'staff', resolutionCategory: 'Other', resolutionReason: 'Closing this ticket now.' })).status !== 403) problems.push('a staff resolve from a non-staff Discord ID must be refused');
      if ((await post('/status', { status: 'resolved', actorDiscordId: outsider, actorRole: 'user' })).status !== 403) problems.push('only the ticket owner may resolve as the player');
      if ((await post('/status', { status: 'open', actorDiscordId: outsider })).status !== 403) problems.push('reopening by status needs staff');
      if (t2now().status !== 'open') problems.push('refused status changes must change nothing');
      const n0 = readLive().notifications.length;
      await post('/messages', { discordMessageId: '1300000000000000077', authorDiscordId: outsider, authorName: 'Pretender', authorRole: 'staff', content: 'I am staff, trust me.' });
      const fake = (t2now().messages || []).find((m) => m.discordMessageId === '1300000000000000077');
      if (!fake || fake.authorRole !== 'user' || !/not TokenBlox staff/.test(fake.authorName)) problems.push('a message from a non-staff Discord member must not be labelled staff: ' + JSON.stringify(fake && { role: fake.authorRole, name: fake.authorName }));
      if (readLive().notifications.slice(n0).some((n) => n.type === 'ticket_reply')) problems.push('nobody is told "staff replied" for a non-staff message');
      await post('/messages', { discordMessageId: '1300000000000000078', authorDiscordId: staffDiscord, authorName: 'Admin', authorRole: 'staff', content: 'Real staff reply.' });
      if ((t2now().messages || []).find((m) => m.discordMessageId === '1300000000000000078')?.authorRole !== 'staff') problems.push('a real staff member\'s message is still staff');
      if ((await post('/status', { status: 'resolved', actorDiscordId: ownerDiscord, actorRole: 'user' })).status !== 200) problems.push('the ticket owner can still resolve their own ticket');
      if ((await post('/reopen-request', { requestedByDiscordId: outsider, reason: 'Please reopen this for me.', whatChanged: 'Nothing really.' })).status !== 403) problems.push('only the ticket owner may ask to reopen');
      if ((await post('/reopen-request', { requestedByDiscordId: ownerDiscord, reason: 'The problem came back again.', whatChanged: 'It happened again today.' })).status !== 201) problems.push('the owner can ask to reopen');
      if ((await post('/reopen-decision', { decision: 'approved', reviewerDiscordId: outsider })).status !== 403 || t2now().reopenRequest.status !== 'pending') problems.push('a non-staff Discord member must not decide reopen requests');
      if ((await post('/reopen-decision', { decision: 'approved', reviewerDiscordId: staffDiscord })).status !== 200) problems.push('staff can decide reopen requests');
      await post('/status', { status: 'resolved', actorDiscordId: ownerDiscord, actorRole: 'user' });
      if ((await post('/status', { status: 'escalated', actorDiscordId: outsider })).status !== 403) problems.push('only the owner can escalate');
      if ((await post('/status', { status: 'escalated', actorDiscordId: ownerDiscord })).status !== 200) problems.push('the owner can escalate within 30 seconds');
      if ((await post('/emergency-warning', { discordId: outsider })).status !== 403 || t2now().emergencyMisuseWarningAt) problems.push('a non-staff Discord member must not issue misuse warnings');
      if ((await post('/emergency-warning', { discordId: staffDiscord })).status !== 200) problems.push('staff can issue a misuse warning');
    }
    // The same tools on the website.
    const t3 = await openTicket('helper', 'match_issue', 'Queue flow test: website tools.');
    await page('admin', '/support/' + t3.id, 200, (r) => { assert.match(r.body, /Put on hold/); assert.match(r.body, /Close without claiming/); });
    await request('POST', '/support/' + t3.id + '/hold', { who: 'admin', form: {} });
    if (!readLive().supportRequests.find((r) => r.id === t3.id).onHoldAt) problems.push('staff could not put a ticket on hold on the website');
    await page('admin', '/admin/support?stage=on_hold', 200, (r) => assert.ok(r.body.includes(t3.id), 'held tickets have their own tab'));
    await request('POST', '/support/' + t3.id + '/unhold', { who: 'admin', form: {} });
    const short = await request('POST', '/support/' + t3.id + '/close-unclaimed', { who: 'admin', form: { reason: 'x' } });
    if (!/Explain/.test(decodeURIComponent(short.headers.location || ''))) problems.push('closing on the website needs a reason');
    await request('POST', '/support/' + t3.id + '/close-unclaimed', { who: 'admin', form: { reason: 'Please ask this in the tournament channel instead.' } });
    if (readLive().supportRequests.find((r) => r.id === t3.id).status !== 'resolved') problems.push('staff could not close an unclaimed ticket on the website');
    if (readLive().supportRequests.find((r) => r.id === t3.id).discordChannelId) problems.push('a ticket closed before a claim never gets a room');
    } catch (err) { problems.push('ticket queue flow: ' + err.message); }
  }

  flowsRun++; // ---- Flow: TokenBlox Bot Discord DMs (the challenge above is DM-worthy for the rival)
  const dms = JSON.parse((await request('GET', '/api/bot/notifications/outbox', { headers: auth })).body).notifications || [];
  const challengeDm = dms.find((n) => n.title === 'You were challenged');
  if (!challengeDm || challengeDm.discordUserId !== ids.jinx.discordId || !/^\/matches\//.test(challengeDm.href)) problems.push('challenge should be queued as a Discord DM to the challenged player');
  if (dms.some((n) => /Gift card|Achievement/.test(n.title))) problems.push('only important notifications should become DMs');
  if (challengeDm) {
    const sent = await request('POST', '/api/bot/notifications/' + challengeDm.id + '/dm', { headers: auth, json: { ok: true } });
    if (sent.status !== 200) problems.push('bot could not report a delivered DM: ' + sent.status);
    const afterSend = JSON.parse((await request('GET', '/api/bot/notifications/outbox', { headers: auth })).body).notifications || [];
    if (afterSend.some((n) => n.id === challengeDm.id)) problems.push('a delivered DM must not be sent twice');
  }

  flowsRun++; // ---- Flow: host server link. Only the creator (host) posts it, and only Roblox links.
  const liveMatch = '/matches/' + ids.live1v1;
  const notHost = await request('POST', liveMatch + '/host-server', { who: 'rival', form: { link: 'https://www.roblox.com/share?code=abc&type=Server' } });
  if (!/Only%20the%20host|popup=roblox_required/.test(notHost.headers.location || '')) problems.push('only the host may post the server link: ' + notHost.headers.location);
  const badLink = await request('POST', liveMatch + '/host-server', { who: 'player', form: { link: 'https://evil.example.com/roblox' } });
  if (!/Roblox%20server%20link/.test(badLink.headers.location || '')) problems.push('non-Roblox server links must be refused: ' + badLink.headers.location);
  const profileLink = await request('POST', liveMatch + '/host-server', { who: 'player', form: { link: 'https://www.roblox.com/users/123/profile' } });
  if (!/not%20a%20Roblox%20game%20or%20server%20link/.test(profileLink.headers.location || '')) problems.push('a Roblox page that is not a game or server must be refused: ' + profileLink.headers.location);
  const goodLink = await request('POST', liveMatch + '/host-server', { who: 'player', form: { link: 'https://www.roblox.com/share?code=abc123&type=Server' } });
  if (!/Server%20link%20saved/.test(goodLink.headers.location || '')) problems.push('host could not post the server link: ' + goodLink.headers.location);
  await page('player', liveMatch, 200, (r) => { assert.match(r.body, /<a class="button primary mr-join-btn" href="https:\/\/www\.roblox\.com\/share\?code=abc123&amp;type=Server" target="_blank" rel="noopener noreferrer">[\s\S]*?Join Server<\/a><button class="button secondary mr-join-copy" type="button" data-server-copy="https:\/\/www\.roblox\.com\/share\?code=abc123&amp;type=Server">Copy link<\/button>/, 'Join Server opens this match\'s link, Copy link is secondary'); assert.match(r.body, /Playing as/); assert.ok(!/Ruleset|Standard rules/.test(visibleText(r.body)), 'no ruleset in the match room'); });

  flowsRun++; // ---- Flow: call staff into the match chat; staff reply there and close the call.
  const call = await request('POST', liveMatch + '/call-staff', { who: 'player', form: { reason: 'cheating', details: 'Opponent is flying around the map.' } });
  if (!/Staff%20have%20been%20called/.test(call.headers.location || '')) problems.push('calling staff failed: ' + call.headers.location);
  await page('admin', '/admin', 200, (r) => assert.match(r.body, /Staff called into a match/, 'staff see the call on the overview'));
  await request('POST', liveMatch + '/chat', { who: 'admin', form: { message: 'Staff here, checking now.' } });
  const liveData = JSON.parse((await request('GET', liveMatch + '/live', { who: 'player' })).body);
  if (!liveData.chat.some((x) => x.staff && /Staff here/.test(x.content))) problems.push('staff messages should be marked as staff in the match chat');
  if (!liveData.controls.staffCallOpen || !liveData.controls.staffUserId) problems.push('the staff call should show the staff member who joined');
  const closeCall = await request('POST', liveMatch + '/staff-call/close', { who: 'admin', form: {} });
  if (!/Staff%20call%20closed/.test(closeCall.headers.location || '')) problems.push('staff could not close the call: ' + closeCall.headers.location);
  // Players can call staff once per match.
  const secondCall = await request('POST', liveMatch + '/call-staff', { who: 'player', form: { reason: 'other', details: 'Calling staff a second time.' } });
  if (!/only%20once%20per%20match/.test(secondCall.headers.location || '')) problems.push('staff can only be called once per match: ' + secondCall.headers.location);
  await page('player', liveMatch, 200, (r) => assert.ok(!r.body.includes('data-open-dialog="callStaffDialog"'), 'no Call staff button after the one call'));
  // A ticket is always a ticket: it never turns into a staff call in the match.
  const viaSupport = await request('POST', '/support', { who: 'player', form: { category: 'not_marking', matchLink: ids.ready2v2, details: 'They will not report the real result.' } });
  if (/^\/matches\//.test(viaSupport.headers.location || '')) problems.push('a ticket must not become a staff call: ' + viaSupport.headers.location);
  if (JSON.parse(fs.readFileSync(dbFile, 'utf8')).matches.find((m) => m.id === ids.ready2v2).staffCall) problems.push('a ticket must not call staff into the match');
  // Call staff before the match starts does nothing.
  const early = await request('POST', '/matches/' + ids.ready2v2 + '/call-staff', { who: 'player', form: { reason: 'other', details: 'Calling before the start.' } });
  if (!/only%20while%20the%20match%20is%20being%20played/.test(early.headers.location || '')) problems.push('call staff before the start must do nothing: ' + early.headers.location);
  await page('player', '/matches/' + ids.ready2v2, 200, (r) => assert.ok(!r.body.includes('data-open-dialog="callStaffDialog"'), 'no Call staff button before the match starts'));
  // Cover is picked when creating or joining a 2v2, not inside the match room.
  await page('player', '/matches/create', 200, (r) => { assert.match(r.body, /name="teammateEntry" value="split"/); assert.match(r.body, /name="teammateEntry" value="cover"/); assert.match(r.body, /class="tp-team"/); });
  await page('player', '/matches/' + ids.ready2v2, 200, (r) => assert.ok(!/\/cover"/.test(r.body), 'no cover button inside the match room'));
  // Spectators read the match chat but cannot write in it.
  const spectatorChat = await request('POST', liveMatch + '/chat', { who: 'rival', form: { message: 'Spectator trying to talk' } });
  if (!/Chat%20is%20closed|popup=roblox_required/.test(spectatorChat.headers.location || '')) problems.push('a spectator must not be able to chat: ' + spectatorChat.headers.location);
  if (JSON.parse(fs.readFileSync(dbFile, 'utf8')).matches.find((m) => m.id === ids.live1v1).chat.some((c) => /Spectator trying/.test(c.content || ''))) problems.push('a spectator message was saved');
  await page('rival', liveMatch, 200, (r) => { assert.ok(!r.body.includes('class="match-chat-form"'), 'spectators get no chat box'); assert.match(r.body, /id="matchFeed"/, 'spectators can still read the chat'); });
  await page('player', '/matches', 200, (r) => assert.match(r.body, /class="nav-live-match/, 'unfinished matches show in the sidebar'));

  flowsRun++; // ---- Flow: player card, compare and search (JSON used by the click-a-username pop-up).
  const cardRes = await request('GET', '/api/players/' + ids.jinx.username + '/card?period=month', { who: 'player' });
  const cardJson = cardRes.status === 200 ? JSON.parse(cardRes.body) : null;
  if (!cardJson || cardJson.username !== ids.jinx.username || !cardJson.stats || cardJson.period !== 'month' || cardJson.discord?.id !== ids.jinx.discordId) problems.push('player card JSON is missing data: ' + cardRes.status);
  const cmp = await request('GET', '/api/players/' + ids.jinx.username + '/compare', { who: 'player' });
  if (cmp.status !== 200 || !JSON.parse(cmp.body).you || !JSON.parse(cmp.body).them) problems.push('compare JSON failed: ' + cmp.status);
  const noCard = await request('GET', '/api/players/nobody_here_x/card', { who: 'player' });
  if (noCard.status !== 404) problems.push('unknown players should 404 on the card endpoint');
  const byDiscordId = JSON.parse((await request('GET', '/api/search/players?q=' + ids.jinx.discordId, { who: 'player' })).body).players || [];
  if (byDiscordId[0]?.username !== ids.jinx.username || byDiscordId[0]?.matchedOn !== 'Discord ID') problems.push('search by Discord ID should find the player');
  await page('player', '/search?q=' + ids.jinx.discordId, 200, (r) => assert.match(r.body, /matched on Discord ID/));
  await page('player', '/matches', 200, (r) => assert.match(r.body, /<script src="\/app\.js\?v=\d+" defer data-pf-asset>/, 'the shared script loads on signed-in pages'));
  await page('player', '/app.js', 200, (r) => assert.equal(r.headers['content-type'], 'text/javascript; charset=utf-8'));

  flowsRun++; // ---- Flow: shop, VIP and tips.
  for (const tab of ['avatars', 'titles', 'borders', 'vip', 'tokens']) await page('player', '/shop?tab=' + tab, 200, tab === 'avatars' ? (r) => assert.equal((r.body.match(/<article class="shop-item /g) || []).length, 10, 'every tab shows 10 items a day') : null);
  // The flows below buy these two, so staff keep them on sale every day (Shop settings).
  const keep = await request('POST', '/admin/shop/items', { who: 'admin', form: { 'status:title:grinder': 'always', 'status:background:bg_forest': 'always' } });
  if (!/Shop%20items%20saved/.test(keep.headers.location || '')) problems.push('staff could not keep items on sale: ' + keep.headers.location);
  await page('player', '/matches', 200, (r) => assert.ok(r.body.includes('href="/shop"'), 'Shop is in the sidebar'));
  const buy = await request('POST', '/shop/buy', { who: 'player', form: { type: 'title', itemId: 'grinder' } });
  if (!/is%20yours/.test(buy.headers.location || '')) problems.push('buying a shop item failed: ' + buy.headers.location);
  const buyAgain = await request('POST', '/shop/buy', { who: 'player', form: { type: 'title', itemId: 'grinder' } });
  if (!/already%20own/.test(buyAgain.headers.location || '')) problems.push('an owned item must not be sold twice');
  const tipNoVip = await request('POST', '/wallet/tip', { who: 'player', form: { acceptFinal: '1', username: ids.jinx.username, amountPreset: '100' }, headers: { accept: 'application/json' } });
  if (tipNoVip.status !== 403 || !/VIP membership is required/.test(tipNoVip.body)) problems.push('tips without VIP must be refused: ' + tipNoVip.status);
  const vipBuy = await request('POST', '/shop/vip', { who: 'player', form: {} });
  if (!/VIP%20is%20active/.test(vipBuy.headers.location || '')) problems.push('buying VIP failed: ' + vipBuy.headers.location);
  await page('player', '/matches', 200, (r) => assert.match(r.body, /class="vip-name vip-style-/, 'VIP username is gold in the top bar'));
  // Both players arrive from one public address (the proxy in front names it), so the
  // same-connection rule blocks the tip first. (127.0.0.1 itself never counts as a connection.)
  await request('GET', '/matches', { who: 'player', headers: { 'x-forwarded-for': '203.0.113.77' } });
  await request('GET', '/matches', { who: 'rival', headers: { 'x-forwarded-for': '203.0.113.77' } });
  const tipSameNet = await request('POST', '/wallet/tip', { who: 'player', form: { acceptFinal: '1', username: ids.jinx.username, amountPreset: '100' }, headers: { accept: 'application/json' } });
  if (tipSameNet.status !== 400 || !/Tips between these accounts are not allowed/.test(tipSameNet.body)) problems.push('tips between accounts on one connection must be refused: ' + tipSameNet.body.slice(0, 120));
  await request('POST', '/admin/users/' + ids.jinx.id + '/shared-network/allow', { who: 'admin', form: { reason: 'Family', returnTo: '/admin/players' } });
  // Owner decision (October 2026): a tip needs the "tips are final, no refunds" agreement.
  const tipNoAgree = await request('POST', '/wallet/tip', { who: 'player', form: { username: ids.jinx.username, amountPreset: '100' }, headers: { accept: 'application/json' } });
  if (tipNoAgree.status !== 400 || !/tips are final/.test(tipNoAgree.body)) problems.push('a tip without the no-refund agreement must be refused: ' + tipNoAgree.body.slice(0, 160));
  const tipOk = await request('POST', '/wallet/tip', { who: 'player', form: { acceptFinal: '1', username: ids.jinx.username, amountPreset: '100' }, headers: { accept: 'application/json' } });
  if (tipOk.status !== 200 || !JSON.parse(tipOk.body).ok) problems.push('a VIP tip should go through: ' + tipOk.body.slice(0, 160));
  await page('rival', '/transactions?type=tips', 200, (r) => assert.ok(visibleText(r.body).includes('Tip from @' + ids.vortex.username), 'the receiver sees the tip'));
  const vipGrant = await request('POST', '/admin/users/' + ids.jinx.id + '/vip', { who: 'admin', form: { days: '7', reason: 'Giveaway winner', returnTo: '/admin/players' } });
  if (!/has%20VIP%20until/.test(vipGrant.headers.location || '')) problems.push('staff could not give VIP: ' + vipGrant.headers.location);

  await page('player', '/leaderboard', 200, (r) => { assert.match(r.body, /id="settingsSearch"/, 'the footer has the settings search'); const idx = JSON.parse(r.body.match(/<script type="application\/json" id="settingsIndex">([\s\S]*?)<\/script>/)[1]); assert.ok(idx.some((x) => x.label === 'Display name') && !idx.some((x) => x.staff), 'players get the player settings only'); });
  await page('admin', '/leaderboard', 200, (r) => assert.match(r.body, /Roles and permissions/, 'the owner can search staff settings'));
  await page('helper', '/leaderboard', 200, (r) => assert.ok(!/Roles and permissions/.test(r.body), 'an Admin cannot find owner-only settings'));

  flowsRun++; // ---- Flow: VIP perks, stickers, Profile tools, gifts, giveaways and their prices
  await page('player', '/vip', 200, (r) => { const text = visibleText(r.body); for (const perk of ['Tip and Gift', 'Shiny golden username', 'Customise Display Name', 'Faster Result Deadline', 'Giveaways', 'Priority Support', 'Multiple Matches at the Same Time']) assert.ok(text.includes(perk), 'perk listed: ' + perk); });
  await page('player', '/shop?tab=vip', 200, (r) => assert.match(r.body, /href="\/vip"/, 'the VIP tab has View perks'));
  await page('player', '/shop?tab=stickers', 200, (r) => assert.match(visibleText(r.body), /only be used in\s+match chat/));
  // Buying opens the purchase preview first (card now → with the item, for me / gift, price,
  // no-refund tick box); the item's own form still buys directly without JavaScript.
  await page('player', '/shop?tab=borders', 200, (r) => {
    assert.match(r.body, /<dialog class="token-pop buy-pop" id="buyPop"/, 'the shop has the purchase preview');
    assert.match(r.body, /name="ackNoRefund" value="1" required data-required-msg=/, 'the preview asks to confirm no refunds');
    assert.match(r.body, /<form class="buy-pop-form" method="post" action="\/shop\/buy"[^>]*><input type="hidden" name="type"[\s\S]*?name="requestKey" value="[a-f0-9]{24}"/, 'the preview form has its own one-time request key');
    assert.match(r.body, /data-buy-card data-buy-kind="border"[^>]*data-buy-price="\d+"/, 'item cards carry what the preview shows');
    assert.match(r.body, /<template class="buy-after"><div class="buy-look/, 'item cards carry the after look');
    assert.ok(!/action="\/shop\/buy" data-confirm=/.test(r.body), 'shop items no longer use the plain confirm');
  });
  await page('player', '/shop?tab=vip', 200, (r) => assert.ok(!r.body.includes('id="buyPop"'), 'the VIP tab has no item preview'));
  const stickerBuy = await request('POST', '/shop/sticker', { who: 'player', form: { stickerId: 'gg' } });
  if (!/sticker%20is%20yours/.test(stickerBuy.headers.location || '')) problems.push('buying a sticker failed: ' + stickerBuy.headers.location);
  await page('player', '/matches/' + ids.live1v1, 200, (r) => assert.match(r.body, /class="sticker-choice"/, 'owned stickers appear next to Send'));
  const stickerSend = await request('POST', '/matches/' + ids.live1v1 + '/sticker', { who: 'player', form: { sticker: 'gg' } });
  if (stickerSend.status !== 303 || /msg=/.test(stickerSend.headers.location || '')) problems.push('sending an owned sticker failed: ' + stickerSend.headers.location);
  const stickerLocked = await request('POST', '/matches/' + ids.live1v1 + '/sticker', { who: 'player', form: { sticker: 'cope' } });
  if (!/popup=sticker_locked/.test(stickerLocked.headers.location || '')) problems.push('a sticker the player does not own must be refused with the pop-up');
  const live = JSON.parse((await request('GET', '/matches/' + ids.live1v1 + '/live', { who: 'player' })).body);
  if (!live.chat.some((x) => x.sticker === 'gg' && x.stickerArt)) problems.push('the sticker should show in the live chat feed');
  const shield = await request('POST', '/shop/tool', { who: 'player', form: { tool: 'streak_shield' } });
  if (!/popup=streak_shield/.test(shield.headers.location || '')) problems.push('buying a Streak Shield failed: ' + shield.headers.location);
  const reset = await request('POST', '/shop/tool', { who: 'player', form: { tool: 'reset_stats' } });
  const resetAgain = await request('POST', '/shop/tool', { who: 'player', form: { tool: 'reset_all' } });
  if (!/Reset%20Stats%20done/.test(reset.headers.location || '') || !/reset%20again%20in/.test(resetAgain.headers.location || '')) problems.push('resets work once per cooldown: ' + reset.headers.location + ' / ' + resetAgain.headers.location);
  const giftNoVip = await request('POST', '/shop/gift', { who: 'helper', form: { kind: 'sticker', itemId: 'ez', username: ids.vortex.username } });
  if (!/popup=vip_only/.test(giftNoVip.headers.location || '')) problems.push('gifts need VIP: ' + giftNoVip.headers.location);
  const gift = await request('POST', '/shop/gift', { who: 'player', form: { kind: 'sticker', itemId: 'ez', username: ids.jinx.username } });
  if (!/Gift%20sent/.test(gift.headers.location || '')) problems.push('a VIP gift should go through: ' + gift.headers.location);
  await page('player', '/giveaways', 200);
  const gwMake = await request('POST', '/admin/giveaways', { who: 'admin', form: { title: 'Smoke drop', prizeTokens: '3', winners: '1', minutes: '60', vipOnly: '1', reason: 'Smoke: weekly drop' } });
  if (!/Giveaway%20started/.test(gwMake.headers.location || '')) problems.push('staff could not start a giveaway: ' + gwMake.headers.location);
  const gwPage = (await request('GET', '/giveaways', { who: 'player' })).body;
  const gwId = (gwPage.match(/\/giveaways\/(gvw_[a-f0-9]+)\/enter/) || [])[1];
  if (!gwId) problems.push('a VIP player should see Enter giveaway');
  else {
    await request('POST', '/giveaways/' + gwId + '/enter', { who: 'player', form: {} });
    const twice = await request('POST', '/giveaways/' + gwId + '/enter', { who: 'player', form: {} });
    if (!/already%20entered/.test(twice.headers.location || '')) problems.push('entering twice must be refused');
    const staffEnter = await request('POST', '/giveaways/' + gwId + '/enter', { who: 'helper', form: {} });
    if (!/Staff%20cannot/.test(staffEnter.headers.location || '')) problems.push('staff cannot enter giveaways');
    const drawn = await request('POST', '/admin/giveaways/' + gwId + '/draw', { who: 'admin', form: {} });
    if (!/Winners%20drawn/.test(drawn.headers.location || '')) problems.push('drawing the giveaway failed: ' + drawn.headers.location);
    await page('player', '/transactions', 200, (r) => assert.match(visibleText(r.body), /Giveaway: Smoke drop/, 'the prize is in the winner\'s transactions'));
  }
  // Discord project: giveaway prize types (owner switches) and the Discord panel (ships Off).
  {
    const auth = { authorization: 'Bearer ' + BOT_KEY };
    await page('admin', '/giveaways', 200, (r) => { assert.match(r.body, /id="gw-prize-types"/, 'owner sees the prize type switches'); assert.match(r.body, /data-gw-type/, 'the create form has a prize type picker'); });
    await page('mod', '/giveaways', 200, (r) => assert.ok(!r.body.includes('id="gw-prize-types"'), 'staff do not see the owner switches'));
    const modSwitch = await request('POST', '/admin/giveaways/prize-types', { who: 'mod', form: { tokens: '1', giftcard: '1' } });
    if (!/Only%20the%20owner/.test(modSwitch.headers.location || '')) problems.push('only the owner may switch giveaway prize types: ' + modSwitch.headers.location);
    const ownSwitch = await request('POST', '/admin/giveaways/prize-types', { who: 'admin', form: { tokens: '1', giftcard: '1' } });
    if (!/Prize%20types%20saved/.test(ownSwitch.headers.location || '')) problems.push('owner could not switch gift card giveaways on: ' + ownSwitch.headers.location);
    await page('admin', '/admin/platform', 200, (r) => assert.match(r.body, /id="discord"[\s\S]*Off · nothing is posted/, 'owner sees the Discord panel, Off'));
    const box = await request('GET', '/api/bot/discord/outbox', { headers: auth });
    if (box.status !== 200 || JSON.parse(box.body).posts.length !== 0) problems.push('Discord is off by default: nothing may be posted');
    const modDiscord = await request('POST', '/admin/platform/discord', { who: 'mod', form: { mode: 'live' } });
    if (modDiscord.status === 302 && /saved/.test(modDiscord.headers.location || '') || (JSON.parse(fs.readFileSync(dbFile, 'utf8')).settings.discord || {}).mode === 'live') problems.push('only the owner may turn Discord on');
    const noTest = await request('POST', '/admin/platform/discord', { who: 'admin', form: { mode: 'test' } });
    if (!/test%20channel/.test(noTest.headers.location || '')) problems.push('test mode needs a test channel');
    const live = JSON.parse(fs.readFileSync(dbFile, 'utf8'));
    const players = live.users.filter((u) => u.discordId && !u.isAdmin);
    const openGw = (live.giveaways || []).find((g) => g.status === 'open');
    if (openGw && players[0]) {
      const pressed = await request('POST', '/api/bot/discord/interact', { headers: auth, json: { discordId: players[0].discordId, guildId: GUILD_ID, customId: 'tbx:gw:enter:' + openGw.id } });
      if (pressed.status !== 200 || !JSON.parse(pressed.body).reply) problems.push('Discord Participate must answer privately: ' + pressed.status + ' ' + pressed.body.slice(0, 200));
    }
    const forged = await request('POST', '/api/bot/discord/interact', { json: { discordId: '1', customId: 'tbx:gw:enter:gvw_00' } });
    if (forged.status !== 401) problems.push('Discord button presses need the bot key');
    const lastBotFail = () => (JSON.parse(fs.readFileSync(dbFile, 'utf8')).securityEvents || []).filter((e) => e.type === 'bot_api_auth_failed').pop();
    if (!/had no key \(POST \/api\/bot\/discord\/interact, client: /.test(lastBotFail()?.detail || '')) problems.push('a request without the bot key is recorded as "no key": ' + (lastBotFail()?.detail || 'none'));
    const wrongKey = await request('POST', '/api/bot/support/sup_0000/claim', { headers: { authorization: 'Bearer not-the-key' }, json: { discordId: '1' } });
    if (wrongKey.status !== 401) problems.push('a wrong bot key must be refused: ' + wrongKey.status);
    if (!/had a wrong key \(POST \/api\/bot\/support\/sup_0000\/claim/.test(lastBotFail()?.detail || '')) problems.push('a wrong bot key is recorded as "wrong key": ' + (lastBotFail()?.detail || 'none'));
    const rightKey = await request('GET', '/api/bot/support/outbox', { headers: auth });
    if (rightKey.status !== 200) problems.push('the real bot key still works: ' + rightKey.status);
  }
  const shopSettings = await request('POST', '/admin/platform/shop', { who: 'admin', form: { vipTokens: '4', vipDays: '30', vipMatchLimit: '6', normalMatchLimit: '1', vipReportDelaySeconds: '60', resetStatsTokens: '2', resetEarningsTokens: '3', resetAllTokens: '4', unlinkTokens: '2', resetCooldownDays: '30', streakShieldTokens: '1.5', streakShieldMax: '3', stickerSendSeconds: '8' } });
  if (!/Shop%20%26%20VIP%20settings%20saved/.test(shopSettings.headers.location || '')) problems.push('staff could not save Shop & VIP prices: ' + shopSettings.headers.location);
  await page('player', '/vip', 200, (r) => assert.match(visibleText(r.body), /4 Tokens for 30 days|Extend/, 'the VIP page uses the saved price'));
  // Mods have Shop settings (prices) but not Platform settings: match rules in the same form stay.
  const modShop = await request('POST', '/admin/platform/shop', { who: 'mod', form: { vipTokens: '5', vipMatchLimit: '9' } });
  if (!/Shop%20%26%20VIP%20settings%20saved/.test(modShop.headers.location || '')) problems.push('a Mod with Shop settings should change prices: ' + modShop.headers.location);
  { const liveShop = JSON.parse(fs.readFileSync(dbFile, 'utf8')).settings.shop; if (liveShop.vipCents !== 500 || liveShop.vipMatchLimit !== 6) problems.push('a Mod must change prices only, not match rules'); }
  const playerShop0 = await request('POST', '/admin/platform/shop', { who: 'player', form: { vipTokens: '1' } });
  if (/saved/.test(playerShop0.headers.location || '')) problems.push('a player must not change shop prices');

  flowsRun++; // ---- Flow: names. Display name once every 7 days (VIP: any time); only staff change usernames.
  const firstName = await request('POST', '/settings/identity', { who: 'helper', form: { displayName: 'Warden Prime' } });
  const secondName = await request('POST', '/settings/identity', { who: 'helper', form: { displayName: 'Warden Again' } });
  if (!/Display%20name%20saved/.test(firstName.headers.location || '')) problems.push('first display name change should save: ' + firstName.headers.location);
  if (!/once%20every%207%20days/.test(secondName.headers.location || '') || !/popup=vip_only/.test(secondName.headers.location || '')) problems.push('a second display name change within 7 days must be refused (with the VIP pop-up): ' + secondName.headers.location);
  const vipName1 = await request('POST', '/settings/identity', { who: 'player', form: { displayName: 'Vortex Prime', vipNameStyle: 'aurora' } });
  const vipName2 = await request('POST', '/settings/identity', { who: 'player', form: { displayName: 'Vortex Again', vipNameStyle: 'aurora' } });
  if (!/Display%20name%20saved/.test(vipName1.headers.location || '') || !/Display%20name%20saved/.test(vipName2.headers.location || '')) problems.push('VIP players can change their display name any time: ' + vipName2.headers.location);
  {
    // A refused save changes nothing: not the name and not the VIP name style sent with it.
    const refused = await request('POST', '/settings/identity', { who: 'player', form: { displayName: 'x', vipNameStyle: 'ice' } });
    if (!/2%E2%80%9328%20characters/.test(refused.headers.location || '')) problems.push('a one-letter display name must be refused: ' + refused.headers.location);
    // Any later save writes the shared copy out: save the same notification choices again.
    const prefs = JSON.parse(fs.readFileSync(dbFile, 'utf8')).users.find((u) => u.id === ids.vortex.id).notificationPreferences || {};
    await request('POST', '/settings/notifications', { who: 'player', form: Object.fromEntries(Object.entries(prefs).filter(([, on]) => on).map(([k]) => [k, '1'])) });
    const me = JSON.parse(fs.readFileSync(dbFile, 'utf8')).users.find((u) => u.id === ids.vortex.id);
    if (Object.keys(prefs).some((k) => Boolean(me.notificationPreferences?.[k]) !== Boolean(prefs[k]))) problems.push('saving the same notification choices must not change them');
    if (me.vipNameStyle !== 'aurora') problems.push('a refused display name save must not change the name style: ' + me.vipNameStyle);
  }
  {
    // A custom display name stays; the username is still the Roblox username.
    const me = JSON.parse(fs.readFileSync(dbFile, 'utf8')).users.find((u) => u.id === ids.vortex.id);
    if (me.displayName !== 'Vortex Again' || me.username !== ids.vortex.username) problems.push('a custom display name must stay next to the Roblox username: ' + me.displayName + ' / ' + me.username);
  }
  await page('player', '/settings', 200, (r) => assert.match(r.body, /vip-style-aurora/, 'the chosen VIP name style is used'));
  const selfRename = await request('POST', '/admin/users/' + ids.jinx.id + '/username', { who: 'rival', form: { username: 'JinxNew', reason: 'Trying it myself' } });
  if (selfRename.status !== 403) problems.push('a player must not be able to change usernames (got ' + selfRename.status + ')');
  const staffRename = await request('POST', '/admin/users/' + ids.jinx.id + '/username', { who: 'admin', form: { username: 'JinxRenamed', reason: 'Asked in a ticket', returnTo: '/admin/players' } });
  if (!/is%20now%20%40JinxRenamed/.test(staffRename.headers.location || '')) problems.push('staff username change failed: ' + staffRename.headers.location);
  await page('player', '/players/' + ids.jinx.username, 303, (r) => assert.equal(r.headers.location, '/players/JinxRenamed', 'old profile link redirects'));
  const reuse = await request('POST', '/admin/users/' + ids.vortex.id + '/username', { who: 'admin', form: { username: ids.jinx.username, reason: 'Testing reuse', returnTo: '/admin/players' } });
  if (!/used%20\(or%20was%20used\)/.test(reuse.headers.location || '')) problems.push('an old username must not be given to someone else: ' + reuse.headers.location);
  // Discord usernames come from Discord through the bot, never from the website form.
  const stale = JSON.parse((await request('GET', '/api/bot/users/discord-sync', { headers: auth })).body).users || [];
  if (!stale.some((u) => u.discordId === ids.vortex.discordId)) problems.push('accounts never synced should be offered to the bot');
  await request('POST', '/api/bot/users/discord-sync', { headers: auth, json: { users: [{ discordId: ids.vortex.discordId, username: 'vortex_new_discord' }] } });
  await page('player', '/settings', 200, (r) => assert.match(r.body, /@vortex_new_discord/, 'Discord username updated from the bot'));

  flowsRun++; // ---- Flow: Piece 11 protections (filter, CSRF, page, double submit, races, sealed ledger)
  {
    const origin = 'http://127.0.0.1:' + PORT;
    const scan = await request('GET', '/wp-login.php');
    if (scan.status !== 404) problems.push('scanner paths must be dropped (got ' + scan.status + ')');
    const env = await request('GET', '/.env');
    if (env.status !== 404) problems.push('/.env must never be served (got ' + env.status + ')');
    const dbLeak = await request('GET', '/data/db.json', { who: 'admin' });
    if (dbLeak.status !== 404 || /"ledger"/.test(dbLeak.body)) problems.push('db.json must never be served');
    const xss = await request('GET', '/admin/players?open=' + encodeURIComponent('</script><script>alert(1)</script>'), { who: 'admin' });
    if (xss.body.includes('<script>alert(1)')) problems.push('the Players page must not echo a script from the address');
    const traversal = await request('GET', '/fonts/..%2f..%2fserver.js');
    if (traversal.status < 400 || /require\(/.test(traversal.body)) problems.push('path traversal must be refused (got ' + traversal.status + ')');
    // A form posted from another website is refused; the same form from TokenBlox works.
    const forged = await request('POST', '/settings/sessions/signout-others', { who: 'player', form: {}, headers: { origin: 'https://evil.example' } });
    if (forged.status !== 403) problems.push('a cross-site form must be refused (got ' + forged.status + ')');
    // "Sign out other sessions" keeps the session that asked (sessions store only a hash).
    await request('POST', '/settings/sessions/signout-others', { who: 'player', form: {}, headers: { origin } });
    { const still = await request('GET', '/matches', { who: 'player' }); if (still.status !== 200) problems.push('signing out other sessions must keep the current one (got ' + still.status + ')'); }
    { const gone = await request('GET', '/matches', { headers: { cookie: 'pf_session=' + idleToken, accept: 'text/html' } }); if (/data-signed-in="1"/.test(gone.body)) problems.push('signing out other sessions must end the player\'s other sessions'); }
    const sameSite = await request('POST', '/notifications/read-all', { who: 'player', form: {}, headers: { origin } });
    if (sameSite.status !== 303) problems.push('a same-site form must still work (got ' + sameSite.status + ')');
    const plainText = await request('POST', '/wallet/tip', { who: 'player', form: { acceptFinal: '1', username: 'x' }, headers: { 'content-type': 'text/plain' } });
    if (plainText.status !== 415) problems.push('text/plain posts must be refused (got ' + plainText.status + ')');
    // A wrong bot key is refused and recorded.
    const badBot = await request('GET', '/api/bot/me?discordId=1', { headers: { authorization: 'Bearer wrong-key' } });
    if (badBot.status !== 401) problems.push('a wrong bot key must be refused (got ' + badBot.status + ')');
    // Owner-only Security page.
    await page('admin', '/admin/security', 200, (r) => { assert.match(r.body, /Token and wallet security/); assert.match(r.body, /Cross-site form blocked/, 'the CSRF refusal shows as an event'); assert.match(r.body, /Bot API wrong key/); });
    await page('mod', '/admin/security', 403);
    const saved = await request('POST', '/admin/security/settings', { who: 'admin', form: { minDiscordAgeDays: '5', maxNewAccountsPerIpPerDay: '2', staffDailyMintTokens: '3000', gainAlertTokens: '400', autoPauseOnTamper: '1' } });
    if (!/Security%20settings%20saved/.test(saved.headers.location || '')) problems.push('security settings did not save: ' + saved.headers.location);
    const backup = await request('POST', '/admin/security/backup', { who: 'admin', form: {} });
    const backupName = decodeURIComponent((backup.headers.location || '').match(/Backup%20saved%3A%20([^.%]+\.json\.gz)/)?.[1] || '');
    if (!backupName) problems.push('manual backup failed: ' + backup.headers.location);
    else {
      const dl = await request('GET', '/admin/security/backups/' + backupName, { who: 'admin' });
      if (dl.status !== 200 || !/gzip/.test(dl.headers['content-type'] || '')) problems.push('backup download failed (' + dl.status + ')');
      const modDl = await request('GET', '/admin/security/backups/' + backupName, { who: 'mod' });
      if (modDl.status !== 403) problems.push('only the owner may download backups (got ' + modDl.status + ')');
      // A link on another website cannot start the download (it holds the whole database).
      const crossDl = await request('GET', '/admin/security/backups/' + backupName, { who: 'admin', headers: { 'sec-fetch-site': 'cross-site' } });
      if (crossDl.status === 200) problems.push('a backup download started from another website must be refused');
    }
    // Xsolla was removed: its admin pages are gone (nothing there can run any more).
    for (const p of ['/admin/finance/xsolla/diagnose', '/admin/finance/xsolla/check']) { const r = await request('GET', p, { who: 'admin' }); if (r.status === 200) problems.push(p + ' must be gone (Xsolla was removed)'); }
    // Uploads are only read for a signed-in player.
    { const anon = await request('POST', '/support', { headers: { origin, 'content-type': 'multipart/form-data; boundary=x', 'content-length': '20' } });
      if (anon.status !== 401) problems.push('an upload without a session must be refused before it is read (got ' + anon.status + ')'); }
    // Mods keep Shop settings but cannot price things almost free.
    { const cheap = await request('POST', '/admin/platform/shop', { who: 'mod', form: { vipTokens: '1' } });
      if (!/Only%20the%20owner/.test(cheap.headers.location || '')) problems.push('a Mod must not set VIP below half its normal price: ' + cheap.headers.location);
      const bigSale = await request('POST', '/admin/shop/schedule', { who: 'mod', form: { timezone: 'Asia/Jerusalem', resetTime: '00:00', everyDays: '1', featuredCount: '3', featuredDiscountPercent: '80' } });
      if (!/Only%20the%20owner/.test(bigSale.headers.location || '')) problems.push('a Mod must not set a featured discount above 50%: ' + bigSale.headers.location);
      const ownerSale = await request('POST', '/admin/shop/schedule', { who: 'admin', form: { timezone: 'Asia/Jerusalem', resetTime: '00:00', everyDays: '1', featuredCount: '3', featuredDiscountPercent: '20' } });
      if (!/schedule%20saved/.test(ownerSale.headers.location || '')) problems.push('the owner sets the schedule: ' + ownerSale.headers.location);
    }
    // Staff gift cards need a fresh two-step code (any staff member sets one up), then follow the
    // staff grant limits: a batch above the largest staff grant is refused (security review, October 2026).
    const modNoCode = await request('POST', '/admin/gift-cards', { who: 'mod', form: { amountTokens: '1', quantity: '1', maxRedemptions: '1', reason: 'Smoke: no code yet' } });
    if (!/two-step/.test(decodeURIComponent(modNoCode.headers.location || ''))) problems.push('staff gift cards must need a two-step code: ' + modNoCode.headers.location);
    {
      const st = await request('POST', '/admin/finance/mfa/start', { who: 'mod', form: {} });
      const sec = ((st.body.match(/fin-secret"><code>([A-Z2-7 ]+)<\/code>/) || [])[1] || '').replace(/\s+/g, '');
      const c = sec ? await request('POST', '/admin/finance/mfa/confirm', { who: 'mod', form: { code: mfaLib.codeAt(sec, mfaLib.stepAt()) } }) : { status: 0 };
      if (c.status !== 200) problems.push('a Moderator could not turn on two-step codes: ' + c.status);
    }
    const noReason = await request('POST', '/admin/gift-cards', { who: 'mod', form: { amountTokens: '1', quantity: '1', maxRedemptions: '1' } });
    if (!/reason/.test(decodeURIComponent(noReason.headers.location || ''))) problems.push('gift cards need a reason: ' + noReason.headers.location);
    const bigCard = await request('POST', '/admin/gift-cards', { who: 'mod', form: { amountTokens: '1000', quantity: '4', maxRedemptions: '1', label: 'Too much', reason: 'Smoke: too much at once' } });
    if (!/at%20most/.test(bigCard.headers.location || '')) problems.push('staff gift cards above the largest staff grant must be refused: ' + bigCard.headers.location);
    const unfunded = await request('POST', '/admin/gift-cards', { who: 'mod', form: { amountTokens: '5', quantity: '1', maxRedemptions: '1', label: 'Unfunded', reason: 'Smoke: no budget' } });
    if (!/funded%20staff%20budget/.test(unfunded.headers.location || '')) problems.push('staff gift cards must be funded from a staff budget first: ' + unfunded.headers.location);
    // Races: approvals of a Token request sent at the same moment never pay (Token requests can no
    // longer add Tokens at all: every Token needs a verified payment).
    await request('POST', '/wallet/token-request', { who: 'player', form: { amountTokens: '10' } });
    const live = JSON.parse(fs.readFileSync(dbFile, 'utf8'));
    const tpr = (live.tokenPurchaseRequests || []).find((r) => r.userId === ids.vortex.id && r.status === 'pending');
    if (!tpr) problems.push('could not create a Token request for the race check');
    else await Promise.all([1, 2, 3].map(() => request('POST', '/admin/token-requests/' + tpr.id + '/approve', { who: 'admin', form: {}, delayBodyMs: 30 })));
    // Final state: one adjustment, one credit, a sealed ledger that checks out, hashed sessions.
    const final = JSON.parse(fs.readFileSync(dbFile, 'utf8'));
    if (tpr) {
      const credits = final.ledger.filter((e) => e.type === 'test_purchase_credit' && e.userId === ids.vortex.id && e.createdAt >= tpr.createdAt).length;
      if (credits !== 0) problems.push('Token request approvals paid ' + credits + ' times (expected 0: requests cannot add Tokens)');
    }
    if (final.sessions.some((x) => x.token)) problems.push('sessions must be stored as hashes only');
    const sandboxSecurity = require(path.join(SANDBOX, 'lib', 'security.js'));
    const sealed = sandboxSecurity.verifyLedger(final);
    if (!sealed.ok) problems.push('ledger seal check failed: ' + sealed.reason);
    const money = sandboxSecurity.integrityCheck(final).filter((i) => i.severity === 'high' || i.severity === 'critical');
    if (money.length) problems.push('integrity check found: ' + money.map((i) => i.text).join(' | '));
  }

  flowsRun++; // ---- Flow: Piece 12 staff tools (Admin → Matches, deletes) and clearing old match history
  {
    const readLive = () => JSON.parse(fs.readFileSync(dbFile, 'utf8'));
    await page('admin', '/admin/matches', 200, (r) => { assert.match(r.body, /Every match on TokenBlox/); assert.match(r.body, /action="\/admin\/matches\/mat_[a-f0-9]+\/decide"/); });
    await page('admin', '/admin/matches?tab=finished', 200);
    await page('player', '/admin/matches', 403);
    const noReason = await request('POST', '/admin/matches/' + ids.disputed + '/decide', { who: 'admin', form: { outcome: 'award_joiner', reason: '' } });
    if (!/reason/i.test(decodeURIComponent(noReason.headers.location || ''))) problems.push('a match decision needs a reason: ' + noReason.headers.location);
    if (readLive().matches.find((m) => m.id === ids.disputed).status === 'settled') problems.push('a decision without a reason must change nothing');
    const byPlayer = await request('POST', '/admin/matches/' + ids.disputed + '/decide', { who: 'player', form: { outcome: 'award_creator', reason: 'I want to win this' } });
    if (byPlayer.status !== 403) problems.push('players must not decide matches (got ' + byPlayer.status + ')');
    const award = await request('POST', '/admin/matches/' + ids.disputed + '/decide', { who: 'admin', form: { outcome: 'award_joiner', reason: 'Joining side sent clear proof' } });
    const decided = readLive().matches.find((m) => m.id === ids.disputed);
    if (decided.status !== 'settled' || decided.winnerId !== decided.joinerId) problems.push('staff could not give the win to the joining side: ' + decodeURIComponent(award.headers.location || ''));
    if (!(decided.events || []).some((e) => /Reason: Joining side sent clear proof/.test(e.text || ''))) problems.push('the players must see the staff reason');
    // Cancel a waiting match from the list: the creator gets the entry back.
    const waiting = readLive().matches.find((m) => m.status === 'waiting' && !m.tournamentId);
    if (waiting) {
      await request('POST', '/admin/matches/' + waiting.id + '/decide', { who: 'admin', form: { outcome: 'cancel', reason: 'Testing staff cancel' } });
      const after = readLive();
      if (after.matches.find((m) => m.id === waiting.id).status !== 'cancelled') problems.push('staff could not cancel a waiting match');
      if (!after.ledger.some((e) => e.matchId === waiting.id && e.type === 'match_refund')) problems.push('a staff cancel must refund the locked entry');
    }
    // Deleting a finished tournament hides it everywhere; its prizes stay in the ledger.
    const ledgerBefore = readLive().ledger.length;
    const delOpen = await request('POST', '/admin/tournaments/' + ids.tournament + '/delete', { who: 'admin', form: {} });
    if (!/Only%20finished/.test(delOpen.headers.location || '')) problems.push('an open tournament must not be deletable: ' + delOpen.headers.location);
    const pastTrn = readLive().tournaments.find((t) => t.status === 'completed' && !t.deletedAt);
    // The owner deletes it straight from the past tournaments list (or its page); players see no button.
    await page('admin', '/tournaments?tab=past', 200, (r) => assert.ok(r.body.includes('/admin/tournaments/' + pastTrn.id + '/delete'), 'the owner sees Delete on past tournaments'));
    await page('player', '/tournaments?tab=past', 200, (r) => assert.ok(!r.body.includes('/delete"'), 'players see no Delete button'));
    await page('admin', '/tournaments/' + pastTrn.id, 200, (r) => assert.ok(r.body.includes('Delete tournament'), 'the tournament page has Delete for the owner'));
    const del = await request('POST', '/admin/tournaments/' + pastTrn.id + '/delete', { who: 'admin', form: { back: '/tournaments?tab=past' } });
    if (!/^\/tournaments\?tab=past&msg=Tournament%20deleted/.test(del.headers.location || '')) problems.push('deleting from the past list should return there: ' + del.headers.location);
    if (!readLive().tournaments.find((t) => t.id === pastTrn.id).deletedAt) problems.push('a finished tournament could not be deleted');
    await page('player', '/tournaments/' + pastTrn.id, 303);
    await page('player', '/tournaments', 200, (r) => assert.ok(!r.body.includes(pastTrn.id), 'a deleted tournament is not listed'));
    if (readLive().ledger.length < ledgerBefore) problems.push('deleting must never remove ledger entries');
    // The staff section bar can show every section: arrows, drag and wheel (public/app.js).
    await page('admin', '/admin/countries', 200, (r) => { assert.ok(r.body.includes('data-drag-scroll') && r.body.includes('admin-nav-arrow next'), 'the staff bar has scroll arrows'); assert.ok(r.body.includes('aria-current="page">Country Restrictions<'), 'the current section is marked'); assert.ok(/admin-nav-grid" aria-label="Staff sections" data-drag-scroll style="--nav-cols:8"/.test(r.body), 'the owner\'s 16 sections (with Appeals) show as two rows of 8'); assert.ok(r.body.includes("setProperty('--pf-clock'"), 'the background continues across pages'); });
    await page('player', '/wallet', 200, (r) => assert.ok(!/Tokens? Tokens/.test(visibleText(r.body)), 'no doubled "Tokens" in Get Tokens'));
    // /healthz: details for the platform's own checks only; a visitor through a proxy gets just ok.
    { const inside = await request('GET', '/healthz'); const outside = await request('GET', '/healthz', { headers: { 'x-forwarded-for': '203.0.113.5' } });
      if (!/uptimeSeconds/.test(inside.body) || /uptimeSeconds|queued/.test(outside.body)) problems.push('healthz details must only go to internal checks: ' + outside.body); }
    // Hover prefetch (lib/prefetch.js): read-only pages load ahead of a click; pages that change
    // something when opened are refused, so a hover never marks notifications read.
    const unreadBefore = JSON.parse(fs.readFileSync(dbFile, 'utf8')).notifications.filter((n) => n.userId === ids.vortex.id && !n.readAt).length;
    for (const p of ['/notifications', '/teams', '/matches?reset=1', '/logout'])
      { const r = await request('GET', p, { who: 'player', headers: { 'sec-purpose': 'prefetch' } }); if (r.status !== 412) problems.push('prefetching ' + p + ' must be refused (412): ' + r.status); }
    if (JSON.parse(fs.readFileSync(dbFile, 'utf8')).notifications.filter((n) => n.userId === ids.vortex.id && !n.readAt).length !== unreadBefore) problems.push('a refused prefetch must not mark notifications read');
    { const r = await request('GET', '/shop?tab=titles', { who: 'player', headers: { 'sec-purpose': 'prefetch' } }); if (r.status !== 200) problems.push('a read-only page should prefetch: ' + r.status); }
    for (const p of ['/notifications', '/matches/' + 'mat_x'])
      { const r = await request('GET', p, { who: 'player', headers: { 'x-pf-prefetch': '1' } }); if (r.status !== 412) problems.push('the site script may not load ' + p + ' ahead (412): ' + r.status); }
    // Release B: versioned site files are cached for a year, revalidated with an ETag and gzipped.
    {
      const cssV = require(path.join(__dirname, '..', 'lib', 'assets.js')).version('/styles.css');
      const css = await request('GET', '/styles.css?v=' + cssV, { headers: { 'accept-encoding': 'gzip' } });
      if (!/immutable/.test(css.headers['cache-control'] || '') || css.headers['content-encoding'] !== 'gzip' || !css.headers.etag) problems.push('versioned stylesheet: ' + JSON.stringify([css.headers['cache-control'], css.headers['content-encoding'], css.headers.etag]));
      const again = await request('GET', '/styles.css?v=' + cssV, { headers: { 'if-none-match': css.headers.etag } });
      if (again.status !== 304) problems.push('an unchanged stylesheet should answer 304, got ' + again.status);
      // Every block in the stylesheet is closed: an unclosed @media once hid desktop styles (October 2026).
      { let depth = 0, low = 0; for (const ch of fs.readFileSync(path.join(__dirname, '..', 'public', 'styles.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, '""')) { if (ch === '{') depth++; else if (ch === '}') low = Math.min(low, --depth); } if (depth !== 0 || low < 0) problems.push('styles.css braces do not balance (depth ' + depth + ')'); }
      const plain = await request('GET', '/app.js');
      if (/immutable/.test(plain.headers['cache-control'] || '') || plain.headers['content-encoding']) problems.push('an unversioned script keeps the short cache and plain body');
      const logo = await request('GET', '/brand/logo-256.png');
      if (logo.status !== 200 || Number(logo.headers['content-length']) > 120000) problems.push('the small logo is served: ' + logo.status + ' ' + logo.headers['content-length']);
      const webp = await request('GET', '/brand/logo-144.webp');
      if (webp.status !== 200 || !/image\/webp/.test(webp.headers['content-type'] || '') || Number(webp.headers['content-length']) > 20000) problems.push('the 144 px page logo is served: ' + webp.status + ' ' + webp.headers['content-length']);
      await page('player', '/matches', 200, (r) => assert.ok(r.body.includes('src="/brand/logo-144.webp"') && !r.body.includes('/brand/logo.png"') && !r.body.includes('<img src="/brand/logo-256.png"'), 'pages use the 144 px logo'));
    }
    // Release B: the getting-started guide is for new players and is hidden with one click.
    {
      const show = await request('GET', '/matches', { who: 'admin' });
      if (/gs-card/.test(show.body)) problems.push('staff never see the getting-started guide');
      const hide = await request('POST', '/guide/dismiss', { who: 'rival', form: {} });
      if (hide.status !== 303 || !JSON.parse(fs.readFileSync(dbFile, 'utf8')).users.find((x) => x.id === ids.jinx.id).guideDismissedAt) problems.push('hiding the guide is saved: ' + hide.status);
      const after = await request('GET', '/matches', { who: 'rival' });
      if (/gs-card/.test(after.body)) problems.push('a hidden guide stays hidden');
    }
    // In-place page loads (public/app.js): every page script either cleans up after itself
    // (data-soft) or the page loads normally; the layout's own scripts never run twice.
    await page('admin', '/admin', 200, (r) => assert.ok(/<script nonce="[^"]+" data-soft>\(\(\)=>\{const box=document.getElementById\('adminLive'\)/.test(r.body) && r.body.includes("addEventListener('pf:leave'"), 'the live overview stops when the page is left'));
    await page('player', '/shop', 200, (r) => assert.ok(/data-soft>\(\(\)=>\{const el=document.querySelector\('\.shop-timer'\)/.test(r.body), 'the shop timer is soft-safe'));
    // Piece 15: Mythical items, rarity in the locker, shop rotation admin, old avatars gone.
    // The titles on sale change every day: check today's lineup, not one fixed title.
    {
      const shopLib = require(path.join(SANDBOX, 'lib', 'shop.js'));
      const titles = shopLib.lineup(Date.now(), readLive()).byType.title;
      assert.ok(shopLib.catalog('title').some((x) => x.rarity === 'mythical' && x.name === 'Storm Bringer'), 'Mythical titles exist');
      await page('player', '/shop?tab=titles', 200, (r) => {
        for (const t of titles) assert.ok(r.body.includes(t.name.replace(/&/g, '&amp;').replace(/'/g, '&#39;')), "today's title " + t.name + ' is on sale');
        if (titles.some((x) => x.rarity === 'mythical')) assert.ok(r.body.includes('Mythical title'), 'Mythical titles are labelled');
        assert.ok(r.body.includes('NEW SHOP IN'), 'shop countdown');
      });
    }
    // Ranks are leaderboard places (Rank #N), not tier names.
    await page('player', '/profile', 200, (r) => { assert.match(r.body, /class="rank-badge[^"]*"[^>]*>(Rank #\d+ · \d+|Unranked)</, 'the rank badge shows the leaderboard place'); assert.ok(!/class="rank-badge[^>]*>(Bronze|Silver|Gold|Platinum|Diamond|Champion)/.test(r.body), 'no tier names in the rank badge'); });
    await page('player', '/profile', 200, (r) => { assert.ok(!/Cyan Core|Scarlet Core|Violet Core|>Default</.test(r.body), 'the old plain avatars are gone'); assert.ok(r.body.includes('cosmetic-rarity'), 'locker cards show their rarity'); });
    await page('admin', '/admin/shop', 200, (r) => assert.ok(r.body.includes('Shop settings') && r.body.includes('Asia/Jerusalem') && r.body.includes('id="shop-settings"'), 'shop settings page'));
    const sched = await request('POST', '/admin/shop/schedule', { who: 'admin', form: { timezone: 'Asia/Jerusalem', resetTime: '00:00', everyDays: '1', mode: 'rotate', per_avatar: '6', per_title: '6', per_border: '6', per_background: '4', featuredCount: '3', featuredDiscountPercent: '20' } });
    if (!/Shop%20schedule%20saved/.test(sched.headers.location || '')) problems.push('saving the shop schedule failed: ' + sched.headers.location);
    if (readLive().settings.shop?.rotation?.timezone !== 'Asia/Jerusalem' || readLive().settings.shop?.rotation?.featuredCount !== 3) problems.push('the shop schedule was not stored');
    const shuf = await request('POST', '/admin/shop/shuffle', { who: 'admin', form: {} });
    if (!/shuffled/.test(sched.headers.location || '') && !/shuffled/.test(shuf.headers.location || '')) problems.push('shuffle failed');
    const badTz = await request('POST', '/admin/shop/schedule', { who: 'admin', form: { timezone: 'Mars/Base', resetTime: '00:00', everyDays: '1' } });
    if (!/time%20zone/.test(badTz.headers.location || '')) problems.push('an unknown time zone must be refused');
    const playerShop = await request('POST', '/admin/shop/shuffle', { who: 'player', form: {} });
    if (playerShop.status === 302 && /shuffled/.test(playerShop.headers.location || '')) problems.push('players must not change the shop');
    await request('POST', '/admin/shop/schedule', { who: 'admin', form: { timezone: 'Asia/Jerusalem', resetTime: '00:00', everyDays: '1', mode: 'all', per_avatar: '6', per_title: '6', per_border: '6', per_background: '4', featuredCount: '3', featuredDiscountPercent: '20' } });
    // Deleting an ended giveaway hides it; an open one must be ended first.
    const gw = readLive().giveaways || [];
    const ended = gw.find((g) => g.status !== 'open' && !g.deletedAt), open = gw.find((g) => g.status === 'open');
    if (open) { const r = await request('POST', '/admin/giveaways/' + open.id + '/delete', { who: 'admin', form: {} }); if (!/End%20or%20cancel/.test(r.headers.location || '')) problems.push('an open giveaway must not be deletable'); }
    if (ended) {
      await request('POST', '/admin/giveaways/' + ended.id + '/delete', { who: 'admin', form: {} });
      await page('player', '/giveaways', 200, (r) => assert.ok(!r.body.includes(ended.id), 'a deleted giveaway is not listed'));
    }
    // Tickets: a player can cancel their own ticket until staff claim it; tickets link to their Discord room.
    const opened = await request('POST', '/support', { who: 'rival', form: { category: 'other', details: 'Please ignore, testing the cancel button.' } });
    const ticket = readLive().supportRequests.filter((r) => r.userId === ids.jinx.id && r.status === 'open').pop();
    if (!ticket) problems.push('could not open a ticket to cancel: ' + opened.headers.location);
    else {
      await page('rival', '/support/' + ticket.id, 200, (r) => assert.match(r.body, /action="\/support\/sup_[a-f0-9]+\/cancel"/, 'an unclaimed ticket has Cancel ticket'));
      const notMine = await request('POST', '/support/' + ticket.id + '/cancel', { who: 'player', form: {} });
      if (readLive().supportRequests.find((r) => r.id === ticket.id).status !== 'open') problems.push('someone else must not cancel a ticket: ' + notMine.headers.location);
      await request('POST', '/support/' + ticket.id + '/cancel', { who: 'rival', form: {} });
      const done = readLive().supportRequests.find((r) => r.id === ticket.id);
      if (done.status !== 'resolved' || done.resolutionCategory !== 'Cancelled by player') problems.push('the player could not cancel an unclaimed ticket');
    }
    const claimed = readLive().supportRequests.find((r) => r.status === 'open' && r.claimedByDiscordId && r.userId);
    if (claimed) {
      // Releasing a ticket someone else claimed is a takeover: refused without that permission.
      const claimer = readLive().users.find((u) => u.discordId === claimed.claimedByDiscordId);
      const other = ['mod', 'helper'].find((k) => ids[k] && ids[k].id !== claimer?.id && sessions[k]);
      if (other) { await request('POST', '/support/' + claimed.id + '/unclaim', { who: other, form: {} }); if (!readLive().supportRequests.find((r) => r.id === claimed.id).claimedByDiscordId) problems.push('staff must not release a ticket someone else claimed without Take over tickets'); }
      const owner = Object.keys(sessions).find((k) => ids[k] && ids[k].id === claimed.userId);
      if (owner) { await request('POST', '/support/' + claimed.id + '/cancel', { who: owner, form: {} }); if (readLive().supportRequests.find((r) => r.id === claimed.id).status !== 'open') problems.push('a claimed ticket must not be cancelled by the player'); }
    }
    const withRoom = readLive().supportRequests.find((r) => r.discordChannelId && r.userId === ids.vortex.id);
    if (withRoom) await page('player', '/support/' + withRoom.id, 200, (r) => assert.ok(r.body.includes('https://discord.com/channels/' + GUILD_ID + '/' + withRoom.discordChannelId), 'a ticket links to its Discord room'));
    const discordRoute = await request('GET', '/discord', { who: 'player' });
    if (!/^https:\/\/discord\.com\/channels\//.test(discordRoute.headers.location || '')) problems.push('/discord should open the Discord server: ' + discordRoute.headers.location);
    // No Roblox, no actions: an unlinked player gets the Verify Roblox pop-up for everything but
    // linking Roblox, support, notifications and signing out.
    await request('POST', '/admin/users/' + ids.jinx.id + '/connections/disconnect', { who: 'admin', form: { provider: 'roblox', reason: 'Smoke: test the Roblox gate' } });
    if (readLive().users.find((u) => u.id === ids.jinx.id).connections?.roblox?.connected) problems.push('could not unlink Roblox for the gate test');
    await page('rival', '/matches', 200, (r) => assert.match(r.body, /data-needs-roblox="1"/, 'pages tell the browser to show the pop-up'));
    for (const [path, form] of [['/matches/create', { mode: '1v1', entryPreset: '100' }], ['/teams/create', { name: 'Gate Team' }], ['/shop/buy', { itemId: 'x' }], ['/wallet/tip', { username: ids.vortex.username, amountTokens: '1' }], ['/tournaments/' + ids.tournament + '/join', {}]]) {
      const r = await request('POST', path, { who: 'rival', form });
      if (!/popup=roblox_required/.test(r.headers.location || '')) problems.push('without Roblox ' + path + ' must show the Verify Roblox pop-up: ' + r.status + ' ' + r.headers.location);
    }
    const json = await request('POST', '/wallet/tip', { who: 'rival', form: { acceptFinal: '1', username: ids.vortex.username, amountTokens: '1' }, headers: { accept: 'application/json' } });
    if (json.status !== 403 || !/roblox_required/.test(json.body)) problems.push('JSON actions without Roblox must be refused with the pop-up key: ' + json.status + ' ' + json.body.slice(0, 200));
    const help = await request('POST', '/support', { who: 'rival', form: { category: 'account', details: 'I cannot verify my Roblox account, please help.' } });
    if (/popup=roblox_required/.test(help.headers.location || '')) problems.push('a player without Roblox must still be able to ask support for help');
    await page('player', '/matches', 200, (r) => assert.ok(!r.body.includes('data-needs-roblox'), 'linked players are not gated'));
    // Roles: the player is shown before a role is given; the new permissions start switched off.
    const look = JSON.parse((await request('GET', '/admin/roles/lookup?q=' + encodeURIComponent(ids.vortex.username), { who: 'admin', headers: { accept: 'application/json' } })).body);
    if (!look.exact || look.exact.id !== ids.vortex.id || !/View profile/.test(look.exact.html)) problems.push('the role preview should show the exact player');
    const typo = JSON.parse((await request('GET', '/admin/roles/lookup?q=' + encodeURIComponent(ids.vortex.username.slice(0, -1)), { who: 'admin', headers: { accept: 'application/json' } })).body);
    if (typo.exact || !typo.suggestions.includes(ids.vortex.username)) problems.push('a typo should show no player but suggest the close name');
    const mismatch = await request('POST', '/admin/roles/assign', { who: 'admin', form: { username: 'SomeoneElse', userId: ids.vortex.id, role: 'admin' } });
    if (!/name%20changed/.test(mismatch.headers.location || '')) problems.push('a role must not go to a different player than the one shown: ' + mismatch.headers.location);
    if ((await request('GET', '/admin/roles/lookup?q=ab', { who: 'mod' })).status !== 403) problems.push('only the owner may use the role lookup');
    await page('mod', '/admin/matches', 403);
    const modRow = readLive();
    if ((modRow.settings.rolePermissions.mod || []).some((k) => ['match_control', 'ticket_tools', 'ticket_takeover', 'delete_content', 'view_ips', 'view_balances'].includes(k))) problems.push('the new permissions must start switched off');
    await page('admin', '/admin/roles', 200, (r) => { for (const label of ['Match control', 'Ticket queue tools', 'Take over tickets', 'Delete old content', 'See IP addresses', 'See Token balances']) assert.ok(r.body.includes(label), label + ' is on the Roles page'); });
    // Match history and transactions: the pages show the last 24 hours; the CSV downloads hold
    // everything the player ever had (and nobody else's); nothing is deleted.
    {
      const live = readLive(), day = 24 * 3600000, mine = (m) => [m.creatorId, m.joinerId, ...(m.creatorPlayerIds || []), ...(m.joinerPlayerIds || [])].includes(ids.vortex.id);
      const ended = (m) => Date.parse(m.settledAt || m.cancelledAt || m.createdAt || 0);
      const oldMatch = live.matches.find((m) => mine(m) && ['settled', 'cancelled', 'no_contest'].includes(m.status) && Date.now() - ended(m) > day);
      const myLedger = live.ledger.filter((e) => e.userId === ids.vortex.id), oldTx = myLedger.find((e) => Date.now() - Date.parse(e.createdAt || 0) > day);
      const otherTx = live.ledger.find((e) => e.userId && e.userId !== ids.vortex.id);
      if (!oldMatch || !oldTx || !otherTx) problems.push('the preview data needs an old match, an old transaction and another player\'s transaction');
      await page('player', '/history', 200, (r) => { assert.ok(!oldMatch || !r.body.includes('/matches/' + oldMatch.id + '"'), 'a match that ended over 24 hours ago is not listed'); assert.ok(/action="\/history\/download\.csv" data-no-soft data-confirm="Are you sure you want to download your match history data\?"/.test(r.body), 'match history download button with a confirm pop-up'); });
      await page('player', '/transactions', 200, (r) => { assert.ok(!oldTx || !r.body.includes(oldTx.id), 'a transaction older than 24 hours is not listed'); assert.ok(/action="\/transactions\/download\.csv" data-no-soft data-confirm="Are you sure you want to download your transactions data\?"/.test(r.body), 'transactions download button with a confirm pop-up'); });
      const hist = await request('GET', '/history/download.csv', { who: 'player' });
      if (hist.status !== 200 || !/text\/csv/.test(hist.headers['content-type'] || '') || !/attachment; filename="tokenblox-match-history-/.test(hist.headers['content-disposition'] || '')) problems.push('match history download: ' + hist.status);
      if (!hist.body.startsWith('created_utc,ended_utc,match_id,')) problems.push('match history CSV header');
      const myMatchIds = live.matches.filter(mine).map((m) => m.id);
      if (myMatchIds.some((id) => !hist.body.includes(id))) problems.push('the match history download must include every match of the player, old ones too');
      if (live.matches.some((m) => !mine(m) && hist.body.includes(m.id))) problems.push('the match history download must not include other players\' matches');
      const txs = await request('GET', '/transactions/download.csv', { who: 'player' });
      if (txs.status !== 200 || !txs.body.startsWith('time_utc,transaction_id,')) problems.push('transactions download: ' + txs.status);
      if (myLedger.some((e) => !txs.body.includes(e.id))) problems.push('the transactions download must include every transaction of the player');
      if (otherTx && txs.body.includes(otherTx.id)) problems.push('the transactions download must not include other players\' transactions');
      for (const path of ['/history/download.csv', '/transactions/download.csv']) if ((await request('GET', path)).status === 200) problems.push(path + ' must need a signed-in player');
      // Delete old matches: hides the finished matches still listed, once every 24 hours.
      const listed = (body, kind) => (body.match(new RegExp('class="match-row outcome-(' + kind + ')"', 'g')) || []).length;
      const before = (await request('GET', '/history', { who: 'player' })).body;
      if (!listed(before, 'won|lost|refunded')) problems.push('the preview data needs a finished match from the last 24 hours');
      const cleared = await request('POST', '/history/clear', { who: 'player', form: {} });
      if (!/were%20deleted/.test(cleared.headers.location || '')) problems.push('Delete old matches failed: ' + cleared.headers.location);
      const after = (await request('GET', '/history', { who: 'player' })).body;
      if (listed(after, 'won|lost|refunded')) problems.push('Delete old matches must hide the finished matches');
      if (listed(after, 'live') !== listed(before, 'live')) problems.push('Delete old matches must keep matches in progress');
      if (!/You can delete old matches again in/.test(after) || !/<button class="danger-outline" type="submit" disabled[^>]*>Delete old matches/.test(after)) problems.push('after deleting, the button waits 24 hours');
      const again = await request('POST', '/history/clear', { who: 'player', form: {} });
      if (!/again%2024%20hours/.test(again.headers.location || '')) problems.push('a second Delete old matches within 24 hours must be refused: ' + again.headers.location);
      const histAfter = await request('GET', '/history/download.csv', { who: 'player' });
      if (myMatchIds.some((id) => !histAfter.body.includes(id))) problems.push('the download must still hold every match after deleting old matches');
    }
    if (readLive().ledger.length < ledgerBefore) problems.push('hiding old history must never remove ledger entries');
  }

  flowsRun++; // ---- Flow: Piece 14 (backgrounds, removing items and roles, recent opponents, bad names)
  {
    const readLive = () => JSON.parse(fs.readFileSync(dbFile, 'utf8'));
    const balance = (uid) => readLive().ledger.filter((e) => e.userId === uid).reduce((n, e) => n + Number(e.amountCents || 0), 0);
    const owned = (uid) => readLive().users.find((u) => u.id === uid).ownedBackgrounds || [];
    // Nobody gets a background for free; the owner has them all.
    if (owned(ids.vortex.id).length) problems.push('players must not start with a background');
    const adminUser = readLive().users.find((u) => u.username === 'PF_Admin');
    if (!adminUser || owned(adminUser.id).length < 10) problems.push('the owner should own every background');
    // The backgrounds on sale change every day (shop rotation; bg_forest is pinned above): check
    // today's lineup, not fixed names.
    const todaysBgs = require(path.join(SANDBOX, 'lib', 'shop.js')).lineup(Date.now(), readLive()).byType.background;
    await page('player', '/shop?tab=backgrounds', 200, (r) => { assert.ok(todaysBgs.some((b) => b.id === 'bg_forest'), 'the pinned background is on sale'); for (const b of todaysBgs) assert.ok(r.body.includes(b.name), "today's background " + b.name + ' is on sale'); });
    // Buy once: 3 Tokens leave the wallet. Buying again (dupe) is refused and costs nothing.
    const before = balance(ids.vortex.id);
    await request('POST', '/shop/buy', { who: 'player', form: { type: 'background', itemId: 'bg_forest' } });
    if (!owned(ids.vortex.id).includes('bg_forest') || balance(ids.vortex.id) !== before - 300) problems.push('buying a background should cost 3 Tokens once: ' + (before - balance(ids.vortex.id)));
    await Promise.all([1, 2, 3].map(() => request('POST', '/shop/buy', { who: 'player', form: { type: 'background', itemId: 'bg_forest' } })));
    if (balance(ids.vortex.id) !== before - 300 || owned(ids.vortex.id).filter((x) => x === 'bg_forest').length !== 1) problems.push('a background must not be bought (or charged) twice');
    // Cannot wear a background you do not own; can wear one you do.
    const cos = (k) => readLive().users.find((u) => u.id === ids.vortex.id).profileCosmetics[k];
    const keep = readLive().users.find((u) => u.id === ids.vortex.id).profileCosmetics;
    await request('POST', '/profile/customize', { who: 'player', form: { avatar: keep.avatar, title: keep.title, border: keep.border, background: 'bg_royal' } });
    if (cos('background') === 'bg_royal') problems.push('wearing an unowned background must be refused');
    await request('POST', '/profile/customize', { who: 'player', form: { avatar: keep.avatar, title: keep.title, border: keep.border, background: 'bg_forest' } });
    if (cos('background') !== 'bg_forest') problems.push('wearing an owned background should work');
    await page('player', '/players/' + encodeURIComponent(ids.vortex.username), 200, (r) => assert.ok(r.body.includes('pf-bg-layer'), 'the profile shows the background'));
    // Owner upload: a real picture is accepted, a fake one (HTML named .png) is refused, and a mod cannot upload.
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
    const upload = (who, data, name = 'Test Sky') => new Promise((resolve, reject) => {
      const b = '----pf' + Date.now();
      const part = (n, v) => Buffer.from('--' + b + '\r\nContent-Disposition: form-data; name="' + n + '"\r\n\r\n' + v + '\r\n');
      const body = Buffer.concat([part('name', name), part('priceTokens', '2'), part('rarity', 'rare'), Buffer.from('--' + b + '\r\nContent-Disposition: form-data; name="image"; filename="x.png"\r\nContent-Type: image/png\r\n\r\n'), data, Buffer.from('\r\n--' + b + '--\r\n')]);
      const req = http.request({ host: '127.0.0.1', port: PORT, method: 'POST', path: '/admin/shop/backgrounds', headers: { cookie: 'pf_session=' + sessions[who], 'content-type': 'multipart/form-data; boundary=' + b, 'content-length': body.length } }, (res) => { res.resume(); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers })); });
      req.on('error', reject); req.end(body);
    });
    const fake = await upload('admin', Buffer.from('<html><script>alert(1)</script></html>'));
    if (!/Only%20PNG/.test(fake.headers.location || '')) problems.push('a fake picture must be refused: ' + fake.headers.location);
    const bad = await upload('admin', png, 'nigger sky');
    if (!/cannot%20be%20used/.test(bad.headers.location || '')) problems.push('a background with a bad name must be refused');
    const modUp = await upload('mod', png);
    if ((readLive().settings.shop?.customBackgrounds || []).length) problems.push('only the owner may add backgrounds (' + modUp.status + ')');
    await upload('admin', png);
    const custom = (readLive().settings.shop?.customBackgrounds || [])[0];
    if (!custom || custom.priceCents !== 200) problems.push('the owner upload should add a 2 Token background');
    else {
      const img = await request('GET', '/bg/' + custom.file);
      if (img.status !== 200 || img.headers['x-content-type-options'] !== 'nosniff') problems.push('custom backgrounds should be served safely');
      if ((await request('GET', '/bg/..%2Fdb.json')).status === 200 || (await request('GET', '/bg/bgc_0000000000000000.png')).status !== 404) problems.push('the background route must not read other files');
      // The owner keeps it always on sale at 2.5 Tokens, then hides it.
      const customKey = 'background:' + custom.id, shopForm = { 'status:title:grinder': 'always', 'status:background:bg_forest': 'always' };
      await request('POST', '/admin/shop/items', { who: 'admin', form: { ...shopForm, ['status:' + customKey]: 'always', ['price:' + customKey]: '2.5' } });
      await request('POST', '/admin/shop/backgrounds/' + custom.id + '/disable', { who: 'admin', form: {} });
      await request('POST', '/shop/buy', { who: 'player', form: { type: 'background', itemId: custom.id } });
      if (owned(ids.vortex.id).includes(custom.id)) problems.push('a hidden background must not be buyable');
      // Staff save Shop items while it is hidden (the form lists visible items only): its status and price stay.
      const modSave = await request('POST', '/admin/shop/items', { who: 'mod', form: shopForm });
      const keptEntry = readLive().settings.shop?.rotation?.items?.[customKey];
      if (!/Shop%20items%20saved/.test(modSave.headers.location || '') || keptEntry?.status !== 'always' || keptEntry?.priceCents !== 250) problems.push('saving Shop items must keep a hidden background\'s status and price: ' + JSON.stringify(keptEntry || null));
    }
    // Staff remove an item with one click, and the owner removes a role.
    await request('POST', '/admin/users/' + ids.vortex.id + '/cosmetics', { who: 'admin', form: { item: 'background:bg_forest', action: 'revoke' } });
    if (owned(ids.vortex.id).includes('bg_forest') || cos('background') !== 'none') problems.push('staff should be able to remove a background (and it comes off)');
    await page('admin', '/admin/players?q=' + encodeURIComponent(ids.vortex.username), 200, (r) => assert.ok(r.body.includes('locker-x'), 'the remove (×) buttons show'));
    const warden = readLive().users.find((u) => u.username === 'Warden');
    await request('POST', '/admin/roles/' + warden.id + '/role', { who: 'admin', form: { role: 'none' } });
    const wardenAfter = readLive().users.find((u) => u.id === warden.id);
    if (wardenAfter.isAdmin) problems.push('Remove role should take the staff role away');
    // Recent opponents: at most 5, and Clear empties the list (history stays).
    const recentCount = (html) => (html.match(/class="opponent-card"/g) || []).length;
    const m1 = await request('GET', '/matches', { who: 'player' });
    if (recentCount(m1.body) > 5) problems.push('only 5 recent opponents may show: ' + recentCount(m1.body));
    if (!m1.body.includes('/recent-opponents/clear') || !/data-confirm="Clear your recent/.test(m1.body)) problems.push('the small Clear link with a confirm should show');
    const ledgerLen = readLive().ledger.length, matchLen = readLive().matches.length;
    await request('POST', '/recent-opponents/clear', { who: 'player', form: {} });
    if (recentCount((await request('GET', '/matches', { who: 'player' })).body)) problems.push('Clear should empty recent opponents');
    if (readLive().ledger.length !== ledgerLen || readLive().matches.length !== matchLen) problems.push('clearing recent opponents must not touch matches or the ledger');
    // Bad names are refused with a clear message; normal ones still work.
    const nameMsg = async (n) => decodeURIComponent((await request('POST', '/settings/identity', { who: 'player', form: { displayName: n } })).headers.location || '');
    for (const n of ['n1gg@ king', 'F.A.G.G.O.T', 'xX_Hitler_Xx', 'c.u.n.t']) { const msg = await nameMsg(n); if (!/cannot be used/.test(msg)) problems.push('bad display name allowed: ' + n + ' → ' + msg); }
    for (const n of ['Adm1n', '\u0410dmin', 'T0kenBlox Staff']) { const msg = await nameMsg(n); if (!/looks like a staff or TokenBlox name/.test(msg)) problems.push('a display name posing as staff was allowed: ' + n + ' → ' + msg); }
    if (/cannot be used/.test(await nameMsg('bigblackdude'))) problems.push('a normal name must not be blocked');
    const team = await request('POST', '/teams/create', { who: 'player', form: { name: 'fuck squad' } });
    if (!/cannot be used/.test(team.body)) problems.push('a bad team name should be refused: ' + team.status + ' ' + (team.headers.location || ''));
  }

  flowsRun++; // ---- Flow: Finance F3 (owner two-step codes, settings, grants, access)
  {
    const readLive = () => JSON.parse(fs.readFileSync(dbFile, 'utf8'));
    // Two-step codes were turned on in the first flow (the code is still fresh).
    await page('mod', '/admin/finance', 403);
    if (!ownerMfaSecret) problems.push('the owner has no two-step code (see the first flow)');
    else {
      const promo = await request('POST', '/admin/finance/grants', { who: 'admin', form: { username: ids.vortex.username, kind: 'promo_tokens', amount: '5', reason: 'Unbacked attempt' } });
      if (!/Unbacked Tokens no longer exist/.test(decodeURIComponent(promo.headers.location || ''))) problems.push('an unbacked grant must be refused: ' + promo.headers.location);
      const backed = await request('POST', '/admin/finance/grants', { who: 'admin', form: { username: ids.vortex.username, kind: 'funded_tokens', amount: '5', reason: 'Finance smoke grant' } });
      if (!/Grant done/.test(decodeURIComponent(backed.headers.location || ''))) problems.push('an owner grant from business funds failed: ' + backed.headers.location);
      const g = readLive().ledger.filter((e) => e.type === 'funded_grant').pop();
      if (!g || g.pool !== 'funded' || g.amountCents !== 500 || !g.fundingRef) problems.push('a grant must be backed and carry its funding reference');
      const cash = await request('POST', '/admin/finance/grants', { who: 'admin', form: { username: ids.vortex.username, kind: 'cash', amount: '100000', reason: 'Attack test' } });
      if (!/switched off/.test(decodeURIComponent(cash.headers.location || ''))) problems.push('a Real Money grant must be refused while real money is off');
      const funded = await request('POST', '/admin/finance/grants', { who: 'admin', form: { username: ids.vortex.username, kind: 'funded_tokens', amount: '1000000', reason: 'Attack test', fundingSourceId: 'fsrc_fake' } });
      if (!/Not enough available business funds/.test(decodeURIComponent(funded.headers.location || ''))) problems.push('a grant beyond available business funds must be refused: ' + funded.headers.location);
      const on = await request('POST', '/admin/finance/switch', { who: 'admin', form: { realMoneyEnabled: '1' } });
      if (!/cannot be switched on/.test(decodeURIComponent(on.headers.location || ''))) problems.push('real money must stay off');
      const saved = await request('POST', '/admin/finance/settings', { who: 'admin', form: { withdrawMinCents: '20', withdrawMaxCents: '100' } });
      if (!/saved/.test(decodeURIComponent(saved.headers.location || ''))) problems.push('settings should save with a fresh code: ' + saved.headers.location);
      // With a fresh code the owner can remove legacy (unbacked) Tokens and change that decision again.
      const walletBefore = (await request('GET', '/wallet', { who: 'player' })).body.match(/([\d.]+) Tokens/)?.[1];
      const take = await request('POST', '/admin/users/' + ids.vortex.id + '/tokens', { who: 'admin', form: { amountTokens: '-7', reason: 'Smoke test removal', returnTo: '/admin/players' } });
      if (take.status !== 303 || !/recorded/.test(decodeURIComponent(take.headers.location || ''))) problems.push('the owner could not remove legacy Tokens: ' + take.headers.location);
      const activity = (await request('GET', '/admin/activity?kind=decisions', { who: 'admin' })).body;
      const audId = ((readLive().auditLog || []).filter((e) => e.action === 'token_admin_adjustment' && e.after && e.after.reason === 'Smoke test removal').pop() || {}).id;
      if (!audId || !activity.includes('/admin/activity/' + audId + '/reverse') || !/changed Tokens/.test(visibleText(activity))) problems.push('the owner window should list the Token change with Change decision');
      else {
        const undo = await request('POST', '/admin/activity/' + audId + '/reverse', { who: 'admin', form: { reason: 'Not deserved' } });
        if (!/Tokens%20reversed/.test(undo.headers.location || '')) problems.push('the owner could not reverse the Token change: ' + (undo.headers.location || undo.status));
        const after = (await request('GET', '/wallet', { who: 'player' })).body.match(/([\d.]+) Tokens/)?.[1];
        if (walletBefore !== after) problems.push('reversing should put the balance back: ' + walletBefore + ' → ' + after);
      }
      // Double submit: the same one-time form key runs once.
      const key = 'smoke-' + Date.now().toString(16);
      const adjust = { amountTokens: '-3', reason: 'Double submit check ' + key, returnTo: '/admin/players', _idem: key };
      const first = await request('POST', '/admin/users/' + ids.vortex.id + '/tokens', { who: 'admin', form: adjust });
      const second = await request('POST', '/admin/users/' + ids.vortex.id + '/tokens', { who: 'admin', form: adjust });
      if (first.headers.location !== second.headers.location) problems.push('a resent form should get the first answer back');
      const adjustments = readLive().ledger.filter((e) => e.note === adjust.reason).length;
      if (adjustments !== 1) problems.push('double submit made ' + adjustments + ' Token adjustments (expected 1)');
      if ((readLive().ledger || []).some((e) => e.pool && e.pool !== 'promo' && Number(e.amountCents) > 0 && !e.fundingRef && !e.returnOf)) problems.push('every backed Token must carry its funding reference');
    }
  }

  flowsRun++; // ---- Flow: Finance F4 (purchases closed while real money is off, signed webhooks only)
  {
    const crypto = require('crypto');
    // Tokens are bought in the Wallet pop-up; the old full page only opens it now.
    { const old = await request('GET', '/wallet/buy?package=pkg_10', { who: 'player' }); if (old.status !== 303 || old.headers.location !== '/wallet?buy=1&package=pkg_10') problems.push('the old Buy Tokens page opens the Wallet pop-up: ' + old.status + ' ' + old.headers.location); }
    await page('player', '/wallet', 200, (r) => {
      const pop = r.body.slice(r.body.indexOf('id="tokenPop"'), r.body.indexOf('</dialog>', r.body.indexOf('id="tokenPop"')));
      assert.ok(pop.includes('Not on sale yet'), 'the pop-up says purchases are not open yet');
      assert.ok(/class="token-pack"/.test(pop) && /\$\d+\.\d\d/.test(pop), 'packages and prices are visible while closed');
      assert.ok(/data-pay-step disabled/.test(pop) && /type="submit" name="provider" value="[^"]+" data-busy-label="[^"]+" disabled/.test(pop), 'the buy button and the payment option are disabled while closed');
      assert.ok(/<input type="hidden" name="kind" value="tokens">/.test(pop) && !/value="giftcard"|For my wallet|As a gift card code/.test(pop), 'Tokens go to the wallet; the gift card code choice is gone');
      assert.ok(/data-pay-choose hidden/.test(pop) && pop.includes('Choose payment method') && pop.includes('Card and other methods') && pop.includes('id="payCardHead"'), 'the payment method step: card (its own group) or crypto');
      assert.ok(/class="pay-option is-off"[\s\S]*Kinguin · Coming soon/.test(pop), 'Kinguin shows Coming soon until the owner saves its page');
      assert.ok(!pop.includes('TEST MODE') && !r.body.includes('<b>TEST MODE</b>'), 'no TEST MODE bar');
      assert.ok(/data-required-msg="Accept the payment and wallet terms to continue."/.test(pop), 'the terms box has the site\'s own message');
      assert.ok(!/href="\/wallet\/buy"/.test(r.body), 'nothing links to the old Buy Tokens page');
    });
    const buy = await request('POST', '/wallet/buy', { who: 'player', form: { packageId: 'pkg_any', provider: 'testpay', acceptTerms: '1' } });
    if (!/^\/wallet\?buy=1&msg=/.test(buy.headers.location || '') || !/not available yet/.test(decodeURIComponent(buy.headers.location || ''))) problems.push('a purchase must be refused while real money is off, back in the pop-up: ' + buy.headers.location);
    const hook = (raw, sig) => new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: PORT, method: 'POST', path: '/api/payments/webhook/testpay', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(raw), ...(sig ? { 'x-testpay-signature': sig } : {}) } }, (res) => { let d = ''; res.on('data', (c) => { d += c; }); res.on('end', () => resolve({ status: res.statusCode, body: d })); });
      req.on('error', reject); req.end(raw);
    });
    const raw = JSON.stringify({ id: 'evt_site_1', type: 'captured', orderId: 'ord_0000000000000000', txnId: 'tx_x', amountCents: 500, currency: 'USD' });
    if ((await hook(raw, 't=1,v1=' + '0'.repeat(64))).status !== 401) problems.push('a forged webhook must be refused with 401');
    if ((await hook(raw)).status !== 401) problems.push('an unsigned webhook must be refused');
    const t = Math.floor(Date.now() / 1000), sig = 't=' + t + ',v1=' + crypto.createHmac('sha256', 'site-smoke-testpay-secret-0001').update(t + '.' + raw).digest('hex');
    const signed = await hook(raw, sig);
    if (signed.status !== 200 || !/not applied/.test(signed.body)) problems.push('a signed event for an unknown order is recorded but not applied: ' + signed.status + ' ' + signed.body);
    if (!/Already processed/.test((await hook(raw, sig)).body)) problems.push('a replayed webhook must be ignored');
    if ((await request('GET', '/wallet/orders/ord_0000000000000000', { who: 'player' })).status !== 404) problems.push('unknown orders are 404');
    const live = JSON.parse(fs.readFileSync(dbFile, 'utf8'));
    if ((live.ledger || []).some((e) => e.type === 'payment_credit')) problems.push('no purchase credit may exist');
  }

  flowsRun++; // ---- Flow: gift card store (unlocked Tokens only, one code per purchase, codes only for the buyer, owner tools)
  {
    const readLive = () => JSON.parse(fs.readFileSync(dbFile, 'utf8'));
    const store = () => readLive().giftShop;
    const steam = store().cards.find((c) => c.name === 'Steam Wallet ($20)');
    await page('player', '/gift-cards', 200, (r) => { assert.ok(r.body.includes('AVAILABLE TOKENS') && r.body.includes('Newly added') && r.body.includes('Most purchased') && r.body.includes('View all'), 'the store shows the balance and rows'); });
    // Layout: cards on the left, balance / country / categories in a right column; a category link
    // is marked as the current one and a search stays inside it.
    await page('player', '/gift-cards?category=gaming', 200, (r) => {
      assert.ok(r.body.indexOf('class="gc-main"') < r.body.indexOf('<aside class="gc-side">'), 'the right column comes after the cards');
      assert.match(r.body, /<a class="gc-catlink active" href="\/gift-cards\?category=gaming" aria-current="page">/, 'the chosen category is marked');
      assert.match(r.body, /<input type="hidden" name="category" value="gaming">/, 'a search stays in the chosen category');
    });
    await page('player', '/gift-cards?category=gaming', 200, (r) => assert.ok(r.body.includes('Steam Wallet ($50)') && !r.body.includes('Netflix ($25)') && r.body.includes('/gift-cards/' + steam.id + '/buy'), 'one category lists only its cards, stocked ones with Buy'));
    await page('player', '/gift-cards?q=bitcoin', 200, (r) => assert.ok(r.body.includes('Binance BTC') && !r.body.includes('Steam Wallet'), 'search reads descriptions'));
    await page('player', '/gift-cards?category=all', 200, (r) => assert.ok(r.body.includes('Discord Nitro (1 year)') && r.body.includes('Airbnb ($50)'), 'view all lists every card'));
    const before = readLive().ledger.filter((e) => e.userId === ids.vortex.id).reduce((s, e) => s + e.amountCents, 0);
    const buy = await request('POST', '/gift-cards/' + steam.id + '/buy', { who: 'player', form: { requestKey: 'site-smoke-steam-1' } });
    if (!/\/gift-cards\/mine\?msg=You%20bought/.test(buy.headers.location || '')) problems.push('buying a stocked card should hand out a code: ' + buy.headers.location);
    const again = await request('POST', '/gift-cards/' + steam.id + '/buy', { who: 'player', form: { requestKey: 'site-smoke-steam-1' } });
    const after = readLive().ledger.filter((e) => e.userId === ids.vortex.id).reduce((s, e) => s + e.amountCents, 0);
    if (before - after !== 2000) problems.push('one gift card purchase must charge its price once (charged ' + (before - after) + ', retry → ' + again.headers.location + ')');
    if (store().cards.find((c) => c.id === steam.id).codes.filter((c) => c.soldAt).length !== 1) problems.push('a retried purchase must not hand out a second code');
    // The code stays hidden until its buyer confirms the reveal; nobody else can reveal it.
    const steamBuy = store().deliveries.find((d) => d.userId === ids.vortex.id && d.cardId === steam.id);
    await page('player', '/gift-cards/mine', 200, (r) => { assert.ok(!r.body.includes('PREVIEW-STEAM-0001'), 'the code is hidden before the reveal'); assert.ok(r.body.includes('data-confirm-title="Reveal Gift Card?"') && r.body.includes('Invalid-code disputes and legally required refunds remain protected.') && r.body.includes('data-confirm-label="Reveal Code"'), 'one confirmation before the reveal'); });
    const stolen = await request('POST', '/gift-cards/mine/' + steamBuy.id + '/reveal', { who: 'mod', form: {} });
    if (!/not%20found/.test(stolen.headers.location || '') || store().deliveries.find((d) => d.id === steamBuy.id).revealedAt) problems.push('only the buyer can reveal a code: ' + stolen.headers.location);
    await request('POST', '/gift-cards/mine/' + steamBuy.id + '/reveal', { who: 'player', form: {} });
    const revealed = store().deliveries.find((d) => d.id === steamBuy.id);
    if (revealed.revealedBy !== ids.vortex.id || !revealed.revealedAt) problems.push('the reveal is recorded with who and when');
    await page('player', '/gift-cards/mine', 200, (r) => assert.ok(r.body.includes('PREVIEW-STEAM-0001'), 'the buyer sees the code after the reveal'));
    await page('rival', '/gift-cards/mine', 200, (r) => assert.ok(!r.body.includes('PREVIEW-STEAM-0001'), 'nobody else sees the code'));
    if (JSON.stringify(readLive()).includes('PREVIEW-STEAM-0002')) problems.push('gift card codes must be stored encrypted');
    // The mod has only legacy (frozen) Tokens: no gift cards. (Jinx is stopped earlier: no Roblox yet.)
    const poor = await request('POST', '/gift-cards/' + steam.id + '/buy', { who: 'mod', form: { requestKey: 'site-smoke-steam-2' } });
    if (!/available Tokens/.test(decodeURIComponent(poor.headers.location || ''))) problems.push('legacy Tokens must not buy gift cards: ' + poor.headers.location);
    // A starter card whose region staff have not confirmed: not for sale, and no codes can be added.
    const out = store().cards.find((c) => c.name === 'Fortnite V-Bucks (2,800)');
    if (out.where.length || out.regionConfirmedAt) problems.push('starter cards do not claim a region nobody checked');
    if (!/not%20on%20sale%20until%20staff%20confirm/.test((await request('POST', '/gift-cards/' + out.id + '/buy', { who: 'player', form: { requestKey: 'site-smoke-unconfirmed' } })).headers.location || '')) problems.push('a card with an unconfirmed region is not for sale');
    const early = await request('POST', '/admin/gift-store/cards/' + out.id + '/codes', { who: 'admin', form: { codes: 'VBUCKS-EARLY-0001' } });
    if (!/Confirm%20where/.test(early.headers.location || '') || store().cards.find((c) => c.id === out.id).codes.length) problems.push('codes cannot be added before the region is confirmed: ' + early.headers.location);
    // Countries: only Cloudflare's country through our edge counts. A card for SEA only.
    const edge = (cc) => ({ 'x-tokenblox-edge': EDGE_SECRET, 'cf-ipcountry': cc });
    const regionCard = (who, fields, path = '/admin/gift-store/cards') => new Promise((resolve, reject) => {
      const b = '----rg' + Date.now();
      const body = Buffer.concat([...Object.entries(fields).map(([k, v]) => Buffer.from('--' + b + '\r\nContent-Disposition: form-data; name="' + k + '"\r\n\r\n' + v + '\r\n')), Buffer.from('--' + b + '--\r\n')]);
      const req = http.request({ host: '127.0.0.1', port: PORT, method: 'POST', path, headers: { cookie: 'pf_session=' + sessions[who], 'content-type': 'multipart/form-data; boundary=' + b, 'content-length': body.length } }, (res) => { res.resume(); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers })); });
      req.on('error', reject); req.end(body);
    });
    const unticked = await regionCard('admin', { brand: 'Garena', name: 'Garena Shells (SEA)', category: 'gaming', where: 'R:sea', description: 'SEA only', priceTokens: '2', color: '#ff5500' });
    if (!/Tick%20the%20box/.test(unticked.headers.location || '') || store().cards.some((c) => c.name === 'Garena Shells (SEA)')) problems.push('saving a card needs the region confirmation tick');
    await regionCard('admin', { brand: 'Garena', name: 'Garena Shells (SEA)', category: 'gaming', where: 'R:sea', description: 'SEA only', priceTokens: '2', color: '#ff5500', confirmRegion: '1' });
    const sea = store().cards.find((c) => c.name === 'Garena Shells (SEA)');
    if (!sea || sea.where.join() !== 'R:sea') problems.push('the owner can choose a region for a card');
    else {
      await request('POST', '/admin/gift-store/cards/' + sea.id + '/codes', { who: 'admin', form: { codes: 'GARENA-0001\nGARENA-0002' } });
      const seaBuy = (headers, key) => request('POST', '/gift-cards/' + sea.id + '/buy', { who: 'player', form: { requestKey: key }, headers });
      const forged = await seaBuy({ 'cf-ipcountry': 'SG' }, 'sea-forged');
      if (!/could%20not%20confirm%20your%20country/.test(forged.headers.location || '')) problems.push('a country header without our edge secret must not count: ' + forged.headers.location);
      const bodyCountry = await request('POST', '/gift-cards/' + sea.id + '/buy', { who: 'player', form: { requestKey: 'sea-body', country: 'SG', cf_ipcountry: 'SG' } });
      if (!/could%20not%20confirm/.test(bodyCountry.headers.location || '')) problems.push('a country sent in the form must not count');
      await page('player', '/gift-cards', 200, (r) => assert.ok(r.body.includes('Unverified') && r.body.includes('name="back" value="gift-cards"') && r.body.includes('Needs a confirmed country'), 'an unknown location shows Unverified and the country selector'));
      // Automatic country: a country header without our edge secret never sets it.
      const resNow = () => readLive().users.find((u) => u.id === ids.vortex.id).residency || null;
      const resWait = async (code) => { for (let i = 0; i < 40 && resNow()?.code !== code; i++) await new Promise((r) => setTimeout(r, 250)); };
      await new Promise((r) => setTimeout(r, 600));
      if (resNow()) problems.push('a forged country header must not set the country of residence: ' + JSON.stringify(resNow()));
      const sg = await request('GET', '/gift-cards', { who: 'player', headers: edge('SG') });
      await resWait('SG');
      if (resNow()?.code !== 'SG' || !resNow()?.auto) problems.push('a player with no country gets their connection country automatically: ' + JSON.stringify(resNow()));
      if (!sg.body.includes('Singapore · Verified') || !sg.body.includes('/gift-cards/' + sea.id + '/buy')) problems.push('a verified SEA player sees the SEA card for sale');
      const okBuy = await seaBuy(edge('SG'), 'sea-ok');
      if (!/You%20bought/.test(okBuy.headers.location || '')) problems.push('a verified SEA player can buy the SEA card: ' + okBuy.headers.location);
      // Switching to the US (VPN or travel) makes the location unverified for 7 days.
      const us = await request('GET', '/gift-cards', { who: 'player', headers: edge('US') });
      await resWait('US');
      if (resNow()?.code !== 'US' || !resNow()?.auto) problems.push('an automatic country follows the connection: ' + JSON.stringify(resNow()));
      if (!us.body.includes('We can’t confirm your country yet, so cards limited to certain countries are paused')) problems.push('a change of country is shown as unverified');
      const usBuy = await seaBuy(edge('US'), 'sea-us');
      if (!/could%20not%20confirm/.test(usBuy.headers.location || '')) problems.push('a recent country change must not unlock restricted cards: ' + usBuy.headers.location);
      // Admin rules: product type Gaming blocked in Singapore.
      const rules = await request('POST', '/admin/gift-store/rules', { who: 'admin', form: { all_allow: '', all_block: '', gaming_allow: '', gaming_block: 'Singapore, R:mena' } });
      if (!/saved/.test(rules.headers.location || '') || store().rules.byType.gaming?.block.join() !== 'SG,R:mena') problems.push('the owner can block countries and regions per product type: ' + rules.headers.location);
      const badRule = await request('POST', '/admin/gift-store/rules', { who: 'admin', form: { all_allow: 'Atlantis' } });
      if (!/Unknown%20country/.test(badRule.headers.location || '')) problems.push('an unknown place in a rule is refused');
      await request('POST', '/admin/gift-store/rules', { who: 'admin', form: {} });
      await page('admin', '/admin/gift-store?tab=places', 200, (r) => assert.ok(r.body.includes('data-place-picker') && r.body.includes('id="placeOptions"') && r.body.includes('SEA (Southeast Asia)'), 'the owner edits places with one picker'));
      const regions = await request('POST', '/admin/gift-store/regions', { who: 'admin', form: { r0_key: '', r0_name: 'Nordics', r0_countries: 'NO, SE, DK' } });
      if (!/still%20used/.test(regions.headers.location || '')) problems.push('saving regions without SEA (still used) must be refused: ' + regions.headers.location);
      if ((await request('POST', '/admin/gift-store/rules', { who: 'mod', form: { all_block: 'US' } })).status !== 403 || store().rules.all.block.length) problems.push('a mod without the permission cannot change the rules');
      // Staff country override: after the change above Vortex is Unverified; staff confirm Singapore.
      const ovPath = '/admin/users/' + ids.vortex.id + '/country', liveUser = () => readLive().users.find((u) => u.id === ids.vortex.id);
      if ((await request('POST', ovPath, { who: 'mod', form: { country: 'SG', reason: 'Checked ID', returnTo: '/admin/players' } })).status !== 403 || liveUser().locationOverride) problems.push('the country override needs its permission');
      const noReason = await request('POST', ovPath, { who: 'admin', form: { country: 'SG', reason: '', returnTo: '/admin/players' } });
      if (!/reason/.test(decodeURIComponent(noReason.headers.location || '')) || liveUser().locationOverride) problems.push('the country override needs a reason');
      await request('POST', ovPath, { who: 'admin', form: { country: 'SG', reason: 'Checked a Singapore bill in ticket 12', returnTo: '/admin/players' } });
      const ov = liveUser().locationOverride;
      if (ov?.country !== 'SG' || ov.byUserId !== ids.admin.id || !readLive().auditLog.some((a) => a.action === 'country_override_set' && a.targetId === ids.vortex.id && /Singapore bill/.test(a.reason || ''))) problems.push('the override is saved and audited with its reason');
      const afterOv = await request('GET', '/gift-cards', { who: 'player', headers: edge('US') });
      if (!afterOv.body.includes('Singapore · Verified') || !afterOv.body.includes('Confirmed by staff')) problems.push('the store shows the staff-confirmed country');
      if (!/You%20bought/.test((await seaBuy(edge('US'), 'sea-override')).headers.location || '')) problems.push('a staff-confirmed SEA player can buy the SEA card');
      await page('admin', '/admin/players?q=' + encodeURIComponent(ids.vortex.username), 200, (r) => assert.ok(r.body.includes('/admin/users/' + ids.vortex.id + '/country') && r.body.includes('confirmed by staff'), 'the player page shows the country card'));
      await request('POST', ovPath, { who: 'admin', form: { action: 'remove', reason: 'Smoke test cleanup', returnTo: '/admin/players' } });
      if (liveUser().locationOverride || !readLive().auditLog.some((a) => a.action === 'country_override_removed')) problems.push('the override can be removed (audited)');
    }
    // Staff: the owner manages the store; a mod (no gift_store permission) cannot.
    await page('admin', '/admin/gift-store', 200, (r) => assert.ok(r.body.includes('All gift cards') && r.body.includes('Add gift card'), 'the owner sees the store admin'));
    await page('mod', '/admin/gift-store', 403);
    await regionCard('admin', { brand: 'Fortnite', name: 'Fortnite V-Bucks (2,800)', category: 'gaming', where: 'GLOBAL', description: 'V-Bucks for Fortnite.', priceTokens: '23', color: '#6d28d9', confirmRegion: '1' }, '/admin/gift-store/cards/' + out.id);
    if (store().cards.find((c) => c.id === out.id).regionConfirmedBy !== ids.admin.id) problems.push('the owner confirms a card region by saving the card');
    if (!/out%20of%20stock/.test((await request('POST', '/gift-cards/' + out.id + '/buy', { who: 'player', form: { requestKey: 'site-smoke-oos' } })).headers.location || '')) problems.push('a confirmed card without codes is out of stock');
    await request('POST', '/admin/gift-store/cards/' + out.id + '/codes', { who: 'mod', form: { codes: 'MOD-CODE-0001' } });
    if (store().cards.find((c) => c.id === out.id).codes.length) problems.push('a mod without the permission must not add codes');
    const add = await request('POST', '/admin/gift-store/cards/' + out.id + '/codes', { who: 'admin', form: { codes: 'VBUCKS-0001\nVBUCKS-0002\nVBUCKS-0001\nPREVIEW-STEAM-0002' } });
    if (!/2%20codes%20added.%202%20skipped%3A%20this%20gift%20card%20has%20already%20been%20submitted/.test(add.headers.location || '')) problems.push('codes are added once and duplicates skipped: ' + add.headers.location);
    const dup = await request('POST', '/admin/gift-store/cards/' + out.id + '/codes', { who: 'admin', form: { codes: 'VBUCKS-0002' } });
    if (decodeURIComponent(dup.headers.location || '').indexOf('This gift card has already been submitted.') < 0) problems.push('a duplicate code shows the duplicate message: ' + dup.headers.location);
    // The same new code sent twice at the same moment is stocked once.
    await Promise.all([1, 2, 3].map(() => request('POST', '/admin/gift-store/cards/' + out.id + '/codes', { who: 'admin', form: { codes: 'VBUCKS-RACE-0001' } })));
    if (store().cards.find((c) => c.id === out.id).codes.filter((c) => c.last4 === '0001').length !== 2) problems.push('simultaneous duplicate submissions must be stocked once');
    const card = (who, fields, file) => new Promise((resolve, reject) => {
      const b = '----gc' + Date.now();
      const part = (n, v) => Buffer.from('--' + b + '\r\nContent-Disposition: form-data; name="' + n + '"\r\n\r\n' + v + '\r\n');
      const body = Buffer.concat([...Object.entries(fields).map(([k, v]) => part(k, v)), ...(file ? [Buffer.from('--' + b + '\r\nContent-Disposition: form-data; name="image"; filename="x.png"\r\nContent-Type: image/png\r\n\r\n'), file, Buffer.from('\r\n')] : []), Buffer.from('--' + b + '--\r\n')]);
      const req = http.request({ host: '127.0.0.1', port: PORT, method: 'POST', path: '/admin/gift-store/cards', headers: { cookie: 'pf_session=' + sessions[who], 'content-type': 'multipart/form-data; boundary=' + b, 'content-length': body.length } }, (res) => { res.resume(); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers })); });
      req.on('error', reject); req.end(body);
    });
    const fields = { brand: 'Valve', name: 'Steam Deck voucher', category: 'technology', where: 'GLOBAL', confirmRegion: '1', description: 'Smoke test card', priceTokens: '5', color: '#123456' };
    const fakeImg = await card('admin', fields, Buffer.from('<html><script>alert(1)</script></html>'));
    if (!/Only%20PNG/.test(fakeImg.headers.location || '')) problems.push('a fake card picture must be refused: ' + fakeImg.headers.location);
    await card('admin', fields, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'));
    const added = store().cards.find((c) => c.name === 'Steam Deck voucher');
    if (!added || !/^gci_[a-f0-9]{16}\.png$/.test(added.image || '')) problems.push('the owner can add a card with a picture');
    else {
      const img = await request('GET', '/gc-img/' + added.image);
      if (img.status !== 200 || img.headers['x-content-type-options'] !== 'nosniff') problems.push('card pictures are served safely');
      if ((await request('GET', '/gc-img/..%2Fdb.json')).status === 200) problems.push('the picture route must not read other files');
      await page('player', '/gift-cards', 200, (r) => assert.ok(r.body.indexOf('Steam Deck voucher') < r.body.indexOf('Discord Nitro'), 'a new card is first in Newly added'));
      await request('POST', '/admin/gift-store/cards/' + added.id + '/hide', { who: 'admin', form: {} });
      await page('player', '/gift-cards?category=all', 200, (r) => assert.ok(!r.body.includes('Steam Deck voucher'), 'hidden cards leave the store'));
      await request('POST', '/admin/gift-store/cards/' + added.id + '/delete', { who: 'admin', form: {} });
      if (store().cards.some((c) => c.id === added.id)) problems.push('an unsold card can be deleted');
    }
    if ((await request('POST', '/admin/gift-store/cards/' + steam.id + '/delete', { who: 'admin', form: {} })) && !store().cards.some((c) => c.id === steam.id)) problems.push('a sold card can only be hidden');
    await page('player', '/wallet', 200, (r) => { assert.ok(r.body.includes('REAL MONEY') && r.body.includes('Transactions') && !r.body.includes('TOKEN WALLET'), 'the wallet is Real Money and transactions'); assert.ok(r.body.includes('id="tokenPop"') && r.body.includes('data-tab="redeem"'), 'the Wallet pop-up is on the page'); });
  }

  flowsRun++; // ---- Flow: Finance F5 (Real Money shown separately, closed while real money is off)
  {
    await page('player', '/wallet', 200, (r) => { assert.ok(r.body.includes('REAL MONEY') && r.body.includes('Not available yet'), 'the wallet shows Real Money separately'); assert.ok(/Tokens are never withdrawable/.test(r.body)); assert.ok(/Withdrawal fee: \$2\.00 \+ 5% of the amount/.test(r.body) && /fee \$3\.00, you receive \$17\.00/.test(r.body), 'the withdrawal fee and payout are shown before confirming'); assert.ok(!/IDENTITY|Verify my identity/.test(r.body), 'no identity check'); });
    const w = await request('POST', '/wallet/withdraw', { who: 'player', form: { amount: '25', requestKey: 'abc' } });
    if (!/not available/.test(decodeURIComponent(w.headers.location || ''))) problems.push('withdrawals must be refused while real money is off: ' + w.headers.location);
    const forced = await request('POST', '/wallet/withdraw', { who: 'player', form: { amount: '-500' } });
    if (!/not available/.test(decodeURIComponent(forced.headers.location || ''))) problems.push('a forced negative withdrawal must be refused');
    await page('admin', '/admin/finance', 200, (r) => assert.ok(r.body.includes('COVERAGE') && r.body.includes('Withdrawals'), 'the owner sees reserves and withdrawals'));
    await page('admin', '/admin/finance', 200, (r) => {
      assert.ok(r.body.includes('id="margins"') && /Estimates are incomplete/.test(r.body), 'the owner sees the margin report and what is missing from it');
      assert.ok(r.body.includes('name="collection"') && r.body.includes('provider_included'), 'tax rules say who charges the tax');
      assert.ok(!/provider-approval|finance\/legal|Record the lawyer|written approval/i.test(r.body), 'no manual lawyer or provider approval buttons');
      assert.ok(!/Identity and sanctions checks are connected/.test(r.body), 'identity checks are not a launch condition');
      assert.ok(/A payment provider is connected with live credentials/.test(r.body), 'a live provider is still required');
    });
    const live = JSON.parse(fs.readFileSync(dbFile, 'utf8'));
    if ((live.finance?.withdrawals || []).length) problems.push('no withdrawal may exist');
  }

  flowsRun++; // ---- Flow: Finance F7 (countries, residence, money terms)
  {
    await page('mod', '/admin/countries', 403);
    await page('admin', '/admin/countries?q=isra', 200, (r) => assert.ok(r.body.includes('Israel') && !r.body.includes('>Germany<') && r.body.includes('name="scope" value="shown"') && !/<input type="hidden" name="code"/.test(r.body), 'country search works; "Apply to all shown" sends the search, not every code'));
    await page('player', '/terms/money/cash', 200, (r) => assert.ok(r.body.includes('Cash-prize matches') && !/draft|\[LAWYER/i.test(r.body.split('legal-body')[1] || ''), 'the cash terms are shown without a draft notice or review markers'));
    const acc = await request('POST', '/terms/money/cash/accept', { who: 'player', form: { agree: '1' } });
    if (!/accepted/.test(decodeURIComponent(acc.headers.location || ''))) problems.push('accepting terms failed: ' + acc.headers.location);
    const res1 = await request('POST', '/settings/residency', { who: 'player', form: { country: 'IL' } });
    if (!/saved/.test(decodeURIComponent(res1.headers.location || ''))) problems.push('setting residence failed: ' + res1.headers.location);
    { const r = JSON.parse(fs.readFileSync(dbFile, 'utf8')).users.find((u) => u.id === ids.vortex.id).residency; if (r?.code !== 'IL' || r.auto) problems.push('choosing a country replaces the automatic one at once: ' + JSON.stringify(r)); }
    const res2 = await request('POST', '/settings/residency', { who: 'player', form: { country: 'DE' } });
    if (!/30 days/.test(decodeURIComponent(res2.headers.location || ''))) problems.push('a chosen country keeps the 30-day wait: ' + res2.headers.location);
    const block = await request('POST', '/admin/countries/rules', { who: 'admin', form: { code: 'IL', feature: 'site', allow: '0' } });
    if (!/Saved for 1 country/.test(decodeURIComponent(block.headers.location || ''))) problems.push('blocking a country failed: ' + block.headers.location);
    if ((await request('GET', '/matches', { who: 'player' })).status !== 451) problems.push('a blocked country must not reach the matches page');
    if ((await request('GET', '/wallet', { who: 'player' })).status !== 200) problems.push('the wallet must stay reachable in a blocked country (withdrawals and refunds owed)');
    if ((await request('GET', '/support', { who: 'player' })).status !== 200) problems.push('support must stay reachable in a blocked country');
    await request('POST', '/admin/countries/rules', { who: 'admin', form: { code: 'IL', feature: 'site', allow: '1' } });
    if ((await request('GET', '/matches', { who: 'player' })).status !== 200) problems.push('unblocking must restore access');
    // "Apply to all shown" applies to exactly the countries the search shows.
    const shownAll = await request('POST', '/admin/countries/rules', { who: 'admin', form: { scope: 'shown', q: 'guinea', feature: 'tips', allow: '0' } });
    if (!/Saved for 4 countries/.test(decodeURIComponent(shownAll.headers.location || ''))) problems.push('"Apply to all shown" must cover the 4 countries named Guinea: ' + decodeURIComponent(shownAll.headers.location || ''));
    { const ctry = require('../lib/countries'), saved = JSON.parse(fs.readFileSync(dbFile, 'utf8')); const blocked = ctry.COUNTRIES.filter((c) => !ctry.allowed(saved, c.code, 'tips')).map((c) => c.code).sort(); if (JSON.stringify(blocked) !== JSON.stringify(['GN', 'GQ', 'GW', 'PG'])) problems.push('"Apply to all shown" changed other countries: ' + blocked.join(',')); }
    await request('POST', '/admin/countries/rules', { who: 'admin', form: { scope: 'shown', q: 'guinea', feature: 'tips', allow: '1' } });
    const live = JSON.parse(fs.readFileSync(dbFile, 'utf8'));
    if (!(live.finance?.termsAcceptances || []).some((a) => a.doc === 'cash')) problems.push('the acceptance must be recorded');
    if (!(live.auditLog || []).some((e) => e.action === 'country_rules_changed')) problems.push('country changes must be audited');
  }

  flowsRun++; // ---- Flow: Finance F6 (Analytics: overview, players, audit, owner-only export)
  {
    await page('mod', '/admin/analytics', 403);
    await page('admin', '/admin/analytics?range=all', 200, (r) => { assert.ok(r.body.includes('Customer money is never profit') && r.body.includes('an-chart'), 'the overview renders with charts'); });
    await page('admin', '/admin/analytics?range=custom&from=2026-01-01&to=2026-12-31', 200);
    await page('admin', '/admin/analytics/players?q=' + encodeURIComponent(ids.vortex.username), 200, (r) => assert.ok(r.body.includes('/admin/analytics/players/' + ids.vortex.id)));
    await page('admin', '/admin/analytics/players/' + ids.vortex.id, 200, (r) => assert.ok(r.body.includes('Token transactions') && r.body.includes('LEGACY (UNBACKED)')));
    await page('admin', '/admin/analytics/audit?range=all&action=finance', 200, (r) => assert.ok(r.body.includes('finance_grant'), 'the audit shows financial actions (the F3 grant)'));
    const csvRes = await request('GET', '/admin/analytics/export.csv?type=ledger&range=all', { who: 'admin' });
    if (csvRes.status !== 200 || !/text\/csv/.test(csvRes.headers['content-type'] || '') || !csvRes.body.includes('funding_ref')) problems.push('the owner CSV export failed: ' + csvRes.status);
    const live = JSON.parse(fs.readFileSync(dbFile, 'utf8'));
    if (!(live.auditLog || []).some((e) => e.action === 'finance_export')) problems.push('exports must be audited');
  }

  flowsRun++; // ---- Flow: owner decisions (no free Tokens, Tokens given, gift cards, country history)
  {
    await page('admin', '/admin/analytics/issued?range=all', 200, (r) => assert.ok(r.body.includes('Finance smoke grant') && r.body.includes('@PF_Admin'), 'Tokens given shows who gave what and why'));
    await page('admin', '/admin/analytics/giftcards?range=all', 200, (r) => assert.ok(r.body.includes('Issued or bought') && r.body.includes('Redemptions')));
    await page('admin', '/admin/analytics/players?page=1', 200, (r) => assert.ok(/\d+ players/.test(r.body), 'all players are listed'));
    await page('admin', '/admin/countries', 200, (r) => assert.ok(r.body.includes('Country Restrictions') && r.body.includes('Change history') && r.body.includes('Website access: blocked'), 'country rule changes have a history'));
    await page('player', '/wallet', 200, (r) => assert.ok(r.body.includes('data-withdraw-quote') && r.body.includes('name="quotedPayoutCents"'), 'the withdraw form previews the fee and confirms the payout the server will use'));
    const live = JSON.parse(fs.readFileSync(dbFile, 'utf8'));
    if (Number(live.settings.startingTestBalanceCents) !== 0) problems.push('new accounts must start with 0 Tokens');
  }

  flowsRun++; // ---- Flow: page visits never change the stored player record
  {
    await page('player', '/matches', 200, (r) => assert.match(r.body, /class="[^"]*\btopbar\b/, 'the top bar still renders'));
    await page('player', '/wallet', 200);
    await page('player', '/notifications', 200);
    await request('POST', '/notifications/read-all', { who: 'player', form: { returnTo: '/notifications' } }); // saves the whole file
    const live = JSON.parse(fs.readFileSync(dbFile, 'utf8'));
    for (const u of live.users) {
      const stored = store.REQUEST_ONLY_USER_FIELDS.filter((k) => Object.prototype.hasOwnProperty.call(u, k));
      if (stored.length) problems.push('player record ' + u.username + ' stores page-only values: ' + stored.join(', '));
    }
  }

  if (/Error|TypeError|ReferenceError/.test(serverErrors)) problems.push('server logged errors:\n' + serverErrors.slice(0, 2000));

  if (problems.length) {
    console.error('Site smoke test found ' + problems.length + ' problem(s):\n- ' + problems.join('\n- '));
    process.exitCode = 1;
  } else {
    console.log('TokenBlox site smoke test passed (' + pagesChecked + ' pages and ' + flowsRun + ' flows)');
  }
  fakeApis.close();
  cleanup();
})().catch((err) => {
  console.error(err);
  process.exitCode = 1;
  cleanup();
  // Close the fake APIs too, so a crash ends the run instead of leaving it waiting.
  try { fakeApis.close(); } catch {}
});
