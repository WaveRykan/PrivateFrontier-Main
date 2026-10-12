'use strict';
// Retrying payments (owner decision, October 2026): there is no limit on payment attempts. The
// old rule ("5 payments in the last hour that were not finished") is gone; what replaces it:
//   - the same purchase (thing, method, coin, price, fee, tax, terms) goes back to the order that is
//     still waiting for it while its invoice can be paid, so a retry never makes a duplicate invoice;
//   - "Cancel this payment" lets a player start again at once. An order without a payment page is
//     cancelled; one with an invoice is set aside but still watched, so money already sent to it is
//     credited once;
//   - orders that never reached a payment page are cancelled when a new one is made, or after a day;
//   - opening payment pages is paced (one per player at a time, a site-wide ceiling, and a short
//     wait between pages only after many in a few minutes), never counted per hour.
// Signed callbacks, Plisio's API check, idempotent crediting and the books are unchanged.
//
//   Part A (in memory) and Part B (HTTP, the real server.js in a throw-away folder, owner live test
//   mode with a local stand-in for api.plisio.net). No network; data/db.json is never touched.
//
//   node scripts/payment-retry-smoke.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');

const SECRET = 'retry-plisio-secret-' + crypto.randomBytes(8).toString('hex');
const EDGE = 'retry-smoke-edge-secret-0123456789';
process.env.LEDGER_SECRET = process.env.LEDGER_SECRET || 'retry-smoke-ledger-key-0123456789abcd';
process.env.PF_QUIET_SECURITY_LOG = '1';
process.env.PLISIO_SECRET_KEY = SECRET;
process.env.PUBLIC_URL = 'https://tokenblox.example';
process.env.PLISIO_OWNER_TEST = '1';
for (const k of ['PLISIO_PUBLIC', 'NODE_ENV', 'TOKENBLOX_SANDBOX', 'TESTPAY_WEBHOOK_SECRET']) delete process.env[k];

const APP = path.join(__dirname, '..');
const store = require('../lib/store');
const plisio = require('../lib/plisio');
const payments = require('../lib/payments');
const finance = require('../lib/finance');
const journal = require('../lib/journal');
const economy = require('../lib/economy');

