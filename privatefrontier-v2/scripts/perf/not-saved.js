'use strict';
// "Not saved, please try again" in a real browser (Chromium) on the real server with the preview
// dummy data (group commit, October 2026). When the server could not save an action it answers
// 503 (nothing was kept):
//   - a fetch POST (the player marker; the tip uses the same helper) is sent once more after the
//     Retry-After pause and then succeeds; without Retry-After it is not repeated;
//   - a form POST gets html.notSavedPage, whose "Go back and try again" goes back in history to
//     the form (what was typed is kept where the browser restores it) with its button usable.
// Needs playwright-core and a Chromium (PW_CHROMIUM or /opt/pw-browsers).
//   node scripts/perf/not-saved.js
const fs = require('fs');
const path = require('path');
const assert = require('assert/strict');
const { sandbox, startServer, stopServer, randomPort } = require('./harness');

const { chromium, exe } = require('./browser')('not-saved check');

let checks = 0;
const check = async (name, fn) => {
  try { await fn(); } catch (err) { err.message = name + ': ' + err.message; throw err; }
  checks++;
};

(async () => {
  const box = sandbox('pf-notsaved-');
  process.on('exit', box.cleanup);
  const { db, sessions, ids } = require(path.join(__dirname, '..', '..', 'preview', 'seed.js'))(box.dir);
  fs.writeFileSync(box.dbFile, JSON.stringify(db));
  const rival = db.users.find((u) => u.id === ids.jinx.id);
  const player = db.users.find((u) => u.id === ids.vortex.id);
  const port = randomPort(), base = 'http://127.0.0.1:' + port;
  const server = await startServer(box.dir, port, { TOKENBLOX_SANDBOX: '1', TESTPAY_WEBHOOK_SECRET: 'not-saved-secret-0123456789abcdef', PF_TEST_NO_COOLDOWNS: '1' });
  const browser = await chromium.launch({ executablePath: exe, args: ['--no-sandbox'] });
  const errors = [];
  try {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await ctx.addCookies([{ name: 'pf_session', value: sessions.player, url: base }]);
    const page = await ctx.newPage();
    page.on('pageerror', (e) => errors.push(e.message));

    // 1. The marker: first answer 503 with Retry-After: 1, then the real server.
    let calls = 0, mode = 'retry';
    await page.route('**/players/*/marker', (route) => {
      calls++;
      if (calls === 1 && mode !== 'pass') return route.fulfill({ status: 503, headers: mode === 'retry' ? { 'retry-after': '1' } : {}, contentType: 'application/json', body: '{"message":"Not saved"}' });
      return route.continue();
    });
    const openCard = async () => {
      await page.goto(base + '/leaderboard');
      await page.evaluate((name) => { const a = document.createElement('a'); a.href = '/players/' + name; a.id = 'cardLink'; a.textContent = name; document.querySelector('main').prepend(a); }, rival.username);
      await page.click('#cardLink');
      await page.waitForSelector('[data-mark]', { timeout: 10000 });
    };
    await openCard();
    const wasOn = await page.evaluate(() => document.querySelector('[data-mark]').classList.contains('on'));
    const started = Date.now();
    await page.click('[data-mark]');
    await page.waitForFunction((on) => document.querySelector('[data-mark]').classList.contains('on') !== on, wasOn, { timeout: 10000 });
    await check('a 503 with Retry-After is sent once more after the pause and then succeeds', async () => {
      assert.equal(calls, 2);
      assert.ok(Date.now() - started >= 900, 'waited for Retry-After');
    });
    await check('the second send really saved the marker', async () => {
      const marked = (JSON.parse(fs.readFileSync(box.dbFile, 'utf8')).playerMarkers || []).some((x) => x.ownerUserId === player.id && x.targetUserId === rival.id);
      assert.equal(marked, !wasOn, 'the marker changed on the server');
    });

    calls = 0; mode = 'plain';
    await openCard();
    const before = await page.evaluate(() => document.querySelector('[data-mark]').classList.contains('on'));
    await page.click('[data-mark]');
    await page.waitForTimeout(2500);
    await check('a 503 without Retry-After is not repeated and the button stays as it was', async () => {
      assert.equal(calls, 1);
      assert.equal(await page.evaluate(() => document.querySelector('[data-mark]').classList.contains('on')), before);
    });
    await page.unroute('**/players/*/marker');

    // 2. A form POST whose save failed gets the not-saved page; Go back returns to the form.
    const html = require(path.join(box.dir, 'lib', 'html.js'));
    const csp = require(path.join(box.dir, 'lib', 'csp.js'));
    const notSaved = html.notSavedPage({ user: player, back: '/support' });
    assert.ok(/data-history-back/.test(notSaved) && /href="\/support"/.test(notSaved), 'the page links back to the form');
    await page.route('**/support', (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      const nonce = 'test' + Date.now();
      return route.fulfill({ status: 503, headers: { 'retry-after': '1', 'content-type': 'text/html; charset=utf-8' }, body: notSaved.split(csp.CSP_MARK || '__no_mark__').join(nonce) });
    });
    await page.goto(base + '/support');
    const form = await page.evaluateHandle(() => [...document.querySelectorAll('form[method=post]')].find((f) => f.querySelector('textarea')));
    assert.ok(await form.evaluate((f) => Boolean(f)), 'the Support page has a form with a message box');
    await form.evaluate((f) => { f.setAttribute('action', '/support'); f.querySelector('textarea').value = 'my half-written report'; f.querySelectorAll('[required]').forEach((x) => x.removeAttribute('required')); });
    await Promise.all([page.waitForNavigation(), form.evaluate((f) => HTMLFormElement.prototype.submit.call(f))]);
    await check('the failed save shows the not-saved page', async () => {
      assert.equal(await page.locator('h1').first().textContent(), 'Not saved, please try again');
      assert.equal(await page.locator('[data-history-back]').count(), 1);
    });
    await Promise.all([page.waitForURL(/\/support$/), page.click('[data-history-back]')]);
    await page.waitForLoadState('load');
    await check('Go back returns to the form with a usable button', async () => {
      assert.equal(new URL(page.url()).pathname, '/support');
      const disabled = await page.evaluate(() => [...document.querySelectorAll('form[method=post] button[type=submit]')].some((b) => b.disabled));
      assert.equal(disabled, false);
    });
    const kept = await page.evaluate(() => [...document.querySelectorAll('form[method=post] textarea')].some((t) => t.value === 'my half-written report'));
    console.log('  (typed text kept after Go back: ' + kept + ')');
    await check('no page errors', async () => assert.deepEqual(errors, []));
    await ctx.close();
  } finally {
    await browser.close();
    await stopServer(server);
  }
  console.log('not-saved check passed (' + checks + ' checks)');
  process.exit(0);
})().catch((err) => { console.error('not-saved check FAILED:', err.stack || err.message); process.exit(1); });
