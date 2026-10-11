'use strict';
// Browser responsiveness benchmark (performance audit, October 2026). Runs the real server on
// the preview dummy data (throwaway copy, sandbox money mode, nothing external) and measures in
// Chromium, once as a desktop (1440 × 900) and once as a phone (390 × 844, touch, 4× slower CPU):
//
//   load     first visit: server response, DOMContentLoaded, load, first contentful paint,
//            largest contentful paint, long tasks
//   nav      in-place page switches: click → new page painted (cold, and after hovering the
//            link like a mouse user does), full reloads, layout shift
//   panels   click (or tap / key) → panel open and painted: Wallet pop-up and its tabs,
//            notifications, player card, drop-downs, tournament tabs, shop preview, phone menu,
//            settings search; also the Event Timing duration of the same input (what the browser
//            reports as the interaction's delay, INP) and style/layout time spent
//   scroll   frames during a 2000 px scroll gesture: dropped frames (> 25 ms) and the longest
//   idle     10 s doing nothing: main-thread busy ms per second, running animations, requests
//   memory   30 in-place switches: JS heap, DOM nodes and event listeners before/after (forced GC)
//   server   each page fetched 15 times in a row: p50 / p95 / max
//
//   node scripts/perf/ux.js [--app DIR] [--json FILE] [--runs 5] [--profile desktop|mobile]
//
// --app measures another checkout of privatefrontier-v2 (for before/after comparisons); its own
// preview seed is used. Needs playwright-core and a Chromium (PW_CHROMIUM or /opt/pw-browsers).
const fs = require('fs');
const path = require('path');
const { APP, sandbox, client, startServer, stopServer, randomPort, parseArgs, wait, pct } = require('./harness');

let chromium;
try { ({ chromium } = require('playwright-core')); } catch { try { ({ chromium } = require(path.join(process.env.PLAYWRIGHT_CORE_DIR || '/opt/node-tools/node_modules', 'playwright-core'))); } catch { console.log('playwright-core is not installed: browser benchmark skipped'); process.exit(0); } }
const exe = process.env.PW_CHROMIUM || ['/opt/pw-browsers/chromium-1194/chrome-linux/chrome', '/opt/pw-browsers/chromium/chrome-linux/chrome', '/opt/pw-browsers/chromium'].find((p) => fs.existsSync(p) && fs.statSync(p).isFile());
if (!exe) { console.log('No Chromium found: browser benchmark skipped'); process.exit(0); }

const args = parseArgs();
const APPDIR = args.app ? path.resolve(args.app) : APP;
const RUNS = Number(args.runs || 5);
const PROFILES = {
  desktop: { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, cpu: 1 },
  mobile: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true, cpu: 4, userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36' }
};
const profiles = args.profile ? [args.profile] : Object.keys(PROFILES);
const median = (list) => { const s = list.filter((x) => x >= 0).sort((a, b) => a - b); return s.length ? s[Math.floor((s.length - 1) / 2)] : -1; };
const max = (list) => (list.length ? Math.max(...list) : -1);
const r1 = (n) => Math.round(n * 10) / 10;

// Recorded in every document: long tasks, layout shifts and slow inputs (Event Timing).
const INIT = () => {
  window.__ux = { long: [], shifts: [], events: [] };
  const watch = (type, fn, extra = {}) => { try { new PerformanceObserver((l) => l.getEntries().forEach(fn)).observe({ type, buffered: true, ...extra }); } catch {} };
  watch('longtask', (e) => window.__ux.long.push({ start: e.startTime, dur: e.duration }));
  watch('layout-shift', (e) => { if (!e.hadRecentInput) window.__ux.shifts.push({ start: e.startTime, value: e.value }); });
  watch('event', (e) => window.__ux.events.push({ name: e.name, start: e.startTime, dur: e.duration }), { durationThreshold: 16 });
  watch('largest-contentful-paint', (e) => { window.__ux.lcp = e.startTime; });
};

