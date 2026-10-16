'use strict';
// Browser checks of whole player flows that unit tests cannot see (October 2026 integration):
//   A. Wallet → Buy → Continue → choose a cryptocurrency, as the owner in the NOWPayments live test,
//      on a desktop and a phone:
//      - the step after Continue keeps Card (Soon, disabled, sends nothing) and Kinguin (Coming soon) as
//        before, and lists the five cryptocurrencies compactly
//      - choosing a cryptocurrency opens NOWPayments' page in the same tab, with no TokenBlox page in
//        between and no Content Security Policy refusal. nowpayments.io is a local HTTPS stand-in
//        that redirects like the real site: its invoice address with a trailing slash
//        (/payment/?iid=…) answers 301 to plain http, which the checkout form's form-action refuses
//        ("Your browser did not open the secure payment page"); the address TokenBlox sends
//        (/payment?iid=…) answers directly
//      - choosing the same package and coin again opens the same invoice; a package under
//        NOWPayments' minimum gets a short message and no payment page
//      - when the browser does refuse a payment page, the pop-up says so at once, the option gets its
//        label back and can be pressed again, and the next choice is a new order (not a replay)
//   B. A player sees no Crypto option and cannot continue while sales are closed.
//   C. Match room: Join Server is visible without scrolling on a desktop and a phone.
// NOWPayments' API is a local stand-in too. Nothing leaves the machine and no payment is made. Needs
// playwright-core, a Chromium (browser.js: skipped locally without them, a failure in CI or with
// PF_REQUIRE_BROWSER=1) and openssl (a throwaway certificate for the nowpayments.io stand-in).
//
//   node scripts/perf/flows.js
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const os = require('os');
const { execFileSync } = require('child_process');
const { sandbox, startServer, stopServer, randomPort } = require('./harness');

const { chromium, exe } = require('./browser')('flow check');

const DAY = 86400000;
const person = (n, username, extra = {}) => ({ id: 'usr_00000000000000' + String(n).padStart(2, '0'), username, displayName: username, discordId: '93000000000000' + String(n).padStart(4, '0'), accountStanding: 'good', connections: { roblox: { connected: true, userId: String(77000 + n), username: username + 'RBX' } }, onboarding: { completedAt: new Date(Date.now() - 30 * DAY).toISOString() }, notificationPreferences: {}, createdAt: new Date(Date.now() - 40 * DAY).toISOString(), ...extra });

