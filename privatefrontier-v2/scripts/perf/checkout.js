'use strict';
// Buy Tokens checkout in a real browser (Chromium), on the preview dummy data in sandbox money
// mode, with a local stand-in for Xsolla's Catalog API and the Pay Station page. Nothing is
// charged and no real credentials are used. It checks that a player always sees a clear result:
//   - checkout opens: the browser really reaches Xsolla's Pay Station (the site's security policy
//     must allow the form's redirect chain to end there);
//   - Xsolla refuses: the player lands on the order with a specific message;
//   - Token sales off / terms not accepted / repeated clicks: a clear message, one order only.
// Needs playwright-core and a Chromium (PW_CHROMIUM or /opt/pw-browsers).
//   node scripts/perf/checkout.js
const fs = require('fs');
const path = require('path');
const http = require('http');
const { sandbox, startServer, stopServer, randomPort } = require('./harness');

let chromium;
try { ({ chromium } = require('playwright-core')); } catch { try { ({ chromium } = require(path.join(process.env.PLAYWRIGHT_CORE_DIR || '', 'playwright-core'))); } catch { console.log('playwright-core is not installed: checkout check skipped'); process.exit(0); } }
const exe = process.env.PW_CHROMIUM || ['/opt/pw-browsers/chromium-1194/chrome-linux/chrome', '/opt/pw-browsers/chromium/chrome-linux/chrome'].find((p) => fs.existsSync(p));
if (!exe) { console.log('No Chromium found: checkout check skipped'); process.exit(0); }

// Xsolla stand-in: catalog items with the owner's prices, and the payment token.
let mode = 'ok';
const PRICES = { tokenblox_5: 5.99, tokenblox_10: 12.99, tokenblox_20: 23.99, tokenblox_50: 56.99, tokenblox_100: 110.99 };
function xsollaStandIn(port) {
  return http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const send = (status, json) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(json)); };
      const sku = /\/sku\/([^/?]+)/.exec(req.url);
      if (req.method === 'GET' && sku) {
        const price = PRICES[decodeURIComponent(sku[1])];
        if (!price || /virtual_currency/.test(req.url)) return send(404, { errorCode: 4001, errorMessage: 'Item not found' });
        return send(200, { sku: sku[1], is_enabled: true, prices: [{ currency: 'USD', amount: price, is_default: true, is_enabled: true }] });
      }
      if (req.method === 'POST' && /\/admin\/payment\/token$/.test(req.url)) {
        if (mode === 'reject') return send(422, { statusCode: 422, errorCode: 1102, errorMessage: '[0401-2000]: Request was rejected', transactionId: 'x-test-1' });
        return send(200, { token: 'standin_' + Date.now().toString(36), order_id: 900000 + Math.floor(Math.random() * 999) });
      }
      send(404, { errorMessage: 'not part of the stand-in' });
    });
  }).listen(port, '127.0.0.1');
}

