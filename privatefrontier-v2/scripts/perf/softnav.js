'use strict';
// In-place navigation behind Cloudflare. tokenblox.site goes through Cloudflare, whose
// JavaScript Detections add an inline script to every page: it carries the page's CSP nonce and
// loads /cdn-cgi/challenge-platform/... . This check runs the real server on the preview dummy
// data (throwaway copy) behind a small local stand-in for Cloudflare that adds exactly that
// script to every HTML response, then clicks through the main sections in Chromium and counts
// document requests (a full browser load). After each move exactly the right sidebar entry is
// current and no link still looks pressed. A match room and a support ticket open and are left
// in place too, and their live polling stops once they are left. A Cloudflare challenge answer must still fall back to a full load. Needs playwright-core
// and a Chromium (PW_CHROMIUM or /opt/pw-browsers).
//
//   node scripts/perf/softnav.js
const fs = require('fs');
const path = require('path');
const http = require('http');
const { sandbox, startServer, stopServer, randomPort } = require('./harness');

const { chromium, exe } = require('./browser')('in-place navigation check');

// The same script Cloudflare adds before </body> on tokenblox.site (values shortened).
const cfScript = (nonce) => `<script nonce="${nonce}">window.__CF$cv$params={r:'a4834e15ebc57000',t:'MTc5MTYxMDk4MA=='};(function(){if(!document.body)return;var s=document.createElement('script');s.nonce='${nonce}';s.src='/cdn-cgi/challenge-platform/scripts/precursor/main.js';document.head.appendChild(s);})();</script>`;
// A local Cloudflare stand-in: adds the script, serves /cdn-cgi/ files, and answers a request
// with ?cf-challenge=1 the way Cloudflare answers a challenged fetch (403, cf-mitigated).
function edge(port, target, inject) {
  return http.createServer((req, res) => {
    if (req.url.startsWith('/cdn-cgi/')) { res.writeHead(200, { 'content-type': 'text/javascript' }); return res.end('window.__cfPrecursor=(window.__cfPrecursor||0)+1;'); }
    if (/[?&]cf-challenge=1/.test(req.url)) { res.writeHead(403, { 'content-type': 'text/html; charset=UTF-8', 'cf-mitigated': 'challenge' }); return res.end('<!doctype html><html><head><title>Just a moment...</title></head><body class="no-js"><div>Checking your browser</div></body></html>'); }
    const up = http.request({ host: '127.0.0.1', port: target, path: req.url, method: req.method, headers: { ...req.headers, host: '127.0.0.1:' + target, 'accept-encoding': 'identity' } }, (r) => {
      const headers = { ...r.headers };
      if (headers.location) headers.location = headers.location.replace('127.0.0.1:' + target, '127.0.0.1:' + port);
      if (!inject || !/text\/html/.test(headers['content-type'] || '')) { res.writeHead(r.statusCode, headers); return r.pipe(res); }
      const chunks = [];
      r.on('data', (c) => chunks.push(c));
      r.on('end', () => {
        const nonce = (/'nonce-([^']+)'/.exec(headers['content-security-policy'] || '') || [])[1] || '';
        const body = Buffer.from(Buffer.concat(chunks).toString('utf8').replace('</body>', cfScript(nonce) + '</body>'));
        headers['content-length'] = body.length;
        res.writeHead(r.statusCode, headers); res.end(body);
      });
    });
    req.pipe(up);
    up.on('error', () => { res.writeHead(502); res.end(); });
  }).listen(port, '127.0.0.1');
}

