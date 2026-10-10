'use strict';
// Local UI review harness. Development only.
//
// Copies server.js + lib/ + public/ into ./.preview-sandbox (gitignored),
// writes freshly generated dummy data into the sandbox's own data/db.json,
// and runs that copy behind a small proxy that adds one-click persona sign-in.
// The real data/db.json, real auth, and production server are never touched:
// production (`npm start`) never loads this folder.
const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');

if (process.env.NODE_ENV === 'production' || process.env.VERCEL || process.env.VERCEL_ENV) {
  console.error('[preview] Refusing to start: preview mode is development-only.');
  process.exit(1);
}

const APP_DIR = path.join(__dirname, '..');
const SANDBOX = path.join(APP_DIR, '.preview-sandbox');
const PREVIEW_PORT = Number(process.env.PREVIEW_PORT || 3100);
const INTERNAL_PORT = Number(process.env.PREVIEW_INTERNAL_PORT || PREVIEW_PORT + 1);
const REAL_DB = path.resolve(APP_DIR, 'data', 'db.json');

fs.rmSync(SANDBOX, { recursive: true, force: true });
fs.mkdirSync(path.join(SANDBOX, 'data'), { recursive: true });
for (const item of ['server.js', 'package.json', 'lib', 'public']) {
  fs.cpSync(path.join(APP_DIR, item), path.join(SANDBOX, item), { recursive: true });
}
fs.symlinkSync(path.join(APP_DIR, 'node_modules'), path.join(SANDBOX, 'node_modules'), 'dir');

const sandboxStore = require(path.join(SANDBOX, 'lib', 'store.js'));
const sandboxDb = path.resolve(sandboxStore.DB_FILE);
if (!sandboxDb.startsWith(SANDBOX + path.sep) || sandboxDb === REAL_DB) {
  console.error('[preview] Refusing to start: sandbox data path resolved outside the sandbox.');
  process.exit(1);
}

const { db, sessions, ids } = require('./seed')(SANDBOX);
fs.writeFileSync(sandboxDb, JSON.stringify(db, null, 2));

// The preview stands in for Cloudflare: it tells the app which country the visitor connects
// from (PREVIEW_COUNTRY, default US) through the edge secret, like Cloudflare does in
// production, so country-restricted gift cards can be reviewed.
const EDGE_SECRET = require('crypto').randomBytes(24).toString('hex');
const PREVIEW_COUNTRY = /^[A-Z]{2}$/.test(String(process.env.PREVIEW_COUNTRY || '')) ? process.env.PREVIEW_COUNTRY : 'US';
const child = spawn(process.execPath, ['server.js'], {
  cwd: SANDBOX,
  stdio: 'inherit',
  // Sandbox money mode: test payments and payouts through signed test webhooks (see lib/sandbox.js).
  env: { PATH: process.env.PATH, HOME: process.env.HOME, NODE_ENV: 'development', PORT: String(INTERNAL_PORT), TOKENBLOX_SANDBOX: '1', TESTPAY_WEBHOOK_SECRET: require('crypto').randomBytes(24).toString('hex'), CF_EDGE_SECRET: EDGE_SECRET }
});
child.on('exit', (code) => { console.log('[preview] App exited with code', code); process.exit(code || 0); });
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { child.kill(sig); process.exit(0); });

// Cookies are rewritten to SameSite=None; Secure so sign-in survives inside the v0 preview iframe.
function crossSiteCookie(value) {
  return value.replace(/;\s*SameSite=\w+/i, '') + '; SameSite=None; Secure; Partitioned';
}

function personaLink(persona, href, label) {
  return `<a href="/__preview/login?as=${persona}&next=${encodeURIComponent(href)}">${label}<span>${href}</span></a>`;
}

