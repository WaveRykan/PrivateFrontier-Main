'use strict';
// Client performance fixes (October 2026), public/app.js and the pfLocalize layout script:
//   1. Off-screen animated effects (Admin → Shop item previews, VIP names, title shines, avatars,
//      role tags) pause more than 200 px off screen and come back in exactly the phase they would
//      have had without pausing; visible ones are never touched; nothing with reduced motion.
//   2. A phone tap fetches the next page once (no second hover prefetch from the tap's mouse
//      events); a page that was left is loaded again when reopened, never shown from a copy.
//   3. The staff section bar sets itself up in the first frame after an in-place switch (not in
//      the middle of the swap); the current section is in view in that first painted frame.
//   4. pfLocalize keeps one formatter per format (made again if the time zone offset changes),
//      with exactly the same text and title as before.
// Runs the real server on the preview dummy data (throwaway copy, nothing external) in Chromium.
// Without a browser it is skipped locally and fails in CI / with PF_REQUIRE_BROWSER=1.
// Checks marked [new] fail on 2f5cca6.
//
//   node scripts/perf-client-smoke.js
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');
const { sandbox, startServer, stopServer, randomPort, wait } = require('./perf/harness');

const APP = path.join(__dirname, '..');
let checks = 0;
const problems = [];
const check = (n, ok, text) => { checks++; if (!ok) problems.push(n + '. ' + text); };

