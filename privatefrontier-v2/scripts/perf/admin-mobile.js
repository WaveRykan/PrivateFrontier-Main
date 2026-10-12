'use strict';
// Admin → Countries and Admin → Players on phones (October 2026). Runs the real server on the
// preview dummy data (throwaway copy) in Chromium.
//
// Checks (default, part of npm run verify):
//   Countries, phone: each country is a card (no 12-column table, no sideways scrolling), every
//   feature is labelled, the first 40 are drawn until "Show all" (ticks kept), ticking countries +
//   "Apply to ticked countries" and the search + "Apply to all shown" change exactly those
//   countries. Desktop: the table is unchanged, all 250 rows.
//   Players, phone and desktop: closed rows carry no tools; opening a row loads them (styled
//   drop-downs included), a tool works and returns to the open row, opening works after in-place
//   navigation, and if loading fails the row offers a link that opens the page with its tools.
//
// Benchmark (node scripts/perf/admin-mobile.js --bench [runs] [appDir]): median time to show
// /admin (reference), /admin/countries and /admin/players, and to open a Players row, on a phone
// (390 × 844, 4× slower CPU) and a desktop (1440 × 900). Pass another checkout's
// privatefrontier-v2 folder as appDir to measure it with the same script (before/after).
//
// Needs playwright-core and a Chromium (see browser.js: skipped locally without them, a failure in
// CI or with PF_REQUIRE_BROWSER=1).
const fs = require('fs');
const path = require('path');
const { sandbox, startServer, stopServer, randomPort } = require('./harness');

const BENCH = process.argv.includes('--bench');
const args = process.argv.slice(2).filter((a) => a !== '--bench');
const RUNS = Number(args.find((a) => /^\d+$/.test(a)) || 7);
const APPDIR = args.find((a) => !/^\d+$/.test(a)) ? path.resolve(args.find((a) => !/^\d+$/.test(a))) : path.join(__dirname, '..', '..');
const { chromium, exe } = require('./browser')('admin mobile check');
const PHONE = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3 };
const DESKTOP = { viewport: { width: 1440, height: 900 } };
const median = (a) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };

