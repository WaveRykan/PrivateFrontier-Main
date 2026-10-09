'use strict';
// Release B mobile and browser check. Runs the preview harness's dummy data on the real server
// (throwaway copy) and opens the main pages in Chromium at phone, tablet and desktop sizes:
//   - nothing may scroll sideways or stick out of the screen,
//   - buttons and links in the page must be at least 32 px tall (finger-sized),
//   - text must be at least 11 px,
// and on a slow mobile connection (throttled) it measures the page weight and how long the first
// view takes. Needs playwright-core and a Chromium (PW_CHROMIUM or /opt/pw-browsers).
//
//   node scripts/perf/mobile.js [--json out.json] [--shots DIR]
const fs = require('fs');
const path = require('path');
const { sandbox, startServer, stopServer, randomPort } = require('./harness');

const args = require('./harness').parseArgs();
let chromium;
try { ({ chromium } = require('playwright-core')); } catch { try { ({ chromium } = require(path.join(process.env.PLAYWRIGHT_CORE_DIR || '', 'playwright-core'))); } catch { console.log('playwright-core is not installed; skipping the mobile check'); process.exit(0); } }
const exe = process.env.PW_CHROMIUM || ['/opt/pw-browsers/chromium-1194/chrome-linux/chrome', '/opt/pw-browsers/chromium/chrome-linux/chrome'].find((p) => fs.existsSync(p));

const DEVICES = [
  { name: 'iPhone 13', width: 390, height: 844, mobile: true, scale: 3 },
  { name: 'small Android', width: 360, height: 740, mobile: true, scale: 2 },
  { name: 'iPad', width: 820, height: 1180, mobile: true, scale: 2 },
  { name: 'laptop', width: 1280, height: 800, mobile: false, scale: 1 }
];
const PLAYER_PAGES = ['/dashboard', '/matches', '/matches/create', '/history', '/tournaments', '/leaderboard', '/shop', '/wallet', '/profile', '/settings', '/support', '/giveaways', '/teams', '/notifications', '/vip', '/rules'];
const STAFF_PAGES = ['/admin', '/admin/players', '/admin/matches', '/admin/support', '/admin/platform', '/admin/shop', '/admin/security'];

