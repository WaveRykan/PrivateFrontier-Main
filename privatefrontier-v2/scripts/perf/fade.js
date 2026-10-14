'use strict';
// The opening fade (styles.css "Opening fade", app.js go()): a page, pop-up or menu fades in
// once as it opens, and nothing else ever fades. Runs the real server on the preview dummy
// data (throwaway copy) in Chromium and checks every case the owner listed:
//   fades:      a page opened the normal way, another page opened in place, a pop-up opened,
//               closed and opened again, the notifications menu
//   no fade:    a reload (live match rooms reload themselves), a tab or filter on the same page
//               (also when it loads the page again), a form post that comes back to the same
//               page, a #section jump, a tab inside an open pop-up, a drop-down inside it,
//               typing, live data swapped into the page, reduced motion, and phones (owner
//               decision: no fade on a phone, portrait or landscape)
// It also checks the fade never holds content back: the content is in place and laid out
// when the fade starts. Needs playwright-core and a Chromium (see browser.js: skipped locally
// without them, a failure in CI or with PF_REQUIRE_BROWSER=1).
//
//   node scripts/perf/fade.js
const fs = require('fs');
const path = require('path');
const { sandbox, startServer, stopServer, randomPort } = require('./harness');

const { chromium, exe } = require('./browser')('opening fade check');