let checks = 0;
const ok = (c, m) => { assert.ok(c, m); checks++; };
const eq = (a, b, m) => { assert.deepEqual(a, b, m); checks++; };
const DAY = 86400000;
const person = (n, username, extra = {}) => ({ id: 'usr_00000000000000' + String(n).padStart(2, '0'), username, displayName: username, discordId: '94000000000000' + String(n).padStart(4, '0'), accountStanding: 'good', connections: { roblox: { connected: true, userId: String(78000 + n), username: username + 'RBX' } }, onboarding: { completedAt: new Date(Date.now() - 30 * DAY).toISOString() }, notificationPreferences: {}, createdAt: new Date(Date.now() - 40 * DAY).toISOString(), residency: { code: 'IL', setAt: new Date().toISOString() }, ...extra });
const OWNER = person(1, 'Boss', { isAdmin: true, staffRole: 'owner' });
const PACKAGES = [{ id: 'pkg_10', priceCents: 1000, tokens: 1000, bonusTokens: 0, active: true }, { id: 'pkg_5', priceCents: 729, tokens: 500, bonusTokens: 0, active: true }, { id: 'pkg_20', priceCents: 2000, tokens: 2000, bonusTokens: 0, active: true }];
function world() {
  const db = store.defaultDb();
  db.users = [structuredClone(OWNER)];
  store.normalizeDb(db);
  db.settings.finance = { ...(db.settings.finance || {}), packages: structuredClone(PACKAGES) };
  economy.ensureLegacyBaseline(db);
  return db;
}
const U = (db) => db.users.find((x) => x.id === OWNER.id);
const books = (db, where) => {
  const issues = [...journal.verify(db), ...economy.backingIssues(db), ...finance.poolIssues(db), ...payments.integrityIssues(db)];
  eq(issues.map((i) => i.key), [], where + ': books balanced and consistent');
};
function signed(fields, secret = SECRET) {
  const body = { ...fields };
  body.verify_hash = crypto.createHmac('sha1', secret).update(JSON.stringify(fields)).digest('hex');
  return JSON.stringify(body);
}
// Plisio's callback (?json=true) for a BTC order the client paid in full, commission on top.
function callbackFor(order, status, amount = order.plisio.invoiceTotalSum) {
  return { txn_id: order.plisio.txnId, ipn_type: 'invoice', merchant: 'TokenBlox', merchant_id: '6650aa', amount, currency: 'BTC', psys_cid: 'BTC', order_number: order.id, order_name: 'TokenBlox Tokens', confirmations: '1', status, source_currency: 'USD', source_amount: (order.totalCents / 100).toFixed(2), source_rate: '0.00001600', invoice_commission: '0.00000080', invoice_sum: (order.totalCents / 100 * 0.000016).toFixed(8), invoice_total_sum: order.plisio.invoiceTotalSum, comment: '' };
}
// Stand-in for api.plisio.net: invoices, operation status, balances and rates.
function fakeApi() {
  const calls = [], ops = new Map(), balances = { BTC: '0', USDT: '0' }, rates = { BTC: '0.00001600', USDT: '1.000000' };
  let n = 0;
  const fetchImpl = async (url) => {
    const u = new URL(url); calls.push(u);
    const json = (status, body) => ({ status, text: async () => JSON.stringify(body) });
    if (u.searchParams.get('api_key') !== SECRET) return json(401, { status: 'error', data: { code: 401 } });
    if (u.pathname.endsWith('/invoices/new')) {
      const id = 'b1c2d3e4f5a6' + String(++n).padStart(12, '0');
      const usd = Number(u.searchParams.get('source_amount'));
      ops.set(id, { id, status: 'new', order: u.searchParams.get('order_number') });
      return json(200, { status: 'success', data: { txn_id: id, invoice_url: 'https://plisio.net/invoice/' + id, invoice_total_sum: (usd * 0.000016 + 0.0000008).toFixed(8) } });
    }
    const bm = u.pathname.match(/\/balances\/([A-Z]+)$/);
    if (bm) return json(200, { status: 'success', data: { psys_cid: bm[1], currency: bm[1], balance: balances[bm[1]] } });
    if (u.pathname.endsWith('/currencies/USD')) return json(200, { status: 'success', data: Object.entries(rates).map(([cid, r]) => ({ name: cid, cid, currency: cid, rate_usd: r, fiat: 'USD' })) });
    const m = u.pathname.match(/\/operations\/([A-Za-z0-9]+)$/);
    if (m) return ops.has(m[1]) ? json(200, { status: 'success', data: ops.get(m[1]) }) : json(404, { status: 'error', data: { code: 111 } });
    return json(404, { status: 'error', data: {} });
  };
  return { fetchImpl, calls, ops, balances, rates, invoices: () => calls.filter((u) => u.pathname.endsWith('/invoices/new')).length };
}
const runSync = (db, api, nowMs = Date.now()) => plisio.sync(() => db, () => {}, { fetchImpl: api.fetchImpl, nowMs });
const buy = (db, pkg = 'pkg_10', coin = 'BTC', extra = {}) => payments.createOrder(db, U(db), { packageId: pkg, providerName: 'plisio', coin, termsVersion: 'v1', ...extra });
async function withInvoice(db, api, r) {
  const inv = await plisio.createInvoice(r.order, U(db), { fetchImpl: api.fetchImpl });
  assert.ok(inv.record, JSON.stringify(inv));
  r.order.checkoutStartedAt = new Date().toISOString();
  r.order.plisio = inv.record;
  return r.order;
}