(async () => {
  const box = sandbox('pf-mobile-');
  process.on('exit', box.cleanup);
  const { db, sessions, ids } = require(path.join(__dirname, '..', '..', 'preview', 'seed.js'))(box.dir);
  fs.writeFileSync(box.dbFile, JSON.stringify(db));
  const port = randomPort();
  const server = await startServer(box.dir, port, { TOKENBLOX_SANDBOX: '1', TESTPAY_WEBHOOK_SECRET: 'mobile-check-secret-0123456789' });
  const base = 'http://127.0.0.1:' + port;
  // A live match room and a tournament page are checked too.
  const live = db.matches.find((m) => ['active', 'ready'].includes(m.status) && [m.creatorId, m.joinerId].includes(ids.vortex?.id));
  const trn = db.tournaments[0];
  const pages = [...PLAYER_PAGES, ...(live ? ['/matches/' + live.id] : []), ...(trn ? ['/tournaments/' + trn.id] : [])];
  const browser = await chromium.launch({ executablePath: exe });
  const problems = [], report = [];
  for (const d of DEVICES) {
    const ctx = await browser.newContext({ viewport: { width: d.width, height: d.height }, deviceScaleFactor: d.scale, isMobile: d.mobile, hasTouch: d.mobile, reducedMotion: 'reduce' });
    await ctx.addCookies([{ name: 'pf_session', value: sessions.player, url: base }]);
    const page = await ctx.newPage();
    for (const [who, list] of [['player', pages], ['admin', STAFF_PAGES]]) {
      await ctx.addCookies([{ name: 'pf_session', value: sessions[who], url: base }]);
      for (const p of list) {
        const res = await page.goto(base + p, { waitUntil: 'load' }).catch(() => null);
        if (!res || res.status() >= 400) { problems.push({ device: d.name, page: p, issue: 'status ' + (res && res.status()) }); continue; }
        const r = await page.evaluate(() => {
          const vw = document.documentElement.clientWidth;
          const out = { sideways: document.documentElement.scrollWidth > vw + 1, offscreen: [], smallTargets: [], tinyText: [] };
          const visible = (el) => { const s = getComputedStyle(el); const b = el.getBoundingClientRect(); return s.visibility !== 'hidden' && s.display !== 'none' && b.width > 0 && b.height > 0; };
          const label = (el) => (el.tagName.toLowerCase() + (el.className && typeof el.className === 'string' ? '.' + el.className.trim().split(/\s+/).slice(0, 2).join('.') : '') + ' "' + (el.textContent || el.value || '').trim().slice(0, 24) + '"');
          for (const el of document.querySelectorAll('main *, .topbar *, .sidebar *')) {
            if (!visible(el)) continue;
            const b = el.getBoundingClientRect();
            // Inside a sideways scroller (tables, tab bars) sticking out is intended.
            let scroller = false;
            for (let a = el.parentElement; a && a !== document.body; a = a.parentElement) { const ox = getComputedStyle(a).overflowX; if (ox === 'auto' || ox === 'scroll' || ox === 'hidden' || ox === 'clip') { scroller = true; break; } }
            if (!scroller && (b.right > vw + 2 || b.left < -2) && out.offscreen.length < 5) out.offscreen.push(label(el));
          }
          for (const el of document.querySelectorAll('main a.button, main button, main .button, main input[type=submit], .topbar button, .topbar .icon-btn')) {
            if (!visible(el) || el.closest('[hidden]')) continue;
            const b = el.getBoundingClientRect();
            // An invisible touch area (::after reaching past the button) counts on touch screens.
            const after = getComputedStyle(el, '::after');
            const extra = after.content !== 'none' && after.position === 'absolute' ? Math.max(0, -parseFloat(after.top) || 0) + Math.max(0, -parseFloat(after.bottom) || 0) : 0;
            if (b.height + extra < 32 && out.smallTargets.length < 5) out.smallTargets.push(label(el) + ' ' + Math.round(b.height) + 'px');
          }
          for (const el of document.querySelectorAll('main p, main small, main span, main b, main a, main td, main label')) {
            if (!visible(el) || !el.childNodes.length || ![...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim())) continue;
            // Letters drawn inside an icon (the Token coin) and decorations hidden from screen readers are not text.
            if (el.closest('.pf-token-icon,[aria-hidden="true"]')) continue;
            const fs = parseFloat(getComputedStyle(el).fontSize);
            if (fs < 11 && out.tinyText.length < 5) out.tinyText.push(label(el) + ' ' + fs + 'px');
          }
          return out;
        });
        const entry = { device: d.name, who, page: p, ...r };
        report.push(entry);
        if (r.sideways || r.offscreen.length || (d.mobile && r.smallTargets.length) || r.tinyText.length) problems.push(entry);
        if (args.shots && d.mobile) { fs.mkdirSync(args.shots, { recursive: true }); await page.screenshot({ path: path.join(args.shots, d.name.replace(/\W+/g, '_') + (who + p).replace(/\W+/g, '_') + '.png') }); }
      }
    }
    await ctx.close();
  }
  // Slow mobile connection: page weight and first view, cold cache then warm cache.
  const weights = [];
  {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true });
    await ctx.addCookies([{ name: 'pf_session', value: sessions.player, url: base }]);
    const page = await ctx.newPage();
    const cdp = await ctx.newCDPSession(page);
    await cdp.send('Network.enable');
    await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 150, downloadThroughput: 1.6 * 1024 * 1024 / 8, uploadThroughput: 750 * 1024 / 8 });
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
    let bytes = 0;
    cdp.on('Network.loadingFinished', (e) => { bytes += e.encodedDataLength || 0; });
    for (const [label, p] of [['first visit', '/dashboard'], ['next page', '/matches'], ['repeat visit', '/dashboard']]) {
      bytes = 0;
      const t = Date.now();
      await page.goto(base + p, { waitUntil: 'load' });
      const m = await page.evaluate(() => { const n = performance.getEntriesByType('navigation')[0]; const fcp = performance.getEntriesByName('first-contentful-paint')[0]; return { domContentLoadedMs: Math.round(n.domContentLoadedEventEnd), loadMs: Math.round(n.loadEventEnd), fcpMs: fcp ? Math.round(fcp.startTime) : null, htmlKb: Math.round(n.encodedBodySize / 1024) }; });
      weights.push({ label, page: p, transferredKb: Math.round(bytes / 1024), wallMs: Date.now() - t, ...m });
    }
    await ctx.close();
  }
  await browser.close();
  await stopServer(server);
  const summary = { devices: DEVICES.map((d) => d.name), pagesChecked: report.length, problems: problems.length, slow4g: weights };
  console.log(JSON.stringify(summary, null, 2));
  for (const p of problems.slice(0, 40)) console.log('  ✗', p.device, p.who || '', p.page, JSON.stringify({ sideways: p.sideways, offscreen: p.offscreen, smallTargets: p.smallTargets, tinyText: p.tinyText, issue: p.issue }));
  if (args.json) fs.writeFileSync(args.json, JSON.stringify({ summary, problems, report }, null, 2));
  process.exit(args.strict && problems.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