(async () => {
  const box = sandbox('pf-fade-');
  process.on('exit', box.cleanup);
  const { db, sessions, ids } = require(path.join(__dirname, '..', '..', 'preview', 'seed.js'))(box.dir);
  fs.writeFileSync(box.dbFile, JSON.stringify(db));
  const port = randomPort();
  const server = await startServer(box.dir, port, { TOKENBLOX_SANDBOX: '1', TESTPAY_WEBHOOK_SECRET: 'fade-check-secret-0123456789abcdef' });
  const base = 'http://127.0.0.1:' + port;
  const browser = await chromium.launch({ executablePath: exe });
  const problems = [];
  let checks = 0;
  const expect = (ok, text) => { checks++; if (!ok) problems.push(text); };
  // Every opening fade that started since the last call, by what it ran on.
  const WATCH = () => {
    window.__fades = [];
    document.addEventListener('animationstart', (e) => { if (e.animationName === 'pfOpen') window.__fades.push(e.target.id || e.target.className || e.target.tagName); }, true);
  };
  const fades = (page) => page.evaluate(() => { const list = window.__fades.slice(); window.__fades.length = 0; return list; });
  const settle = (page, ms = 350) => page.waitForTimeout(ms);
  const clickLink = (page, href) => page.evaluate((href) => { const a = [...document.querySelectorAll('a[href="' + href + '"]')].find((x) => x.offsetParent) || document.querySelector('a[href="' + href + '"]'); a.click(); }, href);
  const opened = (page, path) => page.waitForFunction((p) => location.pathname + location.search === p, path, { timeout: 15000 });

  try {
    for (const motion of ['no-preference', 'reduce']) {
      const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: motion });
      await ctx.addCookies([{ name: 'pf_session', value: sessions.player, url: base }]);
      await ctx.addInitScript(WATCH);
      const page = await ctx.newPage();
      const errors = [];
      page.on('pageerror', (e) => errors.push(e.message));
      const on = motion === 'no-preference';
      // Where a fade is expected, wait until it has started (up to 5 s) before the usual pause: on a
      // slow CI runner the first frame, and so animationstart, can come later than 350 ms after load,
      // and a late event would then be counted against the next step. The counts stay exact.
      const settleFade = async (page) => { if (on) await page.waitForFunction(() => (window.__fades || []).length > 0, null, { timeout: 5000 }).catch(() => {}); await settle(page); };
      const say = (what, list) => (on ? what : what + ' (reduced motion)') + ': ' + JSON.stringify(list);

      // A page opened the normal way.
      await page.goto(base + '/matches', { waitUntil: 'load' });
      await settleFade(page);
      let f = await fades(page);
      expect(on ? f.length === 1 && /app-shell/.test(f[0]) : f.length === 0, say('normal page load should fade the page content once', f));
      // The content is in place and laid out from the start (the fade never holds it back).
      const shown = await page.evaluate(() => { const m = document.querySelector('.main-wrap > main'); return Boolean(m && m.getBoundingClientRect().height > 100 && m.querySelector('h1,h2,.panel,.match-card')); });
      expect(shown, 'page content must be in place while it fades');

      // Another page opened in place: fades once.
      await clickLink(page, '/history');
      await opened(page, '/history');
      await settleFade(page);
      f = await fades(page);
      expect(on ? f.length === 1 : f.length === 0, say('opening another page in place should fade it once', f));

      // A tab / filter on the same page (same path, other query): no fade.
      await page.evaluate(() => window.pfGo('/leaderboard'));
      await opened(page, '/leaderboard');
      await settle(page);
      await fades(page);
      const tab = await page.evaluate(() => { const a = [...document.querySelectorAll('main a[href^="/leaderboard?"]')].find((x) => x.offsetParent); return a ? a.getAttribute('href') : null; });
      if (tab) {
        await clickLink(page, tab);
        await opened(page, tab);
        await settle(page);
        f = await fades(page);
        expect(f.length === 0, say('a leaderboard tab (same page, other ?query) must not fade', f));
      } else problems.push('no leaderboard tab link found to test');
      // A filter form on the same page: no fade either.
      await page.evaluate(() => window.pfGo('/history?filter=wins'));
      await opened(page, '/history?filter=wins');
      await settle(page);
      await fades(page);
      await page.evaluate(() => { const f = [...document.querySelectorAll('main form[method=get], main form:not([method])')].find((x) => x.offsetParent); if (f) f.requestSubmit(); else window.pfGo('/history?filter=losses'); });
      await settle(page, 700);
      f = await fades(page);
      expect(f.filter((x) => /app-shell/.test(x)).length === 0, say('a filter on the same page must not fade the page', f));

      // A pop-up: fades when opened; its tabs, a drop-down and typing inside it do not.
      await page.evaluate(() => window.pfGo('/matches'));
      await opened(page, '/matches');
      await settle(page);
      await fades(page);
      await page.click('[data-open-dialog="tokenPop"] >> visible=true');
      // The fade itself (owner request): 300 ms, an 8 px rise, a smooth ease-out curve.
      const timing = await page.evaluate(() => { const a = document.getElementById('tokenPop').getAnimations().find((x) => x.animationName === 'pfOpen'); if (!a) return null; const k = a.effect.getKeyframes(); return { duration: a.effect.getTiming().duration, from: k[0].translate, easing: getComputedStyle(document.getElementById('tokenPop')).animationTimingFunction }; });
      if (on) expect(timing && timing.duration === 300 && /^0px 8px$/.test(String(timing.from)) && /cubic-bezier\(0\.22, 1, 0\.36, 1\)/.test(timing.easing), 'the opening fade must be 300 ms with an 8 px rise and a smooth ease-out: ' + JSON.stringify(timing));
      await settleFade(page);
      f = await fades(page);
      expect(on ? f.length === 1 && f[0] === 'tokenPop' : f.length === 0, say('opening the Wallet pop-up should fade it once', f));
      for (const t of ['tip', 'redeem', 'buy']) { await page.click('#tokenPop [data-tab="' + t + '"]'); await settle(page, 150); }
      const sel = await page.$('#tokenPop .pf-select-button >> visible=true');
      if (sel) { await sel.click(); await settle(page, 150); await page.keyboard.press('Escape'); }
      const input = await page.$('#tokenPop input[type=text]:visible, #tokenPop input[type=number]:visible, #tokenPop input:not([type]):visible');
      if (input) { await input.focus(); await page.keyboard.type('12'); }
      await settle(page);
      f = await fades(page);
      expect(f.length === 0, say('tabs, drop-downs and typing inside an open pop-up must not fade', f));
      // Closed and opened again: fades again.
      await page.evaluate(() => document.getElementById('tokenPop').close());
      await page.click('[data-open-dialog="tokenPop"] >> visible=true');
      await settleFade(page);
      f = await fades(page);
      expect(on ? f.length === 1 : f.length === 0, say('reopening a closed pop-up should fade it again', f));
      await page.evaluate(() => document.getElementById('tokenPop').close());

      // The notifications menu fades as it opens.
      await page.click('details.notif-menu > summary');
      await settleFade(page);
      f = await fades(page);
      expect(on ? f.length === 1 && /notif-popover/.test(f[0]) : f.length === 0, say('opening the notifications menu should fade it once', f));
      await page.evaluate(() => { document.querySelector('details.notif-menu').open = false; });

      // Live data swapped into the page, and scrolling: no fade.
      await page.evaluate(() => { const m = document.querySelector('.main-wrap > main'); const d = document.createElement('div'); d.textContent = 'live update'; m.appendChild(d); d.remove(); m.querySelector('.panel, section, div').innerHTML += ''; scrollTo(0, 400); scrollTo(0, 0); });
      await settle(page);
      f = await fades(page);
      expect(f.length === 0, say('live updates and scrolling must not fade', f));

      // A reload (the match room reloads itself when the match changes): no fade.
      await page.reload({ waitUntil: 'load' });
      await settle(page);
      f = await fades(page);
      expect(f.length === 0, say('a reload must not fade the page', f));

      // The live match room, opened from the list (in place now): fades once, its tabs do not.
      if (ids.live1v1) {
        await page.goto(base + '/matches', { waitUntil: 'load' });
        await settleFade(page);
        await fades(page);
        await page.evaluate((id) => window.pfGo('/matches/' + id), ids.live1v1);
        await opened(page, '/matches/' + ids.live1v1);
        await settleFade(page);
        f = await fades(page);
        expect(on ? f.length === 1 : f.length === 0, say('opening the match room should fade it once', f));
        const dockTab = await page.$('.mr-dock [data-tab]:not(.active) >> visible=true');
        if (dockTab) { await dockTab.click(); await settle(page); f = await fades(page); expect(f.length === 0, say('match room tabs must not fade', f)); }
        // Sending a chat message posts the form and comes back to the same room (POST, 303, a
        // normal load): the room must not fade again (review of the audit PR).
        const chat = await page.$('form.match-chat-form');
        if (chat) {
          await Promise.all([page.waitForNavigation({ waitUntil: 'load' }), page.evaluate(() => { const form = document.querySelector('form.match-chat-form'); form.querySelector('[name=message]').value = 'gg'; form.submit(); })]);
          await settle(page);
          f = await fades(page);
          expect(f.length === 0, say('a form post that comes back to the same page must not fade', f));
        } else problems.push('no chat form found in the live match room');
      }

      // A tab that opens with a full load (a page with its own script): same page, so no fade.
      await page.goto(base + '/leaderboard', { waitUntil: 'load' });
      await settle(page);
      await fades(page);
      const fullTab = await page.evaluate(() => { const a = [...document.querySelectorAll('main a[href^="/leaderboard?"]')].find((x) => x.offsetParent); return a ? a.getAttribute('href') : null; });
      if (fullTab) {
        await Promise.all([page.waitForNavigation({ waitUntil: 'load' }), page.evaluate((href) => location.assign(href), fullTab)]);
        await settle(page);
        f = await fades(page);
        expect(f.length === 0, say('a full load of the same page (other ?query) must not fade', f));
      }
      // A jump to a #section opened in place: no fade (the 8 px rise would leave it off the top).
      await page.evaluate(() => window.pfGo('/history#top'));
      await opened(page, '/history');
      await settle(page);
      f = await fades(page);
      expect(f.length === 0, say('opening a #section in place must not fade', f));

      expect(errors.length === 0, 'page errors: ' + errors.join('; '));
      await ctx.close();
    }
    // Phones (owner decision): no opening fade at all, in portrait or landscape.
    for (const viewport of [{ width: 390, height: 844 }, { width: 844, height: 390 }]) {
      const ctx = await browser.newContext({ viewport, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
      await ctx.addCookies([{ name: 'pf_session', value: sessions.player, url: base }]);
      await ctx.addInitScript(WATCH);
      const page = await ctx.newPage();
      const label = viewport.width + 'x' + viewport.height + ' phone';
      await page.goto(base + '/matches', { waitUntil: 'load' });
      await settle(page);
      let f = await fades(page);
      expect(f.length === 0, label + ': opening a page must not fade: ' + JSON.stringify(f));
      await page.evaluate(() => document.getElementById('tokenPop').showModal());
      await settle(page);
      f = await fades(page);
      expect(f.length === 0, label + ': opening a pop-up must not fade: ' + JSON.stringify(f));
      await page.evaluate(() => { document.getElementById('tokenPop').close(); const m = document.querySelector('details.mobile-nav'); if (m) m.open = true; });
      await settle(page);
      f = await fades(page);
      expect(f.length === 0, label + ': opening the phone menu must not fade: ' + JSON.stringify(f));
      await ctx.close();
    }
  } finally {
    await browser.close().catch(() => {});
    await stopServer(server);
  }
  if (problems.length) { console.error('Opening fade check FAILED:\n  ' + problems.join('\n  ')); process.exit(1); }
  console.log(`TokenBlox opening fade check passed (${checks} checks)`);
})().catch((e) => { console.error(e); process.exit(1); });