// Arms a watcher in the page: starts at the next input of `startOn` (or now), ends when `done`
// is true, then waits for the frame after that to be painted. Resolves with the elapsed ms.
async function arm(page, done, startOn = 'pointerdown') {
  await page.evaluate(({ done, startOn }) => {
    const test = () => {
      const [kind, value] = [done.slice(0, done.indexOf(':')), done.slice(done.indexOf(':') + 1)];
      if (kind === 'open') { const el = document.querySelector(value); return Boolean(el && el.open); }
      if (kind === 'closed') { const el = document.querySelector(value); return !el || !el.open; }
      if (kind === 'shown') { const el = document.querySelector(value); return Boolean(el && !el.hidden && el.getClientRects().length); }
      if (kind === 'page') return window.__uxPage === true;
      return false;
    };
    window.__uxPage = false;
    document.addEventListener('pf:page', () => { window.__uxPage = true; }, { once: true });
    window.__uxResult = new Promise((resolve) => {
      let t0 = startOn === 'now' ? performance.now() : null;
      if (t0 === null) addEventListener(startOn, (e) => { t0 = e.timeStamp; }, { capture: true, once: true });
      const give = () => { const ch = new MessageChannel(); ch.port1.onmessage = () => resolve({ ms: performance.now() - t0, t0 }); ch.port2.postMessage(0); };
      const check = () => { if (t0 !== null && test()) requestAnimationFrame(give); else requestAnimationFrame(check); };
      requestAnimationFrame(check);
      setTimeout(() => resolve({ ms: -1, t0 }), 15000);
    });
  }, { done, startOn });
}
const result = (page) => page.evaluate(() => window.__uxResult);
const metrics = async (cdp) => Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map((m) => [m.name, m.value]));

async function pressOn(page, profile, selector) {
  const el = await page.$(selector + ':visible').catch(() => null) || (await page.$$(selector).then(async (all) => { for (const h of all) if (await h.isVisible()) return h; return null; }));
  if (!el) return false;
  await el.scrollIntoViewIfNeeded().catch(() => {});
  const b = await el.boundingBox();
  if (!b) return false;
  if (profile.hasTouch) await page.touchscreen.tap(b.x + b.width / 2, b.y + b.height / 2);
  else await page.mouse.click(b.x + b.width / 2, b.y + b.height / 2);
  return true;
}

// One measured interaction: arm, act, wait, collect Event Timing and rendering work.
async function measure(page, cdp, profile, { act, done, startOn = 'pointerdown' }) {
  const before = await metrics(cdp);
  await arm(page, done, startOn);
  const acted = await act();
  if (acted === false) return null;
  const r = await result(page);
  const after = await metrics(cdp);
  const slow = await page.evaluate((t0) => window.__ux.events.filter((e) => e.start >= t0 - 2).reduce((m, e) => Math.max(m, e.dur), 0), r.t0);
  return { ms: r.ms, inp: slow, style: (after.RecalcStyleDuration - before.RecalcStyleDuration) * 1000, layout: (after.LayoutDuration - before.LayoutDuration) * 1000, script: (after.ScriptDuration - before.ScriptDuration) * 1000 };
}
const summary = (list) => {
  const ok = list.filter(Boolean);
  if (!ok.length) return null;
  return { median: r1(median(ok.map((x) => x.ms))), max: r1(max(ok.map((x) => x.ms))), inpMax: r1(max(ok.map((x) => x.inp))), styleMed: r1(median(ok.map((x) => x.style))), layoutMed: r1(median(ok.map((x) => x.layout))), scriptMed: r1(median(ok.map((x) => x.script))), runs: ok.length, failed: ok.filter((x) => x.ms < 0).length };
};