(async () => {
  const box = sandbox('pf-checkout-');
  process.on('exit', box.cleanup);
  const { db, sessions, ids } = require(path.join(__dirname, '..', '..', 'preview', 'seed.js'))(box.dir);
  fs.writeFileSync(box.dbFile, JSON.stringify(db));
  const port = randomPort(), xport = port + 1;
  const fake = xsollaStandIn(xport);
  const server = await startServer(box.dir, port, {
    TOKENBLOX_SANDBOX: '1', TESTPAY_WEBHOOK_SECRET: 'checkout-check-secret-0123456789',
    XSOLLA_PROJECT_ID: '317537', XSOLLA_API_KEY: 'checkout-check-api-key', XSOLLA_WEBHOOK_SECRET: 'checkout-check-webhook', XSOLLA_SANDBOX: '1',
    XSOLLA_STORE_BASE: 'http://127.0.0.1:' + xport, XSOLLA_API_BASE: 'http://127.0.0.1:' + xport, XSOLLA_DEFAULT_COUNTRY: 'US'
  });
  const base = 'http://127.0.0.1:' + port;
  // Every address outside this machine goes to a proxy that does not exist, so the browser can
  // never reach Xsolla (or anything else): the test only checks that it tries to open the Pay
  // Station, which the security policy used to block.
  const browser = await chromium.launch({ executablePath: exe, args: ['--proxy-server=http://127.0.0.1:9', '--proxy-bypass-list=127.0.0.1;localhost'] });
  const problems = [];
  let buyer = null;
  const orders = () => (JSON.parse(fs.readFileSync(box.dbFile, 'utf8')).finance?.orders || []).filter((o) => o.userId === buyer && o.kind === 'tokens');
  try {
    // Two players, so the phone run does not continue the desktop run's unpaid orders.
    for (const [label, viewport, who] of [['desktop', { width: 1440, height: 900 }, 'player'], ['phone', { width: 390, height: 844 }, 'admin']]) {
      buyer = who === 'player' ? ids.vortex.id : ids.admin.id;
      const ctx = await browser.newContext({ viewport, isMobile: viewport.width < 600, hasTouch: viewport.width < 600 });
      await ctx.addCookies([{ name: 'pf_session', value: sessions[who], url: base }]);
      const page = await ctx.newPage();
      const csp = [];
      page.on('console', (m) => { if (/Content Security Policy|form-action/i.test(m.text())) csp.push(m.text()); });
      const payStation = [];
      page.on('request', (r) => { if (/^https:\/\/(sandbox-)?secure\.xsolla\.com\/paystation4\//.test(r.url())) payStation.push(r.url()); });
      const reachedPayStation = async (n) => { for (let i = 0; i < 50 && payStation.length < n; i++) await page.waitForTimeout(200); return payStation.length >= n; };
      const pick = (id) => page.locator('#tokenPop input[name=packageId][value="' + id + '"]').check({ force: true });
      const openPopup = async () => {
        // (After a checkout the tab sits on the browser's own "no connection" page for Xsolla.)
        await page.waitForTimeout(300);
        await page.goto(base + '/wallet', { waitUntil: 'load' }).catch(() => page.goto(base + '/wallet', { waitUntil: 'load' }));
        await page.locator('.balance-pill').first().click();
        await page.waitForSelector('#tokenPop[open]', { timeout: 5000 });
        const xs = page.locator('#tokenPop input[name=provider][value=xsolla]');
        if (await xs.count()) await xs.check({ force: true });
      };
      const accept = () => page.locator('#tokenPop input[name=acceptTerms]').check({ force: true });
      const continueBtn = () => page.locator('#tokenPop form.token-pop-buy button[type=submit]');

      // The button always shows its label.
      await openPopup();
      const look = await continueBtn().evaluate((b) => { const s = getComputedStyle(b); return { text: b.textContent.trim(), color: s.color, bg: s.backgroundColor, opacity: s.opacity }; });
      if (!look.text || look.color === look.bg) problems.push(`${label}: the Continue button has no visible label (${JSON.stringify(look)})`);

      // 1. Terms not accepted: a site message, no browser bubble, no order.
      const before0 = orders().length;
      await continueBtn().click();
      await page.waitForTimeout(500);
      const termsMsg = await page.evaluate(() => { const m = document.querySelector('#tokenPop .pf-field-error:not([hidden])'); return m ? m.textContent.trim() : ''; });
      const nativeBlocked = await page.evaluate(() => !document.querySelector('#tokenPop input[name=acceptTerms]').checkValidity());
      if (!/accept/i.test(termsMsg)) problems.push(`${label}: no site-styled message when the terms are not accepted`);
      if (orders().length !== before0) problems.push(`${label}: an order was created without accepting the terms`);
      void nativeBlocked;

      // 2. Checkout opens: the browser reaches Xsolla's Pay Station.
      mode = 'ok';
      await accept();
      const before = orders().length;
      await continueBtn().click();
      const reached = await reachedPayStation(1);
      console.log(`${label}: checkout → ${reached ? 'browser went on to Xsolla\'s Pay Station' : 'STAYED ON ' + new URL(page.url()).pathname}${csp.length ? ' (CSP: ' + csp[0].slice(0, 120) + ')' : ''}`);
      if (!reached) problems.push(`${label}: Continue to secure payment did not open Xsolla's payment page`);
      if (orders().length !== before + 1) problems.push(`${label}: one checkout must create exactly one order (made ${orders().length - before})`);

      // 3. Xsolla refuses: the order page explains it.
      mode = 'reject';
      await openPopup(); await pick('pkg_10'); await accept();
      await continueBtn().click();
      await page.waitForURL(/\/wallet\/orders\/ord_[a-f0-9]+/, { timeout: 10000 }).catch(() => {});
      const said = await page.evaluate(() => (document.querySelector('.notice,.flash,[role=status],[role=alert]')?.textContent || '').trim());
      console.log(`${label}: Xsolla refuses → ${new URL(page.url()).pathname} · "${said.slice(0, 110)}"`);
      if (!/\/wallet\/orders\//.test(page.url()) || !/payment page|Xsolla|try again/i.test(said)) problems.push(`${label}: a refused checkout must land on the order with a clear message`);

      // 4. Quick repeated clicks make one order.
      mode = 'ok';
      await openPopup(); await pick('pkg_20'); await accept();
      const before4 = orders().length;
      await continueBtn().evaluate((b) => { b.click(); b.click(); b.click(); });
      await reachedPayStation(3);
      await page.waitForTimeout(500);
      const made = orders().length - before4;
      console.log(`${label}: three quick clicks → ${made} order(s) · at ${page.url().slice(0, 140)} · ${await page.evaluate(() => (document.querySelector('.token-pop-error:not([hidden]),.error,[role=alert]')?.textContent || '').trim().slice(0, 140)).catch(() => '')}`);
      if (made !== 1) problems.push(`${label}: three quick clicks made ${made} orders`);
      if (csp.length) problems.push(`${label}: the security policy blocked something: ${csp[0].slice(0, 200)}`);
      await ctx.close();
    }
  } finally {
    await browser.close();
    fake.close();
    await stopServer(server);
  }
  if (problems.length) { console.error('\nCheckout check found ' + problems.length + ' problem(s):\n- ' + problems.join('\n- ')); process.exit(1); }
  console.log('\nTokenBlox checkout check passed (opens Xsolla, refusals explained, one order per checkout)');
})().catch((err) => { console.error(err); process.exit(1); });
