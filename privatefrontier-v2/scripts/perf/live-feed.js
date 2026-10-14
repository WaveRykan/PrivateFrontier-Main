'use strict';
// Match room live feed and the page timers against a player's wrong clock, in a real browser
// (Chromium) on the real server with the preview dummy data (performance round, October 2026):
//   - a room with 600 chat messages shows the newest 500 with "Load earlier messages";
//   - a new message is added to the feed without rebuilding it, and the live updates after it
//     carry only what is new (a few KB instead of every message);
//   - "Load earlier messages" adds the older ones above, until none are left;
//   - once the viewer is signed out the live updates stop (one reload, then nothing);
//   - a clock 3 minutes ahead never reloads the match room in a loop, and a clock 40 days ahead
//     never reloads the Shop in a loop (both count from the server's time).
// Needs playwright-core and a Chromium (PW_CHROMIUM or /opt/pw-browsers).
//   node scripts/perf/live-feed.js
const fs = require('fs');
const path = require('path');
const assert = require('assert/strict');
const { sandbox, startServer, stopServer, randomPort } = require('./harness');

const { chromium, exe } = require('./browser')('live feed check');

let checks = 0;
const check = async (name, fn) => {
  try { await fn(); } catch (err) { err.message = name + ': ' + err.message; throw err; }
  checks++;
};