(async () => {
  // ---------------- A. in memory ----------------
  {
    const db = world(), api = fakeApi();
    ok(plisio.ownerBypass(db, U(db)), 'owner live test mode is on for these checks');
    // A1. No attempt limit: many unfinished payments in a row are all allowed.
    const made = [];
    for (let i = 0; i < 12; i++) {
      const r = buy(db, PACKAGES[i % 3].id, i % 2 ? 'USDT' : 'BTC');
      ok(r.order && !r.error, 'payment ' + (i + 1) + ' is allowed: ' + (r.error || ''));
      if (!r.reused) await withInvoice(db, api, r);
      made.push(r.order.id);
    }
    ok(!/5 payments/.test(JSON.stringify(db)), 'the old "5 payments in the last hour" error never appears');
    eq(new Set(made).size, 6, 'twelve clicks on six different purchases (3 packages × 2 coins) give six orders: each repeat went back to its open invoice');
    eq(api.invoices(), 6, 'and six invoices, no duplicates');
    // A2. Reuse needs exactly the same purchase.
    const a = buy(db, 'pkg_10', 'BTC');
    ok(a.reused && a.order.id === made[0], 'the same package and coin goes back to the waiting order');
    eq(a.url, '/wallet/orders/' + a.order.id + '/pay', 'and to its payment page, which opens the same invoice');
    eq(plisio.openInvoice(a.order), a.order.plisio.invoiceUrl, 'the invoice is still payable');
    ok(!buy(db, 'pkg_10', 'BTC', { termsVersion: 'v2' }).reused, 'a new terms version makes a new order');
    // A3. An expired or ended invoice is never reused.
    const expiring = payments.createOrder(db, U(db), { packageId: 'pkg_5', providerName: 'plisio', coin: 'BTC', termsVersion: 'v3' });
    await withInvoice(db, api, expiring);
    expiring.order.plisio.expiresAt = new Date(Date.now() - 1000).toISOString();
    const after = payments.createOrder(db, U(db), { packageId: 'pkg_5', providerName: 'plisio', coin: 'BTC', termsVersion: 'v3' });
    ok(!after.reused && after.order.id !== expiring.order.id, 'an expired invoice: a new order (and a new invoice)');
    await withInvoice(db, api, after);
    after.order.plisio.status = 'cancelled';
    ok(!payments.createOrder(db, U(db), { packageId: 'pkg_5', providerName: 'plisio', coin: 'BTC', termsVersion: 'v3' }).reused, 'an invoice Plisio reported cancelled: a new order');
    // A4. Orders that never reached a payment page are replaced, never left "waiting".
    const db2 = world();
    const n1 = payments.createOrder(db2, U(db2), { packageId: 'pkg_10', providerName: 'plisio', coin: 'BTC', termsVersion: 'v1' }).order;
    ok(!payments.checkoutOpened(n1), 'a fresh order has no payment page yet');
    const n2 = payments.createOrder(db2, U(db2), { packageId: 'pkg_20', providerName: 'plisio', coin: 'BTC', termsVersion: 'v1' }).order;
    eq([n1.status, n1.cancelReason, n2.status], ['cancelled', 'replaced', 'created'], 'starting another purchase cancels the one that never opened');
    n2.checkoutStartedAt = new Date().toISOString();
    const n3 = payments.createOrder(db2, U(db2), { packageId: 'pkg_5', providerName: 'plisio', coin: 'BTC', termsVersion: 'v1' }).order;
    eq([n2.status, n3.status], ['created', 'created'], 'an order whose payment page was opened is never cancelled that way (money may come)');
    n3.createdAt = new Date(Date.now() - 2 * DAY).toISOString();
    eq(payments.expireUnopened(db2), 1, 'the daily cleanup cancels an unopened order after a day');
    eq([n3.status, n3.cancelReason, n2.status], ['cancelled', 'never_opened', 'created'], 'and only that one');
    // The test provider (sandbox) is paid from the order page: never reused or cancelled this way.
    const t1 = { id: 'ord_' + 'a'.repeat(16), userId: OWNER.id, provider: 'testpay', kind: 'tokens', status: 'created', createdAt: new Date(Date.now() - 3 * DAY).toISOString(), history: [] };
    db2.finance.orders.push(t1);
    eq([payments.checkoutOpened(t1), payments.reusable(t1), payments.expireUnopened(db2), t1.status], [true, false, 0, 'created'], 'sandbox test orders are left alone');
    // A5. "Cancel this payment".
    const c1 = payments.createOrder(db2, U(db2), { packageId: 'pkg_10', providerName: 'plisio', coin: 'USDT', termsVersion: 'v1' }).order;
    const cr = payments.abandonOrder(db2, U(db2), c1.id);
    eq([cr.cancelled, c1.status], [true, 'cancelled'], 'no payment page yet: cancelled at once');
    eq(payments.abandonOrder(db2, U(db2), c1.id).error, 'This payment can no longer be cancelled.', 'cancelling twice is refused');
    eq(payments.abandonOrder(db2, { id: 'usr_someoneelse' }, n2.id).error, 'This payment can no longer be cancelled.', 'nobody else can cancel it');
    const c2r = payments.createOrder(db2, U(db2), { packageId: 'pkg_20', providerName: 'plisio', coin: 'BTC', termsVersion: 'v1' });
    ok(c2r.reused && c2r.order.id === n2.id, 'n2 (opened, not paid) is the waiting order for this purchase');
  }

  // A7. Card-testing limits (lib/cardRisk.js): card providers only. Plisio keeps unlimited retries.
  // No card provider is connected (Xsolla and PayDo were removed; Card shows as "Soon"), so the
  // limits are checked here with a test card provider registered for this block only.
  {
    const cardRisk = require('../lib/cardRisk');
    eq([cardRisk.isCardProvider('paydo'), cardRisk.isCardProvider('whop'), cardRisk.isCardProvider('plisio'), cardRisk.isCardProvider('testpay'), cardRisk.isCardProvider('xsolla'), cardRisk.CARD_PROVIDERS.size], [false, false, false, false, false, 0], 'no card provider is connected: PayDo and Xsolla were removed, never Plisio');
    cardRisk.CARD_PROVIDERS.add('cardtest');
    const C = cardRisk.CARD, NOW = Date.now(), MIN = 60000;
    const base = () => { const db = world(); db.finance.orders = []; db.finance.paymentEvents = []; return db; };
    let seq = 0;
    const card = (db, userId, ago, extra = {}) => { const o = { id: 'ord_' + (++seq).toString(16).padStart(16, '0'), userId, provider: 'cardtest', kind: 'tokens', status: 'cancelled', createdAt: new Date(NOW - ago).toISOString(), checkoutStartedAt: new Date(NOW - ago).toISOString(), ...extra }; db.finance.orders.push(o); return o; };
    const decline = (db, o, ago) => db.finance.paymentEvents.push({ id: 'pev_' + seq, provider: o.provider, eventId: 'x:' + o.id + ':' + ago, type: 'failed', orderId: o.id, result: 'applied', receivedAt: new Date(NOW - ago).toISOString() });
    const player = (db, ageMs = 40 * DAY) => { const u = { id: 'usr_card' + String(++seq).padStart(8, '0'), username: 'carder' + seq, createdAt: new Date(NOW - ageMs).toISOString() }; db.users.push(u); return u; };
    // Per player, per hour and per day.
    let db = base(), u = player(db);
    for (let i = 0; i < C.userPerHour - 1; i++) card(db, u.id, i * MIN);
    eq(cardRisk.checkoutProblem(db, u, {}, NOW), '', 'a player can retry a card payment several times in an hour');
    card(db, u.id, 30 * MIN);
    ok(/last hour/.test(cardRisk.checkoutProblem(db, u, {}, NOW)), 'the ' + (C.userPerHour + 1) + 'th card checkout in an hour waits');
    eq(cardRisk.checkoutProblem(db, u, {}, NOW + 61 * MIN), '', 'an hour later it is allowed again');
    for (let i = 0; i < C.userPerDay - C.userPerHour; i++) card(db, u.id, 2 * 3600000 + i * MIN);
    ok(/today/.test(cardRisk.checkoutProblem(db, u, {}, NOW + 61 * MIN)), C.userPerDay + ' card checkouts a day at most');
    ok(/crypto/.test(cardRisk.checkoutProblem(db, u, {}, NOW)) && /Nothing was charged/.test(cardRisk.checkoutProblem(db, u, {}, NOW)), 'every refusal says nothing was charged and that crypto still works');
    // Per sign-in session (another player's orders do not count).
    db = base(); u = player(db); const other = player(db);
    for (let i = 0; i < C.sessionPerHour; i++) card(db, other.id, i * MIN, { checkoutSession: 'sessAAA' });
    eq(cardRisk.checkoutProblem(db, u, { session: 'sessBBB' }, NOW), '', 'other sessions are not counted');
    ok(/sign-in/.test(cardRisk.checkoutProblem(db, u, { session: 'sessAAA' }, NOW)), 'one sign-in session is limited even across accounts');
    // Per network: checkouts per hour and accounts per day.
    db = base(); u = player(db);
    for (let i = 0; i < C.networkAccountsPerDay; i++) card(db, player(db).id, i * MIN, { checkoutNet: 'netX' });
    ok(/accounts a day/.test(cardRisk.checkoutProblem(db, u, { net: 'netX' }, NOW)), 'a ' + (C.networkAccountsPerDay + 1) + 'th account on one network is refused');
    eq(cardRisk.checkoutProblem(db, u, { net: 'netY' }, NOW), '', 'another network is fine');
    eq(cardRisk.checkoutProblem(db, u, { net: null }, NOW), '', 'no network mark (private or shared address): never grouped');
    const known = db.users.find((x) => x.id === db.finance.orders[0].userId);
    eq(cardRisk.checkoutProblem(db, known, { net: 'netX' }, NOW), '', 'an account already using that network keeps going');
    // Three accounts on one network, each below its own hourly limit, together reach the network's.
    db = base();
    const trio = [player(db), player(db), player(db)];
    for (let i = 0; i < C.networkPerHour; i++) card(db, trio[i % 3].id, i * MIN, { checkoutNet: 'netZ' });
    ok(trio.every((x) => /from your network in the last hour/.test(cardRisk.checkoutProblem(db, x, { net: 'netZ' }, NOW))), C.networkPerHour + ' card checkouts from one network in an hour slow that network down');
    // Risk: new accounts.
    db = base(); u = player(db, 2 * 3600000);
    for (let i = 0; i < C.newAccountPerDay; i++) card(db, u.id, 2 * 3600000 - (i + 1) * 30 * MIN > 0 ? 70 * MIN + i * MIN : 70 * MIN);
    ok(/New accounts/.test(cardRisk.checkoutProblem(db, u, {}, NOW)), 'an account under a day old gets ' + C.newAccountPerDay + ' card checkouts');
    // Risk: declines.
    db = base(); u = player(db);
    for (let i = 0; i < C.declinesPerDay; i++) decline(db, card(db, u.id, 3 * 3600000 + i * MIN), 3 * 3600000);
    ok(/paused on your account/.test(cardRisk.checkoutProblem(db, u, {}, NOW)), C.declinesPerDay + ' declined card payments in a day pause card checkouts for that player');
    eq(cardRisk.checkoutProblem(db, u, {}, NOW + DAY), '', 'and a day later they work again');
    db.finance.paymentEvents.forEach((e) => { e.result = 'refused: already failed'; });
    ok(/paused on your account/.test(cardRisk.checkoutProblem(db, u, {}, NOW)), 'a decline recorded as refused (second failure on one order) still counts');
    db = base(); u = player(db);
    for (let i = 0; i < C.networkDeclinesPerDay; i++) decline(db, card(db, player(db).id, 5 * 3600000, { checkoutNet: 'netD' }), 5 * 3600000);
    ok(/from your network are paused/.test(cardRisk.checkoutProblem(db, u, { net: 'netD' }, NOW)), 'many declines from one network pause card checkouts there');
    // Plisio orders never count toward card limits.
    db = base(); u = player(db);
    for (let i = 0; i < 30; i++) card(db, u.id, i * MIN, { provider: 'plisio' });
    eq(cardRisk.checkoutProblem(db, u, {}, NOW), '', 'thirty crypto checkouts do not limit card payments, and are never limited themselves');
    // Marks are keyed hashes, never addresses.
    const mark = cardRisk.hashMark('net', '203.0.113.5');
    ok(/^[0-9a-f]{24}$/.test(mark) && mark !== cardRisk.hashMark('net', '203.0.113.6'), 'network marks are hashes');
    cardRisk.CARD_PROVIDERS.delete('cardtest');
  }

  // A6. A cancelled invoice that is paid anyway is credited once; the retry gets its own order.
  {
    const db = world(), api = fakeApi();
    const first = await withInvoice(db, api, buy(db));
    const ab = payments.abandonOrder(db, U(db), first.id);
    eq([ab.cancelled, first.status, Boolean(first.abandonedAt)], [false, 'created', true], 'an order with an invoice is set aside, not cancelled: money may already be on its way');
    const retry = buy(db);
    ok(!retry.reused && retry.order.id !== first.id, 'the retry gets a new order (the cancelled one is never offered again)');
    const second = await withInvoice(db, api, retry);
    // The player had in fact paid the first invoice: Plisio confirms it, callbacks repeat, the job runs often.
    api.ops.get(first.plisio.txnId).status = 'completed';
    for (let i = 0; i < 3; i++) plisio.receiveCallback(db, signed(callbackFor(first, 'completed')), {}, '127.0.0.1');
    await runSync(db, api); await runSync(db, api, Date.now() + 5 * 60000); await runSync(db, api, Date.now() + 10 * 60000);
    eq(first.status, 'captured', 'the first payment is credited although the player cancelled it');
    eq(journal.journal(db).filter((e) => e.idemKey === 'order:' + first.id + ':captured').length, 1, 'exactly once');
    eq(finance.poolBalances(db, OWNER.id).funded_pending + finance.poolBalances(db, OWNER.id).funded, 1000, '10 Tokens, not 20');
    eq(second.status, 'created', 'the second order still waits for its own payment');
    // The second invoice expires unpaid: the order ends as failed, nothing credited.
    api.ops.get(second.plisio.txnId).status = 'expired';
    plisio.receiveCallback(db, signed(callbackFor(second, 'expired', '0')), {}, '127.0.0.1');
    await runSync(db, api, Date.now() + 15 * 60000);
    eq(second.status, 'failed', 'an unpaid invoice ends as failed (accurate status)');
    eq(finance.poolBalances(db, OWNER.id).funded_pending + finance.poolBalances(db, OWNER.id).funded, 1000, 'still 10 Tokens');
    // A forged callback for the waiting retry changes nothing.
    const third = await withInvoice(db, api, buy(db));
    eq(plisio.receiveCallback(db, signed(callbackFor(third, 'completed'), 'not-the-secret-key-000000'), {}, '127.0.0.1').status, 422, 'a forged callback is refused');
    await runSync(db, api, Date.now() + 20 * 60000);
    eq(third.status, 'created', 'nothing is credited without Plisio\'s API and a signed callback');
    books(db, 'retries');
  }

  // ---------------- B. over HTTP on the real server ----------------
  const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-retry-'));
  let child = null;
  const serverErrors = [];
  process.on('exit', () => { if (child && !child.killed) child.kill('SIGKILL'); try { fs.unlinkSync(path.join(SANDBOX, 'node_modules')); } catch {} try { fs.rmSync(SANDBOX, { recursive: true, force: true }); } catch {} });
  for (const item of ['server.js', 'package.json', 'lib', 'public']) fs.cpSync(path.join(APP, item), path.join(SANDBOX, item), { recursive: true });
  fs.mkdirSync(path.join(SANDBOX, 'data'), { recursive: true });
  fs.symlinkSync(path.join(APP, 'node_modules'), path.join(SANDBOX, 'node_modules'), 'junction');
  const sstore = require(path.join(SANDBOX, 'lib', 'store.js'));
  const dbFile = path.resolve(sstore.DB_FILE);
  assert.ok(dbFile.startsWith(SANDBOX + path.sep), 'test data lives in the throw-away folder');
  const seed = sstore.defaultDb();
  seed.users.push(structuredClone(OWNER));
  sstore.normalizeDb(seed);
  seed.settings.finance = { ...(seed.settings.finance || {}), packages: structuredClone(PACKAGES) };
  seed.settings.countries = { byCountry: { IL: { token_purchase: true } } };
  const session = require(path.join(SANDBOX, 'lib', 'auth.js')).createSession(seed, OWNER.id, { ip: '127.0.0.1', userAgent: 'retry-smoke' });
  fs.writeFileSync(dbFile, JSON.stringify(seed, null, 2));
  const api = fakeApi();
  const stand = http.createServer(async (req, res) => { const r = await api.fetchImpl('https://api.plisio.net' + req.url); res.writeHead(r.status, { 'content-type': 'application/json' }); res.end(await r.text()); });
  await new Promise((r) => stand.listen(0, '127.0.0.1', r));
  const PORT = 6900 + Math.floor(Math.random() * 800);
  child = spawn(process.execPath, ['server.js'], { cwd: SANDBOX, stdio: ['ignore', 'ignore', 'pipe'], env: { PATH: process.env.PATH, NODE_ENV: 'development', PORT: String(PORT), LEDGER_SECRET: process.env.LEDGER_SECRET, PF_QUIET_SECURITY_LOG: '1', PF_TEST_NO_COOLDOWNS: '1', PAYOUT_TICK_MS: '1000', PUBLIC_URL: 'https://tokenblox.example', TRUST_PROXY: 'cloudflare', CF_EDGE_SECRET: EDGE, PLISIO_SECRET_KEY: SECRET, PLISIO_OWNER_TEST: '1', PLISIO_API_BASE: 'http://127.0.0.1:' + stand.address().port + '/api/v1' } });
  child.stderr.on('data', (d) => { const t = String(d); if (/Error|TypeError|ReferenceError/.test(t) && !/^\{"security"/.test(t)) serverErrors.push(t.slice(0, 600)); });
  const request = (method, p, { form = null, raw = null, headers = {} } = {}) => new Promise((resolve, reject) => {
    const body = form ? new URLSearchParams(form).toString() : raw;
    const rq = http.request({ host: '127.0.0.1', port: PORT, method, path: p, headers: { 'cf-ipcountry': 'IL', 'x-tokenblox-edge': EDGE, 'cf-connecting-ip': '203.0.113.51', cookie: 'pf_session=' + session, ...(form ? { 'content-type': 'application/x-www-form-urlencoded', origin: 'http://127.0.0.1:' + PORT } : {}), ...(body ? { 'content-length': Buffer.byteLength(body) } : {}), ...headers } }, (res) => { let data = ''; res.setEncoding('utf8'); res.on('data', (c) => { data += c; }); res.on('end', () => resolve({ status: res.statusCode, location: res.headers.location || '', body: data })); });
    rq.on('error', reject); if (body) rq.write(body); rq.end();
  });
  const waitFor = async (fn, ms, what) => { const end = Date.now() + ms; while (Date.now() < end) { try { if (await fn()) return; } catch {} await new Promise((r) => setTimeout(r, 150)); } throw new Error('timed out waiting for ' + what); };
  const live = () => JSON.parse(fs.readFileSync(dbFile, 'utf8'));
  const msgOf = (r) => { try { return decodeURIComponent(new URL(r.location, 'http://x').searchParams.get('msg') || ''); } catch { return ''; } };
  const orderOf = (id) => live().finance.orders.find((o) => o.id === id);
  const post = (pkg, coin = 'BTC') => request('POST', '/wallet/buy', { form: { packageId: pkg, kind: 'tokens', acceptTerms: '1', provider: 'plisio:' + coin } });
  const idOf = (r) => (r.location.match(/ord_[a-f0-9]{16}/) || [])[0];
  try {
    await waitFor(async () => [200, 302, 303].includes((await request('GET', '/login')).status), 20000, 'server start');
    // B1. Buy, open the invoice, retry the same purchase: same order, same invoice.
    const b1 = await post('pkg_10');
    const id1 = idOf(b1);
    ok(/\/pay$/.test(b1.location), 'the purchase goes to its payment page: ' + b1.location + ' ' + msgOf(b1));
    const p1 = await request('GET', b1.location);
    ok(/^https:\/\/plisio\.net\/invoice\//.test(p1.location), 'Plisio\'s invoice opens');
    const b1again = await post('pkg_10');
    eq(idOf(b1again), id1, 'trying the same purchase again goes back to the same order');
    eq((await request('GET', b1again.location)).location, p1.location, 'and to the same invoice');
    eq(api.invoices(), 1, 'one invoice at Plisio');
    const page = await request('GET', '/wallet/orders/' + id1);
    ok(page.body.includes('Cancel this payment'), 'the order page offers "Cancel this payment"');
    // B2. Cancel and retry, again and again: no "5 payments" limit.
    let prev = id1;
    for (let i = 0; i < 7; i++) {
      const c = await request('POST', '/wallet/orders/' + prev + '/cancel', { form: {} });
      ok(/^\/wallet\?buy=1/.test(c.location) && /Payment cancelled/.test(msgOf(c)), 'cancelled, back to the buy pop-up: ' + msgOf(c));
      const b = await post('pkg_10');
      const id = idOf(b);
      ok(id && id !== prev && /\/pay$/.test(b.location), 'retry ' + (i + 1) + ' starts a new payment at once: ' + msgOf(b));
      const p = await request('GET', b.location);
      ok(/^https:\/\/plisio\.net\/invoice\//.test(p.location), 'retry ' + (i + 1) + ' opens a new invoice: ' + p.location + ' ' + msgOf(p));
      prev = id;
    }
    ok(!/5 payments/.test(JSON.stringify(live())), 'the old limit message is gone');
    eq(api.invoices(), 8, 'eight invoices for eight separate attempts');
    const cancelled = await request('GET', '/wallet/orders/' + id1);
    ok(cancelled.body.includes('Cancelled by you') && !cancelled.body.includes('Open the Plisio payment page') && !cancelled.body.includes('Cancel this payment'), 'a cancelled order reads "Cancelled by you" and offers no payment link');
    const cancelledPay = await request('GET', '/wallet/orders/' + id1 + '/pay');
    ok(/cancelled this payment/.test(msgOf(cancelledPay)), 'its payment page no longer opens: ' + msgOf(cancelledPay));
    // B3. Pacing (not a quota): after 10 payment pages in 10 minutes, a short wait between new ones.
    const c8 = await request('POST', '/wallet/orders/' + prev + '/cancel', { form: {} });
    ok(/Payment cancelled/.test(msgOf(c8)), 'cancel the eighth');
    const b9 = await post('pkg_20');
    const p9 = await request('GET', b9.location);
    ok(/^https:\/\/plisio\.net\/invoice\//.test(p9.location), 'the ninth page opens');
    await request('POST', '/wallet/orders/' + idOf(b9) + '/cancel', { form: {} });
    const b10 = await post('pkg_5');
    ok(/^https:\/\/plisio\.net\/invoice\//.test((await request('GET', b10.location)).location), 'the tenth page opens');
    await request('POST', '/wallet/orders/' + idOf(b10) + '/cancel', { form: {} });
    const before11 = api.invoices();
    const b11 = await post('pkg_10', 'USDT');
    const p11 = await request('GET', b11.location);
    ok(/Wait \d+ seconds/.test(msgOf(p11)) && /Nothing was charged/.test(msgOf(p11)), 'the eleventh within minutes waits a few seconds: ' + msgOf(p11));
    eq(api.invoices(), before11, 'no invoice was requested from Plisio');
    eq(orderOf(idOf(b11)).checkoutStartedAt, undefined, 'and the order is not marked as opened');
    // B4. An order that never reached a payment page is cancelled right away; the retry is free.
    const b12 = await post('pkg_20', 'USDT');
    const c12 = await request('POST', '/wallet/orders/' + idOf(b12) + '/cancel', { form: {} });
    ok(/Nothing was charged/.test(msgOf(c12)), 'no payment page yet: "Nothing was charged"');
    eq(orderOf(idOf(b12)).status, 'cancelled', 'status cancelled');
    // B5. The first (cancelled) invoice was paid after all: credited once by the payout job.
    const first = orderOf(id1);
    api.ops.get(first.plisio.txnId).status = 'completed';
    const cb = await request('POST', '/api/payments/webhook/plisio?json=true', { raw: signed(callbackFor(first, 'completed')), headers: { 'content-type': 'application/json' } });
    eq(cb.status, 200, 'Plisio\'s signed callback is accepted');
    await request('POST', '/api/payments/webhook/plisio?json=true', { raw: signed(callbackFor(first, 'completed')), headers: { 'content-type': 'application/json' } });
    await waitFor(() => orderOf(id1).status === 'captured', 15000, 'the payout job to credit the paid invoice');
    await new Promise((r) => setTimeout(r, 2500));
    const db = live();
    eq((db.finance.journal || []).filter((e) => e.idemKey === 'order:' + id1 + ':captured').length, 1, 'credited exactly once, although cancelled, with repeated callbacks and job runs');
    eq((db.ledger || []).filter((e) => e.userId === OWNER.id && e.type !== 'legacy').reduce((s, e) => s + Number(e.amountCents || 0), 0), 1000, 'the owner has the 10 Tokens of that order and nothing else');
    eq(db.finance.orders.filter((o) => o.status === 'captured').length, 1, 'no other order was credited');
    eq(serverErrors, [], 'no server errors');
  } finally {
    if (child) child.kill('SIGKILL');
    stand.close();
  }
  console.log('TokenBlox payment retry checks passed (' + checks + ' checks: no attempt limit, reuse, cancel, pacing, cleanup, credited once)');
})().catch((err) => { console.error(err); process.exit(1); });