function hub() {
  const p = (href, label) => personaLink('player', href, label);
  const a = (href, label) => personaLink('admin', href, label);
  const m = (href, label) => personaLink('mod', href, label);
  const h = (href, label) => personaLink('helper', href, label);
  const section = (title, links) => `<section><h2>${title}</h2>${links.join('')}</section>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Preview sandbox · TokenBlox</title>
<style>
body{margin:0;background:#0b0e14;color:#e7ebf2;font:15px/1.5 system-ui,sans-serif}
main{max-width:1080px;margin:0 auto;padding:40px 24px}
h1{margin:0 0 4px;font-size:24px}p{margin:0 0 28px;color:#8b95a7}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(320px,1fr));gap:20px}
section{background:#121722;border:1px solid #232b3a;border-radius:8px;padding:16px}
h2{margin:0 0 10px;font-size:13px;letter-spacing:.08em;text-transform:uppercase;color:#8b95a7}
a{display:flex;justify-content:space-between;gap:12px;padding:8px 10px;border-radius:6px;color:#e7ebf2;text-decoration:none}
a:hover,a:focus-visible{background:#1b2230;outline:none}a span{color:#6b7588;font:12px ui-monospace,monospace}
</style></head><body><main>
<h1>Preview sandbox</h1>
<p>Dummy data only, regenerated each time preview starts. Each link signs you in as that persona first. Player: <b>Vortex</b> · Owner: <b>PF_Admin</b> · Mod: <b>Sentinel</b> · Admin: <b>Warden</b>.</p>
<div class="grid">
${section('Player — core', [p('/dashboard', 'Dashboard'), p('/matches', 'Matches list'), p('/matches/' + ids.live1v1, '1v1 match room (live)'), p('/matches/' + ids.ready2v2, '2v2 match room (ready check)'), p('/matches/' + ids.settled, '2v2 match (settled)'), p('/matches/create', 'Create match')])}
${section('Player — economy & ranking', [p('/wallet', 'Tokens / wallet'), p('/transactions', 'Transactions'), p('/leaderboard', 'Leaderboard'), p('/referrals', 'Referrals')])}
${section('Player — identity', [p('/profile', 'Profile'), p('/players/' + ids.vortex.username, 'Public profile'), p('/players', 'Players'), p('/teams', 'Teams')])}
${section('Player — events & help', [p('/tournaments', 'Tournaments'), p('/tournaments/' + ids.tournament, 'Tournament (scheduled start)'), p('/support', 'Support'), p('/support/' + ids.supportOpen, 'Support thread (open)'), p('/support/' + ids.supportResolved, 'Support thread (resolved)'), p('/notifications', 'Notifications')])}
${section('Player — account', [p('/settings', 'Settings'), p('/connections', 'Connections'), p('/search?q=vortex', 'Search'), p('/rules', 'Rules')])}
${section('Admin', [a('/admin', 'Admin overview'), a('/admin/players', 'Players'), a('/admin/support', 'Support queue'), a('/admin/tournaments', 'Tournaments'), a('/admin/gift-cards', 'Gift cards'), a('/admin/platform', 'Platform settings'), a('/admin/audit', 'Audit log'), a('/matches/' + ids.disputed, 'Disputed match (admin view)')])}
${section('Owner', [a('/admin/roles', 'Roles and permissions'), a('/admin/activity', 'Owner window'), a('/admin/search?q=vortex', 'Staff search')])}
${section('Other staff ranks', [m('/admin/players', 'Players as a Mod'), m('/admin/roles', 'Roles as a Mod (no access)'), h('/admin/players', 'Players as an Admin'), h('/admin/gift-cards', 'Gift cards as an Admin (no access)')])}
</div></main></body></html>`;
}

const proxy = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://preview.local');
  if (url.pathname === '/__preview') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(hub());
  }
  if (url.pathname === '/__preview/login') {
    const token = sessions[url.searchParams.get('as')];
    const next = url.searchParams.get('next') || '/dashboard';
    if (!token || !/^\/(?![\/\\])[^\s\\]*$/.test(next)) { res.writeHead(400); return res.end('Unknown persona'); }
    res.writeHead(302, { Location: next, 'Set-Cookie': crossSiteCookie(`pf_session=${token}; HttpOnly; Path=/; Max-Age=86400`) });
    return res.end();
  }
  // The app trusts the right-most X-Forwarded-For entry from a local proxy, so add the real
  // visitor address here (anything the visitor sent sits to its left and is ignored).
  const remote = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  const forwarded = req.headers['x-forwarded-for'] ? req.headers['x-forwarded-for'] + ', ' + remote : remote;
  const upstream = http.request({ host: '127.0.0.1', port: INTERNAL_PORT, method: req.method, path: req.url, headers: { ...req.headers, 'x-forwarded-for': forwarded, 'x-tokenblox-edge': EDGE_SECRET, 'cf-ipcountry': PREVIEW_COUNTRY } }, (up) => {
    const headers = { ...up.headers };
    // The review harness is opened inside the Base44/v0 preview iframe, so allow framing here only.
    delete headers['x-frame-options'];
    if (headers['content-security-policy']) headers['content-security-policy'] = String(headers['content-security-policy']).replace(/frame-ancestors[^;]*/, 'frame-ancestors *');
    delete headers['cross-origin-opener-policy'];
    if (headers['set-cookie']) headers['set-cookie'] = [].concat(headers['set-cookie']).map(crossSiteCookie);
    res.writeHead(up.statusCode, headers);
    up.pipe(res);
  });
  upstream.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end('Preview app is starting, refresh in a moment.'); });
  req.pipe(upstream);
});

proxy.listen(PREVIEW_PORT, '0.0.0.0', () => {
  console.log(`[preview] Sandbox ready: http://localhost:${PREVIEW_PORT}/__preview`);
});
