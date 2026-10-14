'use strict';
// Match room chat dock and opponent-join sound (public/app.js) in a real browser (Chromium).
// It loads the site's app.js into a small room page and checks:
//   - the chat dock is open when a room opens, the arrow collapses and reopens it, the choice
//     holds for that match after a refresh and the next match opens with the chat open again;
//   - the join sound is silent until the person used the page (autoplay rules) and plays after;
//   - a page that is not a player's match room never prepares any sound;
//   - pfNewJoin reports a join only once, never one the page already showed, never other events,
//     and never in a room without data-join-sound.
// Then, on the real server with the preview dummy data, a free 1v1 match:
//   - the room renders the dock with the arrow; folded on desktop it is a slim rail and the room
//     gets the width; folded on a phone it is its title bar; the chat keeps its place while the
//     room's main column scrolls;
//   - when the opponent joins, the host's open room plays the sound once, and never again after the
//     reload that follows or a refresh; a watcher's room has no sound;
//   - when both players are Ready, the chat shows one start banner, also after a refresh.
// Needs playwright-core and a Chromium (PW_CHROMIUM or /opt/pw-browsers).
//   node scripts/perf/match-chat.js
const fs = require('fs');
const path = require('path');
const assert = require('assert/strict');
const { sandbox, startServer, stopServer, randomPort } = require('./harness');

const { chromium, exe } = require('./browser')('match chat check');

const appJs = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'app.js'), 'utf8');
const room = (id, { sound = true, seen = '' } = {}) => `<!doctype html><html><head><meta charset="utf-8"></head><body>
<main class="app-shell mr" data-chat-dock="${id}"${sound ? ` data-join-sound data-join-seen="${seen}"` : ''}>
  <aside class="panel mr-chat"><button type="button" data-chat-toggle aria-expanded="true">Chat</button>
  <div class="match-feed" id="matchFeed" style="height:60px;overflow:auto">${'<p>line</p>'.repeat(40)}</div></aside>
  <button type="button" id="elsewhere">Somewhere else</button>
</main><script src="/app.js"></script></body></html>`;
const pages = {
  '/matches/mat_a': room('mat_a', { seen: 'evt_old' }),
  '/matches/mat_b': room('mat_b'),
  '/matches/mat_watch': room('mat_watch', { sound: false }),
  '/wallet': '<!doctype html><html><body><button id="elsewhere">Wallet</button><script src="/app.js"></script></body></html>'
};

let checks = 0;
const check = async (name, fn) => { await fn(); checks++; };

