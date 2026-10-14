'use strict';
// Browser regression checks for the frontend fixes of the October 2026 audit. Runs the real
// server on the preview dummy data (throwaway copy) in Chromium:
//   - staff pages opened in place again and again do not pile up in memory
//   - the hidden native <select> behind every styled drop-down is not a Tab stop
//   - a Copy button keeps its own content (icon, two lines) and never sticks on "Copied"
//   - countdowns are filled the moment a page is opened in place
//   - a page whose script tidies the address (Buy pop-up) does not reload itself on a #link
//   - the pulsing dots and glows run without restyling the page every frame
//   - the support tip dots' hit area stays off the link below; the Neon Pulse border keeps its glow
// Desktop (1440 × 900) runs everything; a phone pass (portrait 390 × 844 and landscape 844 × 390,
// touch) repeats the checks that depend on the layout: Tab stops, Copy, the tip dots, idle
// restyles and page errors. Needs playwright-core and a Chromium (see browser.js: skipped
// locally without them, a failure in CI or with PF_REQUIRE_BROWSER=1).
//
//   node scripts/perf/frontend.js
const fs = require('fs');
const path = require('path');
const { sandbox, startServer, stopServer, randomPort } = require('./harness');

const { chromium, exe } = require('./browser')('frontend check');

(async () => {
  const box = sandbox('pf-frontend-');
  process.on('exit', box.cleanup);
  const { db, sessions, ids } = require(path.join(__dirname, '..', '..', 'preview', 'seed.js'))(box.dir);
  fs.writeFileSync(box.dbFile, JSON.stringify(db));
  const port = randomPort();
  const server = await startServer(box.dir, port, { TOKENBLOX_SANDBOX: '1', TESTPAY_WEBHOOK_SECRET: 'frontend-check-secret-0123456789abcdef', PF_TEST_NO_COOLDOWNS: '1' });
  const base = 'http://127.0.0.1:' + port;
  const browser = await chromium.launch({ executablePath: exe });
  const problems = [];
  let checks = 0;
  const expect = (ok, text) => { checks++; if (!ok) problems.push(text); };
  const DESKTOP = { viewport: { width: 1440, height: 900 } };
  const open = async (who, device = DESKTOP) => {
    const ctx = await browser.newContext(device);
    await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base });
    await ctx.addCookies([{ name: 'pf_session', value: sessions[who], url: base }]);
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    return { ctx, page, cdp: await ctx.newCDPSession(page), errors };
  };
  const inPlace = (page, to) => page.evaluate((to) => new Promise((done) => { document.addEventListener('pf:page', () => done(), { once: true }); window.pfGo(to); }), to);
  // Checks shared by the desktop run and the phone pass (tag says which one failed).
  // The native select is kept for the form but is never a Tab stop of its own.
  const tabStops = async (page, tag) => {
    const stops = await page.evaluate(() => [...document.querySelectorAll('.pf-select > select')].map((s) => s.tabIndex));
    expect(stops.length > 0 && stops.every((t) => t === -1), tag + 'hidden selects behind styled drop-downs must not be Tab stops: ' + JSON.stringify(stops));
  };
  // The pulsing live-match dot runs on the graphics side: no restyle every frame.
  const idleRestyles = async (page, cdp, tag) => {
    const live = await page.evaluate(() => document.getAnimations().filter((a) => a.playState === 'running').map((a) => a.animationName));
    expect(!live.includes('pfLivePulse'), tag + 'the live-match dot still animates box-shadow');
    await cdp.send('Performance.enable');
    const m = async () => Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map((x) => [x.name, x.value]));
    const a = await m(); await page.waitForTimeout(2000); const b = await m();
    const perSec = (b.RecalcStyleCount - a.RecalcStyleCount) / 2;
    expect(perSec < 10, tag + `an idle page restyles ${perSec} times a second (a box-shadow or background animation is back)`);
  };
  // Copy keeps the INVITE tile's icon and two lines, and never sticks on "Copied".
  const copyTile = async (page, tag) => {
    if (!ids.live1v1) return;
    await page.goto(base + '/matches/' + ids.live1v1, { waitUntil: 'load' });
    const tile = await page.$('[data-copy] >> visible=true');
    if (!tile) { problems.push(tag + 'no Copy button found in the match room'); return; }
    const before = await tile.evaluate((b) => b.innerHTML);
    await tile.click(); await page.waitForTimeout(150); await tile.click();
    await page.waitForTimeout(1400);
    const after = await tile.evaluate((b) => b.innerHTML);
    expect(after === before, tag + 'a Copy button must come back exactly as it was: ' + JSON.stringify(after).slice(0, 160));
  };
  // The support tips' dots have a taller hit area for fingers, but it must not cover the
  // "Read the rules" link just below them.
  const tipDots = async (page, tag) => {
    await page.goto(base + '/support', { waitUntil: 'load' });
    const covered = await page.evaluate(() => {
      const link = document.querySelector('.sp-tips .sp-tip-more');
      if (!link) return null;
      const r = link.getBoundingClientRect();
      const hits = [];
      for (let x = r.left + 2; x < r.right - 2; x += 4) for (const y of [r.top + 1, r.top + 3]) { const el = document.elementFromPoint(x, y); if (el && el.closest('.sp-tip-dots')) hits.push(Math.round(x - r.left) + ',' + Math.round(y - r.top)); }
      return hits;
    });
    expect(covered && covered.length === 0, tag + 'the tip dots\' hit area covers the "Read the rules" link at ' + JSON.stringify(covered));
  };

  try {
    // Staff pages: the section bar used to keep every page it was ever on (about 18 000 nodes more
    // per move). After the first moves the count must stay flat.
    {
      const { ctx, page, cdp, errors } = await open('admin');
      await page.goto(base + '/admin', { waitUntil: 'load' });
      // The lowest of a few readings after forced garbage collection: on a slow machine one pass
      // can still count the page that was just replaced. A real leak grows on every move, so it
      // still shows in the lowest reading.
      const nodes = async () => { let low = Infinity; for (let r = 0; r < 4; r++) { await cdp.send('HeapProfiler.collectGarbage'); await page.waitForTimeout(250); low = Math.min(low, (await cdp.send('Memory.getDOMCounters')).nodes); } return low; };
      for (let i = 0; i < 10; i++) await inPlace(page, i % 2 ? '/admin' : '/admin/players');
      const at10 = await nodes();
      for (let i = 0; i < 10; i++) await inPlace(page, i % 2 ? '/admin' : '/admin/players');
      const at20 = await nodes();
      expect(at20 - at10 < 5000, `staff pages pile up in memory: ${at10} nodes after 10 moves, ${at20} after 20`);
      // Admin → Players sends the item and country lists once; a row's tools are loaded and its
      // drop-downs built when the row opens, and filled when opened, with owned items marked.
      await page.goto(base + '/admin/players', { waitUntil: 'load' });
      const before = await page.evaluate(() => ({ ready: document.querySelectorAll('details:not([open]) select[data-pf-ready]').length, options: document.querySelectorAll('option').length, templates: ['tplItemOptions', 'tplCountryOptions'].map((id) => document.getElementById(id)?.content.querySelectorAll('option').length || 0) }));
      expect(before.ready === 0, 'drop-downs inside closed player rows are not built at load: ' + before.ready);
      expect(before.templates[0] > 50 && before.templates[1] > 200, 'the item and country lists are on the page once: ' + JSON.stringify(before.templates));
      // A row's tools are loaded when it opens (data-load-on-open); wait for them.
      const rowWithItems = await page.evaluateHandle((id) => document.getElementById('p-' + id), ids.vortex.id);
      await rowWithItems.evaluate((d) => d.querySelector(':scope > summary').click());
      await page.waitForFunction((d) => d.querySelector('select[name=item]'), rowWithItems, { timeout: 10000 });
      await page.waitForTimeout(200);
      const item = await rowWithItems.evaluate((d) => { const sel = d.querySelector('select[name=item]'); return { ready: Boolean(sel.dataset.pfReady), value: sel.value, count: sel.options.length, owned: sel.dataset.owned }; });
      expect(item.ready, 'opening a player row builds its drop-downs');
      await rowWithItems.evaluate((d) => d.querySelector('select[name=item]').closest('.pf-select').querySelector('.pf-select-button').click());
      const filled = await rowWithItems.evaluate((d) => { const sel = d.querySelector('select[name=item]'); return { count: sel.options.length, value: sel.value, shown: sel.closest('.pf-select').querySelectorAll('.pf-select-option').length, all: [...sel.options].map((o) => o.value), owned: [...sel.options].filter((o) => / · owned$/.test(o.textContent)).map((o) => o.value) }; });
      expect(filled.count > 50 && filled.shown === filled.count, 'the item drop-down shows the whole list when opened: ' + JSON.stringify(filled).slice(0, 200));
      expect(filled.value === item.value, 'filling keeps the default choice: ' + item.value + ' -> ' + filled.value);
      const ownedWanted = String(item.owned || '').split(' ').filter((v) => v && filled.all.includes(v));
      expect(ownedWanted.length > 0 && ownedWanted.every((v) => filled.owned.includes(v)) && filled.owned.every((v) => ownedWanted.includes(v)), 'exactly the owned items are marked: ' + JSON.stringify({ ownedWanted, marked: filled.owned }));
      await page.keyboard.press('Escape');
      expect(errors.length === 0, 'staff page errors: ' + errors.join('; '));
      await ctx.close();
    }

    const { ctx, page, cdp, errors } = await open('player');
    await page.goto(base + '/matches', { waitUntil: 'load' });
    await tabStops(page, '');
    await idleRestyles(page, cdp, '');
    await copyTile(page, '');

    // Countdowns are filled as soon as a page is opened in place.
    await page.goto(base + '/matches', { waitUntil: 'load' });
    await inPlace(page, '/tournaments/' + ids.tournament);
    const counts = await page.evaluate(() => [...document.querySelectorAll('[data-countdown]')].map((el) => el.textContent.trim()));
    if (counts.length) expect(counts.every(Boolean), 'countdowns blank right after opening a page in place: ' + JSON.stringify(counts));

    // Buy pop-up opened in place tidies the address; a #link afterwards must not reload the page.
    await page.goto(base + '/shop?tab=tokens', { waitUntil: 'load' });
    await inPlace(page, '/wallet?buy=1');
    await page.evaluate(() => document.getElementById('tokenPop')?.close());
    let fetched = 0;
    page.on('request', (r) => { if (r.resourceType() === 'fetch' && new URL(r.url()).pathname === '/wallet') fetched++; });
    await page.evaluate(() => { location.hash = 'tokens-tip'; });
    await page.waitForTimeout(800);
    expect(fetched === 0, `a #link after the Buy pop-up reloaded the page in place (${fetched} fetch)`);

    await tipDots(page, '');
    // The Neon Pulse avatar border keeps the steady glow players saw before (its !important glow
    // always hid the pulse), with no animation running behind it.
    const neon = await page.evaluate(() => {
      const el = document.createElement('span'); el.className = 'avatar avatar-border-neon_pulse'; el.style.cssText = 'width:40px;height:40px;display:inline-block';
      document.querySelector('main').appendChild(el);
      const cs = getComputedStyle(el), out = { shadow: cs.boxShadow, animation: cs.animationName, layers: [getComputedStyle(el, '::before').content, getComputedStyle(el, '::after').content] };
      el.remove(); return out;
    });
    expect(/18px/.test(neon.shadow) && neon.animation === 'none' && neon.layers.every((c) => c === 'none' || c === 'normal'), 'the Neon Pulse border must keep its steady 18 px glow with nothing animating: ' + JSON.stringify(neon));
    // One avatar border look everywhere: the ring and glow scale with the avatar's size (small
    // chat and match-room avatars like the top-right pill, the big profile one in proportion).
    const rings = await page.evaluate(() => Object.fromEntries(['sm', 'md', 'xl'].map((size) => {
      const el = document.createElement('span'); el.className = 'avatar ' + size + ' avatar-border-cyan'; document.querySelector('main').appendChild(el);
      const shadow = getComputedStyle(el).boxShadow; el.remove(); return [size, (shadow.match(/0px 0px 0px ([\d.]+)px/) || [])[1]];
    })));
    expect(rings.sm === '2.16' && rings.md === '2.4' && rings.xl === '3.6', 'avatar borders must scale with the avatar size (3px ring x .72 / .8 / 1.2): ' + JSON.stringify(rings));
    expect(errors.length === 0, 'player page errors: ' + errors.join('; '));
    await ctx.close();

    // Phone pass, portrait and landscape: the same layout-dependent checks on a touch phone.
    for (const viewport of [{ width: 390, height: 844 }, { width: 844, height: 390 }]) {
      const tag = viewport.width + 'x' + viewport.height + ' phone: ';
      const phone = await open('player', { viewport, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
      await phone.page.goto(base + '/matches', { waitUntil: 'load' });
      await tabStops(phone.page, tag);
      if (viewport.width < viewport.height) await idleRestyles(phone.page, phone.cdp, tag);
      await copyTile(phone.page, tag);
      await tipDots(phone.page, tag);
      expect(phone.errors.length === 0, tag + 'page errors: ' + phone.errors.join('; '));
      await phone.ctx.close();
    }
  } finally {
    await browser.close().catch(() => {});
    await stopServer(server);
  }
  if (problems.length) { console.error('Frontend check FAILED:\n  ' + problems.join('\n  ')); process.exit(1); }
  console.log(`TokenBlox frontend check passed (${checks} checks)`);
})().catch((e) => { console.error(e); process.exit(1); });
