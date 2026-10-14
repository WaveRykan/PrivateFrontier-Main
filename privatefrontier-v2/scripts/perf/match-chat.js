'use strict';
// Match room chat dock and opponent-join sound (public/app.js) in a real browser (Chromium).
// It loads the site's app.js into a small room page and checks:
//   - the chat dock is open when a room opens, the arrow collapses and reopens it, the choice
//     holds for that match after a refresh and the next match opens with the chat open again;
//   - the join sound is silent until the person used the page (autoplay rules) and plays after;
//   - a page that is not a player's match room never prepares any sound;
//   - pfNewJoin reports a join only once, never one the page already showed, never other events,
//     and never in a room without data-join-sound.
// Needs playwright-core and a Chromium (PW_CHROMIUM or /opt/pw-browsers).
//   node scripts/perf/match-chat.js
const fs = require('fs');
const path = require('path');
const assert = require('assert/strict');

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
  } finally {
    await browser.close();
  }
  console.log('match chat check passed (' + checks + ' checks: chat dock open by default, collapse, reopen, per match; join sound silent until used, one-time joins, watchers and other pages silent)');
})().catch((err) => { console.error('match chat check FAILED:', err.stack || err.message); process.exit(1); });