(async () => {
  const browser = await chromium.launch({ executablePath: exe, args: ['--no-sandbox'] });
  try {
    const page = await (await browser.newContext()).newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    // Count AudioContexts made, so we know when the page prepares sound.
    await page.addInitScript(() => {
      const AC = window.AudioContext;
      window.__audioContexts = 0;
      window.AudioContext = class extends AC { constructor(...a) { super(...a); window.__audioContexts++; } };
    });
    await page.route('http://pf.test/**', (r) => {
      const p = new URL(r.request().url()).pathname;
      if (p === '/app.js') return r.fulfill({ contentType: 'text/javascript', body: appJs });
      return r.fulfill({ contentType: 'text/html', body: pages[p] || '<!doctype html><p>404</p>' });
    });
    const state = () => page.evaluate(() => {
      const r = document.querySelector('[data-chat-dock]'), b = document.querySelector('[data-chat-toggle]'), f = document.getElementById('matchFeed');
      return { collapsed: r.classList.contains('chat-collapsed'), expanded: b.getAttribute('aria-expanded'), atBottom: f.scrollHeight - f.scrollTop - f.clientHeight < 2 };
    });

    await page.goto('http://pf.test/matches/mat_a');
    await check('the chat is open when a room opens', async () => { const s = await state(); assert.equal(s.collapsed, false); assert.equal(s.expanded, 'true'); });
    await check('the sound is silent before the person used the page', async () => {
      assert.equal(await page.evaluate(() => window.pfJoinSound()), false);
      assert.equal(await page.evaluate(() => window.__audioContexts), 0);
    });
    await page.click('[data-chat-toggle]');
    await check('the arrow collapses the chat', async () => { const s = await state(); assert.equal(s.collapsed, true); assert.equal(s.expanded, 'false'); });
    await page.reload();
    await check('a refresh keeps it collapsed for this match', async () => assert.equal((await state()).collapsed, true));
    await page.goto('http://pf.test/matches/mat_b');
    await check('another match opens with the chat open', async () => assert.equal((await state()).collapsed, false));
    await page.goto('http://pf.test/matches/mat_a');
    await page.evaluate(() => { document.getElementById('matchFeed').scrollTop = 0; });
    await page.click('[data-chat-toggle]');
    await check('the arrow reopens it, with the newest messages in view', async () => { const s = await state(); assert.equal(s.collapsed, false); assert.equal(s.expanded, 'true'); assert.equal(s.atBottom, true); });

    await check('after a press in the room the join sound plays', async () => {
      await page.click('#elsewhere');
      await page.waitForFunction(() => window.__audioContexts === 1);
      assert.equal(await page.evaluate(async () => { for (let i = 0; i < 20 && !window.pfJoinSound(); i++) await new Promise((r) => setTimeout(r, 50)); return window.pfJoinSound(); }), true);
      await page.click('#elsewhere');
      assert.equal(await page.evaluate(() => window.__audioContexts), 1, 'one AudioContext per page');
    });
    await check('a join is reported once, never one the page showed, never other events', async () => {
      const r = await page.evaluate(() => {
        const room = document.querySelector('[data-chat-dock]');
        return [
          window.pfNewJoin(room, [{ id: 'evt_old', type: 'joined' }]),
          window.pfNewJoin(room, [{ id: 'evt_x', type: 'ready' }, { id: 'evt_y', type: 'started' }]),
          window.pfNewJoin(room, [{ id: 'evt_old', type: 'joined' }, { id: 'evt_new', type: 'joined' }]),
          window.pfNewJoin(room, [{ id: 'evt_new', type: 'joined' }]),
          window.pfNewJoin(room, null)
        ];
      });
      assert.deepEqual(r, [false, false, true, false, false]);
    });

    await page.goto('http://pf.test/matches/mat_watch');
    await check('a watcher (no data-join-sound) gets no sound and no join reports', async () => {
      await page.click('#elsewhere');
      assert.equal(await page.evaluate(() => window.__audioContexts), 0);
      assert.equal(await page.evaluate(() => window.pfNewJoin(document.querySelector('[data-chat-dock]'), [{ id: 'e1', type: 'joined' }])), false);
    });
    await page.goto('http://pf.test/wallet');
    await check('other pages never prepare sound', async () => {
      await page.click('#elsewhere');
      assert.equal(await page.evaluate(() => window.__audioContexts), 0);
    });
    await check('no page errors', async () => assert.deepEqual(errors, []));
    await realRoom(browser);
  } finally {
    await browser.close();
  }
  console.log('match chat check passed (' + checks + ' checks: chat dock open by default, collapse, reopen, per match; join sound silent until used, one-time joins, watchers and other pages silent; the real room: dock, rail, phone bar, fixed chat, one join sound, one start banner)');
})().catch((err) => { console.error('match chat check FAILED:', err.stack || err.message); process.exit(1); });
async function realRoom(browser) {
  const box = sandbox('pf-matchchat-');
  process.on('exit', box.cleanup);
  const { db, sessions, ids } = require(path.join(__dirname, '..', '..', 'preview', 'seed.js'))(box.dir);
  const { _test } = require(path.join(box.dir, 'lib', 'v9.js'));
  const host = db.users.find((u) => u.id === ids.vortex.id);
  // Both players already sit in other matches of the dummy data; VIP lets them play several at once.
  for (const u of [host, db.users.find((x) => x.id === ids.jinx.id)]) u.vipUntil = new Date(Date.now() + 10 * 86400000).toISOString();
  const made = _test.createMatch(db, host, { mode: '1v1', region: 'EU', ruleset: 'Standard', firstTo: 5, entryPreset: 'free', platformPreference: 'both', visibility: 'public', spectatorVisible: '1' });
  assert.ok(made.match && made.match.free, 'a free match for the test: ' + (made.error || ''));
  const matchId = made.match.id;
  fs.writeFileSync(box.dbFile, JSON.stringify(db));
  const port = randomPort(), base = 'http://127.0.0.1:' + port;
  const server = await startServer(box.dir, port, { TOKENBLOX_SANDBOX: '1', TESTPAY_WEBHOOK_SECRET: 'match-chat-secret-0123456789abcdef', PF_TEST_NO_COOLDOWNS: '1' });
  const read = () => JSON.parse(fs.readFileSync(box.dbFile, 'utf8')).matches.find((m) => m.id === matchId);
  const open = async (who, device = { viewport: { width: 1440, height: 900 } }) => {
    const ctx = await browser.newContext(device);
    await ctx.addCookies([{ name: 'pf_session', value: sessions[who], url: base }]);
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    // Count the sounds played across reloads of this tab.
    await page.addInitScript(() => {
      Object.defineProperty(window, 'pfJoinSound', { configurable: true, set(fn) { window.__joinSound = fn; }, get() { return () => { const ok = window.__joinSound(); if (ok) sessionStorage.setItem('joinPlays', String(Number(sessionStorage.getItem('joinPlays') || 0) + 1)); return ok; }; } });
    });
    return { ctx, page, errors };
  };
  const plays = (page) => page.evaluate(() => Number(sessionStorage.getItem('joinPlays') || 0));
  try {
    // Desktop layout with the dock.
    const hostTab = await open('player');
    const page = hostTab.page;
    await page.goto(base + '/matches/' + ids.live1v1);
    await check('the room has the chat dock with its arrow, open', async () => {
      const r = await page.evaluate(() => { const c = document.querySelector('aside.mr-chat[data-chat-dock]'); return c && { open: !c.classList.contains('chat-collapsed'), toggle: Boolean(c.querySelector('[data-chat-toggle][aria-expanded="true"]')), w: c.getBoundingClientRect().width }; });
      assert.ok(r && r.open && r.toggle && r.w > 250, JSON.stringify(r));
    });
    await check('the chat keeps its place while the room scrolls', async () => {
      const r = await page.evaluate(() => { const c = document.querySelector('.mr-chat'), main = document.querySelector('.mr-main'); const before = c.getBoundingClientRect().top; main.scrollTop = main.scrollHeight; window.scrollTo(0, document.body.scrollHeight); return { before, after: c.getBoundingClientRect().top, scrolled: main.scrollTop }; });
      assert.equal(Math.round(r.after), Math.round(r.before), JSON.stringify(r));
    });
    await page.click('[data-chat-toggle]');
    await check('folded on desktop it is a slim rail and the room gets the width', async () => {
      const r = await page.evaluate(() => { const c = document.querySelector('.mr-chat'), t = c.querySelector('[data-chat-toggle]').getBoundingClientRect(); return { w: c.getBoundingClientRect().width, main: document.querySelector('.mr-main').getBoundingClientRect().width, tw: t.width, th: t.height, sideways: document.documentElement.scrollWidth - innerWidth }; });
      assert.ok(r.w <= 60 && r.main > 1000 && r.tw >= 32 && r.th >= 32 && r.sideways <= 0, JSON.stringify(r));
    });
    await page.click('[data-chat-toggle]');
    const phone = await open('player', { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    await phone.page.goto(base + '/matches/' + ids.live1v1);
    await phone.page.locator('[data-chat-toggle]').scrollIntoViewIfNeeded();
    await phone.page.locator('[data-chat-toggle]').tap();
    await check('folded on a phone it is its title bar, nothing sideways', async () => {
      const r = await phone.page.evaluate(() => { const c = document.querySelector('.mr-chat'); return { h: c.getBoundingClientRect().height, feed: Boolean(c.querySelector('#matchFeed')?.offsetParent), title: Boolean(c.querySelector('.mr-chat-title')?.offsetParent), sideways: document.documentElement.scrollWidth - innerWidth }; });
      assert.ok(r.h < 120 && !r.feed && r.title && r.sideways <= 0, JSON.stringify(r));
    });
    await phone.ctx.close();

    // The opponent joins: the host's open room plays the sound once.
    await page.goto(base + '/matches/' + matchId);
    await page.click('.mr-chat-title h3'); // the player used the page (browsers allow sound only after that)
    await check('the host room is marked for the join sound', async () => assert.equal(await page.evaluate(() => document.querySelector('[data-chat-dock]').hasAttribute('data-join-sound')), true));
    const rival = await open('rival');
    await rival.page.goto(base + '/matches/' + matchId);
    await rival.page.click('button[type=submit][form="matchJoinForm"], form.match-join-form button[type=submit]');
    await rival.page.waitForURL(/\/matches\//);
    await check('the opponent joined', async () => assert.equal(read().status, 'ready'));
    await page.waitForFunction(() => Number(sessionStorage.getItem('joinPlays') || 0) >= 1, null, { timeout: 15000 });
    await page.waitForLoadState('load');
    await page.waitForTimeout(6000); // two more polls after the reload
    await check('the host heard the join once, not again after the reload', async () => assert.equal(await plays(page), 1));
    await page.reload();
    await page.waitForTimeout(3000);
    await check('a refresh plays nothing', async () => assert.equal(await plays(page), 1));
    await check('the opponent, who joined, heard nothing', async () => assert.equal(await plays(rival.page), 0));
    const watcher = await open('admin');
    await watcher.page.goto(base + '/matches/' + matchId);
    await check('a watcher\'s room has no join sound', async () => assert.equal(await watcher.page.evaluate(() => document.querySelector('[data-chat-dock]')?.hasAttribute('data-join-sound')), false));

    // Both Ready: one start banner.
    for (const tab of [hostTab, rival]) {
      await tab.page.goto(base + '/matches/' + matchId);
      await tab.page.click('form[action$="/ready"] button[type=submit]');
      await tab.page.waitForLoadState('load');
    }
    await check('the match started', async () => { const m = read(); assert.equal(m.status, 'active'); assert.equal(m.events.filter((e) => e.type === 'started').length, 1); });
    const START = "The match has started. You have 7 minutes to join the host's Roblox server. Failure to join within this period may result in a forfeit after staff review.";
    const banners = (p) => p.evaluate(() => [...document.querySelectorAll('.match-system-event.start')].map((e) => e.querySelector('p')?.textContent));
    await page.goto(base + '/matches/' + matchId);
    await check('the chat shows one start banner with the owner\'s wording', async () => assert.deepEqual(await banners(page), [START]));
    await page.waitForTimeout(3000);
    await page.reload();
    await check('still one after the live updates and a refresh', async () => { assert.deepEqual(await banners(page), [START]); assert.equal(read().events.filter((e) => e.type === 'started').length, 1); });
    await check('no page errors in the rooms', async () => assert.deepEqual([...hostTab.errors, ...rival.errors, ...watcher.errors], []));
    for (const t of [hostTab, rival, watcher]) await t.ctx.close();
  } finally {
    await stopServer(server);
  }
}