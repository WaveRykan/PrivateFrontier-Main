'use strict';
// Match room live feed and the page timers against a player's wrong clock, in a real browser
// (Chromium) on the real server with the preview dummy data (performance round, October 2026):
//   - a room with 900 chat messages newer than its events shows the newest 500 with "Load earlier
//     messages", and the feed is always one unbroken stretch in time order (events never jump into
//     the middle of the chat history);
//   - a new message is added to the feed without rebuilding it, and the live updates after it
//     carry only what is new (a few KB instead of every message);
//   - "Load earlier messages" adds 200 older ones above each time, until none are left;
//   - once the viewer is signed out the live updates stop (one reload, then nothing), and a room
//     whose live updates are refused (403) while the page itself still loads reloads once, not in
//     a loop;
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
  // Time order: the match's events (2 h ago), its own chat (1.5 h ago), then 900 messages (from 1 h ago).
  const ago = (ms) => new Date(Date.now() - ms).toISOString();
  match.events = (match.events || []).map((e, k) => ({ ...e, createdAt: ago(2 * 3600000 - k * 1000) }));
  match.chat = (match.chat || []).map((c, k) => ({ ...c, createdAt: ago(1.5 * 3600000 - k * 1000) }));
  for (let i = 0; i < 900; i++) match.chat.push({ id: 'mmsg_lf' + String(i).padStart(4, '0'), userId: players[i % players.length], content: 'old message ' + i, createdAt: ago(3600000 - i * 1000) });
  // Every line of the feed in time order, as the page should show it (text of each line).
  const expected = [...match.events.map((e) => ({ t: e.createdAt, x: e.text || e.type })), ...match.chat.map((c) => ({ t: c.createdAt, x: c.content }))].sort((a, b) => a.t.localeCompare(b.t)).map((e) => e.x);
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
    const lines = () => staff.page.evaluate(() => [...document.querySelectorAll('#matchFeed > .match-system-event p, #matchFeed > .match-chat-message p')].map((p) => p.textContent));
    // The feed must be the newest stretch of the full history, in order, with nothing missing.
    const inOrder = async (all) => { const got = await lines(); assert.deepEqual(got, all.slice(all.length - got.length)); return got.length; };
    await check('a long chat shows the newest 500 messages with Load earlier, in time order', async () => {
      assert.equal(await count(), 500);
      assert.equal(await staff.page.locator('[data-feed-earlier]').count(), 1);
      assert.equal(await staff.page.evaluate(() => document.querySelector('#matchFeed .match-chat-message p').textContent), 'old message 400');
      assert.equal(await inOrder(expected), 500, 'only the newest 500 lines (the older events wait behind Load earlier)');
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
    const all = [...expected, 'a brand new message'];
    const earlier = async (want) => {
      const before = (await lines()).length;
      await staff.page.click('[data-feed-earlier]');
      await staff.page.waitForFunction((n) => document.querySelectorAll('#matchFeed > .match-system-event, #matchFeed > .match-chat-message').length >= n, Math.min(before + want, all.length), { timeout: 10000 });
    };
    await earlier(200);
    await check('Load earlier adds 200 older lines above, in order, and stays while more are left', async () => {
      assert.equal(await inOrder(all), 701);
      assert.equal(await staff.page.locator('[data-feed-earlier]').count(), 1);
    });
    await earlier(200);
    await earlier(200);
    await check('after the last round everything is shown in order and Load earlier is gone', async () => {
      assert.equal(await inOrder(all), all.length);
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

    // Live updates refused (403) while the page itself still loads: one reload, then quiet.
    const refused = await open('player');
    let refusedCalls = 0;
    await refused.page.route('**/live*', (r) => { refusedCalls++; return r.fulfill({ status: 403, contentType: 'application/json', body: '{"error":"forbidden"}' }); });
    await refused.page.goto(roomUrl);
    await refused.page.waitForTimeout(12000);
    await check('live updates refused with 403: one reload, then they stop', async () => {
      assert.equal(refused.loads(), 2, 'page loads');
      assert.equal(refusedCalls, 2, 'live requests');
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
    for (const t of [staff, poster, refused, host, shop]) await t.ctx.close();
  } finally {
    await browser.close();
    await stopServer(server);
  }
  console.log('live feed check passed (' + checks + ' checks)');
  process.exit(0);
})().catch((err) => { console.error('live feed check FAILED:', err.stack || err.message); process.exit(1); });