// ---------- 4. pfLocalize (no browser needed) ----------
{
  const src = fs.readFileSync(path.join(APP, 'lib', 'html.js'), 'utf8');
  const start = src.indexOf("(()=>{const F={datetime:");
  const end = src.indexOf('})()</script>', start) + 4;
  assert.ok(start > 0 && end > start, 'pfLocalize layout script found');
  const script = src.slice(start, end);
  const F = { datetime: { weekday: 'short', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }, date: { month: 'short', day: 'numeric', year: 'numeric' }, time: { hour: '2-digit', minute: '2-digit' }, short: { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' } };
  const kinds = ['datetime', 'date', 'time', 'short', 'relative', 'unknown'];
  const now = Date.now();
  const els = [];
  for (let i = 0; i < 240; i++) {
    const d = new Date(now - (i * 7919 * 1000 * (i % 3 ? 1 : 37)) + (i % 5) * 3.6e6);
    els.push({ attrs: { datetime: d.toISOString() }, dataset: { local: kinds[i % kinds.length] }, textContent: '', title: '', getAttribute(k) { return this.attrs[k]; } });
  }
  els.push({ attrs: { datetime: 'not a date' }, dataset: { local: 'date' }, textContent: 'keep', title: 'keep', getAttribute(k) { return this.attrs[k]; } });
  let dtf = 0, rtf = 0, toLocale = 0;
  const RealDTF = Intl.DateTimeFormat, RealRTF = Intl.RelativeTimeFormat;
  const CountDTF = function (...a) { dtf++; return new RealDTF(...a); };
  const CountRTF = function (...a) { rtf++; return new RealRTF(...a); };
  const realToLocale = Date.prototype.toLocaleString;
  // The page's Date, with a time zone offset the check can change (as if the device moved zone).
  let tzShift = null;
  class TzDate extends Date { getTimezoneOffset() { return tzShift === null ? super.getTimezoneOffset() : tzShift; } }
  const ctx = vm.createContext({
    document: { querySelectorAll: (sel) => (sel === 'time[data-local]' ? els : []), addEventListener() {} }, window: {}, setInterval() {}, Date: TzDate, Math, String, Number, isNaN, Map,
    Intl: { DateTimeFormat: CountDTF, RelativeTimeFormat: CountRTF }
  });
  Date.prototype.toLocaleString = function (...a) { toLocale++; return realToLocale.apply(this, a); };
  try { vm.runInContext(script, ctx); vm.runInContext('window.pfLocalize(); window.pfLocalize()', ctx); } finally { Date.prototype.toLocaleString = realToLocale; }
  // Expected output, written the way the script did before (toLocaleString per element).
  const rel = (d) => { const s = Math.round((Date.now() - d) / 1000), a = Math.abs(s); const u = a < 60 ? [s, 'second'] : a < 3600 ? [Math.round(s / 60), 'minute'] : a < 86400 ? [Math.round(s / 3600), 'hour'] : [Math.round(s / 86400), 'day']; return new RealRTF(undefined, { numeric: 'auto' }).format(-u[0], u[1]); };
  let same = true;
  for (const el of els) {
    const d = new Date(el.attrs.datetime);
    if (isNaN(d)) { if (el.textContent !== 'keep' || el.title !== 'keep') same = false; continue; }
    const s = el.dataset.local;
    const want = s === 'relative' ? rel(d) : realToLocale.call(d, undefined, F[s] || F.datetime);
    if (el.textContent !== want || el.title !== realToLocale.call(d)) { same = false; break; }
  }
  check(1, same, 'pfLocalize must write exactly the same text and title as toLocaleString (' + els.length + ' elements, every format)');
  check(2, toLocale === 0 && dtf <= 5 && rtf <= 1, `[new] pfLocalize must keep one formatter per format (made ${dtf} DateTimeFormat, ${rtf} RelativeTimeFormat, ${toLocale} toLocaleString calls for ${els.length} elements, 3 calls)`);
  const made = dtf;
  tzShift = new Date().getTimezoneOffset() + 60;
  vm.runInContext('window.pfLocalize()', ctx);
  check(23, dtf > made, '[new] pfLocalize makes its formatters again when the time zone offset changes');
  { const assets = require(path.join(__dirname, '..', 'lib', 'assets.js'));
    check(3, src.includes('/app.js?v=\'+require(\'./assets\').version(\'/app.js\')+\'') && src.includes('/styles.css?v=${require(\'./assets\').version(\'/styles.css\')}') && /^\d{1,15}$/.test(assets.version('/app.js')) && /^\d{1,15}$/.test(assets.version('/styles.css')), '[new] the pages link app.js and styles.css under their content versions (lib/assets.js), never a hand-typed number'); }
}

// ---------- Browser checks ----------
const { chromium, exe } = require('./perf/browser')('client performance checks');
const UA = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36';
const PHONE = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, userAgent: UA };
const DESKTOP = { viewport: { width: 1440, height: 900 } };
// Records the start time an animation had before its first pause, and every IntersectionObserver
// target still observed (to see the observer is re-attached, not piled up, on in-place changes).
const INIT = () => {
  const op = Animation.prototype.pause;
  Animation.prototype.pause = function () { if (this.__orig === undefined) this.__orig = this.startTime; window.__pauses = (window.__pauses || 0) + 1; return op.call(this); };
  const RealIO = window.IntersectionObserver;
  window.__io = [];
  window.IntersectionObserver = class extends RealIO {
    constructor(cb, o) { super(cb, o); this.__set = new Set(); window.__io.push(this); }
    observe(t) { this.__set.add(t); return super.observe(t); }
    unobserve(t) { this.__set.delete(t); return super.unobserve(t); }
    disconnect() { this.__set.clear(); return super.disconnect(); }
  };
  const RealRO = window.ResizeObserver;
  if (RealRO) window.ResizeObserver = class extends RealRO { constructor(cb) { super((...a) => { window.__ro = (window.__ro || 0) + 1; return cb(...a); }); } };
};

(async () => {
  const box = sandbox('pf-client-');
  process.on('exit', box.cleanup);
  const { db, sessions, ids } = require(path.join(APP, 'preview', 'seed.js'))(box.dir);
  fs.writeFileSync(box.dbFile, JSON.stringify(db));
  const port = randomPort();
  const server = await startServer(box.dir, port, { TOKENBLOX_SANDBOX: '1', TESTPAY_WEBHOOK_SECRET: 'client-check-secret-0123456789abcd', PF_TEST_NO_COOLDOWNS: '1' });
  const base = 'http://127.0.0.1:' + port;
  const browser = await chromium.launch({ executablePath: exe });
  const errors = [];
  const open = async (who, profile, extra = {}) => {
    const ctx = await browser.newContext({ ...profile, ...extra });
    await ctx.addCookies([{ name: 'pf_session', value: sessions[who], url: base }]);
    await ctx.addInitScript(INIT);
    const page = await ctx.newPage();
    page.on('pageerror', (e) => errors.push(who + ' ' + page.url() + ': ' + e.message));
    return { ctx, page };
  };
  const frame = (page) => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  const swapTo = async (page, to) => { await page.evaluate((to) => { window.__done = false; document.addEventListener('pf:page', () => { window.__done = true; }, { once: true }); window.pfGo(to); }, to); await page.waitForFunction((to) => location.pathname === to && window.__done, to, { timeout: 20000 }); await wait(400); };
  // Every CSS animation (not the background tiles) with where its element is.
  const state = (page) => page.evaluate(() => document.getAnimations().filter((a) => a instanceof CSSAnimation && !a.effect.target.classList.contains('rbx')).map((a) => { const r = a.effect.target.getBoundingClientRect(); const near = r.bottom > -200 && r.top < innerHeight + 200; const on = r.bottom > 0 && r.top < innerHeight && (r.width || r.height); return { near, on, s: a.playState, ok: a.__orig === undefined || a.startTime === a.__orig || a.playState === 'paused', sa: Boolean(a.effect.target.closest('.sa-item')) }; }));

  try {
    // ---------- 1. Off-screen animations ----------
    {
      const { ctx, page } = await open('admin', DESKTOP);
      await page.goto(base + '/admin/shop', { waitUntil: 'load' });
      await wait(900);
      let st = await state(page);
      const sa = st.filter((x) => x.sa);
      check(4, sa.length >= 40 && sa.filter((x) => !x.near).every((x) => x.s === 'paused'), `[new] Admin → Shop: item previews far off screen must be paused (${sa.filter((x) => !x.near && x.s === 'paused').length}/${sa.filter((x) => !x.near).length} paused)`);
      check(5, st.filter((x) => x.on).every((x) => x.s === 'running'), 'nothing on screen may be paused');
      // Scroll through the page: whatever is on screen runs with its original start time.
      const walk = await page.evaluate(async () => {
        const res = { checks: 0, wrong: 0 };
        const h = document.documentElement.scrollHeight;
        const step = async (y) => { scrollTo(0, y); await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))); document.getAnimations().filter((a) => a instanceof CSSAnimation).forEach((a) => { const r = a.effect.target.getBoundingClientRect(); if (!(r.bottom > 0 && r.top < innerHeight && (r.width || r.height))) return; res.checks++; if (a.playState !== 'running' || (a.__orig !== undefined && a.startTime !== a.__orig)) res.wrong++; }); };
        for (let y = 0; y <= h; y += 140) await step(y);
        for (let y = h; y >= 0; y -= 140) await step(y);
        return res;
      });
      check(6, walk.checks > 200 && walk.wrong === 0, `scrolling through Admin → Shop: every animation on screen must run with the start time it had before pausing (${walk.wrong} of ${walk.checks} wrong)`);
      // A test shine next to a control that never leaves the screen: kept off screen for 2 s, then
      // brought back by small steps and by one jump. Every frame it is on screen it must be running
      // in exactly the control's phase, and frozen together they must have identical pixels.
      for (const how of ['steps', 'jump']) {
        await page.evaluate(() => scrollTo(0, 0)); await frame(page);
        await page.evaluate(() => {
          document.querySelectorAll('#pfT,#pfC').forEach((el) => el.remove());
          const mk = (id, css) => { const b = document.createElement('div'); b.id = id; b.style.cssText = 'background:#101014;padding:6px;width:252px;height:40px;z-index:2147483000;' + css; b.innerHTML = '<b class="vip-name vip-style-gold" style="font:800 22px/28px system-ui,sans-serif;display:inline-block;width:240px">Shine check</b> '; return b; };
          document.body.append(mk('pfT', 'position:absolute;left:24px;top:300px'), mk('pfC', 'position:fixed;left:24px;top:' + (innerHeight - 70) + 'px'));
          document.dispatchEvent(new CustomEvent('pf:page'));
        });
        await wait(600);
        const far = await page.evaluate(() => { const y = Math.min(document.documentElement.scrollHeight - innerHeight, 2400); scrollTo(0, y); return y; });
        await wait(2000);
        const off = await page.evaluate(() => document.querySelector('#pfT b').getAnimations()[0].playState);
        const rec = await page.evaluate(({ how, far }) => new Promise((resolve) => {
          const t = document.querySelector('#pfT b'), c = document.querySelector('#pfC b'), out = []; let y = far, n = 0;
          const tick = () => { const r = t.getBoundingClientRect(); const a = t.getAnimations()[0], b = c.getAnimations()[0]; out.push({ on: r.bottom > 0 && r.top < innerHeight, s: a.playState, dt: Math.abs(a.currentTime - b.currentTime) }); if (how === 'steps' && y > 0) { y = Math.max(0, y - 150); scrollTo(0, y); } if (++n < 40) requestAnimationFrame(tick); else resolve(out); };
          if (how === 'jump') requestAnimationFrame(() => { scrollTo(0, 0); requestAnimationFrame(tick); }); else requestAnimationFrame(tick);
        }), { how, far });
        const shown = rec.filter((x) => x.on);
        check(7, far > 1000 && off === 'paused', `[new] the test shine must be paused while far off screen (${how}: ${off}, scrolled ${far} px)`);
        check(8, shown.length > 5 && shown.every((x) => x.s === 'running' && x.dt < 1e-6), `on screen again (${how}) it must run in exactly the phase of a shine that never paused, from the first frame (${shown.filter((x) => x.s !== 'running' || x.dt >= 1e-6).length}/${shown.length} frames wrong)`);
        await wait(500);
        await page.evaluate(() => document.getAnimations().forEach((a) => a.pause()));
        await wait(200);
        const [t, c] = [await page.locator('#pfT').screenshot(), await page.locator('#pfC').screenshot()];
        check(9, t.equals(c), `frozen at the same moment, the shine that went off screen (${how}) and the one that never left must have identical pixels`);
        await page.evaluate(() => document.getAnimations().forEach((a) => a.play()));
      }
      // Back on screen without any scroll (content above it collapses): running in the control's
      // phase in the very first frame it can be seen (review, October 2026).
      {
        await page.evaluate(() => scrollTo(0, 0)); await frame(page);
        await page.evaluate(() => {
          document.querySelectorAll('#pfBox,#pfT,#pfC').forEach((el) => el.remove());
          const mk = (id, css) => { const b = document.createElement('div'); b.id = id; b.style.cssText = 'background:#101014;padding:6px;width:252px;height:40px;z-index:2147483000;' + css; b.innerHTML = '<b class="vip-name vip-style-gold" style="font:800 22px/28px system-ui,sans-serif;display:inline-block;width:240px">Shine check</b> '; return b; };
          // At the top of the page's content, under 3000 px that later collapse.
          const box = document.createElement('div'); box.id = 'pfBox'; box.style.cssText = 'display:block;width:264px';
          const sp = document.createElement('div'); sp.id = 'pfSp'; sp.style.height = '3000px';
          // No scroll anchoring: the page must not scroll at all when the content above collapses.
          document.documentElement.style.overflowAnchor = 'none'; document.body.style.overflowAnchor = 'none';
          box.append(sp, mk('pfT', 'position:relative')); document.querySelector('main').prepend(box);
          document.body.append(mk('pfC', 'position:fixed;left:24px;top:' + (innerHeight - 70) + 'px'));
          document.dispatchEvent(new CustomEvent('pf:page'));
        });
        await wait(1500);
        const off = await page.evaluate(() => document.querySelector('#pfT b').getAnimations()[0].playState);
        const rec = await page.evaluate(() => new Promise((resolve) => {
          const t = document.querySelector('#pfT b'), c = document.querySelector('#pfC b'), out = []; let n = 0, y0 = scrollY;
          addEventListener('scroll', () => { out.scrolled = (out.scrolled || 0) + 1; }, { once: true, capture: true });
          const tick = () => { const r = t.getBoundingClientRect(); const a = t.getAnimations()[0], b = c.getAnimations()[0]; out.push({ on: r.bottom > 0 && r.top < innerHeight, s: a.playState, dt: Math.abs(a.currentTime - b.currentTime) }); if (++n < 20) requestAnimationFrame(tick); else resolve(out); };
          // What the collapse frame paints: read after layout, just before paint, by a resize observer
          // made after the page's own (observers run in the order they were made).
          let armed = false;
          const probe = new ResizeObserver(() => { if (!armed) return; armed = false; const a = t.getAnimations()[0], b = c.getAnimations()[0]; out.painted = { s: a.playState, dt: Math.abs(a.currentTime - b.currentTime) }; });
          probe.observe(document.querySelector('main'));
          requestAnimationFrame(() => requestAnimationFrame(() => { armed = true; document.getElementById('pfSp').remove(); requestAnimationFrame(tick); }));
        }).then((out) => ({ out, scrolled: out.scrolled || 0, painted: out.painted || null })));
        const shown = rec.out.filter((x) => x.on);
        check(25, off === 'paused' && rec.scrolled === 0 && rec.painted && rec.painted.s === 'running' && rec.painted.dt < 1e-6 && shown.length > 5 && shown.every((x) => x.s === 'running' && x.dt < 1e-6), `brought on screen by content above collapsing, the shine runs in the control's phase from the first frame (off screen: ${off}; ${shown.filter((x) => x.s !== 'running' || x.dt >= 1e-6).length}/${shown.length} frames wrong; scroll events ${rec.scrolled}; collapse frame ${JSON.stringify(rec.painted)}; next frames ${JSON.stringify(rec.out.slice(0, 3))}; resize observer ran ${await page.evaluate(() => window.__ro || 0)}×)`);
        await page.evaluate(() => { document.querySelectorAll('#pfBox,#pfC').forEach((el) => el.remove()); document.documentElement.style.overflowAnchor = ''; document.body.style.overflowAnchor = ''; });
      }
      // In-place page changes: re-attached on every page, nothing piles up.
      for (let i = 0; i < 6; i++) { await swapTo(page, '/admin'); await swapTo(page, '/admin/shop'); }
      const io = await page.evaluate(() => { const mine = window.__io.filter((o) => [...o.__set].some((t) => t.matches && t.matches('.sa-item,.vip-name,.avatar,.role-tag,.pf-title'))); return { observers: mine.length, observed: mine.reduce((s, o) => s + [...o.__set].filter((t) => t.isConnected).length, 0), stale: mine.reduce((s, o) => s + [...o.__set].filter((t) => !t.isConnected).length, 0), items: document.querySelectorAll('.sa-item').length }; });
      check(10, io.observers === 1 && io.stale === 0 && io.observed >= io.items, `one observer, re-attached on each in-place page and let go on leaving (${JSON.stringify(io)})`);
      st = await state(page);
      check(11, st.filter((x) => x.sa && !x.near).length > 0 && st.filter((x) => x.sa && !x.near).every((x) => x.s === 'paused') && st.filter((x) => x.on).every((x) => x.s === 'running'), '[new] after in-place switches, off-screen previews are paused again and visible ones run');
      await ctx.close();
    }
    // Reduced motion: nothing extra happens.
    {
      const { ctx, page } = await open('admin', DESKTOP, { reducedMotion: 'reduce' });
      await page.goto(base + '/admin/shop', { waitUntil: 'load' });
      await wait(800);
      const r = await page.evaluate(() => ({ pauses: window.__pauses || 0, observed: window.__io.reduce((s, o) => s + [...o.__set].filter((t) => t.matches && t.matches('.sa-item')).length, 0) }));
      check(12, r.pauses === 0 && r.observed === 0, 'with reduced motion nothing is observed or paused: ' + JSON.stringify(r));
      await ctx.close();
    }

    // A role tag far below a phone screen inside the staff list (an overflow-clipped row) is paused
    // too. The observer used to pass scrollMargin, with which Chromium reported such a tag as on
    // screen: its glow kept Admin → Roles busy about 750 ms of every second on a phone (October 2026).
    {
      const { ctx, page } = await open('admin', PHONE);
      await page.goto(base + '/admin/roles', { waitUntil: 'load' });
      await wait(900);
      const tags = await page.evaluate(() => [...document.querySelectorAll('.role-tag-wrap')].map((el) => { const r = el.getBoundingClientRect(); return { far: r.top > innerHeight + 300 || r.bottom < -300, s: el.getAnimations({ subtree: true }).filter((a) => a instanceof CSSAnimation).map((a) => a.playState) }; }).filter((x) => x.s.length));
      check(29, tags.some((x) => x.far) && tags.filter((x) => x.far).every((x) => x.s.every((p) => p === 'paused')), '[new] Admin → Roles on a phone: role tags far off screen must be paused (' + JSON.stringify(tags) + ')');
      // The glow is two opacity layers on the wrapper (styles.css "Role tag glow"): nothing on a
      // role tag animates box-shadow any more, so a visible tag never repaints every frame.
      const props = await page.evaluate(() => [...new Set(document.getAnimations().filter((a) => a instanceof CSSAnimation && a.effect.target.closest && a.effect.target.closest('.role-tag-wrap')).flatMap((a) => a.effect.getKeyframes().flatMap((k) => Object.keys(k).filter((p) => !['offset', 'computedOffset', 'easing', 'composite'].includes(p)))))]);
      check(30, props.length && props.every((p) => p === 'opacity' || p === 'transform'), '[new] role tag animations change only opacity and transform (' + props.join(', ') + ')');
      await ctx.close();
    }

    // ---------- 2. Phone taps: one fetch per tap; pages left are never reused ----------
    {
      const { ctx, page } = await open('player', PHONE);
      const cdp = await ctx.newCDPSession(page);
      await cdp.send('Network.enable');
      await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 130, downloadThroughput: -1, uploadThroughput: -1 });
      const log = [];
      page.on('request', (r) => { if (['document', 'fetch', 'xhr'].includes(r.resourceType())) log.push(new URL(r.url()).pathname); });
      await page.goto(base + '/matches', { waitUntil: 'load' });
      await wait(500);
      const tap = async (to) => {
        let at = null;
        for (let tries = 0; tries < 2 && !at; tries++) {
          at = await page.evaluate((to) => { const a = [...document.querySelectorAll('a[href]')].find((x) => { const u = new URL(x.href); if (u.pathname + u.search !== to || u.hash) return false; const r = x.getBoundingClientRect(); if (!(r.width > 4 && r.height > 4)) return false; x.scrollIntoView({ block: 'center' }); const q = x.getBoundingClientRect(); const hit = document.elementFromPoint(q.left + q.width / 2, q.top + q.height / 2); return hit && hit.closest('a') === x; }); if (!a) return null; const q = a.getBoundingClientRect(); return { x: q.left + q.width / 2, y: q.top + q.height / 2 }; }, to);
          if (!at) { const menu = await page.$('details.mobile-nav > summary'); if (menu && await menu.isVisible()) { await menu.tap(); await wait(300); } }
        }
        if (!at) throw new Error('no visible link to ' + to);
        const from = log.length;
        await page.evaluate(() => { window.__done = false; document.addEventListener('pf:page', () => { window.__done = true; }, { once: true }); });
        await page.touchscreen.tap(at.x, at.y);
        await page.waitForFunction((to) => location.pathname === to && window.__done, to, { timeout: 20000 });
        await wait(500); // longer than the 70 ms hover delay and the 130 ms round trip
        return log.slice(from).filter((p) => p === to).length;
      };
      const viaGo = async (to) => { const from = log.length; await swapTo(page, to); return log.slice(from).filter((p) => p === to).length; };
      const first = await tap('/leaderboard');
      check(13, first === 1, `[new] a phone tap must fetch the page once (fetched /leaderboard ${first}×)`);
      const second = await tap('/history');
      check(14, second === 1, `[new] a phone tap must fetch the page once (fetched /history ${second}×)`);
      const back = await tap('/leaderboard');
      check(15, back === 1, `a page that was left is loaded again when reopened, never shown from a copy (fetched /leaderboard ${back}×)`);
      const again = await viaGo('/leaderboard');
      check(16, again === 1, `opening the page that is on screen again loads it again (fetched ${again}×)`);
      // A match room (never loaded ahead) is fetched every time too.
      const room = '/matches/' + ids.live1v1;
      const r1 = await viaGo(room); await viaGo('/history'); const r2 = await viaGo(room);
      check(17, r1 === 1 && r2 === 1, `a match room is fetched every time (${r1}, ${r2})`);
      await ctx.close();
    }

    // ---------- 3. Staff section bar ----------
    for (const [name, profile] of [['phone', PHONE], ['desktop', DESKTOP]]) {
      const { ctx, page } = await open('admin', profile);
      await page.goto(base + '/admin', { waitUntil: 'load' });
      await wait(500);
      const to = await page.evaluate(() => { const l = [...document.querySelectorAll('.admin-nav a')]; return new URL(l[l.length - 1].href).pathname; });
      const r = await page.evaluate((to) => new Promise((resolve) => {
        document.addEventListener('pf:page', () => {
          const box = document.querySelector('[data-scroller]');
          const sync = Boolean(box && box.dataset.ready);
          requestAnimationFrame(() => {
            const track = box.querySelector('[data-drag-scroll]'), a = track.querySelector('.active,[aria-current="page"]');
            const t = track.getBoundingClientRect(), q = a.getBoundingClientRect();
            resolve({ sync, ready: Boolean(box.dataset.ready), inView: q.left >= t.left - 1 && q.right <= t.right + 1, scrolls: track.scrollWidth > track.clientWidth, scrollLeft: track.scrollLeft });
          });
        }, { once: true });
        window.pfGo(to);
      }), to);
      check(19, !r.sync, `[new] ${name}: the section bar is not set up in the middle of the swap`);
      check(20, r.ready && r.inView, `${name}: in the first frame after switching to ${to}, the bar is set up and the current section is in view ${JSON.stringify(r)}`);
      if (name === 'phone') check(21, r.scrolls && r.scrollLeft > 0, 'phone: the bar scrolls and was scrolled to the current section ' + JSON.stringify(r));
      await ctx.close();
    }
    check(22, errors.length === 0, 'no page errors: ' + errors.slice(0, 5).join(' | '));
  } finally {
    await browser.close().catch(() => {});
    await stopServer(server);
  }
  if (problems.length) { console.error('TokenBlox perf client checks FAILED:\n  ' + problems.join('\n  ')); process.exit(1); }
  console.log(`TokenBlox perf client checks passed (${checks} checks)`);
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
