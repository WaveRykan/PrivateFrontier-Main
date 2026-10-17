'use strict';
// Trailer Mode (lib/trailer.js), over HTTP against the real server.js in a throw-away folder:
//   - OFF (the default): guests, players, staff and the owner get the normal website.
//   - Only the owner sees the switch (Admin → Platform and the Owner window) and can flip it;
//     staff and players are refused.
//   - ON: guests, players and staff get only the trailer page on every page (the logo, "Coming
//     soon....", the video autoplaying with sound at 40%, looping, no controls, no way to mute); JSON answers say coming soon; forms go
//     back to the trailer. Sign-in, TokenBlox Bot and the payment callbacks still answer as before.
//     The owner keeps the normal website and can preview the trailer page.
//   - The video is served with byte ranges (phones and Safari need them).
//   - Accounts, balances, payments and other settings are untouched by switching; OFF again gives
//     everyone the normal website back.
//
//   node scripts/trailer-smoke.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');

process.env.LEDGER_SECRET = process.env.LEDGER_SECRET || 'trailer-smoke-ledger-key-0123456789abcdef';
process.env.PF_QUIET_SECURITY_LOG = '1';
const APP = path.join(__dirname, '..');

let checks = 0;
const ok = (c, m) => { assert.ok(c, m); checks++; };
const eq = (a, b, m) => { assert.deepEqual(a, b, m); checks++; };
const person = (n, username, extra = {}) => ({ id: 'usr_00000000000000' + String(n).padStart(2, '0'), username, displayName: username, discordId: '96000000000000' + String(n).padStart(4, '0'), accountStanding: 'good', connections: { roblox: { connected: true, username: username + 'Rbx', id: String(5000 + n) } }, streamerMode: {}, notificationPreferences: {}, createdAt: new Date().toISOString(), lastSeenAt: new Date().toISOString(), ...extra });
const OWNER = person(1, 'Boss', { isAdmin: true, staffRole: 'owner' });
const STAFF = person(2, 'Stafford', { isAdmin: true, staffRole: 'admin' });
const ALPHA = person(11, 'Alpha');
const TRAILER = /<h1 aria-label="Coming soon\.\.\.\.">Coming soon/;