(async () => {
  const box = sandbox('pf-softnav-');
  process.on('exit', box.cleanup);
  const { db, sessions, ids } = require(path.join(__dirname, '..', '..', 'preview', 'seed.js'))(box.dir);
  fs.writeFileSync(box.dbFile, JSON.stringify(db));
  const port = randomPort(), cfPort = port + 1, plainPort = port + 2;
  const server = await startServer(box.dir, port, { TOKENBLOX_SANDBOX: '1', TESTPAY_WEBHOOK_SECRET: 'softnav-check-secret-0123456789' });
  const proxies = [edge(cfPort, port, true), edge(plainPort, port, false)];
  const browser = await chromium.launch({ executablePath: exe });
  const problems = [];
  const live = db.matches.find((m) => ['active', 'ready', 'waiting'].includes(m.status) && m.spectatorVisible !== false);
  try {
    for (const [label, base] of [['behind the Cloudflare stand-in', 'http://127.0.0.1:' + cfPort], ['without Cloudflare', 'http://127.0.0.1:' + plainPort]]) {
      for (const [who, route] of [['admin', ['/matches', '/history', '/tournaments', '/shop', '/wallet', '/profile', '/admin', '/admin/players', '/leaderboard', '/matches']], ['player', ['/matches', '/history', '/tournaments', '/shop', '/wallet', '/profile', '/support', '/settings', '/matches']]]) {
        const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        await ctx.addCookies([{ name: 'pf_session', value: sessions[who], url: base }]);
        const page = await ctx.newPage();
        const errors = [];
        page.on('pageerror', (e) => errors.push(e.message));
        let docs = [];
        page.on('request', (r) => { if (r.resourceType() === 'document') docs.push(new URL(r.url()).pathname); });
        await page.goto(base + route[0], { waitUntil: 'load' });
        if (label.startsWith('behind')) {
          const injected = await page.evaluate(() => [...document.querySelectorAll('script')].some((s) => /__CF\$cv\$params/.test(s.textContent)) && Boolean(document.querySelector('script[src*="/cdn-cgi/challenge-platform/"]')));
          if (!injected) problems.push(label + ': the Cloudflare script was not on the page, so this run proves nothing');
        }
        // The sidebar and top bar must be the same elements after every move (not rebuilt by a reload).
        await page.evaluate(() => { window.__pfStay = 'still-here'; });
        // How visible the loading bar ever got (sampled every frame): a normal switch never shows it.
        await page.evaluate(() => { window.__pfBarMax = 0; const tick = () => { const b = document.querySelector('.pf-progress'); if (b) window.__pfBarMax = Math.max(window.__pfBarMax, +getComputedStyle(b).opacity); requestAnimationFrame(tick); }; requestAnimationFrame(tick); });
        const moves = [];
        for (let i = 1; i < route.length; i++) {
          const to = route[i];
          docs = [];
          const clicked = await page.evaluate((to) => {
            const a = [...document.querySelectorAll('a[href="' + to + '"]')].find((x) => x.offsetParent);
            if (a) a.click();
            return Boolean(a);
          }, to);
          if (!clicked) { problems.push(`${label} (${who}): no visible link to ${to} on ${new URL(page.url()).pathname}`); break; }
          await page.waitForFunction((to) => location.pathname === to && !document.querySelector('.pf-progress.on'), to, { timeout: 15000 }).catch(() => {});
          await page.waitForTimeout(200);
          const state = await page.evaluate(() => ({ path: location.pathname, stayed: window.__pfStay === 'still-here', title: document.title }));
          moves.push(`${route[i - 1]} → ${to}: ${docs.length ? 'FULL LOAD' : 'in place'}`);
          const barMax = await page.evaluate(() => { const m = window.__pfBarMax; window.__pfBarMax = 0; return m; });
          if (barMax > 0) problems.push(`${label} (${who}): the loading bar flashed on ${route[i - 1]} → ${to} (opacity ${barMax.toFixed(2)})`);
          if (state.path !== to) problems.push(`${label} (${who}): ${to} did not open (at ${state.path})`);
          // The sidebar's logo row and the top bar end on the same line (desktop).
          const edges = await page.evaluate(() => { const b = document.querySelector('.sidebar-brand'), t = document.querySelector('.topbar'); return b && t && getComputedStyle(b).display !== 'none' ? [Math.round(b.getBoundingClientRect().bottom), Math.round(t.getBoundingClientRect().bottom)] : null; });
          if (edges && edges[0] !== edges[1]) problems.push(`${label} (${who}): on ${to} the sidebar logo row ends at ${edges[0]}px but the top bar at ${edges[1]}px`);
          if (docs.length || !state.stayed) problems.push(`${label} (${who}): ${route[i - 1]} → ${to} reloaded the whole page`);
          // Exactly the right sidebar entry is current, and no link still looks pressed.
          const frame = await page.evaluate((to) => {
            const current = [...document.querySelectorAll('aside.sidebar a.nav-item.active')].map((a) => a.getAttribute('href'));
            const aria = [...document.querySelectorAll('aside.sidebar a.nav-item[aria-current="page"]')].map((a) => a.getAttribute('href'));
            const section = '/' + to.split('/')[1];
            return { current, aria, section, opening: document.querySelectorAll('a.is-opening').length };
          }, to);
          const wantCurrent = ['/matches', '/history', '/tournaments', '/shop', '/wallet', '/profile', '/support', '/admin', '/leaderboard'].includes(frame.section) && !(frame.section === '/settings');
          if (wantCurrent && (frame.current.length !== 1 || frame.current[0] !== frame.section || frame.aria.length !== 1 || frame.aria[0] !== frame.section)) problems.push(`${label} (${who}): on ${to} the current sidebar entry is ${JSON.stringify(frame.current)} (aria ${JSON.stringify(frame.aria)}), not ${frame.section}`);
          if (frame.opening) problems.push(`${label} (${who}): a link still looks pressed after ${to} opened`);
        }
        if (errors.length) problems.push(`${label} (${who}): page errors: ${errors.join('; ')}`);
        console.log(`${label}, ${who}:\n  ` + moves.join('\n  '));

        if (who === 'player') {
          // The loading bar: a typical live-site delay (250 ms) and quick consecutive clicks never
          // show it; a really slow page (1.5 s) does, and it is gone once the page is in.
          let delay = 250;
          await page.route('**/*', async (r) => { if (r.request().resourceType() === 'fetch') await new Promise((ok) => setTimeout(ok, delay)); r.continue(); });
          await page.evaluate(() => { window.__pfBarMax = 0; });
          for (const to of ['/history', '/tournaments', '/shop', '/wallet']) { await page.evaluate((to) => window.pfGo(to), to); await page.waitForFunction((to) => location.pathname === to, to, { timeout: 15000 }).catch(() => {}); await page.waitForTimeout(150); }
          await page.evaluate(() => ['/profile', '/support', '/settings', '/matches'].forEach((to, i) => setTimeout(() => window.pfGo(to), i * 80)));
          await page.waitForTimeout(1500);
          const quick = await page.evaluate(() => ({ max: window.__pfBarMax, at: location.pathname }));
          if (quick.max > 0) problems.push(`${label}: the loading bar flashed on 250 ms page switches (opacity ${quick.max.toFixed(2)})`);
          if (quick.at !== '/matches') problems.push(`${label}: quick consecutive clicks ended on ${quick.at}, not the last one clicked`);
          delay = 1500;
          // A page not opened in the last 30 seconds: one just left is kept like a hover prefetch
          // and opens at once (app.js keepLeft, performance October 2026), so it would never be slow.
          await page.evaluate(() => { window.__pfBarMax = 0; window.pfGo('/leaderboard'); });
          await page.waitForTimeout(1200);
          const during = await page.evaluate(() => window.__pfBarMax);
          await page.waitForFunction(() => location.pathname === '/leaderboard', null, { timeout: 15000 }).catch(() => {});
          await page.waitForTimeout(800);
          const after = await page.evaluate(() => +getComputedStyle(document.querySelector('.pf-progress')).opacity);
          console.log(`  loading bar: 250 ms switches and quick clicks → never shown; 1.5 s page → shown (${during.toFixed(2)}), then ${after === 0 ? 'hidden' : 'STILL SHOWN'}`);
          if (!(during > 0.5)) problems.push(label + ': a really slow page must still show the loading bar');
          if (after !== 0) problems.push(label + ': the loading bar must be gone once the page is in');
          await page.unroute('**/*');
          // A Cloudflare challenge answer must still be a normal load.
          docs = [];
          await page.evaluate(() => window.pfGo('/leaderboard?cf-challenge=1'));
          await page.waitForTimeout(1500);
          const challenged = docs.includes('/leaderboard');
          console.log('  Cloudflare challenge answer → ' + (challenged ? 'full load (correct)' : 'NOT a full load'));
          if (!challenged) problems.push(label + ': a Cloudflare challenge answer did not fall back to a full page load');
          // The match room and a support ticket open in place, and their live polling (match
          // events every 2.5 s, ticket messages every 3 s) stops once they are left.
          const polls = [];
          page.on('request', (r) => { if (/\/(live|messages)$/.test(new URL(r.url()).pathname)) polls.push(Date.now()); });
          for (const [what, href, poll] of [['match room', live && '/matches/' + live.id, 2500], ['support ticket', ids.supportOpen && '/support/' + ids.supportOpen, 3000]]) {
            if (!href) continue;
            await page.goto(base + (what === 'match room' ? '/matches' : '/support'), { waitUntil: 'load' });
            docs = [];
            await page.evaluate((href) => window.pfGo(href), href);
            await page.waitForFunction((href) => location.pathname === href, href, { timeout: 15000 }).catch(() => {});
            await page.waitForTimeout(poll + 700);
            const opened = docs.length === 0 && new URL(page.url()).pathname === href;
            const polling = polls.length > 0;
            docs = [];
            await page.evaluate(() => { const a = [...document.querySelectorAll('a[href="/history"]')].find((x) => x.offsetParent); if (a) a.click(); });
            await page.waitForFunction(() => location.pathname === '/history', null, { timeout: 15000 }).catch(() => {});
            const leftAt = Date.now();
            await page.waitForTimeout(poll * 2 + 500);
            const left = docs.length === 0;
            const after = polls.filter((t) => t > leftAt + 100).length;
            polls.length = 0;
            console.log(`  ${what} → ${opened ? 'in place' : 'FULL LOAD'} (polling ${polling ? 'on' : 'OFF'}); leaving it → ${left ? 'in place' : 'FULL LOAD'}, ${after} poll(s) after leaving`);
            if (!opened) problems.push(`${label}: the ${what} did not open in place`);
            if (!polling) problems.push(`${label}: the ${what} did not start its live polling when opened in place`);
            if (!left) problems.push(`${label}: leaving the ${what} reloaded the whole page`);
            if (after) problems.push(`${label}: the ${what} kept polling ${after} time(s) after it was left`);
          }
        }
        await ctx.close();
      }
    }
  } finally {
    await browser.close();
    proxies.forEach((p) => p.close());
    await stopServer(server);
  }
  if (problems.length) { console.error('\nIn-place navigation check found ' + problems.length + ' problem(s):\n- ' + problems.join('\n- ')); process.exit(1); }
  console.log('\nTokenBlox in-place navigation check passed (with and without Cloudflare\'s injected script)');
})().catch((err) => { console.error(err); process.exit(1); });
