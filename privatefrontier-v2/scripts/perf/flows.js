'use strict';
// Browser checks of whole player flows that unit tests cannot see (October 2026 integration):
//   A. Wallet → Buy → Choose payment method, as the owner in the NOWPayments live test:
//      - Card and Crypto (NOWPayments) are separate groups; Card shows "Soon" and is visibly unavailable while
//        Token sales are closed, and stays disabled (the double-submit guard never re-enables it)
//      - Bitcoin and USDT really open NOWPayments' payment page (the browser's Content Security Policy
//        lets the form continue to nowpayments.io)
//      - when the browser refuses a payment page, the pop-up says so at once, the option gets its
//        label back and can be pressed again, and the next choice is a new order (not a replay)
//   B. A player sees no Crypto option and cannot continue while sales are closed.
//   C. Match room: Join Server is visible without scrolling on a desktop and a phone.
// NOWPayments' API is a local stand-in, and the browser cannot reach nowpayments.io at all (its name does
// not resolve, no proxy): the check is that the browser sets off for the invoice address without
// refusing it. Nothing leaves the machine and no payment is made. Needs playwright-core and a Chromium (browser.js:
// skipped locally without them, a failure in CI or with PF_REQUIRE_BROWSER=1).
//
//   node scripts/perf/flows.js
const fs = require('fs');
const path = require('path');
const http = require('http');
const { sandbox, startServer, stopServer, randomPort } = require('./harness');

const { chromium, exe } = require('./browser')('flow check');

const DAY = 86400000;
const person = (n, username, extra = {}) => ({ id: 'usr_00000000000000' + String(n).padStart(2, '0'), username, displayName: username, discordId: '93000000000000' + String(n).padStart(4, '0'), accountStanding: 'good', connections: { roblox: { connected: true, userId: String(77000 + n), username: username + 'RBX' } }, onboarding: { completedAt: new Date(Date.now() - 30 * DAY).toISOString() }, notificationPreferences: {}, createdAt: new Date(Date.now() - 40 * DAY).toISOString(), ...extra });

