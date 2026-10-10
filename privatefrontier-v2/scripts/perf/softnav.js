'use strict';
// In-place navigation behind Cloudflare. tokenblox.site goes through Cloudflare, whose
// JavaScript Detections add an inline script to every page: it carries the page's CSP nonce and
// loads /cdn-cgi/challenge-platform/... . This check runs the real server on the preview dummy
// data (throwaway copy) behind a small local stand-in for Cloudflare that adds exactly that
// script to every HTML response, then clicks through the main sections in Chromium and counts
// document requests (a full browser load). It also checks the exceptions that must stay full
// loads: a Cloudflare challenge answer, the match room (its scripts need a normal load), and
// leaving it again. Needs playwright-core and a Chromium (PW_CHROMIUM or /opt/pw-browsers).
//
//   node scripts/perf/softnav.js
const fs = require('fs');
const path = require('path');
const http = require('http');
const { sandbox, startServer, stopServer, randomPort } = require('./harness');

let chromium;
try { ({ chromium } = require('playwright-core')); } catch { try { ({ chromium } = require(path.join(process.env.PLAYWRIGHT_CORE_DIR || '', 'playwright-core'))); } catch { console.log('playwright-core is not installed: in-place navigation check skipped'); process.exit(0); } }
const exe = process.env.PW_CHROMIUM || ['/opt/pw-browsers/chromium-1194/chrome-linux/chrome', '/opt/pw-browsers/chromium/chrome-linux/chrome'].find((p) => fs.existsSync(p));
if (!exe) { console.log('No Chromium found: in-place navigation check skipped'); process.exit(0); }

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
  const { db, sessions } = require(path.join(__dirname, '..', '..', 'preview', 'seed.js'))(box.dir);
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
          if (state.path !== to) problems.push(`${label} (${who}): ${to} did not open (at ${state.path})`);
          if (docs.length || !state.stayed) problems.push(`${label} (${who}): ${route[i - 1]} → ${to} reloaded the whole page`);
        }
        if (errors.length) problems.push(`${label} (${who}): page errors: ${errors.join('; ')}`);
        console.log(`${label}, ${who}:\n  ` + moves.join('\n  '));

        if (who === 'player') {
          // Exceptions that must stay normal loads.
          docs = [];
          await page.evaluate(() => window.pfGo('/leaderboard?cf-challenge=1'));
          await page.waitForTimeout(1500);
          const challenged = docs.includes('/leaderboard');
          console.log('  Cloudflare challenge answer → ' + (challenged ? 'full load (correct)' : 'NOT a full load'));
          if (!challenged) problems.push(label + ': a Cloudflare challenge answer did not fall back to a full page load');
          if (live) {
            await page.goto(base + '/matches', { waitUntil: 'load' });
            docs = [];
            await page.evaluate((href) => window.pfGo(href), '/matches/' + live.id);
            await page.waitForTimeout(1500);
            const room = docs.length > 0;
            docs = [];
            await page.evaluate(() => { const a = [...document.querySelectorAll('a[href="/history"]')].find((x) => x.offsetParent); if (a) a.click(); });
            await page.waitForTimeout(1500);
            const leave = docs.length > 0;
            console.log('  match room → ' + (room ? 'full load (correct)' : 'NOT a full load') + '; leaving it → ' + (leave ? 'full load (correct)' : 'NOT a full load'));
            if (!room || !leave) problems.push(label + ': the match room must open and be left with a normal load (its scripts need it)');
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