(async () => {
  const box = sandbox('pf-livefeed-');
  process.on('exit', box.cleanup);
  const { db, sessions, ids } = require(path.join(__dirname, '..', '..', 'preview', 'seed.js'))(box.dir);
  const match = db.matches.find((m) => m.id === ids.live1v1);
  const players = [match.creatorId, match.joinerId].filter(Boolean);
  const t0 = Date.now() - 3600000;
  match.chat = match.chat || [];
  const base0 = match.chat.length;
  for (let i = 0; i < 600; i++) match.chat.push({ id: 'mmsg_lf' + String(i).padStart(4, '0'), userId: players[i % players.length], content: 'old message ' + i, createdAt: new Date(t0 + i * 1000).toISOString() });
  // Results open in 2 minutes, so the host's room has its unlock timer.
  match.resultAvailableAt = new Date(Date.now() + 2 * 60000).toISOString();
  fs.writeFileSync(box.dbFile, JSON.stringify(db));
  const port = randomPort(), base = 'http://127.0.0.1:' + port;
  const server = await startServer(box.dir, port, { TOKENBLOX_SANDBOX: '1', TESTPAY_WEBHOOK_SECRET: 'live-feed-secret-0123456789abcdef', PF_TEST_NO_COOLDOWNS: '1' });
  const browser = await chromium.launch({ executablePath: exe, args: ['--no-sandbox'] });
  const errors = [];
  const open = async (who, { shiftMs = 0 } = {}) => {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    if (who) await ctx.addCookies([{ name: 'pf_session', value: sessions[who], url: base }]);
    const page = await ctx.newPage();
    page.on('pageerror', (e) => errors.push(who + ': ' + e.message));
    if (shiftMs) await page.addInitScript((s) => { const D = Date, n = D.now; Date.now = () => n.call(D) + s; window.Date = class extends D { constructor(...a) { if (a.length) super(...a); else super(n.call(D) + s); } static now() { return n.call(D) + s; } }; }, shiftMs);
    let loads = 0;
    page.on('load', () => { loads++; }); // full page loads only (address changes in place do not count)
    return { ctx, page, loads: () => loads };
  };
  const roomUrl = base + '/matches/' + match.id;
  try {
    const staff = await open('admin');
    const live = [];
    staff.page.on('response', async (r) => { if (r.url().includes('/live')) live.push({ url: r.url(), status: r.status(), bytes: (await r.body().catch(() => Buffer.alloc(0))).length }); });
    await staff.page.goto(roomUrl);
    const count = () => staff.page.evaluate(() => document.querySelectorAll('#matchFeed .match-chat-message').length);
    await check('a long chat shows the newest 500 messages with Load earlier', async () => {
      assert.equal(await count(), 500);
      assert.equal(await staff.page.locator('[data-feed-earlier]').count(), 1);
      assert.equal(await staff.page.evaluate(() => document.querySelector('#matchFeed .match-chat-message p').textContent), 'old message 100');
    });
    await staff.page.evaluate(() => { document.querySelector('#matchFeed .match-chat-message').__kept = 1; });
    const poster = await open('player');
    await poster.page.goto(roomUrl);
    const sent = await poster.page.evaluate(() => fetch(location.pathname + '/chat', { method: 'POST', body: new URLSearchParams({ message: 'a brand new message' }) }).then((r) => r.status));
    assert.ok(sent < 400, 'the message was sent: ' + sent);
    await staff.page.waitForFunction(() => [...document.querySelectorAll('#matchFeed .match-chat-message p')].some((p) => p.textContent === 'a brand new message'), null, { timeout: 15000 });
    await check('the new message is added without rebuilding the feed', async () => {
      assert.equal(await count(), 501);
      assert.equal(await staff.page.evaluate(() => Boolean(document.querySelector('#matchFeed .match-chat-message').__kept)), true);
      assert.equal(await staff.page.evaluate(() => [...document.querySelectorAll('#matchFeed .match-chat-message p')].pop().textContent), 'a brand new message');
    });
    await staff.page.waitForTimeout(3000);
    await check('the live updates ask from where the page is and carry only what is new', async () => {
      const last = live.filter((x) => x.status === 200).slice(-2);
      assert.ok(last.length === 2 && last.every((x) => /[?&]ev=\d+&ch=\d+/.test(x.url)), JSON.stringify(last));
      assert.ok(last.every((x) => x.bytes < 4000), 'bytes ' + last.map((x) => x.bytes).join(', '));
    });
    await staff.page.click('[data-feed-earlier]');
    await staff.page.waitForFunction(() => document.querySelectorAll('#matchFeed .match-chat-message').length === Number(document.getElementById('matchFeed').dataset.chTotal), null, { timeout: 10000 });
    await check('Load earlier adds the older messages above, then is gone', async () => {
      assert.equal(await count(), 600 + base0 + 1);
      assert.ok(await staff.page.evaluate(() => [...document.querySelectorAll('#matchFeed .match-chat-message p')].some((p) => p.textContent === 'old message 0')));
      assert.equal(await staff.page.locator('[data-feed-earlier]').count(), 0);
      assert.equal(await staff.page.evaluate(() => Boolean([...document.querySelectorAll('#matchFeed .match-chat-message')].find((n) => n.__kept))), true);
    });

    // Signed out: one reload, then no more live updates.
    await staff.ctx.clearCookies();
    await staff.page.waitForTimeout(4000);
    const after = live.length, loadsAfter = staff.loads();
    await staff.page.waitForTimeout(7000);
    await check('signed out, the live updates stop after one reload', async () => {
      assert.equal(live.length, after, 'live requests after sign-out: ' + JSON.stringify(live.slice(after)));
      assert.equal(staff.loads(), loadsAfter);
      assert.ok(loadsAfter <= 2, 'loads ' + loadsAfter);
    });

    // Wrong clocks.
    const host = await open('player', { shiftMs: 3 * 60000 });
    await host.page.goto(roomUrl);
    await host.page.waitForTimeout(6000);
    await check('a clock 3 minutes ahead never reloads the match room in a loop', async () => assert.equal(host.loads(), 1));
    const shop = await open('player', { shiftMs: 40 * 86400000 });
    await shop.page.goto(base + '/shop');
    await shop.page.waitForTimeout(6000);
    await check('a clock 40 days ahead never reloads the Shop in a loop', async () => {
      assert.equal(shop.loads(), 1);
      const left = await shop.page.evaluate(() => [...document.querySelectorAll('.shop-timer [data-t]')].map((b) => b.textContent).join(':'));
      assert.notEqual(left, '00:00:00', 'the timer shows the server\'s time left');
    });
    await check('no page errors', async () => assert.deepEqual(errors, []));
    for (const t of [staff, poster, host, shop]) await t.ctx.close();
  } finally {
    await browser.close();
    await stopServer(server);
  }
  console.log('live feed check passed (' + checks + ' checks)');
  process.exit(0);
})().catch((err) => { console.error('live feed check FAILED:', err.stack || err.message); process.exit(1); });