(async () => {
  const box = sandbox('pf-admin-mobile-', APPDIR);
  process.on('exit', box.cleanup);
  const { db, sessions, ids } = require(path.join(APPDIR, 'preview', 'seed.js'))(box.dir);
  fs.writeFileSync(box.dbFile, JSON.stringify(db));
  const port = randomPort();
  const server = await startServer(box.dir, port, { TOKENBLOX_SANDBOX: '1', TESTPAY_WEBHOOK_SECRET: 'admin-mobile-secret-0123456789abcdef', PF_TEST_NO_COOLDOWNS: '1' });
  const base = 'http://127.0.0.1:' + port;
  const browser = await chromium.launch({ executablePath: exe });
  const open = async (device, who = 'admin') => {
    const ctx = await browser.newContext(device);
    await ctx.addCookies([{ name: 'pf_session', value: sessions[who], url: base }]);
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    return { ctx, page, cdp: await ctx.newCDPSession(page), errors };
  };
  const firstClosedRow = (page) => page.evaluate(() => [...document.querySelectorAll('details.player-row:not([open])')].map((d) => d.id)[0]);
  const live = () => JSON.parse(fs.readFileSync(box.dbFile, 'utf8'));

  if (BENCH) {
    const rows = [];
    for (const [name, device, rate] of [['Phone (4× slower CPU)', PHONE, 4], ['Desktop', DESKTOP, 1]]) {
      const { ctx, page, cdp } = await open(device);
      const throttle = (r) => cdp.send('Emulation.setCPUThrottlingRate', { rate: r });
      for (const p of ['/admin', '/admin/countries', '/admin/players']) {
        const times = [];
        for (let i = 0; i < RUNS; i++) {
          await page.goto(base + '/admin/roles', { waitUntil: 'load' });
          await throttle(rate);
          const t0 = Date.now();
          await page.goto(base + p, { waitUntil: 'load' });
          await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
          times.push(Date.now() - t0);
          await throttle(1);
        }
        const elements = await page.evaluate(() => document.querySelectorAll('*').length);
        rows.push([name, 'open ' + p, median(times), elements]);
      }
      // Opening a Players row: from the press on its Manage button until its tools are drawn, timed
      // in the page, on this server and with a 130 ms network delay (the live site's round trip).
      // With a mouse, the pointer rests on the row for 300 ms first, as it does before a click.
      for (const delay of [0, 130]) {
      if (delay) await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: delay, downloadThroughput: -1, uploadThroughput: -1 });
      const times = [];
      for (let i = 0; i < RUNS; i++) {
        await page.goto(base + '/admin/players', { waitUntil: 'load' });
        const id = await firstClosedRow(page);
        await page.evaluate((id) => {
          const row = document.getElementById(id);
          document.addEventListener('pointerdown', () => {
            const t0 = performance.now();
            const done = () => (row.open && row.querySelector('.player-manage .mod-card') ? requestAnimationFrame(() => requestAnimationFrame(() => { window.__rowOpenMs = performance.now() - t0; })) : requestAnimationFrame(done));
            requestAnimationFrame(done);
          }, { capture: true, once: true });
        }, id);
        await page.locator('#' + id + ' .player-manage-toggle').scrollIntoViewIfNeeded();
        const at = await page.locator('#' + id + ' .player-manage-toggle').boundingBox();
        await throttle(rate);
        if (device === DESKTOP) { await page.mouse.move(at.x + at.width / 2, at.y + at.height / 2); await page.waitForTimeout(300); }
        if (device === DESKTOP) { await page.mouse.down(); await page.mouse.up(); } else await page.touchscreen.tap(at.x + at.width / 2, at.y + at.height / 2);
        await page.waitForFunction(() => window.__rowOpenMs !== undefined);
        times.push(Math.round(await page.evaluate(() => window.__rowOpenMs)));
        await throttle(1);
      }
      rows.push([name, 'open a Players row (tools shown)' + (delay ? ', 130 ms network delay' : ''), median(times), '']);
      if (delay) await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
      }
      await ctx.close();
    }
    console.log('| Device | Step | Median (' + RUNS + ' runs) | Elements |\n|---|---|---|---|\n' + rows.map((r) => `| ${r[0]} | ${r[1]} | ${r[2]} ms | ${r[3]} |`).join('\n'));
    await browser.close(); await stopServer(server);
    process.exit(0);
  }

  const problems = [];
  let checks = 0;
  const expect = (ok, text) => { checks++; if (!ok) problems.push(text); };
  const setSelect = (page, sel, value) => page.evaluate(([s, v]) => { const el = document.querySelector(s); el.value = v; el.dispatchEvent(new Event('change', { bubbles: true })); }, [sel, value]);
  const msgOf = (page) => new URL(page.url()).searchParams.get('msg') || '';
  const tipsBlocked = () => { const ctry = require(path.join(APPDIR, 'lib', 'countries')); const d = live(); return ctry.COUNTRIES.filter((c) => !ctry.allowed(d, c.code, 'tips')).map((c) => c.code).sort(); };

  // Country rules change only with the owner's fresh two-step code: turn codes on for this session.
  {
    const { ctx } = await open(DESKTOP);
    const mfa = require(path.join(APPDIR, 'lib', 'mfa'));
    const post = (url, form) => ctx.request.post(base + url, { form, headers: { origin: base }, maxRedirects: 0 });
    const start = await (await post('/admin/finance/mfa/start', {})).text();
    const secret = ((start.match(/fin-secret"><code>([A-Z2-7 ]+)<\/code>/) || [])[1] || '').replace(/\s+/g, '');
    const ok = await post('/admin/finance/mfa/confirm', { code: mfa.codeAt(secret, mfa.stepAt()) });
    expect(secret && ok.status() === 200, 'two-step codes on for the owner (setup ' + ok.status() + ')');
    await ctx.close();
  }

  // ---------------- Countries, phone ----------------
  {
    const { ctx, page, errors } = await open(PHONE);
    await page.goto(base + '/admin/countries', { waitUntil: 'load' });
    const look = await page.evaluate(() => {
      const row = document.querySelector('.ctry-table tbody tr'), cells = row.querySelectorAll('td');
      return {
        rows: document.querySelectorAll('.ctry-table tbody tr').length,
        display: getComputedStyle(row).display, thead: getComputedStyle(document.querySelector('.ctry-table thead')).display,
        cv: getComputedStyle(row).contentVisibility, label: getComputedStyle(cells[2], '::before').content, lastLabel: getComputedStyle(cells[cells.length - 1], '::before').content,
        sameLine: Math.abs(cells[0].getBoundingClientRect().top - cells[1].getBoundingClientRect().top) < 12 && cells[2].getBoundingClientRect().top > cells[1].getBoundingClientRect().bottom - 2,
        sideways: document.scrollingElement.scrollWidth - innerWidth, tableWidth: Math.round(document.querySelector('.ctry-table').getBoundingClientRect().width),
        hiddenCodes: document.querySelectorAll('input[type=hidden][name=code]').length
      };
    });
    expect(look.rows === 250, 'Countries lists all 250 countries on a phone: ' + look.rows);
    expect(look.display === 'flex' && look.thead === 'none', 'phone: each country is a card, not a table row: ' + look.display + ' / ' + look.thead);
    expect(look.cv === 'auto', 'phone: cards off screen are not drawn until scrolled to: ' + look.cv);
    expect(look.label === '"Website access"' && look.lastLabel === '"Real-Money giveaways"', 'phone: every feature is labelled: ' + look.label + ' … ' + look.lastLabel);
    expect(look.sameLine, 'phone: the country name is on the same line as its tick, the features below it');
    expect(look.sideways <= 0 && look.tableWidth <= 390, 'phone: no sideways scrolling: ' + JSON.stringify(look));
    expect(look.hiddenCodes === 0, '"Apply to all shown" no longer carries 250 hidden codes: ' + look.hiddenCodes);
    // The first 40 cards are drawn; "Show all 250 countries" draws the rest (all rows stay in the page).
    const drawn = () => page.evaluate(() => [...document.querySelectorAll('.ctry-table tbody tr')].filter((r) => getComputedStyle(r).display !== 'none').length);
    expect(await drawn() === 40 && await page.locator('.ctry-more-show').isVisible() && !(await page.locator('.ctry-more-hide').isVisible()), 'phone: the first 40 countries are drawn, with "Show all 250 countries": ' + await drawn());
    await page.locator('input[name=code][value=AF]').check();
    await page.locator('.ctry-more-show').scrollIntoViewIfNeeded();
    await page.locator('.ctry-more-show').click();
    expect(await drawn() === 250 && await page.locator('.ctry-more-hide').isVisible() && !(await page.locator('.ctry-more-show').isVisible()) && await page.locator('input[name=code][value=AF]').isChecked(), 'phone: "Show all" draws all 250 and keeps the ticks');
    // Tick a second country far down the list (off screen until scrolled to) and apply both.
    await page.locator('input[name=code][value=ZW]').scrollIntoViewIfNeeded();
    await page.locator('input[name=code][value=ZW]').check();
    await setSelect(page, '#bulkForm select[name=feature]', 'tips');
    await setSelect(page, '#bulkForm select[name=allow]', '0');
    await page.locator('#bulkForm').scrollIntoViewIfNeeded();
    await Promise.all([page.waitForURL(/msg=/), page.click('#bulkForm button[type=submit]')]);
    expect(/Saved for 2 countries/.test(msgOf(page)), 'phone: "Apply to ticked countries": ' + msgOf(page));
    expect(JSON.stringify(tipsBlocked()) === JSON.stringify(['AF', 'ZW']), 'phone: exactly the two ticked countries changed: ' + tipsBlocked());
    // Search, then "Apply to all shown".
    const search = page.locator('form[action="/admin/countries"][role=search] input[name=q]');
    await search.fill('guinea');
    await Promise.all([page.waitForURL(/q=guinea/), search.press('Enter')]);
    expect(await page.locator('.ctry-table tbody tr').count() === 4 && await page.locator('.ctry-more').count() === 0, 'phone: the search shows the 4 Guineas (no "Show all" for short lists)');
    const all = page.locator('form:has(input[name=scope][value=shown])');
    await all.locator('select[name=feature]').evaluate((s) => { s.value = 'tips'; s.dispatchEvent(new Event('change', { bubbles: true })); });
    await all.locator('select[name=allow]').evaluate((s) => { s.value = '0'; s.dispatchEvent(new Event('change', { bubbles: true })); });
    await all.locator('button[type=submit]').click();
    await page.locator('dialog.pf-confirm [value=ok]').click();
    await page.waitForURL(/msg=/);
    expect(/Saved for 4 countries/.test(msgOf(page)), 'phone: "Apply to all 4 shown": ' + msgOf(page));
    expect(JSON.stringify(tipsBlocked()) === JSON.stringify(['AF', 'GN', 'GQ', 'GW', 'PG', 'ZW']), 'phone: exactly the shown countries changed: ' + tipsBlocked());
    expect(!errors.length, 'Countries (phone) page errors: ' + errors.join(' | '));
    await ctx.close();
  }
  // ---------------- Countries, desktop: the table as before ----------------
  {
    const { ctx, page, errors } = await open(DESKTOP);
    await page.goto(base + '/admin/countries', { waitUntil: 'load' });
    const look = await page.evaluate(() => {
      const row = document.querySelector('.ctry-table tbody tr'), cells = row.querySelectorAll('td');
      return { display: getComputedStyle(row).display, thead: getComputedStyle(document.querySelector('.ctry-table thead')).display, cv: getComputedStyle(row).contentVisibility, label: getComputedStyle(cells[2], '::before').content, columns: document.querySelectorAll('.ctry-table thead th').length, cells: cells.length };
    });
    expect(look.display === 'table-row' && look.thead === 'table-header-group' && look.cv === 'visible' && look.label === 'none' && look.columns === 12 && look.cells === 12, 'desktop: Countries keeps its 12-column table: ' + JSON.stringify(look));
    expect(await page.evaluate(() => [...document.querySelectorAll('.ctry-table tbody tr')].filter((r) => getComputedStyle(r).display !== 'none').length) === 250 && !(await page.locator('.ctry-more').isVisible()), 'desktop: all 250 countries are shown, with no "Show all"');
    expect(JSON.stringify(tipsBlocked()) === JSON.stringify(['AF', 'GN', 'GQ', 'GW', 'PG', 'ZW']), 'desktop: the phone changes are shown');
    expect(await page.locator('.ctry-table tr:has(input[value=AF]) td.ctry-cell.off').count() >= 1, 'desktop: a blocked feature shows ✕');
    expect(!errors.length, 'Countries (desktop) page errors: ' + errors.join(' | '));
    await ctx.close();
  }

  // ---------------- Players: tools load when a row opens ----------------
  for (const [tag, device] of [['desktop', DESKTOP], ['phone', PHONE]]) {
    const { ctx, page, errors } = await open(device);
    await page.goto(base + '/admin/players', { waitUntil: 'load' });
    const before = await page.evaluate(() => ({ rows: document.querySelectorAll('details.player-row').length, tools: document.querySelectorAll('.player-row .player-manage').length, lazy: document.querySelectorAll('.player-row > [data-load-on-open]').length }));
    expect(before.rows > 5 && before.tools === 0 && before.lazy === before.rows, tag + ': closed rows carry no tools until opened: ' + JSON.stringify(before));
    const id = 'p-' + ids.vortex.id;
    await page.locator('#' + id + ' > summary').scrollIntoViewIfNeeded();
    await page.click('#' + id + ' > summary');
    await page.waitForSelector('#' + id + ' .player-manage .mod-card', { state: 'visible', timeout: 10000 });
    const loaded = await page.evaluate((id) => { const row = document.getElementById(id); return { cards: row.querySelectorAll('.mod-card').length, styled: row.querySelectorAll('.pf-select').length, placeholder: row.querySelectorAll('[data-load-on-open]').length, note: Boolean(row.querySelector('form[action$="/note"] textarea')) }; }, id);
    expect(loaded.cards >= 5 && loaded.styled >= 3 && loaded.placeholder === 0 && loaded.note, tag + ': opening a row loads its tools with styled drop-downs: ' + JSON.stringify(loaded));
    if (tag === 'desktop') {
      // Resting the mouse on a row loads its tools in the background (once), before the click.
      const hovered = await firstClosedRow(page);
      let requests = 0;
      const count = (r) => { if (r.url().includes('/admin/players/') && r.url().includes('/tools')) requests++; };
      page.on('request', count);
      await page.hover('#' + hovered + ' .player-row-seen');
      await page.waitForFunction((h) => document.getElementById(h).querySelector(':scope > .player-manage'), hovered, { timeout: 5000 }).catch(() => {});
      await page.mouse.move(5, 5); await page.hover('#' + hovered + ' .player-row-seen'); await page.waitForTimeout(200);
      const pre = await page.evaluate((h) => { const d = document.getElementById(h); return { open: d.open, tools: Boolean(d.querySelector(':scope > .player-manage')) }; }, hovered);
      expect(!pre.open && pre.tools && requests === 1, 'desktop: hovering a row loads its tools once, before it is opened: ' + JSON.stringify(pre) + ' requests ' + requests);
      await page.click('#' + hovered + ' > summary');
      expect(await page.locator('#' + hovered + ' .player-manage .pf-select').count() >= 3 && requests === 1, 'desktop: the hovered row opens at once with styled drop-downs, without another request');
      page.off('request', count);
      await page.click('#' + hovered + ' > summary');
    }
    // A tool works and returns to the open row (rendered by the server).
    const note = 'Admin mobile check note ' + tag;
    await page.fill('#' + id + ' form[action$="/note"] textarea', note);
    await Promise.all([page.waitForURL(/msg=/), page.click('#' + id + ' form[action$="/note"] button[type=submit]')]);
    expect(new URL(page.url()).searchParams.get('open') === ids.vortex.id, tag + ': a tool returns to the open row: ' + page.url());
    expect(await page.locator('#' + id + '[open] .player-manage').count() === 1 && (await page.locator('#' + id + ' .mod-history').innerText()).includes(note), tag + ': the open row is rendered with its tools and the new note');
    expect((live().users.find((u) => u.id === ids.vortex.id).staffNotes || []).some((n) => n.text === note), tag + ': the note is saved');
    // After in-place navigation the rows still load their tools.
    await page.evaluate(() => new Promise((done) => { document.addEventListener('pf:page', () => done(), { once: true }); window.pfGo('/admin'); }));
    await page.evaluate(() => new Promise((done) => { document.addEventListener('pf:page', () => done(), { once: true }); window.pfGo('/admin/players'); }));
    const other = await firstClosedRow(page);
    await page.locator('#' + other + ' > summary').scrollIntoViewIfNeeded();
    await page.click('#' + other + ' > summary');
    await page.waitForSelector('#' + other + ' .player-manage .mod-card', { state: 'visible', timeout: 10000 }).catch(() => {});
    expect(await page.locator('#' + other + ' .player-manage .mod-card').count() > 0, tag + ': after in-place navigation a row still loads its tools');
    // Loading fails: the row offers a link that opens the page with its tools.
    await ctx.route(/\/admin\/players\/[^/]+\/tools/, (route) => route.fulfill({ status: 500, contentType: 'text/html', body: 'down' }));
    const third = (await page.evaluate(() => [...document.querySelectorAll('details.player-row:not([open])')].map((d) => d.id)))[1];
    await page.locator('#' + third + ' > summary').scrollIntoViewIfNeeded();
    await page.click('#' + third + ' > summary');
    await page.waitForSelector('#' + third + ' .player-manage-lazy.load-failed a', { state: 'visible', timeout: 10000 }).catch(() => {});
    const href = await page.locator('#' + third + ' .player-manage-lazy a').getAttribute('href').catch(() => '');
    expect(/[?&]open=usr_/.test(href || '') && await page.locator('#' + third + ' .player-manage-lazy.load-failed a').isVisible().catch(() => false), tag + ': a failed load shows the link to the row\'s tools: ' + href);
    await ctx.unroute(/\/admin\/players\/[^/]+\/tools/);
    expect(!errors.length, 'Players (' + tag + ') page errors: ' + errors.join(' | '));
    await ctx.close();
  }
  // Without JavaScript the placeholder is a link to the page with that row's tools.
  {
    const ctx = await browser.newContext({ ...DESKTOP, javaScriptEnabled: false });
    await ctx.addCookies([{ name: 'pf_session', value: sessions.admin, url: base }]);
    const page = await ctx.newPage();
    await page.goto(base + '/admin/players', { waitUntil: 'load' });
    const id = 'p-' + ids.jinx.id;
    await page.click('#' + id + ' > summary');
    expect(await page.locator('#' + id + ' .player-manage-lazy a').isVisible(), 'without JavaScript the row shows a link to its tools');
    await Promise.all([page.waitForURL(/open=/), page.click('#' + id + ' .player-manage-lazy a')]);
    expect(await page.locator('#' + id + '[open] .player-manage .mod-card').count() > 0, 'the link opens the page with that row\'s tools');
    await ctx.close();
  }

  await browser.close(); await stopServer(server);
  if (problems.length) { console.error('Admin mobile check found ' + problems.length + ' problem(s):\n- ' + problems.join('\n- ')); process.exit(1); }
  console.log('TokenBlox admin mobile check passed (' + checks + ' checks: Countries cards on phones and the table on desktop, bulk and search apply; Players tools loaded on open, fallback link, in-place navigation)');
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