(async () => {
  // ---- ON by default ----
  {
    const store = require('../lib/store');
    ok(store.normalizeDb({ settings: { maintenance: {} } }).settings.trailerMode.enabled === true, 'a database that never had the setting (the live site) gets Trailer Mode ON');
    ok(store.normalizeDb({}).settings.trailerMode.enabled === true, '... also with no settings at all');
    ok(store.normalizeDb({ settings: { trailerMode: { enabled: false } } }).settings.trailerMode.enabled === false, 'the owner turning it OFF is kept');
    ok(store.normalizeDb({ settings: { trailerMode: { enabled: true } } }).settings.trailerMode.enabled === true, 'ON is kept');
    ok(store.normalizeDb(store.defaultDb()).settings.trailerMode.enabled === false, 'a database made from scratch (tests, a new install) starts OFF');
  }
  const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-trailer-'));
  let child = null;
  process.on('exit', () => { if (child && !child.killed) child.kill('SIGKILL'); try { fs.unlinkSync(path.join(SANDBOX, 'node_modules')); } catch {} try { fs.rmSync(SANDBOX, { recursive: true, force: true }); } catch {} });
  for (const item of ['server.js', 'package.json', 'lib', 'public']) fs.cpSync(path.join(APP, item), path.join(SANDBOX, item), { recursive: true });
  fs.mkdirSync(path.join(SANDBOX, 'data'), { recursive: true });
  fs.symlinkSync(path.join(APP, 'node_modules'), path.join(SANDBOX, 'node_modules'), 'junction');
  // A stand-in video file (the real one is large and not in git): 300 kB of known bytes.
  const VIDEO = path.join(SANDBOX, 'trailer-test.mp4');
  const videoBytes = Buffer.alloc(300000); for (let i = 0; i < videoBytes.length; i++) videoBytes[i] = i % 251;
  fs.writeFileSync(VIDEO, videoBytes);

  const sstore = require(path.join(SANDBOX, 'lib', 'store.js'));
  const sauth = require(path.join(SANDBOX, 'lib', 'auth.js'));
  const dbFile = path.resolve(sstore.DB_FILE);
  assert.ok(dbFile.startsWith(SANDBOX + path.sep));
  const seed = sstore.defaultDb();
  seed.users.push(structuredClone(OWNER), structuredClone(STAFF), structuredClone(ALPHA));
  sstore.normalizeDb(seed);
  for (const u of seed.users) sstore.appendLedger(seed, { legacySeed: true, userId: u.id, amountCents: 2500, type: 'test_credit', note: 'Seed' });
  seed.settings.maintenance = { enabled: false, message: 'kept', shop: true };
  const sessions = Object.fromEntries([['owner', OWNER], ['staff', STAFF], ['alpha', ALPHA]].map(([k, u]) => [k, sauth.createSession(seed, u.id, { ip: '127.0.0.1', userAgent: 'trailer-smoke' })]));
  fs.writeFileSync(dbFile, JSON.stringify(seed, null, 2));
  const snapshot = () => { const d = JSON.parse(fs.readFileSync(dbFile, 'utf8')); return { users: d.users.map((u) => [u.id, u.username, u.staffRole || null]), ledger: d.ledger, finance: Object.fromEntries(Object.entries(d.finance || {}).filter(([, v]) => !(Array.isArray(v) && !v.length))), maintenance: Object.fromEntries(Object.entries(d.settings.maintenance || {}).filter(([, v]) => v !== false)), sessions: (d.sessions || []).length }; };
  const before = snapshot();

  const PORT = 9800 + Math.floor(Math.random() * 400);
  const serverErrors = [];
  child = spawn(process.execPath, ['server.js'], { cwd: SANDBOX, stdio: ['ignore', 'ignore', 'pipe'], env: { PATH: process.env.PATH, NODE_ENV: 'development', PORT: String(PORT), LEDGER_SECRET: process.env.LEDGER_SECRET, PF_QUIET_SECURITY_LOG: '1', PF_TEST_NO_COOLDOWNS: '1', PUBLIC_URL: 'http://127.0.0.1:' + PORT, TRAILER_VIDEO_FILE: VIDEO } });
  child.stderr.on('data', (d) => { const t = String(d); if (/Error|TypeError|ReferenceError/.test(t) && !/^\{"security"/.test(t) && !/ECONNREFUSED|fetch failed/.test(t)) serverErrors.push(t.slice(0, 600)); });
  const request = (method, p, { who = null, headers = {}, body = null, binary = false } = {}) => new Promise((resolve, reject) => {
    const h = { ...(who ? { cookie: 'pf_session=' + sessions[who] } : {}), ...headers };
    if (body !== null) { h['Content-Type'] = 'application/x-www-form-urlencoded'; h['Content-Length'] = Buffer.byteLength(body); h.Origin = 'http://127.0.0.1:' + PORT; }
    const rq = http.request({ host: '127.0.0.1', port: PORT, method, path: p, headers: h }, (res) => { const parts = []; res.on('data', (x) => parts.push(x)); res.on('end', () => { const buf = Buffer.concat(parts); resolve({ status: res.statusCode, headers: res.headers, location: res.headers.location || '', type: String(res.headers['content-type'] || ''), body: binary ? buf : buf.toString('utf8') }); }); });
    rq.on('error', reject); if (body !== null) rq.write(body); rq.end();
  });
  const flip = (who, on, back = 'platform') => request('POST', '/admin/trailer-mode', { who, body: 'enabled=' + (on ? '1' : '0') + '&back=' + back });
  const waitFor = async (fn, ms, what) => { const end = Date.now() + ms; while (Date.now() < end) { try { if (await fn()) return; } catch {} await new Promise((r) => setTimeout(r, 150)); } throw new Error('timed out waiting for ' + what); };
  const PAGES = ['/', '/tournaments', '/leaderboard', '/matches', '/wallet', '/shop', '/support', '/admin', '/admin/platform', '/privacy', '/terms', '/some/unknown/page'];

  try {
    await waitFor(async () => (await request('GET', '/login')).status === 200, 20000, 'server start');

    // ---- OFF (default): everything as before ----
    for (const who of [null, 'alpha', 'staff', 'owner']) {
      for (const p of PAGES) { const r = await request('GET', p, { who }); ok(!TRAILER.test(r.body), (who || 'guest') + ' ' + p + ' is the normal website while OFF (' + r.status + ')'); }
    }
    // The switch: only the owner sees it, on both pages, and both show the same setting.
    const plat = await request('GET', '/admin/platform', { who: 'owner' });
    ok(plat.status === 200 && /id="trailer-mode"/.test(plat.body) && /Turn Trailer Mode ON/.test(plat.body), 'the owner sees the switch in Admin → Platform (OFF)');
    const win = await request('GET', '/admin/activity', { who: 'owner' });
    ok(win.status === 200 && /id="trailer-mode"/.test(win.body) && /Turn Trailer Mode ON/.test(win.body), 'the owner sees the same switch in the Owner window (OFF)');
    const staffPlat = await request('GET', '/admin/platform', { who: 'staff' });
    ok(staffPlat.status === 200 && !/id="trailer-mode"/.test(staffPlat.body), 'staff do not see the switch in Admin → Platform');
    // Only the owner can flip it.
    for (const who of ['staff', 'alpha']) { const r = await flip(who, true); ok(r.status === 403, who + ' cannot turn Trailer Mode on (' + r.status + ')'); }
    const guestFlip = await flip(null, true);
    ok(guestFlip.status === 303 && /\/login/.test(guestFlip.location), 'a guest is sent to sign in, nothing changes');
    { const tm = JSON.parse(fs.readFileSync(dbFile, 'utf8')).settings.trailerMode; ok(tm.enabled === false && !tm.updatedBy, 'refused attempts changed nothing'); }
    // The owner previews the trailer page while it is OFF; nobody else can.
    const pv = await request('GET', '/admin/trailer-mode/preview', { who: 'owner' });
    ok(pv.status === 200 && TRAILER.test(pv.body), 'the owner previews the trailer page');
    ok((await request('GET', '/admin/trailer-mode/preview', { who: 'staff' })).status === 403, 'staff cannot open the preview while OFF');

    // ---- The trailer page itself ----
    const page = pv.body;
    ok(/<video id="trailer" src="\/trailer\/TokenBlox_Trailer_v11_4K\.mp4"/.test(page), 'the page plays the owner\'s 4K trailer file');
    for (const attr of ['autoplay', 'loop', 'playsinline']) ok(new RegExp('<video[^>]*\\s' + attr + '[\\s>]').test(page), 'the video has ' + attr);
    ok(!/<video[^>]*\scontrols[\s>=]/.test(page), 'the video has no controls');
    ok(!/<video[^>]*\smuted[\s>=]/.test(page) && /v\.volume=0\.4;/.test(page), 'sound is on by default, at 40% volume');
    ok(/id="soundHint" hidden>[\s\S]*Tap for sound/.test(page) && !/<button/.test(page), 'no mute control; only a "Tap for sound" hint for browsers that block sound');
    ok(/<img src="\/brand\/logo-144\.webp"/.test(page) && page.indexOf('logo-144') < page.indexOf('<h1'), 'the TokenBlox logo is top left');
    ok(page.indexOf('Coming soon....') < page.indexOf('<video'), '"Coming soon...." is above the video');
    ok(/overflow:hidden/.test(page) && /touch-action:none/.test(page), 'the page cannot scroll');
    ok(/<script nonce="[^"]+" data-page>/.test(page) && !/pfcsp/.test(page), 'the page script carries this response\'s CSP nonce');
    ok(/media-src 'self'/.test(String(pv.headers['content-security-policy'] || '')), 'CSP allows the video from the site');

    // ---- The video, with byte ranges ----
    const full = await request('GET', '/trailer/TokenBlox_Trailer_v11_4K.mp4', { binary: true });
    ok(full.status === 200 && full.type === 'video/mp4' && full.headers['accept-ranges'] === 'bytes' && Number(full.headers['content-length']) === videoBytes.length && Buffer.compare(full.body, videoBytes) === 0, 'the whole video is served');
    const part = await request('GET', '/trailer/TokenBlox_Trailer_v11_4K.mp4', { binary: true, headers: { Range: 'bytes=1000-1999' } });
    ok(part.status === 206 && part.headers['content-range'] === 'bytes 1000-1999/' + videoBytes.length && part.body.length === 1000 && Buffer.compare(part.body, videoBytes.subarray(1000, 2000)) === 0, 'a byte range is served (206)');
    const open = await request('GET', '/trailer/TokenBlox_Trailer_v11_4K.mp4', { binary: true, headers: { Range: 'bytes=299000-' } });
    ok(open.status === 206 && open.body.length === 1000, 'an open-ended range is served to the end');
    const tail = await request('GET', '/trailer/TokenBlox_Trailer_v11_4K.mp4', { binary: true, headers: { Range: 'bytes=-500' } });
    ok(tail.status === 206 && tail.body.length === 500 && Buffer.compare(tail.body, videoBytes.subarray(videoBytes.length - 500)) === 0, 'a suffix range is served');
    ok((await request('GET', '/trailer/TokenBlox_Trailer_v11_4K.mp4', { headers: { Range: 'bytes=999999-' } })).status === 416, 'a range past the end is refused (416)');
    const head = await request('HEAD', '/trailer/TokenBlox_Trailer_v11_4K.mp4', { binary: true });
    ok(head.status === 200 && head.body.length === 0 && Number(head.headers['content-length']) === videoBytes.length, 'HEAD gives the size without the body');

    // Answers that must stay the same while ON (recorded now, compared below).
    const botOff = await request('GET', '/api/bot/health');
    const hookOff = await request('POST', '/api/kinguin/webhook', { headers: { 'Content-Type': 'application/json' } });

    // ---- ON ----
    const on = await flip('owner', true);
    ok(on.status === 303 && on.location.startsWith('/admin/platform?msg=') && /ON/.test(decodeURIComponent(on.location)), 'the owner turns it ON from Admin → Platform');
    let saved = JSON.parse(fs.readFileSync(dbFile, 'utf8'));
    ok(saved.settings.trailerMode.enabled === true && saved.settings.trailerMode.updatedBy === OWNER.id, 'the setting is saved');
    ok(saved.auditLog.some((e) => e.action === 'trailer_mode_updated' && e.actorUserId === OWNER.id && e.after.enabled === true), 'the change is in the audit log');
    for (const who of [null, 'alpha', 'staff']) {
      for (const p of PAGES) { const r = await request('GET', p, { who }); ok(r.status === 200 && TRAILER.test(r.body), (who || 'guest') + ' ' + p + ' shows only the trailer while ON'); }
      ok(TRAILER.test((await request('GET', '/admin/trailer-mode/preview', { who })).body), (who || 'guest') + ' opening the preview link just sees the trailer');
      const j = await request('GET', '/api/search/players?q=Al', { who, headers: { Accept: 'application/json' } });
      ok(j.status === 503 && /coming soon/i.test(j.body), (who || 'guest') + ' JSON answers say coming soon');
    }
    const form = await request('POST', '/support', { who: 'alpha', body: 'category=other&message=hello+there+friend' });
    ok(form.status === 303 && form.location === '/', 'a player\'s form goes back to the trailer and does nothing');
    ok((await flip('staff', false)).status === 303, 'staff cannot turn it off (sent back to the trailer)');
    ok(JSON.parse(fs.readFileSync(dbFile, 'utf8')).settings.trailerMode.enabled === true, '... and it stays ON');
    // Still working while ON: sign-in for the owner, TokenBlox Bot, payment callbacks.
    const login = await request('GET', '/login');
    ok(login.status === 200 && !TRAILER.test(login.body), 'the sign-in page still opens (the owner signs in there)');
    const bot = await request('GET', '/api/bot/health');
    ok(bot.status === botOff.status && bot.body === botOff.body && !/coming soon/i.test(bot.body), 'TokenBlox Bot\'s API answers exactly as when OFF (' + bot.status + ')');
    const hook = await request('POST', '/api/kinguin/webhook', { headers: { 'Content-Type': 'application/json' } });
    ok(hook.status === hookOff.status && hook.body === hookOff.body && !/coming soon/i.test(hook.body), 'payment callbacks answer exactly as when OFF (' + hook.status + ')');
    ok((await request('GET', '/trailer/TokenBlox_Trailer_v11_4K.mp4', { headers: { Range: 'bytes=0-9' } })).status === 206, 'the video plays for visitors');
    for (const asset of ['/brand/logo-144.webp', '/fonts/rubik-latin.woff2']) ok((await request('GET', asset, { binary: true })).status === 200, 'the page\'s ' + asset + ' loads for visitors while ON');
    // The owner keeps the normal website.
    for (const p of PAGES) { const r = await request('GET', p, { who: 'owner' }); ok(!TRAILER.test(r.body), 'owner ' + p + ' is the normal website while ON (' + r.status + ')'); }
    ok(/Turn Trailer Mode OFF/.test((await request('GET', '/admin/activity', { who: 'owner' })).body), 'the Owner window shows it ON (same setting)');
    ok(TRAILER.test((await request('GET', '/admin/trailer-mode/preview', { who: 'owner' })).body), 'the owner previews the trailer while ON');

    // ---- OFF again, from the Owner window ----
    const off = await flip('owner', false, 'activity');
    ok(off.status === 303 && off.location.startsWith('/admin/activity?msg='), 'the owner turns it OFF from the Owner window');
    ok(/Turn Trailer Mode ON/.test((await request('GET', '/admin/platform', { who: 'owner' })).body), 'Admin → Platform shows it OFF (same setting)');
    for (const who of [null, 'alpha', 'staff']) {
      for (const p of PAGES) { const r = await request('GET', p, { who }); ok(!TRAILER.test(r.body), (who || 'guest') + ' ' + p + ' is the normal website again'); }
    }
    const still = await request('GET', '/wallet', { who: 'alpha' });
    ok(still.status === 200 && still.body.includes('Alpha'), 'players are still signed in after the switch (' + still.status + ')');

    // ---- Nothing else changed ----
    const after = snapshot();
    eq(after.users, before.users, 'accounts unchanged');
    eq(after.ledger, before.ledger, 'balances (the ledger) unchanged');
    eq(after.finance, before.finance, 'payments and finance unchanged');
    eq(after.maintenance, before.maintenance, 'other settings unchanged');
    eq(serverErrors, [], 'no server errors');
  } finally {
    if (child && !child.killed) child.kill('SIGKILL');
  }
  console.log('Trailer Mode checks passed (' + checks + ' checks)');
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
