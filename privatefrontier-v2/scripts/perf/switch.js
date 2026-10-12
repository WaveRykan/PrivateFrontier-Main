'use strict';
// Panel-switching benchmark (October 2026, "panel switching is laggy"). Runs the real server on
// the preview dummy data (throwaway copy, sandbox money mode, nothing external) and switches
// between every main player and staff panel in Chromium with real mouse / touch input, the way a
// person does (pointer moves onto the link, presses, releases), on a desktop (1440 × 900) and a
// phone (390 × 844, touch, 4× slower CPU).
//
// For each switch it records:
//   feedback  press → the first painted frame that shows the click did something (the link marked
//             as the page being opened, the loading bar, or the new page)
//   shown     press → the new page painted (in-place swap, or first paint of a full page load)
//   full      whether the browser loaded a whole new document instead of swapping in place
//   long      main-thread long tasks (> 50 ms) during the switch, and their total time
//   requests  page requests made for the switch (a page fetched twice counts as a duplicate)
// Then it switches 100 times in a row as fast as pages arrive and compares the JS heap, DOM nodes,
// event listeners and documents (after forced garbage collection) at 0, 50 and 100 switches.
//
//   node scripts/perf/switch.js [--app DIR] [--latency MS] [--json FILE] [--profile desktop|mobile]
//                               [--laps 3] [--rapid 100]
//
// --latency adds a round-trip delay to every request (Chromium network emulation); 130 is what
// tokenblox.site measured from a nearby data centre (Cloudflare edge → Railway origin), so
// "--latency 130" shows what players feel on the live site. --app measures another checkout of
// privatefrontier-v2 (before/after comparisons, identical conditions).
const fs = require('fs');
const path = require('path');
const { APP, sandbox, startServer, stopServer, randomPort, parseArgs, wait } = require('./harness');
const { chromium, exe } = require('./browser')('panel switching benchmark');

const args = parseArgs();
const APPDIR = args.app ? path.resolve(args.app) : APP;
const LATENCY = Number(args.latency || 0);
const LAPS = Number(args.laps || 3);
const RAPID = Number(args.rapid || 100);
const PROFILES = {
  desktop: { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, cpu: 1 },
  mobile: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true, cpu: 4, userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36' }
};
const profiles = args.profile ? [args.profile] : Object.keys(PROFILES);
const median = (l) => { const s = l.filter((x) => x >= 0).sort((a, b) => a - b); return s.length ? s[Math.floor((s.length - 1) / 2)] : -1; };
const p90 = (l) => { const s = l.filter((x) => x >= 0).sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.ceil(s.length * 0.9) - 1)] : -1; };
const r0 = (n) => Math.round(n);