(async () => {
  let checks = 0;
  const problems = [];
  const expect = (ok, text) => { checks++; if (!ok) problems.push(text); };
  // nowpayments.io never resolves and no proxy is used, so a checkout cannot reach the real site
  // (route() does not see the redirects a form submit follows).
  const browser = await chromium.launch({ executablePath: exe, args: ['--no-proxy-server', '--host-resolver-rules=MAP nowpayments.io ~NOTFOUND, MAP *.nowpayments.io ~NOTFOUND'] });

  // ---------------- A + B. Checkout ----------------
  {
    const API_KEY = 'flows-np-key-0123456789abcdef', IPN = 'flows-np-ipn-0123456789abcdef';
    const EDGE = 'flows-edge-secret-0123456789abcdef';
    const box = sandbox('pf-flows-pay-');
    process.on('exit', box.cleanup);
    const store = require(path.join(box.dir, 'lib', 'store.js'));
    const auth = require(path.join(box.dir, 'lib', 'auth.js'));
    const OWNER = person(1, 'Boss', { isAdmin: true, staffRole: 'owner', residency: { code: 'IL', setAt: new Date().toISOString() } });
    const PLAYER = person(11, 'Alpha', { residency: { code: 'IL', setAt: new Date().toISOString() } });
    const seed = store.defaultDb();
    seed.users.push(OWNER, PLAYER);
    store.normalizeDb(seed);
    seed.settings.finance = { ...(seed.settings.finance || {}), packages: [{ id: 'pkg_10', priceCents: 1000, tokens: 1000, bonusTokens: 0, active: true }] };
    seed.settings.countries = { byCountry: { IL: { token_purchase: true } } };
    const sessions = { owner: auth.createSession(seed, OWNER.id, { ip: '127.0.0.1', userAgent: 'flows' }), player: auth.createSession(seed, PLAYER.id, { ip: '127.0.0.1', userAgent: 'flows' }) };
    fs.writeFileSync(box.dbFile, JSON.stringify(seed));
    // NOWPayments' API stand-in (scripts/helpers/nowpayments-api.js): invoices and minimums.
    const stand = require('../helpers/nowpayments-api').npApi({ apiKey: API_KEY });
    const api = http.createServer((req, res) => { let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => { const [status, body] = stand.answer(req.method, new URL(req.url, 'http://x'), b ? JSON.parse(b) : null, req.headers); res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); }); });
    await new Promise((r) => api.listen(0, '127.0.0.1', r));
    const port = randomPort();
    const base = 'http://127.0.0.1:' + port;
    // No card provider is connected: the Card option is drawn as "Soon" and cannot be chosen.
    const server = await startServer(box.dir, port, { PF_TEST_NO_COOLDOWNS: '1', PUBLIC_URL: base, TRUST_PROXY: 'cloudflare', CF_EDGE_SECRET: EDGE, NOWPAYMENTS_API_KEY: API_KEY, NOWPAYMENTS_IPN_SECRET: IPN, NOWPAYMENTS_OWNER_TEST: '1', NOWPAYMENTS_BTC_ADDRESS: 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq', NOWPAYMENTS_USDT_ADDRESS: '0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359', NOWPAYMENTS_SOLANA_ADDRESS: '6SddU3JJ4SdjzbVAYxMnt2rtd7zT2cHvvPGNhQFAMK5J', NOWPAYMENTS_API_BASE: 'http://127.0.0.1:' + api.address().port + '/v1' });
    const orders = () => (JSON.parse(fs.readFileSync(box.dbFile, 'utf8')).finance?.orders || []).map((o) => ({ id: o.id, coin: o.cryptoCoin, provider: o.provider }));
    const open = async (who) => {
      const ctx = await browser.newContext({ viewport: { width: 1366, height: 860 }, extraHTTPHeaders: { 'cf-ipcountry': 'IL', 'x-tokenblox-edge': EDGE, 'cf-connecting-ip': '203.0.113.50' } });
      await ctx.addCookies([{ name: 'pf_session', value: sessions[who], url: base }]);
      const page = await ctx.newPage();
      // Every address the browser set off for, redirects included.
      const npHits = [];
      page.on('request', (r) => { if (/^https:\/\/([a-z0-9-]+\.)*nowpayments\.io\//.test(r.url())) npHits.push(r.url()); });
      const violations = [];
      await page.exposeFunction('__pfViolation', (v) => violations.push(v));
      await page.addInitScript(() => document.addEventListener('securitypolicyviolation', (e) => window.__pfViolation && window.__pfViolation(e.violatedDirective + ' ' + e.blockedURI)));
      const errors = [];
      page.on('pageerror', (e) => errors.push(String(e.message)));
      return { ctx, page, npHits, violations, errors };
    };
    const toChoose = async (page) => {
      await page.goto(base + '/wallet?buy=1');
      await page.locator('form[data-checkout] input[name=acceptTerms]').check();
      await page.locator('[data-pay-step]').click();
      await page.locator('[data-pay-choose]').waitFor({ state: 'visible' });
    };
    try {
      // A. The owner.
      const o = await open('owner');
      await toChoose(o.page);
      const card = o.page.locator('.pay-card button.pay-option');
      const cardInfo = await card.evaluate((b) => ({ disabled: b.disabled, aria: b.getAttribute('aria-disabled'), cursor: getComputedStyle(b).cursor, opacity: Number(getComputedStyle(b).opacity), group: b.closest('[role=group]')?.querySelector('b')?.textContent, text: b.innerText }));
      expect(cardInfo.disabled && cardInfo.aria === 'true' && cardInfo.cursor === 'not-allowed' && cardInfo.opacity < 0.7, 'Card looks unavailable while Token sales are closed: ' + JSON.stringify(cardInfo));
      expect(cardInfo.group === 'Card' && !/crypto/i.test(cardInfo.text) && /Soon/.test(cardInfo.text), 'Card is its own group, says Soon and never says crypto: ' + JSON.stringify(cardInfo));
      expect(await o.page.locator('.pay-card button.pay-option').evaluate((b) => !b.name && !b.value && b.type === 'button'), 'the Soon option sends nothing');
      const cryptoGroup = await o.page.locator('#payCryptoHead').innerText();
      expect(/Crypto/.test(cryptoGroup) && /NOWPayments/.test(cryptoGroup), 'Crypto (NOWPayments) has its own group: ' + cryptoGroup);
      const coins = await o.page.locator('button[value^="nowpayments:"]').evaluateAll((bs) => bs.map((b) => b.value.slice(12) + ' | ' + b.innerText.replace(/\s+/g, ' ').trim()));
      expect(JSON.stringify(coins) === JSON.stringify(['BTC | ₿ Bitcoin (BTC) Bitcoin network ›', 'USDT | ₮ Tether (USDT) on Ethereum Ethereum network (ERC-20) ›', 'SOL | ◎ Solana (SOL) Solana network ›', 'USDC_SOL | $ USD Coin (USDC) on Solana Solana network (SPL token) ›', 'USDT_SOL | ₮ Tether (USDT) on Solana Solana network (SPL token) ›']), 'all five crypto options, each named with its network: ' + JSON.stringify(coins));

      // A browser refusal: the server takes the order (and remembers the form's one-time key), but
      // the address the browser is sent to is one the page may not continue to.
      await o.page.route('**/wallet/buy', async (route) => { const r = await route.fetch({ maxRedirects: 0 }); await route.fulfill({ status: r.status(), headers: { location: 'https://refused.example/pay' } }); });
      await o.page.locator('button[value="nowpayments:BTC"]').click();
      const err = o.page.locator('form[data-checkout] .token-pop-error');
      await err.waitFor({ state: 'visible', timeout: 5000 }).catch(() => {});
      const afterBlock = await o.page.evaluate(() => { const b = document.querySelector('button[value="nowpayments:BTC"]'); const f = b.form; return { error: f.querySelector('.token-pop-error').hidden ? '' : f.querySelector('.token-pop-error').textContent, label: b.querySelector('.pay-option-text b').textContent, disabled: b.disabled, loading: b.classList.contains('is-loading') || b.classList.contains('is-busy'), pointer: getComputedStyle(b).pointerEvents, idem: Boolean(f.querySelector('input[name="_idem"]')), paying: f.classList.contains('is-paying') }; });
      // The pop-up cannot see the provider's side: it never claims anything was or was not paid,
      // and points to the player's orders before a retry.
      expect(/did not open the secure payment page/.test(afterBlock.error) && /Check your orders/.test(afterBlock.error) && !/charged|connection/i.test(afterBlock.error), 'a refused payment page is reported as such, at once, without a payment claim: ' + JSON.stringify(afterBlock));
      const ordersHref = await o.page.locator('form[data-checkout] .token-pop-error a').getAttribute('href').catch(() => null);
      expect(ordersHref === '/wallet/orders', 'the message links to the player\'s orders: ' + ordersHref);
      expect(afterBlock.label === 'Bitcoin (BTC)' && !afterBlock.loading && afterBlock.pointer !== 'none' && !afterBlock.paying, 'Bitcoin gets its label back and can be pressed again: ' + JSON.stringify(afterBlock));
      expect(!afterBlock.idem, 'the form drops its one-time key, so the next choice is a new request');
      await o.page.waitForTimeout(4500);
      expect(await card.evaluate((b) => b.disabled), 'Card is still disabled after the double-submit pause');
      expect(!(await o.page.locator('button[value="nowpayments:BTC"]').evaluate((b) => b.disabled)), 'Bitcoin is usable again after the pause');
      await o.page.unroute('**/wallet/buy');
      expect(orders().length === 1 && orders()[0].coin === 'BTC', 'the refused attempt left one BTC order: ' + JSON.stringify(orders()));
      // "Check your orders" shows that Bitcoin order as still waiting for payment.
      const list = await o.ctx.newPage();
      await list.goto(base + '/wallet/orders');
      const listText = await list.locator('main').innerText();
      expect(/Crypto \(NOWPayments\) · Bitcoin \(BTC\)/.test(listText) && /Waiting for payment/.test(listText) && (await list.locator('a[href^="/wallet/orders/ord_"]').count()) === 1, 'Your orders lists the Bitcoin order as waiting for payment: ' + listText.replace(/\s+/g, ' ').slice(0, 300));
      await list.close();

      // USDT after a failed Bitcoin attempt: a new USDT order, and NOWPayments' page opens.
      const toNp = (n) => o.page.waitForRequest((r) => /^https:\/\/nowpayments\.io\/payment\/\?iid=45/.test(r.url()) && o.npHits.length >= n, { timeout: 20000 }).then(() => true).catch(() => false);
      // The order page opens first: the price, its value in the coin and the fees the buyer pays on
      // top; "Continue to NOWPayments" then opens NOWPayments' page.
      const review = async (coinLabel) => {
        await o.page.waitForURL((u) => /\/wallet\/orders\/ord_[a-f0-9]{16}$/.test(String(u)), { timeout: 15000 }).catch(() => {});
        const text = (await o.page.locator('main').innerText().catch(() => '')).replace(/\s+/g, ' ');
        expect(/plus every fee/.test(text) && /Fees \(paid by you\)/.test(text) && /You get 10 Tokens/.test(text) && text.includes(coinLabel), coinLabel + ': the order page shows the price, the fees on top and the Tokens before paying: ' + text.slice(0, 400));
        await o.page.locator('a:has-text("Continue to NOWPayments to pay")').first().click();
      };
      const usdtGo = toNp(1);
      await o.page.locator('button[value="nowpayments:USDT"]').click();
      await review('Ethereum network (ERC-20)');
      expect(await usdtGo, 'USDT sets off for NOWPayments\' payment page: ' + o.npHits.join(' | '));
      // The address does not resolve here: wait for the browser's error page before moving on.
      await o.page.waitForURL((u) => !String(u).startsWith(base), { timeout: 15000 }).catch(() => {});
      await o.page.waitForLoadState().catch(() => {});
      expect(orders().length === 2 && orders()[1].coin === 'USDT', 'USDT made its own order (not a replay of Bitcoin): ' + JSON.stringify(orders()));

      // Bitcoin from a fresh pop-up opens NOWPayments too.
      await toChoose(o.page);
      const btcGo = toNp(2);
      await o.page.locator('button[value="nowpayments:BTC"]').click();
      await review('Bitcoin network');
      expect(await btcGo, 'Bitcoin sets off for NOWPayments\' payment page: ' + o.npHits.join(' | '));
      // Only the deliberate refusal above (Chrome reports it under the form's own address).
      expect(o.violations.filter((v) => /form-action/.test(v)).length === 1, 'the browser never refused NOWPayments: ' + o.violations.join(' | '));
      expect(o.npHits.length === 2 && o.npHits.every((u) => /^https:\/\/nowpayments\.io\/payment\/\?iid=45/.test(u)), 'exactly the two invoice addresses, nothing else of NOWPayments\': ' + o.npHits.join(' | '));
      expect(!o.errors.length, 'no page errors: ' + o.errors.join(' | '));
      await o.ctx.close();

      // B. A player.
      const p = await open('player');
      await p.page.goto(base + '/wallet?buy=1');
      expect(!(await p.page.locator('button[value^="nowpayments:"]').count()) && !(await p.page.locator('#payCryptoHead').count()), 'a player sees no Crypto option');
      const cont = p.page.locator('[data-pay-step]');
      expect(await cont.isDisabled() && /Not on sale yet/.test(await cont.innerText()), 'a player cannot continue while sales are closed');
      // A player's order list never shows another account's orders.
      await p.page.goto(base + '/wallet/orders');
      expect((await p.page.locator('a[href^="/wallet/orders/ord_"]').count()) === 0 && /not started any purchases/.test(await p.page.locator('main').innerText()), 'a player sees only their own orders (none)');
      await p.ctx.close();
    } finally {
      await stopServer(server);
      api.close();
    }
  }

  // ---------------- C. Join Server placement ----------------
  {
    const box = sandbox('pf-flows-room-');
    process.on('exit', box.cleanup);
    const { db, sessions, ids } = require(path.join(__dirname, '..', '..', 'preview', 'seed.js'))(box.dir);
    // The live match has a posted server link, as in a real match.
    const live = db.matches.find((m) => m.id === ids.live1v1);
    live.hostServerUrl = 'https://www.roblox.com/share?code=abc123def456&type=Server';
    live.hostServerSetAt = new Date().toISOString();
    fs.writeFileSync(box.dbFile, JSON.stringify(db));
    const port = randomPort();
    const base = 'http://127.0.0.1:' + port;
    const server = await startServer(box.dir, port, { TOKENBLOX_SANDBOX: '1', TESTPAY_WEBHOOK_SECRET: 'flows-check-secret-0123456789abcdef', PF_TEST_NO_COOLDOWNS: '1' });
    try {
      for (const [name, device] of [['desktop', { viewport: { width: 1440, height: 900 } }], ['laptop', { viewport: { width: 1280, height: 720 } }], ['tablet', { viewport: { width: 768, height: 1024 } }], ['phone', { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }]]) {
        const ctx = await browser.newContext(device);
        await ctx.addCookies([{ name: 'pf_session', value: sessions.player, url: base }]);
        const page = await ctx.newPage();
        for (const id of [ids.live1v1, ids.ready2v2]) {
          await page.goto(base + '/matches/' + id);
          const j = await page.evaluate(() => { const el = document.querySelector('.mr-join'); if (!el) return null; const btn = el.querySelector('.mr-join-btn'); const r = btn.getBoundingClientRect(); return { top: Math.round(r.top), bottom: Math.round(r.bottom), vh: innerHeight, link: btn.tagName === 'A' ? btn.getAttribute('href') : null, inTop: Boolean(el.closest('.mr-join-top')) }; });
          expect(j && j.inTop && j.bottom <= j.vh && j.top >= 0, name + ': Join Server is visible without scrolling in ' + id + ': ' + JSON.stringify(j));
          if (id === ids.live1v1) expect(j && j.link === 'https://www.roblox.com/share?code=abc123def456&type=Server', name + ': Join Server opens the posted server link: ' + JSON.stringify(j));
          // The site sidebar (with Get Tokens) stays beside the room on desktop and laptop; phones use the menu.
          // The room, the sidebar and the chat fit without sideways scrolling or a cut-off team card.
          const l = await page.evaluate(() => { const sb = document.querySelector('.sidebar'), r = sb && sb.getBoundingClientRect(), clipped = [...document.querySelectorAll('.mr-team, .mr-join-btn')].filter((e) => e.scrollWidth > e.clientWidth + 1).length; return { sidebar: Boolean(r && r.width > 0 && getComputedStyle(sb).display !== 'none'), getTokens: Boolean(sb && sb.querySelector('.sidebar-tokens, [href*="tokens"], [data-open-wallet], .get-tokens')) || /Get Tokens/.test(sb ? sb.textContent : ''), overflowX: document.documentElement.scrollWidth > innerWidth + 1, clipped }; });
          if (name === 'tablet') {
            // Worst case for the top bar beside the sidebar: a long name and a six-digit balance.
            const t = await page.evaluate(() => { const b = document.querySelector('.user-pill b'), bal = document.querySelector('.balance-pill'); if (b) b.textContent = 'AVeryLongRobloxName_RBX'; if (bal) { const n = [...bal.childNodes].reverse().find((c) => c.nodeType === 3 && c.textContent.trim()); if (n) n.textContent = ' 123456.7 Tokens'; else bal.append(' 123456.7 Tokens'); } const r = document.querySelector('.topbar-right').getBoundingClientRect(); return { right: Math.round(r.right), vw: innerWidth, scroll: document.documentElement.scrollWidth }; });
            expect(t.right <= t.vw && t.scroll <= t.vw + 1, name + ': the top bar fits beside the sidebar with a long name and a big balance in ' + id + ': ' + JSON.stringify(t));
          }
          if (name === 'phone') expect(l && !l.sidebar && !l.overflowX, name + ': phones keep the menu instead of the sidebar, no sideways scroll in ' + id + ': ' + JSON.stringify(l));
          else expect(l && l.sidebar && l.getTokens && !l.overflowX && !l.clipped, name + ': the sidebar with Get Tokens shows beside the room, nothing cut off, no sideways scroll in ' + id + ': ' + JSON.stringify(l));
        }
        await ctx.close();
      }
    } finally {
      await stopServer(server);
    }
  }

  await browser.close();
  if (problems.length) {
    console.error('TokenBlox flow check FAILED (' + problems.length + ' of ' + checks + '):\n - ' + problems.join('\n - '));
    process.exit(1);
  }
  console.log('TokenBlox flow check passed (' + checks + ' checks: checkout Card/Crypto, refused page, USDT after Bitcoin, player view, Join Server and the sidebar on desktop, laptop, tablet and phone)');
  process.exit(0);
})().catch((e) => { console.error('TokenBlox flow check FAILED:', e); process.exit(1); });