(async () => {
  let checks = 0;
  const problems = [];
  const expect = (ok, text) => { checks++; if (!ok) problems.push(text); };
  // A local HTTPS stand-in for nowpayments.io (a throwaway self-signed certificate; only this test
  // browser ignores certificate errors). It answers like the real site (checked October 2026):
  // /payment/?iid=… → 301 to http://nowpayments.io/payment?iid=…, /payment?iid=… → the page.
  const certDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-flows-np-tls-'));
  process.on('exit', () => fs.rmSync(certDir, { recursive: true, force: true }));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', path.join(certDir, 'key.pem'), '-out', path.join(certDir, 'cert.pem'), '-days', '1', '-subj', '/CN=nowpayments.io', '-addext', 'subjectAltName=DNS:nowpayments.io,DNS:*.nowpayments.io'], { stdio: 'ignore' });
  const npPages = [];
  const npSite = https.createServer({ key: fs.readFileSync(path.join(certDir, 'key.pem')), cert: fs.readFileSync(path.join(certDir, 'cert.pem')) }, (req, res) => {
    const u = new URL(req.url, 'https://nowpayments.io');
    if (u.pathname === '/favicon.ico') { res.writeHead(404); return res.end(); }
    npPages.push(req.url);
    if (u.pathname.endsWith('/') && u.pathname !== '/') { res.writeHead(301, { location: 'http://nowpayments.io' + u.pathname.replace(/\/+$/, '') + u.search }); return res.end(); }
    res.writeHead(200, { 'content-type': 'text/html' }); res.end('<!doctype html><title>NOWPayments</title><h1>Invoice ' + u.searchParams.get('iid') + '</h1>');
  });
  await new Promise((r) => npSite.listen(0, '127.0.0.1', r));
  const NP = '127.0.0.1:' + npSite.address().port;
  const browser = await chromium.launch({ executablePath: exe, args: ['--no-proxy-server', '--ignore-certificate-errors', '--host-resolver-rules=MAP nowpayments.io ' + NP + ', MAP *.nowpayments.io ' + NP] });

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
    // The owner's package design: five packages (unchanged by the checkout).
    seed.settings.finance = { ...(seed.settings.finance || {}), packages: [{ id: 'tokenblox_5', priceCents: 599, tokens: 500, bonusTokens: 0, active: true }, { id: 'tokenblox_10', priceCents: 1299, tokens: 1000, bonusTokens: 0, active: true }, { id: 'tokenblox_20', priceCents: 2399, tokens: 2000, bonusTokens: 0, active: true }, { id: 'tokenblox_50', priceCents: 5699, tokens: 5000, bonusTokens: 0, active: true }, { id: 'tokenblox_100', priceCents: 11099, tokens: 10000, bonusTokens: 0, active: true }] };
    seed.settings.countries = { byCountry: { IL: { token_purchase: true } } };
    const sessions = { owner: auth.createSession(seed, OWNER.id, { ip: '127.0.0.1', userAgent: 'flows' }), player: auth.createSession(seed, PLAYER.id, { ip: '127.0.0.1', userAgent: 'flows' }) };
    fs.writeFileSync(box.dbFile, JSON.stringify(seed));
    // NOWPayments' API stand-in (scripts/helpers/nowpayments-api.js): invoices and minimums. Solana's
    // minimum is above the $5.99 package (like Bitcoin's real one), the others are $1.
    const stand = require('../helpers/nowpayments-api').npApi({ apiKey: API_KEY });
    stand.min.sol = 9.27;
    const api = http.createServer((req, res) => { let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => { const [status, body] = stand.answer(req.method, new URL(req.url, 'http://x'), b ? JSON.parse(b) : null, req.headers); res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); }); });
    await new Promise((r) => api.listen(0, '127.0.0.1', r));
    const port = randomPort();
    const base = 'http://127.0.0.1:' + port;
    // No card provider is connected: no Card option is shown.
    const server = await startServer(box.dir, port, { PF_TEST_NO_COOLDOWNS: '1', PUBLIC_URL: base, TRUST_PROXY: 'cloudflare', CF_EDGE_SECRET: EDGE, NOWPAYMENTS_API_KEY: API_KEY, NOWPAYMENTS_IPN_SECRET: IPN, NOWPAYMENTS_OWNER_TEST: '1', NOWPAYMENTS_BTC_ADDRESS: 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq', NOWPAYMENTS_USDT_ADDRESS: '0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359', NOWPAYMENTS_SOLANA_ADDRESS: '6SddU3JJ4SdjzbVAYxMnt2rtd7zT2cHvvPGNhQFAMK5J', NOWPAYMENTS_API_BASE: 'http://127.0.0.1:' + api.address().port + '/v1' });
    const orders = () => (JSON.parse(fs.readFileSync(box.dbFile, 'utf8')).finance?.orders || []).map((o) => ({ id: o.id, coin: o.cryptoCoin, provider: o.provider, pkg: o.packageId, status: o.status, invoice: o.nowpayments?.invoiceId || null }));
    const DEVICES = { desktop: { viewport: { width: 1366, height: 860 } }, phone: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } };
    const open = async (who, device = 'desktop') => {
      const ctx = await browser.newContext({ ...DEVICES[device], extraHTTPHeaders: { 'cf-ipcountry': 'IL', 'x-tokenblox-edge': EDGE, 'cf-connecting-ip': '203.0.113.50' } });
      await ctx.addCookies([{ name: 'pf_session', value: sessions[who], url: base }]);
      const page = await ctx.newPage();
      // Every TokenBlox page the tab showed, and every CSP refusal.
      const shown = [];
      page.on('framenavigated', (f) => { if (f === page.mainFrame()) shown.push(f.url()); });
      const violations = [];
      await page.exposeFunction('__pfViolation', (v) => violations.push(v));
      await page.addInitScript(() => document.addEventListener('securitypolicyviolation', (e) => window.__pfViolation && window.__pfViolation(e.violatedDirective + ' ' + e.blockedURI)));
      const errors = [];
      page.on('pageerror', (e) => errors.push(String(e.message)));
      return { ctx, page, shown, violations, errors };
    };
    const toChoose = async (page, pkg = null) => {
      await page.goto(base + '/wallet?buy=1');
      if (pkg) await page.locator('form[data-checkout] label.token-pack:has(input[value="' + pkg + '"])').click();
      await page.locator('form[data-checkout] input[name=acceptTerms]').check();
      await page.locator('[data-pay-step]').click();
      await page.locator('[data-pay-choose]').waitFor({ state: 'visible' });
    };
    // Choose a coin and wait until the tab shows NOWPayments' page (or not).
    const choose = async (o, coin) => {
      const before = o.shown.length;
      await o.page.locator('button[value="nowpayments:' + coin + '"]').click();
      await o.page.waitForURL((u) => String(u).startsWith('https://nowpayments.io/'), { timeout: 15000 }).catch(() => {});
      await o.page.waitForLoadState().catch(() => {});
      const pages = o.shown.slice(before);
      return { url: o.page.url(), title: await o.page.title().catch(() => ''), tokenbloxPages: pages.filter((u) => u.startsWith(base)) };
    };
    try {
      // A. The owner, on a desktop and a phone.
      for (const device of ['desktop', 'phone']) {
        const o = await open('owner', device);
        // The package screen is the owner's: five packages, the terms box and Continue.
        await o.page.goto(base + '/wallet?buy=1');
        const packs = await o.page.locator('form[data-checkout] input[name=packageId]').evaluateAll((xs) => xs.map((x) => x.value));
        expect(JSON.stringify(packs) === JSON.stringify(['tokenblox_5', 'tokenblox_10', 'tokenblox_20', 'tokenblox_50', 'tokenblox_100']) && /Continue to secure payment/.test(await o.page.locator('[data-pay-step]').innerText()) && (await o.page.locator('form[data-checkout] input[name=acceptTerms]').count()) === 1, device + ': the package screen is unchanged (five packages, terms, Continue): ' + JSON.stringify(packs));
        await toChoose(o.page, 'tokenblox_10');
        const step = await o.page.evaluate(() => {
          const f = document.querySelector('form[data-checkout]'), body = f.closest('.token-pop-body') || f.parentElement;
          return { title: f.querySelector('.pay-choose-head h3').textContent, kinguin: /Kinguin · Coming soon/.test(f.querySelector('[data-pay-choose]').innerText), scroll: body.scrollHeight - body.clientHeight, dialog: Math.round(f.closest('dialog').getBoundingClientRect().height), vh: innerHeight, words: f.querySelector('.pay-coins').innerText.split(/\s+/).length };
        });
        const card = o.page.locator('.pay-card button.pay-option');
        const cardInfo = await card.evaluate((b) => ({ disabled: b.disabled, aria: b.getAttribute('aria-disabled'), cursor: getComputedStyle(b).cursor, opacity: Number(getComputedStyle(b).opacity), group: b.closest('[role=group]')?.querySelector('b')?.textContent, text: b.innerText, sends: Boolean(b.name || b.value) || b.type !== 'button' }));
        expect(step.title === 'Choose payment method' && cardInfo.group === 'Card' && /Soon/.test(cardInfo.text) && !/crypto/i.test(cardInfo.text), device + ': Card stays as before, its own group saying Soon: ' + JSON.stringify(cardInfo));
        expect(cardInfo.disabled && cardInfo.aria === 'true' && cardInfo.cursor === 'not-allowed' && cardInfo.opacity < 0.7 && !cardInfo.sends, device + ': Card looks unavailable and sends nothing: ' + JSON.stringify(cardInfo));
        expect(step.kinguin, device + ': Kinguin stays as before (Coming soon until the owner saves its page)');
        expect(step.scroll <= 1 && step.dialog <= step.vh, device + ': the payment step fits the pop-up without scrolling: ' + JSON.stringify(step));
        expect(step.words <= 70, device + ': no long explanations in the cryptocurrency list (' + step.words + ' words)');
        const coins = await o.page.locator('button[value^="nowpayments:"]').evaluateAll((bs) => bs.map((b) => b.value.slice(12) + ' | ' + b.innerText.replace(/\s+/g, ' ').trim()));
        expect(JSON.stringify(coins) === JSON.stringify(['BTC | ₿ Bitcoin (BTC) Bitcoin network ›', 'USDT | ₮ Tether (USDT) on Ethereum Ethereum network (ERC-20) ›', 'SOL | ◎ Solana (SOL) Solana network ›', 'USDC_SOL | $ USD Coin (USDC) on Solana Solana network (SPL token) ›', 'USDT_SOL | ₮ Tether (USDT) on Solana Solana network (SPL token) ›']), device + ': all five cryptocurrencies, each named with its network: ' + JSON.stringify(coins));
        expect(/fees are added on top/.test(await o.page.locator('.pay-crypto-note').innerText()), device + ': the fee disclosure stays, in one line');
        // One order per package and coin: the phone run reopens the desktop run's invoices.
        const of = (coin, pkg) => orders().filter((x) => x.coin === coin && x.pkg === pkg && x.status === 'created');
        const btc = await choose(o, 'BTC');
        expect(btc.url.startsWith('https://nowpayments.io/payment?iid=45') && btc.title === 'NOWPayments', device + ': Bitcoin opens NOWPayments\' page in the same tab: ' + JSON.stringify(btc));
        expect(btc.tokenbloxPages.length === 0, device + ': no TokenBlox page in between: ' + JSON.stringify(btc.tokenbloxPages));
        expect(!o.violations.length, device + ': the browser refused nothing (no form-action violation): ' + o.violations.join(' | '));
        expect(of('BTC', 'tokenblox_10').length === 1 && btc.url.endsWith('iid=' + of('BTC', 'tokenblox_10')[0].invoice), device + ': one Bitcoin order, and the page is its invoice: ' + JSON.stringify(of('BTC', 'tokenblox_10')));
        // The same package and coin again (the case that used to show the warning): the same invoice.
        await toChoose(o.page, 'tokenblox_10');
        const again = await choose(o, 'BTC');
        expect(again.url === btc.url && !again.tokenbloxPages.length && !o.violations.length, device + ': choosing it again opens the same NOWPayments invoice, without a warning: ' + JSON.stringify(again) + ' ' + o.violations.join(' | '));
        expect(of('BTC', 'tokenblox_10').length === 1, device + ': and makes no second order');
        // Another coin: its own order and invoice.
        await toChoose(o.page, 'tokenblox_10');
        const usdt = await choose(o, 'USDT');
        expect(usdt.url.startsWith('https://nowpayments.io/payment?iid=45') && usdt.url !== btc.url && !usdt.tokenbloxPages.length, device + ': USDT opens its own NOWPayments invoice: ' + JSON.stringify(usdt));
        expect(of('USDT', 'tokenblox_10').length === 1 && usdt.url.endsWith('iid=' + of('USDT', 'tokenblox_10')[0].invoice), device + ': USDT has its own order and invoice: ' + JSON.stringify(of('USDT', 'tokenblox_10')));
        // Under NOWPayments' minimum (Solana at $9.27, the $5.99 package): a short message, no payment page.
        await toChoose(o.page, 'tokenblox_5');
        const sol = await choose(o, 'SOL');
        await o.page.locator('form[data-checkout] .token-pop-error').waitFor({ state: 'visible', timeout: 10000 }).catch(() => {});
        const minMsg = await o.page.locator('form[data-checkout] .token-pop-error').innerText().catch(() => '');
        expect(!sol.url.startsWith('https://nowpayments.io') && /^Solana \(SOL\) needs at least about \$9\.27 at NOWPayments \(its minimum\)\. Choose another cryptocurrency or a larger package\. No payment was started\.$/.test(minMsg.trim()), device + ': a package under the minimum gets a short message and no payment page: ' + sol.url + ' | ' + minMsg);
        expect(!orders().some((x) => x.coin === 'SOL' && x.pkg === 'tokenblox_5' && x.invoice), device + ': no Solana invoice was made for the $5.99 package');
        // The minimum is now known to the page: Solana says so for the $5.99 package and is not sent.
        await toChoose(o.page, 'tokenblox_5');
        const solInfo = await o.page.locator('button[value="nowpayments:SOL"]').evaluate((b) => ({ below: b.classList.contains('is-below'), text: b.querySelector('small').textContent }));
        expect(solInfo.below && /Minimum about \$9\.27/.test(solInfo.text), device + ': Solana shows its minimum for this package: ' + JSON.stringify(solInfo));
        const nSol = orders().length;
        await o.page.locator('button[value="nowpayments:SOL"]').click();
        await o.page.waitForTimeout(800);
        expect(o.page.url().startsWith(base) && orders().length === nSol && /No payment was started/.test(await o.page.locator('form[data-checkout] .token-pop-error').innerText()), device + ': choosing it shows the message without contacting the server');
        // A larger package in Solana opens NOWPayments.
        await toChoose(o.page, 'tokenblox_20');
        const solBig = await choose(o, 'SOL');
        expect(solBig.url.startsWith('https://nowpayments.io/payment?iid=45') && !solBig.tokenbloxPages.length, device + ': a larger package in Solana opens NOWPayments: ' + JSON.stringify(solBig));
        expect(!o.violations.length && !o.errors.length, device + ': no CSP refusal and no page errors: ' + o.violations.join(' | ') + ' ' + o.errors.join(' | '));
        await o.ctx.close();
      }
      expect(npPages.length && npPages.every((u) => /^\/payment\?iid=45\d+$/.test(u)), 'the browser only ever asked NOWPayments for invoice pages, at the address that answers directly: ' + npPages.join(' | '));

      // A browser refusal (still reported honestly): the server takes the order, but the address the
      // browser is sent to is one the page may not continue to.
      const o = await open('owner');
      await toChoose(o.page, 'tokenblox_100');
      await o.page.route('**/wallet/buy', async (route) => { const r = await route.fetch({ maxRedirects: 0 }); await route.fulfill({ status: r.status(), headers: { location: 'https://refused.example/pay' } }); });
      await o.page.locator('button[value="nowpayments:USDC_SOL"]').click();
      const err = o.page.locator('form[data-checkout] .token-pop-error');
      await err.waitFor({ state: 'visible', timeout: 5000 }).catch(() => {});
      const afterBlock = await o.page.evaluate(() => { const b = document.querySelector('button[value="nowpayments:USDC_SOL"]'); const f = b.form; return { error: f.querySelector('.token-pop-error').hidden ? '' : f.querySelector('.token-pop-error').textContent, label: b.querySelector('.pay-option-text b').textContent, disabled: b.disabled, loading: b.classList.contains('is-loading') || b.classList.contains('is-busy'), pointer: getComputedStyle(b).pointerEvents, idem: Boolean(f.querySelector('input[name="_idem"]')), paying: f.classList.contains('is-paying') }; });
      expect(/did not open the secure payment page/.test(afterBlock.error) && /Check your orders/.test(afterBlock.error) && !/charged|connection/i.test(afterBlock.error), 'a refused payment page is reported as such, at once, without a payment claim: ' + JSON.stringify(afterBlock));
      expect(await o.page.locator('form[data-checkout] .token-pop-error a').getAttribute('href').catch(() => null) === '/wallet/orders', 'the message links to the player\'s orders');
      expect(afterBlock.label === 'USD Coin (USDC) on Solana' && !afterBlock.loading && afterBlock.pointer !== 'none' && !afterBlock.paying, 'the option gets its label back and can be pressed again: ' + JSON.stringify(afterBlock));
      expect(!afterBlock.idem, 'the form drops its one-time key, so the next choice is a new request');
      await o.page.unroute('**/wallet/buy');
      // Your orders still tracks every purchase.
      await o.page.goto(base + '/wallet/orders');
      const listText = (await o.page.locator('main').innerText()).replace(/\s+/g, ' ');
      expect(/10 Tokens Crypto \(NOWPayments\) · Bitcoin \(BTC\)/.test(listText) && /10 Tokens Crypto \(NOWPayments\) · Tether \(USDT\) on Ethereum/.test(listText) && /5 Tokens Crypto \(NOWPayments\) · Solana \(SOL\) \$5\.99 (No payment started|Cancelled)/.test(listText) && !/Tokens Tokens/.test(listText), 'Your orders lists every purchase; the one under the minimum never reads "Waiting for payment": ' + listText.slice(0, 600));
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
  npSite.close();
  if (problems.length) {
    console.error('TokenBlox flow check FAILED (' + problems.length + ' of ' + checks + '):\n - ' + problems.join('\n - '));
    process.exit(1);
  }
  console.log('TokenBlox flow check passed (' + checks + ' checks: checkout to NOWPayments in the same tab on desktop and phone (no CSP refusal, no page in between, same invoice again, minimum message), refused page, player view, Join Server and the sidebar on desktop, laptop, tablet and phone)');
  process.exit(0);
})().catch((e) => { console.error('TokenBlox flow check FAILED:', e); process.exit(1); });