// Installed in every document: long tasks, and a frame watcher started at the press.
const INIT = () => {
  window.__sw = { long: [] };
  try { new PerformanceObserver((l) => l.getEntries().forEach((e) => window.__sw.long.push({ start: performance.timeOrigin + e.startTime, dur: e.duration }))).observe({ type: 'longtask', buffered: true }); } catch {}
  // At the press: watch painted frames until the page shows a sign of the click.
  addEventListener('pointerdown', (e) => {
    const a = e.target.closest && e.target.closest('a[href]');
    if (!a) return;
    const want = new URL(a.href, location.href).pathname;
    const from = location.pathname;
    const t0 = performance.timeOrigin + e.timeStamp;
    window.__sw.press = { t0, want, feedback: null };
    // Feedback: the new page, the loading bar, a dimmed pressed link, or the pressed menu entry
    // turned current (it was not current at the press).
    const wasCurrent = a.classList.contains('active');
    const looks = () => location.pathname === want || document.querySelector('.pf-progress.on') || document.querySelector('a.is-opening, a[aria-busy="true"]') || (!wasCurrent && a.isConnected && a.classList.contains('active'));
    const frame = () => {
      if (!window.__sw.press || window.__sw.press.t0 !== t0) return;
      if (looks()) { const ch = new MessageChannel(); ch.port1.onmessage = () => { if (window.__sw.press && window.__sw.press.t0 === t0 && window.__sw.press.feedback === null) window.__sw.press.feedback = performance.timeOrigin + performance.now() - t0; }; ch.port2.postMessage(0); return; }
      if (location.pathname !== from) return;
      requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  }, { capture: true });
  document.addEventListener('pf:page', () => { requestAnimationFrame(() => { const ch = new MessageChannel(); ch.port1.onmessage = () => { window.__sw.shownAt = performance.timeOrigin + performance.now(); }; ch.port2.postMessage(0); }); });
};

(async () => {
  const box = sandbox('pf-switch-', APPDIR);
  process.on('exit', box.cleanup);
  const { db, sessions, ids } = require(path.join(APPDIR, 'preview', 'seed.js'))(box.dir);
  fs.writeFileSync(box.dbFile, JSON.stringify(db));
  const port = randomPort();
  const server = await startServer(box.dir, port, { TOKENBLOX_SANDBOX: '1', TESTPAY_WEBHOOK_SECRET: 'switch-check-secret-0123456789abcd', PF_TEST_NO_COOLDOWNS: '1' });
  const base = 'http://127.0.0.1:' + port;
  const browser = await chromium.launch({ executablePath: exe });
  const out = { app: APPDIR, latencyMs: LATENCY, laps: LAPS, at: new Date().toISOString(), profiles: {} };
  const errors = [];
  const PLAYER = ['/', '/matches', '/tournaments', '/support', '/wallet', '/shop', '/profile', '/matches/' + ids.live1v1, '/matches', '/support', '/support/' + ids.supportOpen, '/support', '/leaderboard', '/history', '/settings', '/matches'];
  const ADMIN = ['/admin', '/admin/players', '/admin/matches', '/admin/disputes', '/admin/support', '/admin/tournaments', '/admin/gift-cards', '/admin/gift-store', '/admin/shop', '/admin/platform', '/admin/roles', '/admin/activity', '/admin/audit', '/admin/security', '/admin/finance', '/admin/analytics', '/admin/countries', '/admin'];

  try {
    for (const name of profiles) {
      const profile = PROFILES[name];
      const res = out.profiles[name] = { switches: {}, summary: {}, rapid: {} };
      const newPage = async (who) => {
        const ctx = await browser.newContext({ viewport: profile.viewport, deviceScaleFactor: profile.deviceScaleFactor, isMobile: Boolean(profile.isMobile), hasTouch: Boolean(profile.hasTouch), ...(profile.userAgent ? { userAgent: profile.userAgent } : {}) });
        await ctx.addCookies([{ name: 'pf_session', value: sessions[who], url: base }]);
        await ctx.addInitScript(INIT);
        const page = await ctx.newPage();
        page.on('pageerror', (e) => errors.push(`${name} ${who} ${page.url()}: ${e.message}`));
        const cdp = await ctx.newCDPSession(page);
        await cdp.send('Performance.enable');
        if (profile.cpu > 1) await cdp.send('Emulation.setCPUThrottlingRate', { rate: profile.cpu });
        if (LATENCY) { await cdp.send('Network.enable'); await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: LATENCY, downloadThroughput: -1, uploadThroughput: -1 }); }
        const log = [];
        page.on('request', (r) => log.push({ type: r.resourceType(), url: r.url().replace(base, ''), at: Date.now() }));
        return { ctx, page, cdp, log };
      };
      // The link a person would use: a visible one that a press really reaches (not covered by
      // the top bar or a banner), in the given part of the page, else none.
      const findLink = (page, to, scope = 'body') => page.evaluate(({ to, scope }) => {
        const root = document.querySelector(scope);
        if (!root) return null;
        const all = [...root.querySelectorAll('a[href]')].filter((a) => { try { const u = new URL(a.href, location.href); return u.origin === location.origin && u.pathname + u.search === to && !u.hash; } catch { return false; } });
        for (const a of all) {
          const r0 = a.getBoundingClientRect();
          if (!(r0.width > 4 && r0.height > 4) || getComputedStyle(a).visibility === 'hidden') continue;
          a.scrollIntoView({ block: 'center', inline: 'center' });
          const r = a.getBoundingClientRect();
          const x = r.left + Math.min(r.width / 2, 40), y = r.top + r.height / 2;
          const hit = document.elementFromPoint(x, y);
          if (hit && hit.closest('a') === a) return { x, y };
        }
        return null;
      }, { to, scope });
      async function press(page, to) {
        // On a phone the side menu sits behind the menu button: open it first, like a person.
        let at = await findLink(page, to);
        if (!at && profile.hasTouch) {
          const menu = await page.$('details.mobile-nav > summary');
          if (menu && await menu.isVisible()) { await menu.tap(); await wait(250); at = await findLink(page, to, 'details.mobile-nav[open] .mobile-nav-panel'); }
        }
        if (!at) return false;
        if (profile.hasTouch) { await page.touchscreen.tap(at.x, at.y); return true; }
        await page.mouse.move(at.x, at.y, { steps: 4 });
        await wait(120); // a person's pointer rests on the link a moment before pressing
        await page.mouse.down(); await wait(90); await page.mouse.up(); // ~90 ms press
        return true;
      }
      async function measureSwitch(env, to) {
        const { page, cdp, log } = env;
        await page.evaluate(() => { window.__sw.shownAt = 0; window.__sw.press = null; }).catch(() => {});
        const docsBefore = (await cdp.send('Performance.getMetrics')).metrics.find((m) => m.name === 'Documents')?.value;
        const logFrom = log.length;
        const tPress = Date.now();
        const pressed = await press(page, to);
        if (!pressed) return { to, missing: true };
        // Shown: an in-place swap (pf:page + painted frame) or a new document painted.
        let shownAt = 0, full = false, feedback = null;
        const deadline = Date.now() + 20000;
        while (Date.now() < deadline) {
          const s = await page.evaluate((to) => ({ path: location.pathname, shownAt: window.__sw.shownAt, feedback: window.__sw.press ? window.__sw.press.feedback : undefined, t0: window.__sw.press ? window.__sw.press.t0 : 0, nav: performance.getEntriesByType('navigation')[0]?.startTime === 0 && performance.timeOrigin, fcp: performance.getEntriesByName('first-contentful-paint')[0]?.startTime, ready: document.readyState }), to).catch(() => null);
          if (s && s.path === to && s.shownAt) { shownAt = s.shownAt; feedback = s.feedback; break; }
          if (s && s.path === to && s.t0 === 0 && s.fcp !== undefined && s.ready !== 'loading') { full = true; shownAt = s.nav + s.fcp; break; }
          await wait(15);
        }
        if (!shownAt) return { to, failed: true };
        // The press time in the page's clock (pointerdown timeStamp); full loads lose it, so the
        // test's own clock is used there (both are the system clock).
        const pressAt = full ? tPress : (await page.evaluate(() => window.__sw.lastPress || 0).catch(() => 0)) || tPress;
        const t0 = full ? tPress : pressAt;
        const fb = full ? shownAt - t0 : (feedback !== null && feedback !== undefined ? feedback : shownAt - t0);
        await wait(80);
        const long = await page.evaluate((t0) => window.__sw.long.filter((x) => x.start >= t0 - 5), t0).catch(() => []);
        const reqs = log.slice(logFrom).filter((r) => r.type === 'document' || r.type === 'fetch' || r.type === 'xhr');
        const pages = reqs.filter((r) => !/\/live$|\/messages$/.test(r.url.split('?')[0]));
        const dup = pages.length - new Set(pages.map((r) => r.url)).size;
        const docsAfter = (await cdp.send('Performance.getMetrics')).metrics.find((m) => m.name === 'Documents')?.value;
        return { to, shown: r0(shownAt - t0), feedback: r0(Math.max(0, fb)), full, longTasks: long.length, longMs: r0(long.reduce((s, x) => s + x.dur, 0)), requests: pages.length, duplicates: dup, docsDelta: docsAfter - docsBefore };
      }

      for (const [who, route] of [['player', PLAYER], ['admin', ADMIN]]) {
        const env = await newPage(who);
        await env.page.goto(base + route[0], { waitUntil: 'load' });
        await wait(600);
        // Record the press time in the page's clock too.
        await env.page.evaluate(() => addEventListener('pointerdown', (e) => { window.__sw.lastPress = performance.timeOrigin + e.timeStamp; }, { capture: true }));
        for (let lap = 0; lap < LAPS; lap++) {
          for (let i = 1; i < route.length; i++) {
            const m = await measureSwitch(env, route[i]);
            const key = who + ' ' + route[i - 1].replace(/(mat|sup)_[a-f0-9]+/, '$1_*') + ' → ' + route[i].replace(/(mat|sup)_[a-f0-9]+/, '$1_*');
            (res.switches[key] = res.switches[key] || []).push(m);
            if (m.missing) errors.push(`${name} ${who}: no visible link to ${route[i]} on ${route[i - 1]}`);
            if (m.failed) errors.push(`${name} ${who}: ${route[i]} did not open`);
            if (m.missing || m.failed) { await env.page.goto(base + route[i], { waitUntil: 'load' }); await env.page.evaluate(() => addEventListener('pointerdown', (e) => { window.__sw.lastPress = performance.timeOrigin + e.timeStamp; }, { capture: true })); }
            else if (m.full) await env.page.evaluate(() => addEventListener('pointerdown', (e) => { window.__sw.lastPress = performance.timeOrigin + e.timeStamp; }, { capture: true }));
            await wait(250);
          }
        }
        await env.ctx.close();
      }
      // Per-switch summary.
      for (const [k, list] of Object.entries(res.switches)) {
        const ok = list.filter((x) => !x.missing && !x.failed);
        if (!ok.length) { res.summary[k] = list.some((x) => x.failed) ? { failed: true } : { missing: true }; continue; }
        res.summary[k] = { shown: median(ok.map((x) => x.shown)), shownP90: p90(ok.map((x) => x.shown)), feedback: median(ok.map((x) => x.feedback)), full: ok.filter((x) => x.full).length + '/' + ok.length, longMs: median(ok.map((x) => x.longMs)), requests: median(ok.map((x) => x.requests)), duplicates: ok.reduce((s, x) => s + x.duplicates, 0) };
      }
      const all = Object.values(res.switches).flat().filter((x) => !x.missing && !x.failed);
      res.overall = { switches: all.length, shownMedian: median(all.map((x) => x.shown)), shownP90: p90(all.map((x) => x.shown)), feedbackMedian: median(all.map((x) => x.feedback)), feedbackP90: p90(all.map((x) => x.feedback)), fullLoads: all.filter((x) => x.full).length, longTasks: all.reduce((s, x) => s + x.longTasks, 0), duplicates: all.reduce((s, x) => s + x.duplicates, 0) };

      // ---------- 100 rapid switches: memory, listeners, documents ----------
      {
        const env = await newPage('player');
        const { page, cdp } = env;
        await page.goto(base + '/matches', { waitUntil: 'load' });
        await wait(500);
        const snap = async () => { await cdp.send('HeapProfiler.collectGarbage'); await wait(250); await cdp.send('HeapProfiler.collectGarbage'); await wait(150); const m = Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map((x) => [x.name, x.value])); return { heapMB: Math.round(m.JSHeapUsedSize / 104857.6) / 10, nodes: m.Nodes, listeners: m.JSEventListeners, documents: m.Documents, timers: await page.evaluate(() => window.__swTimers || null) }; };
        const loop = ['/history', '/tournaments', '/shop', '/wallet', '/profile', '/support', '/leaderboard', '/settings', '/matches/' + ids.live1v1, '/matches'];
        res.rapid.at0 = await snap();
        const t0 = Date.now();
        let fullLoads = 0;
        for (let i = 0; i < RAPID; i++) {
          const to = loop[i % loop.length];
          const before = await page.evaluate(() => performance.timeOrigin);
          await page.evaluate(() => { window.__swDone = false; document.addEventListener('pf:page', () => { window.__swDone = true; }, { once: true }); });
          await page.evaluate((to) => window.pfGo(to), to);
          await page.waitForFunction((to) => location.pathname === to && (window.__swDone === true || window.__swDone === undefined) && document.readyState !== 'loading', to, { timeout: 20000 }).catch(() => errors.push(name + ' rapid: ' + to + ' did not open'));
          if (await page.evaluate(() => performance.timeOrigin).catch(() => before) !== before) fullLoads++;
          if (i + 1 === RAPID / 2) res.rapid.at50 = await snap();
        }
        res.rapid.msPerSwitch = Math.round((Date.now() - t0) / RAPID);
        res.rapid.at100 = await snap();
        res.rapid.fullLoads = fullLoads;
        await env.ctx.close();
      }
    }
  } finally {
    await browser.close().catch(() => {});
    await stopServer(server);
  }

  console.log('TokenBlox panel switching · ' + path.relative(process.cwd(), APPDIR || '.') + ' · latency ' + LATENCY + ' ms · ' + LAPS + ' laps');
  for (const [name, res] of Object.entries(out.profiles)) {
    console.log(`\n=== ${name} ===  (ms: median shown / p90 shown / feedback · full loads · long-task ms · page requests · duplicates)`);
    for (const [k, v] of Object.entries(res.summary)) console.log('  ' + k.padEnd(52) + ' ' + (v.failed ? 'DID NOT OPEN' : v.missing ? 'no link' : `${String(v.shown).padStart(5)} / ${String(v.shownP90).padStart(5)} / ${String(v.feedback).padStart(5)} · full ${v.full} · long ${v.longMs} · req ${v.requests} · dup ${v.duplicates}`));
    console.log('  overall ' + JSON.stringify(res.overall));
    console.log('  rapid ' + JSON.stringify(res.rapid));
  }
  if (errors.length) { console.log('\nProblems:'); for (const e of [...new Set(errors)].slice(0, 40)) console.log('  ' + e); }
  out.errors = [...new Set(errors)];
  if (args.json) fs.writeFileSync(args.json, JSON.stringify(out, null, 2));
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