(async () => {
  const box = sandbox('pf-ux-', APPDIR);
  process.on('exit', box.cleanup);
  const { db, sessions, ids } = require(path.join(APPDIR, 'preview', 'seed.js'))(box.dir);
  fs.writeFileSync(box.dbFile, JSON.stringify(db));
  const port = randomPort();
  const server = await startServer(box.dir, port, { TOKENBLOX_SANDBOX: '1', TESTPAY_WEBHOOK_SECRET: 'ux-check-secret-0123456789abcdef', PF_TEST_NO_COOLDOWNS: '1' });
  const base = 'http://127.0.0.1:' + port;
  const browser = await chromium.launch({ executablePath: exe });
  const out = { app: APPDIR, runs: RUNS, at: new Date().toISOString(), profiles: {}, server: {} };
  const errors = [];
  const PLAYER_ROUTE = ['/matches', '/history', '/tournaments', '/shop', '/wallet', '/profile', '/support', '/settings', '/leaderboard', '/matches'];
  const ADMIN_ROUTE = ['/admin', '/admin/players', '/admin/matches', '/admin/support', '/admin/finance', '/admin/analytics', '/admin/audit', '/admin'];

  try {
    // ---------- Server: each page 15 times in a row ----------
    const request = client(port);
    for (const [who, list] of [['player', [...new Set(PLAYER_ROUTE), '/matches/' + ids.live1v1, '/support/' + ids.supportOpen]], ['admin', ADMIN_ROUTE.slice(0, -1)]]) {
      for (const p of list) {
        const times = [];
        for (let i = 0; i < 15; i++) { const r = await request('GET', p, sessions[who]); if (r.status === 200) times.push(r.ms); else { errors.push(`server ${p} as ${who}: ${r.status}`); break; } }
        const s = times.sort((a, b) => a - b);
        out.server[who + ' ' + p] = { p50: r1(pct(s, 0.5)), p95: r1(pct(s, 0.95)), max: r1(s[s.length - 1] || -1) };
      }
    }

    for (const name of profiles) {
      const profile = PROFILES[name];
      const res = out.profiles[name] = { load: {}, nav: {}, panels: {}, scroll: {}, idle: {}, memory: {} };
      const newPage = async (who) => {
        const ctx = await browser.newContext({ viewport: profile.viewport, deviceScaleFactor: profile.deviceScaleFactor, isMobile: Boolean(profile.isMobile), hasTouch: Boolean(profile.hasTouch), ...(profile.userAgent ? { userAgent: profile.userAgent } : {}) });
        await ctx.addCookies([{ name: 'pf_session', value: sessions[who], url: base }]);
        await ctx.addInitScript(INIT);
        const page = await ctx.newPage();
        page.on('pageerror', (e) => errors.push(`${name} ${who} ${page.url()}: ${e.message}`));
        const cdp = await ctx.newCDPSession(page);
        await cdp.send('Performance.enable');
        if (profile.cpu > 1) await cdp.send('Emulation.setCPUThrottlingRate', { rate: profile.cpu });
        let docs = 0, requests = 0;
        page.on('request', (r) => { if (r.resourceType() === 'document') docs++; else requests++; });
        return { ctx, page, cdp, docs: () => docs, requests: () => requests };
      };

      // ---------- First load (cold cache) and a second load (warm) ----------
      {
        const { ctx, page } = await newPage('player');
        for (const kind of ['cold', 'warm']) {
          await page.goto(base + '/matches', { waitUntil: 'load' });
          await wait(800);
          res.load[kind] = await page.evaluate(() => {
            const n = performance.getEntriesByType('navigation')[0];
            const fcp = performance.getEntriesByName('first-contentful-paint')[0];
            const long = window.__ux.long;
            return { response: Math.round(n.responseEnd), dcl: Math.round(n.domContentLoadedEventEnd), load: Math.round(n.loadEventEnd), fcp: Math.round(fcp ? fcp.startTime : -1), lcp: Math.round(window.__ux.lcp || -1), longTasks: long.length, longMs: Math.round(long.reduce((s, x) => s + x.dur, 0)), transferKB: Math.round(performance.getEntriesByType('resource').reduce((s, r) => s + (r.transferSize || 0), n.transferSize || 0) / 1024) };
          });
        }
        await ctx.close();
      }

      // ---------- In-place page switches ----------
      for (const [who, route] of [['player', PLAYER_ROUTE], ['admin', ADMIN_ROUTE]]) {
        for (const mode of profile.hasTouch ? ['cold'] : ['cold', 'hover']) {
          const { ctx, page, cdp, docs } = await newPage(who);
          await page.goto(base + route[0], { waitUntil: 'load' });
          await wait(500);
          const list = [];
          const docsBefore = docs();
          const shiftsBefore = await page.evaluate(() => window.__ux.shifts.length);
          for (let lap = 0; lap < Math.max(1, Math.ceil(RUNS / 3)); lap++) {
            for (let i = 1; i < route.length; i++) {
              const to = route[i];
              if (mode === 'hover') {
                await page.evaluate((to) => { const a = [...document.querySelectorAll('a[href="' + to + '"]')].find((x) => x.offsetParent) || document.querySelector('a[href="' + to + '"]'); if (a) a.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })); }, to);
                await wait(250);
              }
              const m = await measure(page, cdp, profile, {
                startOn: 'now', done: 'page:',
                act: () => page.evaluate((to) => { const a = [...document.querySelectorAll('a[href="' + to + '"]')].find((x) => x.offsetParent) || document.querySelector('a[href="' + to + '"]'); if (!a) { window.pfGo(to); return true; } a.click(); return true; }, to)
              });
              list.push(m);
              await wait(150);
            }
          }
          const shifts = await page.evaluate((from) => window.__ux.shifts.slice(from).reduce((s, x) => s + x.value, 0), shiftsBefore);
          res.nav[who + ' ' + mode] = { ...summary(list), fullReloads: docs() - docsBefore, layoutShift: Math.round(shifts * 1000) / 1000 };
          await ctx.close();
        }
      }

      // ---------- Panels ----------
      {
        const { ctx, page, cdp } = await newPage('player');
        const go = async (p) => { if (new URL(page.url() || base).pathname !== p) { await page.goto(base + p, { waitUntil: 'load' }); await wait(400); } };
        const esc = () => page.keyboard.press('Escape');
        const panels = [
          { key: 'wallet pop-up open', page: '/matches', press: '[data-open-dialog="tokenPop"]', done: 'open:#tokenPop', after: esc },
          { key: 'wallet pop-up tab', page: '/matches', before: async () => { await page.evaluate(() => document.getElementById('tokenPop')?.showModal()); await wait(200); }, press: '#tokenPop [data-tab="tip"]', done: 'shown:#tokenPop [data-tab-panel="tip"]', after: async () => { await page.evaluate(() => { document.querySelector('#tokenPop [data-tab="buy"]')?.click(); document.getElementById('tokenPop')?.close(); }); } },
          { key: 'notifications', page: '/matches', press: 'details.notif-menu > summary', done: 'open:details.notif-menu', after: async () => { await page.evaluate(() => { document.querySelector('details.notif-menu').open = false; }); } },
          { key: 'player card (shell)', page: '/leaderboard', press: 'main a[href^="/players/"]', done: 'open:dialog.tb-modal', after: esc },
          { key: 'player card (loaded)', page: '/leaderboard', press: 'main a[href^="/players/"]', done: 'shown:dialog.tb-modal .tb-card:not(.tb-loading)', after: esc },
          { key: 'drop-down', page: '/matches', press: 'main .pf-select-button', done: 'shown:.pf-select.open .pf-select-list', after: esc },
          { key: 'tournament tab', page: '/tournaments/' + ids.tournament, press: 'main [data-tab="prizes"]', done: 'shown:main [data-tab-panel="prizes"]', after: async () => { await page.evaluate(() => document.querySelector('main [data-tab="overview"]')?.click()); } },
          { key: 'shop preview', page: '/shop', press: 'form[data-buy-preview] button:not([disabled])', done: 'open:#buyPop', after: esc },
          ...(profile.hasTouch ? [{ key: 'phone menu', page: '/matches', press: 'details.mobile-nav > summary', done: 'open:details.mobile-nav', after: async () => { await page.evaluate(() => { document.querySelector('details.mobile-nav').open = false; }); } }] : [])
        ];
        for (const p of panels) {
          const list = [];
          for (let i = 0; i < RUNS; i++) {
            await go(p.page);
            if (p.before) await p.before();
            const m = await measure(page, cdp, profile, { done: p.done, act: () => pressOn(page, profile, p.press) });
            list.push(m);
            if (!m) break;
            await wait(150);
            if (p.after) await p.after();
            await wait(250);
          }
          res.panels[p.key] = summary(list) || { missing: p.press };
        }
        // Settings search: one key press → results shown.
        {
          const list = [];
          for (let i = 0; i < RUNS; i++) {
            await go('/matches');
            await page.evaluate(() => { const s = document.getElementById('settingsSearch'); s.value = ''; s.scrollIntoView(); s.focus(); });
            list.push(await measure(page, cdp, profile, { startOn: 'keydown', done: 'shown:#settingsSearchList', act: () => page.keyboard.press('v') }));
            await page.evaluate(() => { const s = document.getElementById('settingsSearch'); s.value = ''; s.dispatchEvent(new Event('input', { bubbles: true })); s.blur(); });
            await wait(200);
          }
          res.panels['settings search key'] = summary(list);
        }
        await ctx.close();
      }

      // ---------- Scrolling ----------
      for (const [who, p] of [['player', '/leaderboard'], ['player', '/history'], ['player', '/shop'], ['player', '/matches'], ['player', '/tournaments/' + ids.tournament], ['admin', '/admin/players'], ['admin', '/admin/audit']]) {
        const { ctx, page, cdp } = await newPage(who);
        await page.goto(base + p, { waitUntil: 'load' });
        await wait(600);
        await page.evaluate(() => { window.__frames = []; let last = performance.now(); const tick = (t) => { window.__frames.push(t - last); last = t; if (window.__frames.length < 4000) requestAnimationFrame(tick); }; requestAnimationFrame(tick); window.__longFrom = window.__ux.long.length; });
        await wait(100);
        await page.evaluate(() => { window.__frames.length = 0; });
        const vp = profile.viewport;
        await cdp.send('Input.synthesizeScrollGesture', { x: Math.round(vp.width / 2), y: Math.round(vp.height / 2), yDistance: -2000, speed: 1600, gestureSourceType: 'mouse', repeatCount: 1 });
        const f = await page.evaluate(() => ({ frames: window.__frames.slice(1), long: window.__ux.long.slice(window.__longFrom), moved: Math.round(Math.max(scrollY, ...[...document.querySelectorAll('main,.app-main,.page-scroll')].map((e) => e.scrollTop))) }));
        const frames = f.frames;
        res.scroll[who + ' ' + p] = { frames: frames.length, avgFps: frames.length ? Math.round(1000 / (frames.reduce((s, x) => s + x, 0) / frames.length)) : 0, dropped: frames.filter((x) => x > 25).length, worstFrame: r1(max(frames)), longTasks: f.long.length, scrolled: f.moved };
        await ctx.close();
      }

      // ---------- Idle cost ----------
      for (const [who, p] of [['player', '/matches'], ['player', '/matches/' + ids.live1v1], ['admin', '/admin']]) {
        const { ctx, page, cdp, requests } = await newPage(who);
        await page.goto(base + p, { waitUntil: 'load' });
        await wait(1500);
        const r0 = requests(), m0 = await metrics(cdp);
        await wait(10000);
        const m1 = await metrics(cdp);
        const anim = await page.evaluate(() => ({ running: document.getAnimations().filter((a) => a.playState === 'running').length, infinite: document.getAnimations().filter((a) => a.playState === 'running' && a.effect && a.effect.getTiming().iterations === Infinity).length }));
        res.idle[who + ' ' + p] = { busyMsPerSec: r1(((m1.TaskDuration - m0.TaskDuration) * 1000) / 10), styleMsPerSec: r1(((m1.RecalcStyleDuration - m0.RecalcStyleDuration) * 1000) / 10), requestsPer10s: requests() - r0, runningAnimations: anim.running, infiniteAnimations: anim.infinite, nodes: m1.Nodes };
        await ctx.close();
      }

      // ---------- Memory after 30 in-place switches ----------
      {
        const { ctx, page, cdp, docs } = await newPage('player');
        await page.goto(base + '/matches', { waitUntil: 'load' });
        await wait(500);
        const snap = async () => { await cdp.send('HeapProfiler.collectGarbage'); await wait(200); const m = await metrics(cdp); return { heapMB: r1(m.JSHeapUsedSize / 1048576), nodes: m.Nodes, listeners: m.JSEventListeners, documents: m.Documents }; };
        const before = await snap();
        const d0 = docs();
        const loop = ['/history', '/tournaments', '/shop', '/wallet', '/profile', '/support', '/leaderboard', '/settings', '/matches'];
        for (let i = 0; i < 30; i++) {
          const to = loop[i % loop.length];
          await page.evaluate(() => { window.__uxPage = false; document.addEventListener('pf:page', () => { window.__uxPage = true; }, { once: true }); });
          await page.evaluate((to) => window.pfGo(to), to);
          await page.waitForFunction(() => window.__uxPage === true, null, { timeout: 15000 }).catch(() => errors.push('memory loop: ' + to + ' did not open in place'));
          await wait(120);
        }
        await page.evaluate(() => window.pfGo('/matches'));
        await wait(800);
        const after = await snap();
        res.memory = { before, after, fullReloads: docs() - d0 };
        await ctx.close();
      }
    }
  } finally {
    await browser.close().catch(() => {});
    await stopServer(server);
  }

  // ---------- Report ----------
  const line = (k, v) => console.log('  ' + k.padEnd(34) + ' ' + (v && typeof v === 'object' ? Object.entries(v).map(([a, b]) => a + ' ' + (typeof b === 'object' ? JSON.stringify(b) : b)).join(' · ') : v));
  console.log('TokenBlox browser benchmark · ' + path.relative(process.cwd(), APPDIR || '.') + ' · ' + RUNS + ' runs');
  console.log('\nServer (one request at a time, ms)');
  for (const [k, v] of Object.entries(out.server)) line(k, v);
  for (const [name, res] of Object.entries(out.profiles)) {
    console.log(`\n=== ${name} ===`);
    for (const section of ['load', 'nav', 'panels', 'scroll', 'idle', 'memory']) { console.log(section); for (const [k, v] of Object.entries(res[section])) line(k, v); }
  }
  if (errors.length) { console.log('\nPage errors / problems:'); for (const e of [...new Set(errors)].slice(0, 40)) console.log('  ' + e); }
  out.errors = [...new Set(errors)];
  if (args.json) fs.writeFileSync(args.json, JSON.stringify(out, null, 2));
})().catch((e) => { console.error(e); process.exit(1); });
