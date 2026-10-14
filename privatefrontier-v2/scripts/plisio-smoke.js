'use strict';
// Plisio crypto payments (lib/plisio.js), without real money or network:
//   Part A (in memory): owner-only gate, invoice request, callback verify_hash (Plisio's Node
//   algorithm), and every payment outcome through plisio.sync with a stand-in for Plisio's API:
//   pending, paid in full, overpaid, underpaid (also when Plisio's tolerance says "completed"),
//   expired with and without a partial payment, cancelled, wrong total / coin / currency,
//   another invoice id, forged and replayed callbacks, duplicate jobs. Balances, the sealed
//   ledger and the finance journal are checked after each.
//   Part B (HTTP, the real server.js in a throw-away folder, Token sales closed, a local stand-in
//   for api.plisio.net): the owner buys with Crypto, a player is refused on the server, the
//   callback route checks the hash, the success page credits nothing, the payout job credits
//   once, and the configured callback and return paths answer.
// No real Plisio key, no network, never touches data/db.json.
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');

const SECRET = 'plisio-smoke-secret-' + crypto.randomBytes(8).toString('hex');
process.env.LEDGER_SECRET = process.env.LEDGER_SECRET || 'plisio-smoke-ledger-key-0123456789abcd';
process.env.PLISIO_SECRET_KEY = SECRET;
process.env.PUBLIC_URL = 'https://tokenblox.example';
delete process.env.PLISIO_OWNER_TEST;
delete process.env.NODE_ENV;

const APP = path.join(__dirname, '..');
const store = require('../lib/store');
const plisio = require('../lib/plisio');
const payments = require('../lib/payments');
const finance = require('../lib/finance');
const journal = require('../lib/journal');
const economy = require('../lib/economy');
const security = require('../lib/security');

let checks = 0;
const ok = (c, m) => { assert.ok(c, m); checks++; };
const eq = (a, b, m) => { assert.deepEqual(a, b, m); checks++; };
const DAY = 86400000;
const person = (n, username, extra = {}) => ({ id: 'usr_00000000000000' + String(n).padStart(2, '0'), username, displayName: username, discordId: '93000000000000' + String(n).padStart(4, '0'), accountStanding: 'good', connections: { roblox: { connected: true, userId: String(77000 + n), username: username + 'RBX' } }, onboarding: { completedAt: new Date(Date.now() - 30 * DAY).toISOString() }, notificationPreferences: {}, createdAt: new Date(Date.now() - 40 * DAY).toISOString(), ...extra });
const OWNER = person(1, 'Boss', { isAdmin: true, staffRole: 'owner', residency: { code: 'IL', setAt: new Date().toISOString() } });
const PLAYER = person(11, 'Alpha', { residency: { code: 'IL', setAt: new Date().toISOString() } });
const MOD = person(12, 'Moddy', { isAdmin: true, staffRole: 'admin' });
function world() {
  const db = store.defaultDb();
  db.users = [structuredClone(OWNER), structuredClone(PLAYER), structuredClone(MOD)];
  store.normalizeDb(db);
  db.settings.finance = { ...(db.settings.finance || {}), packages: [{ id: 'pkg_10', priceCents: 1000, tokens: 1000, bonusTokens: 0, active: true }, { id: 'pkg_5', priceCents: 729, tokens: 500, bonusTokens: 0, active: true }] };
  economy.ensureLegacyBaseline(db);
  return db;
}
const U = (db, u) => db.users.find((x) => x.id === u.id);
const books = (db, where) => {
  const issues = [...journal.verify(db), ...economy.backingIssues(db), ...finance.poolIssues(db), ...payments.integrityIssues(db)];
  eq(issues.map((i) => i.key), [], where + ': books balanced and consistent');
};
// A callback exactly as Plisio sends it with ?json=true, signed like Plisio's Node example.
function signed(fields, secret = SECRET) {
  const body = { ...fields };
  body.verify_hash = crypto.createHmac('sha1', secret).update(JSON.stringify(fields)).digest('hex');
  return JSON.stringify(body);
}
function callbackFor(order, status, amount, extra = {}) {
  return { txn_id: order.plisio.txnId, ipn_type: 'invoice', merchant: 'TokenBlox', merchant_id: '6650aa', amount, currency: order.plisio.psys, order_number: order.id, order_name: 'TokenBlox Tokens', confirmations: '1', status, source_currency: 'USD', source_amount: (order.totalCents / 100).toFixed(2), comment: '', ...(order.plisio.psys === 'USDT' ? { source_rate: '1.000000', invoice_commission: '0.050000', invoice_sum: '10.000000' } : { source_rate: '0.00001600', invoice_commission: '0.00000080', invoice_sum: '0.00016000' }), invoice_total_sum: order.plisio.invoiceTotalSum, ...extra };
}
// Stand-in for Plisio's API (fetchImpl): records every call, answers from `ops`.
function fakeApi() {
  const calls = [], ops = new Map();
  // Balances and USD rates (GET /balances/<coin>, GET /currencies/USD) for the settlement tests.
  const balances = { BTC: '0', USDT: '0' }, rates = { BTC: '0.00001600', USDT: '1.000000' }, prices = {}, down = { on: false };
  let n = 0;
  const fetchImpl = async (url) => {
    const u = new URL(url);
    calls.push(u);
    const json = (status, body) => ({ status, text: async () => JSON.stringify(body) });
    if (u.searchParams.get('api_key') !== SECRET) return json(401, { status: 'error', data: { name: 'Unauthorized', message: 'Invalid API key', code: 401 } });
    if (u.pathname.endsWith('/invoices/new')) {
      const id = 'a1b2c3d4e5f6' + String(++n).padStart(12, '0');
      ops.set(id, { id, status: 'new' });
      return json(200, { status: 'success', data: { txn_id: id, invoice_url: 'https://plisio.net/invoice/' + id, invoice_total_sum: u.searchParams.get('currency') === 'BTC' ? '0.00016080' : '10.050000' } });
    }
    if (/\/(balances|currencies)\//.test(u.pathname) && down.on) return json(500, { status: 'error', data: { message: 'Internal server error', code: 108 } });
    const bm = u.pathname.match(/\/balances\/([A-Z]+)$/);
    if (bm) return balances[bm[1]] === undefined ? json(422, { status: 'error', data: { code: 105 } }) : json(200, { status: 'success', data: { psys_cid: bm[1], currency: bm[1], balance: balances[bm[1]] } });
    if (u.pathname.endsWith('/currencies/USD')) return json(200, { status: 'success', data: Object.entries(rates).map(([cid, r]) => ({ name: cid, cid, currency: cid, rate_usd: r, ...(prices[cid] ? { price_usd: prices[cid] } : {}), fiat: 'USD' })) });
    const m = u.pathname.match(/\/operations\/([A-Za-z0-9]+)$/);
    if (m) return ops.has(m[1]) ? json(200, { status: 'success', data: ops.get(m[1]) }) : json(404, { status: 'error', data: { name: 'Not Found', code: 111 } });
    return json(404, { status: 'error', data: { name: 'Not Found' } });
  };
  return { fetchImpl, calls, ops, balances, rates, prices, down };
}
// One in-memory database driven through sync with the stand-in (loadDb/saveDb are the db itself).
async function runSync(db, api, nowMs = Date.now()) { return plisio.sync(() => db, () => {}, { fetchImpl: api.fetchImpl, nowMs }); }
async function ownerOrder(db, api, coin = 'BTC', pkg = 'pkg_10') {
  let r = payments.createOrder(db, U(db, OWNER), { packageId: pkg, providerName: 'plisio', coin, termsVersion: 'test' });
  // The same purchase goes back to its open invoice (scripts/payment-retry-smoke.js); these checks
  // want a new order each time, so the owner cancels the open one first, as a player would.
  if (r.reused) { payments.abandonOrder(db, U(db, OWNER), r.order.id); r = payments.createOrder(db, U(db, OWNER), { packageId: pkg, providerName: 'plisio', coin, termsVersion: 'test' }); }
  assert.ok(r.order, JSON.stringify(r));
  const inv = await plisio.createInvoice(r.order, U(db, OWNER), { fetchImpl: api.fetchImpl });
  assert.ok(inv.record, JSON.stringify(inv));
  r.order.plisio = inv.record;
  return r.order;
}

(async () => {
  // ---------------- A1. switched off unless the owner test is on; owner only, on the server ----------------
  {
    const db = world();
    ok(plisio.configured() && !plisio.enabled(), 'a secret key alone does not switch Plisio on');
    ok(!payments.provider('plisio') && !plisio.allowedFor(db, U(db, OWNER)), 'without PLISIO_OWNER_TEST nobody can pay with it');
    eq(payments.createOrder(db, U(db, OWNER), { packageId: 'pkg_10', providerName: 'plisio', coin: 'BTC', termsVersion: 't' }).error, 'That payment method is not available.', 'refused on the server too');
    process.env.PLISIO_OWNER_TEST = '1';
    ok(plisio.enabled() && plisio.allowedFor(db, U(db, OWNER)), 'owner test on: the owner may pay');
    ok(!plisio.allowedFor(db, U(db, PLAYER)) && !plisio.allowedFor(db, U(db, MOD)), 'players and other staff may not');
    eq(payments.createOrder(db, U(db, PLAYER), { packageId: 'pkg_10', providerName: 'plisio', coin: 'BTC', termsVersion: 't' }).error, 'That payment method is not available.', 'a player posting the Crypto option directly is refused on the server');
    ok(/Bitcoin|Tether/.test(payments.createOrder(db, U(db, OWNER), { packageId: 'pkg_10', providerName: 'plisio', coin: 'DOGE', termsVersion: 't' }).error || ''), 'only BTC and USDT ERC-20');
    ok(/Token packages only/.test(payments.createOrder(db, U(db, OWNER), { packageId: 'pkg_10', kind: 'giftcard', providerName: 'plisio', coin: 'BTC', termsVersion: 't' }).error || ''), 'Tokens only (no gift cards or products) for now');
    ok(!payments.liveProviderConfigured(), 'Plisio never counts as a live provider: Token sales stay closed to players');
    ok(!require('../lib/financeAdmin').tokenSalesActive(db), 'Token sales stay closed');
    db.settings.finance.emergencyPause = true;
    ok(!plisio.allowedFor(db, U(db, OWNER)), 'the emergency pause closes the owner test too');
    delete db.settings.finance.emergencyPause;
    eq(plisio.coin('usdt').psys, 'USDT', 'USDT is Plisio\'s Tether ERC-20 id');
    eq(plisio.coin('BTC').network, 'Bitcoin network');
  }

  // ---------------- A2. the invoice request ----------------
  {
    const db = world(), api = fakeApi();
    const o = await ownerOrder(db, api, 'USDT', 'pkg_5');
    const q = api.calls[0].searchParams;
    eq(api.calls[0].origin + api.calls[0].pathname, 'https://api.plisio.net/api/v1/invoices/new', 'Plisio\'s documented endpoint');
    eq([q.get('source_currency'), q.get('source_amount'), q.get('order_number'), q.get('currency'), q.get('allowed_psys_cids')], ['USD', (o.totalCents / 100).toFixed(2), o.id, 'USDT', 'USDT'], 'the order\'s exact USD total, its id, and only the chosen coin');
    eq(q.get('callback_url'), 'https://tokenblox.example/api/payments/webhook/plisio?json=true', 'JSON callbacks to TokenBlox');
    eq([q.get('success_invoice_url'), q.get('fail_invoice_url')], ['https://tokenblox.example/wallet/orders/' + o.id, 'https://tokenblox.example/wallet/orders/' + o.id], 'both return buttons lead to the order page');
    ok(!JSON.stringify(o).includes(SECRET), 'the secret key is never stored on the order');
    eq(o.plisio.invoiceUrl, 'https://plisio.net/invoice/' + o.plisio.txnId);
    eq(plisio.openInvoice(o), o.plisio.invoiceUrl, 'an open invoice is reused');
    ok(plisio.openInvoice(o, Date.now() + 2 * 3600000) === null, 'an expired invoice is not reopened');
    process.env.PLISIO_SECRET_KEY = 'wrong-secret-key-123456';
    const bad = await plisio.createInvoice(o, U(db, OWNER), { fetchImpl: api.fetchImpl });
    ok(bad.error && !bad.error.includes('wrong-secret'), 'a refused invoice reports Plisio\'s message, never the key');
    process.env.PLISIO_SECRET_KEY = SECRET;
    const fake = await plisio.createInvoice(o, U(db, OWNER), { fetchImpl: async () => ({ status: 200, text: async () => JSON.stringify({ status: 'success', data: { txn_id: 'abcdef123456', invoice_url: 'https://evil.example/pay' } }) }) });
    ok(fake.error, 'a payment page outside plisio.net is never opened');
  }

  // ---------------- A3. callback verification (Plisio's Node algorithm) ----------------
  {
    const db = world(), api = fakeApi();
    const o = await ownerOrder(db, api);
    const good = signed(callbackFor(o, 'pending', '0.00008000'));
    eq(plisio.receiveCallback(db, good, {}, '203.0.113.9').status, 200, 'a correctly signed callback is accepted');
    eq(plisio.receiveCallback(db, good, {}, '203.0.113.9').message, 'Already recorded.', 'the same callback twice is recorded once');
    const forged = signed(callbackFor(o, 'completed', '0.00016080'), 'not-the-secret');
    eq(plisio.receiveCallback(db, forged, {}, '203.0.113.9').status, 422, 'a callback signed with another key is refused');
    const tampered = JSON.parse(signed(callbackFor(o, 'pending', '0.00008000'))); tampered.status = 'completed';
    eq(plisio.receiveCallback(db, JSON.stringify(tampered), {}, null).status, 422, 'changing any field breaks the hash');
    eq(plisio.receiveCallback(db, 'txn_id=1&status=completed', {}, null).status, 422, 'form posts (no ?json=true) are refused');
    ok(db.securityEvents.filter((e) => e.type === 'payment_webhook_refused').reduce((s, e) => s + (e.count || 1), 0) >= 3, 'refusals are security events');
    eq(o.status, 'created', 'a callback alone never credits');
    eq(finance.poolBalances(db, OWNER.id).funded_pending + finance.poolBalances(db, OWNER.id).funded, 0);
    process.env.PLISIO_CALLBACK_IPS = '198.51.100.7';
    eq(plisio.receiveCallback(db, signed(callbackFor(o, 'pending', '0.00009000')), {}, '203.0.113.9').status, 403, 'an optional address list refuses other senders');
    delete process.env.PLISIO_CALLBACK_IPS;
  }

  // ---------------- A4. outcomes through the payout job ----------------
  const scenario = async (title, { coin = 'BTC', api: apiStatus, callbacks = [], expect }) => {
    const db = world(), api = fakeApi();
    const o = await ownerOrder(db, api, coin);
    for (const c of callbacks) assert.equal(plisio.receiveCallback(db, signed(typeof c === 'function' ? c(o) : callbackFor(o, c[0], c[1], c[2] || {})), {}, null).status, 200, title + ': callback');
    if (apiStatus) api.ops.set(o.plisio.txnId, { id: o.plisio.txnId, status: apiStatus });
    await runSync(db, api);
    await runSync(db, api, Date.now() + 5 * 60000); // a second job run changes nothing more
    const p = finance.poolBalances(db, OWNER.id);
    expect(db, o, p.funded + p.funded_pending);
    books(db, title);
    return db;
  };
  await scenario('still pending', { api: 'pending', callbacks: [['pending', '0.00008000']], expect: (db, o, t) => { eq(o.status, 'created', 'pending: no credit'); eq(t, 0); } });
  await scenario('Plisio says completed but no signed notice yet', { api: 'completed', expect: (db, o, t) => { eq(o.status, 'created', 'waits for the signed amounts'); eq(t, 0); } });
  await scenario('paid in full (BTC)', { api: 'completed', callbacks: [['pending', '0.00008000'], ['completed', '0.00016080']], expect: (db, o, t) => {
    eq(o.status, 'captured', 'paid in full: credited'); eq(t, 1000, 'exactly the package\'s Tokens, once');
    eq(db.finance.paymentEvents.filter((e) => e.eventId === 'plisio:' + o.plisio.txnId + ':paid').length, 1, 'one applied event (a second job run is a duplicate)');
    eq(journal.balance(db, 'provider:plisio:clearing'), o.totalCents, 'the money is clearing at Plisio (no settlement limit set)');
    eq(o.providerTxnId, o.plisio.txnId);
  } });
  await scenario('paid in full (USDT ERC-20)', { coin: 'USDT', api: 'completed', callbacks: [['completed', '10.050000']], expect: (db, o, t) => { eq(t, 1000, 'USDT credited'); } });
  await scenario('overpaid (mismatch)', { api: 'mismatch', callbacks: [['mismatch', '0.00020000']], expect: (db, o, t) => { eq(t, 1000, 'the order\'s Tokens, not more'); ok((db.finance.riskFlags || []).some((f) => f.type === 'plisio_overpaid'), 'the owner is told to return the difference'); } });
  // Expired first (the job had not run yet), then Plisio calls it paid: the coin amount was fixed
  // at the old rate, so it is never credited automatically (security review, late payments).
  await scenario('expired notice, then paid before the job ran', { api: 'completed', callbacks: [['expired', '0'], ['completed', '0.00016080']], expect: (db, o, t) => { eq([o.status, t], ['created', 0], 'not credited'); ok(/expired before/.test(o.plisio.review || ''), 'sent to the owner for review'); } });
  await scenario('underpaid but marked completed (tolerance)', { api: 'completed', callbacks: [['completed', '0.00015000']], expect: (db, o, t) => { eq(t, 0, 'a short payment never buys Tokens'); ok(/Underpaid/.test(o.plisio.review), 'flagged for the owner'); ok((db.finance.riskFlags || []).some((f) => f.type === 'plisio_review')); } });
  await scenario('expired with a partial payment', { api: 'expired', callbacks: [['expired', '0.00005000']], expect: (db, o, t) => { eq(o.status, 'failed'); eq(t, 0); ok((db.finance.riskFlags || []).some((f) => f.type === 'plisio_partial_payment'), 'the owner is told to return the partial payment'); } });
  await scenario('expired unpaid', { api: 'expired', callbacks: [['expired', '0']], expect: (db, o, t) => { eq(o.status, 'failed'); eq(t, 0); ok(!(db.finance.riskFlags || []).some((f) => f.type === 'plisio_partial_payment')); } });
  await scenario('cancelled', { api: 'cancelled', expect: (db, o, t) => { eq(o.status, 'failed'); eq(t, 0); } });
  await scenario('wrong total in the callback', { api: 'completed', callbacks: [['completed', '0.00016080', { source_amount: '1.00' }]], expect: (db, o, t) => { eq(t, 0); ok(/not the order total/.test(o.plisio.review)); } });
  await scenario('paid in another coin', { api: 'completed', callbacks: [['completed', '0.00016080', { currency: 'LTC' }]], expect: (db, o, t) => { eq(t, 0); ok(/not BTC/.test(o.plisio.review)); } });
  await scenario('not USD', { api: 'completed', callbacks: [['completed', '0.00016080', { source_currency: 'EUR' }]], expect: (db, o, t) => { eq(t, 0); ok(/not in USD/.test(o.plisio.review)); } });
  await scenario('another invoice id for the order (switched coin)', { api: 'completed', callbacks: [(o) => callbackFor(o, 'completed', '0.00016080', { txn_id: 'ffffeeeeddddcccc00001111', switch_id: o.plisio.txnId })], expect: (db, o, t) => { eq(t, 0, 'never credited automatically'); ok(/another invoice/.test(o.plisio.review)); } });

  // Replays: a "completed" callback for a failed invoice, and a callback replayed after crediting.
  {
    const db = world(), api = fakeApi();
    const o = await ownerOrder(db, api);
    api.ops.set(o.plisio.txnId, { id: o.plisio.txnId, status: 'expired' });
    await runSync(db, api);
    eq(o.status, 'failed');
    plisio.receiveCallback(db, signed(callbackFor(o, 'completed', '0.00016080')), {}, null);
    api.ops.set(o.plisio.txnId, { id: o.plisio.txnId, status: 'completed' });
    await runSync(db, api, Date.now() + 10 * 60000);
    eq(o.status, 'failed', 'a failed order is never credited later by a replayed or late callback (the owner checks it in Plisio)');
    const o2 = await ownerOrder(db, api);
    const cb = signed(callbackFor(o2, 'completed', '0.00016080'));
    plisio.receiveCallback(db, cb, {}, null);
    api.ops.set(o2.plisio.txnId, { id: o2.plisio.txnId, status: 'completed' });
    await Promise.all([runSync(db, api), runSync(db, api)]);
    plisio.receiveCallback(db, cb, {}, null);
    await runSync(db, api, Date.now() + 10 * 60000);
    eq(finance.poolBalances(db, OWNER.id).funded + finance.poolBalances(db, OWNER.id).funded_pending, 1000, 'two jobs at once and a replayed callback still credit once');
    // A signed callback cannot move another order's Tokens: Plisio's API is asked for this order's own invoice.
    const o3 = await ownerOrder(db, api);
    plisio.receiveCallback(db, signed({ ...callbackFor(o3, 'completed', '0.00016080'), txn_id: o2.plisio.txnId }), {}, null);
    await runSync(db, api, Date.now() + 20 * 60000);
    eq(o3.status, 'created', 'an invoice paid for another order never pays this one');
    books(db, 'replays');
  }

  // ---------------- A5. findings from the security review ----------------
  {
    // Out-of-order callbacks: a late "pending" retry never hides the "completed" one.
    const db = world(), api = fakeApi();
    const o = await ownerOrder(db, api);
    plisio.receiveCallback(db, signed(callbackFor(o, 'completed', '0.00016080', { confirmations: '2' })), {}, null);
    plisio.receiveCallback(db, signed(callbackFor(o, 'pending', '0.00016080', { confirmations: '0' })), {}, null);
    api.ops.set(o.plisio.txnId, { id: o.plisio.txnId, status: 'completed' });
    await runSync(db, api);
    eq(o.status, 'captured', 'credited although a pending retry arrived after the completed notice');
    // A full payment after the invoice expired: never credited, never shown as Paid, the owner is told.
    const o2 = await ownerOrder(db, api);
    api.ops.set(o2.plisio.txnId, { id: o2.plisio.txnId, status: 'expired' });
    await runSync(db, api, Date.now() + 5 * 60000);
    eq(o2.status, 'failed');
    plisio.receiveCallback(db, signed(callbackFor(o2, 'completed', '0.00016080')), {}, null);
    eq([o2.status, o2.plisio.status, o2.plisio.lateStatus], ['failed', 'expired', 'completed'], 'a late payment is kept apart from the order\'s own status');
    ok((db.finance.riskFlags || []).some((f) => f.type === 'plisio_late_payment'), 'and the owner is told to return it');
    const page = require('../lib/paymenthtml').orderPage(db, U(db, OWNER), o2);
    ok(!/<dd>Paid<\/dd>/.test(typeof page === 'string' ? page : String(page.body || page)), 'the order page never says Paid on a failed order');
    // Plisio says paid but no signed notice arrives: the owner is told after 30 minutes, once.
    const o3 = await ownerOrder(db, api);
    api.ops.set(o3.plisio.txnId, { id: o3.plisio.txnId, status: 'completed' });
    const t0 = Date.now() + 10 * 60000;
    await runSync(db, api, t0);
    ok(!(db.finance.riskFlags || []).some((f) => f.detail.includes(o3.id)), 'not straight away');
    await runSync(db, api, t0 + 31 * 60000);
    await runSync(db, api, t0 + 40 * 60000);
    eq((db.finance.riskFlags || []).filter((f) => f.detail.includes(o3.id)).length, 1, 'once after 30 minutes');
    eq(o3.status, 'created', 'still not credited without the amounts');
    // An invoice still open after three days: the owner is told once and it is no longer polled.
    const o4 = await ownerOrder(db, api);
    o4.createdAt = new Date(Date.now() - 4 * DAY).toISOString();
    await runSync(db, api); await runSync(db, api, Date.now() + 5 * 60000);
    eq((db.finance.riskFlags || []).filter((f) => f.detail.includes(o4.id)).length, 1, 'a stale invoice is flagged once');
    // Plisio's fields are escaped on the order page.
    const o5 = await ownerOrder(db, api);
    plisio.receiveCallback(db, signed(callbackFor(o5, '<time><img src=x id=pwn>', '<time><svg id=pwn2>')), {}, null);
    const html = String(require('../lib/paymenthtml').orderPage(db, U(db, OWNER), o5));
    ok(!html.includes('<img src=x id=pwn>') && !html.includes('<svg id=pwn2>') && html.includes('&lt;img src=x id=pwn&gt;'), 'callback text is escaped');
    // The owner's business deposit never picks Plisio (it takes Token packages only).
    const fr = require('fs').readFileSync(require('path').join(__dirname, '..', 'lib', 'financeRoutes.js'), 'utf8');
    ok(/filter\(\(k\) => k !== 'plisio'\)/.test(fr), 'business deposits skip Plisio');
    books(db, 'review findings');
  }

  // ---------------- A6. Plisio's processing fee (from Plisio's own figures, never assumed) ----------------
  {
    const feeCase = async (title, coinId, fig, check) => {
      const db = world(), api = fakeApi();
      const o = await ownerOrder(db, api, coinId);
      o.plisio.invoiceTotalSum = fig.invoice_total_sum;
      plisio.receiveCallback(db, signed(callbackFor(o, 'completed', fig.invoice_total_sum, fig)), {}, null);
      api.ops.set(o.plisio.txnId, { id: o.plisio.txnId, status: 'completed' });
      await runSync(db, api); await runSync(db, api, Date.now() + 5 * 60000);
      const p = finance.poolBalances(db, OWNER.id);
      eq(p.funded + p.funded_pending, 1000, title + ': the player gets exactly the package\'s Tokens, whatever the fee');
      eq(journal.balance(db, 'player:' + OWNER.id + ':token_backing'), -1000, title + ': the Tokens stay fully backed ($10)');
      check(db, o);
      books(db, title);
    };
    const fees = (db) => journal.balance(db, 'expense:provider_fees');
    // BTC, the buyer pays Plisio's 0.5% on top (the shop setting "client pays").
    await feeCase('BTC, buyer pays 0.5%', 'BTC', { source_rate: '0.00001600', invoice_sum: '0.00016000', invoice_commission: '0.00000080', invoice_total_sum: '0.00016080' }, (db, o) => {
      eq([o.plisio.fee.payer, o.plisio.fee.feeCents, o.plisio.fee.buyerFeeCents], ['client', 0, 5], 'the buyer paid about $0.05; TokenBlox paid nothing');
      eq(fees(db), 0, 'no fee in TokenBlox\'s books');
      eq(journal.balance(db, 'provider:plisio:clearing'), 1000, '$10 is due from Plisio');
    });
    // BTC, TokenBlox pays the 0.5% (the shop setting "site pays").
    await feeCase('BTC, TokenBlox pays 0.5%', 'BTC', { source_rate: '0.00001600', invoice_sum: '0.00015920', invoice_commission: '0.00000080', invoice_total_sum: '0.00016000' }, (db, o) => {
      eq([o.plisio.fee.payer, o.plisio.fee.feeCents], ['shop', 5], 'TokenBlox paid $0.05');
      eq(fees(db), 5, 'booked once as a provider fee');
      eq(journal.balance(db, 'provider:plisio:clearing'), 995, '$9.95 is due from Plisio');
      eq(o.margin.settlementCents, 995, 'the margin uses the money actually received');
    });
    // USDT ERC-20: Plisio's minimum commission of $0.50 (it is 0.5% but at least $0.50).
    await feeCase('USDT, TokenBlox pays the $0.50 minimum', 'USDT', { source_rate: '1.000000', invoice_sum: '9.500000', invoice_commission: '0.500000', invoice_total_sum: '10.000000' }, (db, o) => {
      eq([o.plisio.fee.payer, o.plisio.fee.feeCents], ['shop', 50], 'the $0.50 minimum is TokenBlox\'s cost');
      eq(fees(db), 50); eq(journal.balance(db, 'provider:plisio:clearing'), 950);
      // If a settlement step is added later, it moves only the $9.50 left and never books the fee twice.
      const r = payments.applyVerified(db, 'plisio', { provider: 'plisio', eventId: 'plisio:' + o.plisio.txnId + ':settled', type: 'settled', orderId: o.id, txnId: o.plisio.txnId, amountCents: 1000, currency: 'USD', feeCents: 50 }, Date.now());
      ok(r.applied, 'a settlement applies');
      eq([fees(db), journal.balance(db, 'provider:plisio:clearing'), journal.balance(db, 'provider:plisio:settled'), o.feeCents, o.margin.settlementCents], [50, 0, 950, 50, 950], 'settlement after the fee: $9.50 settled, the fee booked once');
    });
    await feeCase('USDT, buyer pays the $0.50 minimum', 'USDT', { source_rate: '1.000000', invoice_sum: '10.000000', invoice_commission: '0.500000', invoice_total_sum: '10.500000' }, (db, o) => {
      eq([o.plisio.fee.payer, o.plisio.fee.feeCents, o.plisio.fee.buyerFeeCents], ['client', 0, 50], 'the buyer saw 10.50 USDT: $10 for the Tokens plus Plisio\'s $0.50');
      eq(fees(db), 0);
      const html = String(require('../lib/paymenthtml').orderPage(db, U(db, OWNER), o));
      ok(html.includes('0.500000 USDT · paid by you on top of the price (about $0.50)'), 'the order page says who paid the fee');
    });
    await feeCase('USDT, no commission', 'USDT', { source_rate: '1.000000', invoice_sum: '10.000000', invoice_commission: '0.000000', invoice_total_sum: '10.000000' }, (db, o) => { eq([o.plisio.fee.payer, fees(db)], ['none', 0]); });
    // A larger order: the fee scales with the amount.
    {
      const db = world(), api = fakeApi();
      db.settings.finance.packages.push({ id: 'pkg_100', priceCents: 10000, tokens: 10000, bonusTokens: 0, active: true });
      const r = payments.createOrder(db, U(db, OWNER), { packageId: 'pkg_100', providerName: 'plisio', coin: 'USDT', termsVersion: 't' });
      const inv = await plisio.createInvoice(r.order, U(db, OWNER), { fetchImpl: api.fetchImpl }); r.order.plisio = { ...inv.record, invoiceTotalSum: '100.000000' };
      plisio.receiveCallback(db, signed(callbackFor(r.order, 'completed', '100.000000', { source_rate: '1.000000', invoice_sum: '99.500000', invoice_commission: '0.500000', invoice_total_sum: '100.000000' })), {}, null);
      api.ops.set(r.order.plisio.txnId, { id: r.order.plisio.txnId, status: 'completed' });
      await runSync(db, api);
      eq([r.order.plisio.fee.feeCents, journal.balance(db, 'expense:provider_fees'), journal.balance(db, 'provider:plisio:clearing')], [50, 50, 9950], '$100 order: 0.5% = $0.50, booked once');
      books(db, '$100 order');
    }
    // Missing or inconsistent figures: no fee is guessed; the owner is told; the Tokens are still right.
    await feeCase('fee figures missing', 'BTC', { source_rate: undefined, invoice_sum: '0.00016000', invoice_commission: '0.00000080', invoice_total_sum: '0.00016080' }, (db, o) => {
      eq([o.plisio.fee.status, journal.balance(db, 'expense:provider_fees')], ['unknown', 0], 'no fee booked without Plisio\'s rate');
      ok((db.finance.riskFlags || []).some((f) => f.type === 'plisio_fee_unknown'), 'the owner is told');
    });
    await feeCase('fee figures do not add up', 'USDT', { source_rate: '1.000000', invoice_sum: '9.000000', invoice_commission: '0.500000', invoice_total_sum: '10.000000' }, (db, o) => {
      eq([o.plisio.fee.status, journal.balance(db, 'expense:provider_fees')], ['unknown', 0]);
    });
    // Security review: a zero sum and a rate too rounded to tell who paid are "unknown", never guessed.
    eq(plisio.reconcileFee({ totalCents: 599, cryptoCoin: 'BTC' }, { sourceRate: '0.0000088', invoiceSum: '0', commission: '0.5', invoiceTotalSum: '0.5' }).status, 'unknown', 'a zero invoice_sum is unknown (no division by zero)');
    eq(plisio.reconcileFee({ totalCents: 10000, cryptoCoin: 'BTC' }, { sourceRate: '0.00000884', invoiceSum: '0.00088412', commission: '0.00000088', invoiceTotalSum: '0.00088500' }).status, 'unknown', 'a rounded rate that cannot tell client from shop is unknown');
    // A fee that cannot be booked never undoes the credit.
    {
      const db = world(), api = fakeApi();
      const o = await ownerOrder(db, api, 'USDT'); o.plisio.invoiceTotalSum = '10.000000';
      plisio.receiveCallback(db, signed(callbackFor(o, 'completed', '10.000000', { source_rate: '1.000000', invoice_sum: '9.500000', invoice_commission: '0.500000', invoice_total_sum: '10.000000' })), {}, null);
      api.ops.set(o.plisio.txnId, { id: o.plisio.txnId, status: 'completed' });
      const jr = require('../lib/journal'), post = jr.post;
      jr.post = (d, e) => { if (e.kind === 'payment_fee') throw new Error('test: journal refused'); return post(d, e); };
      try { await runSync(db, api); } finally { jr.post = post; }
      const p = finance.poolBalances(db, OWNER.id);
      eq([o.status, p.funded + p.funded_pending, o.plisio.fee.status, journal.balance(db, 'expense:provider_fees')], ['captured', 1000, 'unknown', 0], 'credited; the fee is left unknown, not half booked');
      ok((db.finance.riskFlags || []).some((f) => f.type === 'plisio_fee_unknown' && /booking Plisio's fee failed/.test(f.detail)), 'the owner is told');
      books(db, 'fee booking failed');
    }
    // One order whose answer cannot be applied never holds back the others.
    {
      const db = world(), api = fakeApi();
      const bad = await ownerOrder(db, api), good = await ownerOrder(db, api);
      for (const o of [bad, good]) { plisio.receiveCallback(db, signed(callbackFor(o, 'completed', '0.00016080')), {}, null); api.ops.set(o.plisio.txnId, { id: o.plisio.txnId, status: 'completed' }); }
      const av = payments.applyVerified;
      payments.applyVerified = (d, prov, ev, now) => { if (ev.orderId === bad.id) throw new Error('test: broken order'); return av(d, prov, ev, now); };
      let r; try { r = await runSync(db, api); } finally { payments.applyVerified = av; }
      eq([bad.status, good.status, r.applied], ['created', 'captured', 1], 'the good order is credited although the first one failed');
      ok((db.finance.riskFlags || []).some((f) => f.type === 'plisio_review' && f.detail.includes(bad.id) && /checking Plisio's answer failed/.test(f.detail)), 'the owner is told about the broken one');
    }
    // Credentials: an error that echoes the key never keeps it; production only talks to Plisio's https host.
    {
      const db = world(), api = fakeApi(); const o = await ownerOrder(db, api);
      const r = await plisio.createInvoice(o, U(db, OWNER), { fetchImpl: async () => ({ status: 401, text: async () => JSON.stringify({ status: 'error', data: { message: 'Invalid key ' + SECRET } }) }) });
      ok(r.error && !r.error.includes(SECRET), 'Plisio\'s error text is kept without the key: ' + r.error);
      const env = { NODE_ENV: process.env.NODE_ENV, PLISIO_API_BASE: process.env.PLISIO_API_BASE };
      try {
        process.env.NODE_ENV = 'production';
        for (const bad of ['http://api.plisio.net/api/v1', 'https://evil.example/api/v1', 'https://api.plisio.net.evil.example/x']) { process.env.PLISIO_API_BASE = bad; eq(plisio.config().apiBase, 'https://api.plisio.net/api/v1', 'production ignores ' + bad); }
        process.env.PLISIO_API_BASE = 'https://api.plisio.net/api/v1/'; eq(plisio.config().apiBase, 'https://api.plisio.net/api/v1');
      } finally { for (const [k, v] of Object.entries(env)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
    }
    // Unit check of the rule itself.
    eq(plisio.reconcileFee({ totalCents: 500, cryptoCoin: 'USDT' }, { sourceRate: '1.000000', invoiceSum: '4.500000', commission: '0.500000', invoiceTotalSum: '5.000000' }).feeCents, 50, '$5 USDT order, minimum fee $0.50 paid by TokenBlox');
    eq(plisio.reconcileFee({ totalCents: 300, cryptoCoin: 'USDT' }, { sourceRate: '1.000000', invoiceSum: '3.000000', commission: '0.500000', invoiceTotalSum: '3.500000' }).buyerFeeCents, 50, 'the owner\'s $3 invoice: 3.50 USDT = $3 + Plisio\'s $0.50 minimum, paid by the buyer');
  }

  // ---------------- A7. settlement (owner decision: option A with safeguards) ----------------
  {
    const USD = (db, a) => journal.balance(db, a);
    const paidUsdt = async (db, api, fig = { source_rate: '1.000000', invoice_sum: '10.000000', invoice_commission: '0.000000', invoice_total_sum: '10.000000' }) => {
      const o = await ownerOrder(db, api, 'USDT'); o.plisio.invoiceTotalSum = fig.invoice_total_sum;
      plisio.receiveCallback(db, signed(callbackFor(o, 'completed', fig.invoice_total_sum, fig)), {}, null);
      api.ops.set(o.plisio.txnId, { id: o.plisio.txnId, status: 'completed' });
      return o;
    };
    const balanceCalls = (api) => api.calls.filter((u) => /\/(balances|currencies)\//.test(u.pathname)).length;
    // No limit set (the default): nothing settles, and Plisio's balance is not even asked.
    {
      const db = world(), api = fakeApi();
      const o = await paidUsdt(db, api); api.balances.USDT = '10.000000';
      await runSync(db, api);
      eq([o.status, USD(db, 'provider:plisio:clearing'), USD(db, 'provider:plisio:settled'), balanceCalls(api)], ['captured', 1000, 0, 0], 'no limit: the payment stays clearing');
      eq(finance.poolBalances(db, OWNER.id).funded_pending, 1000, 'its Tokens stay clearing');
      books(db, 'no settlement limit');
    }
    // Within the limit: settled once Plisio confirms, and the Tokens become usable.
    {
      const db = world(), api = fakeApi(); db.settings.finance.plisioHeldCapCents = 5000;
      const o = await paidUsdt(db, api); api.balances.USDT = '10.000000';
      const r = await runSync(db, api);
      eq([r.settled, o.status, USD(db, 'provider:plisio:clearing'), USD(db, 'provider:plisio:settled')], [1, 'cleared', 0, 1000], 'settled at Plisio, counted as business money');
      eq(finance.poolBalances(db, OWNER.id), { promo: 0, funded_pending: 0, funded: 1000 }, 'the Tokens are usable');
      eq(db.finance.paymentEvents.filter((e) => e.eventId === 'plisio:' + o.plisio.txnId + ':settled').length, 1, 'one settlement event');
      await runSync(db, api, Date.now() + 10 * 60000);
      eq([USD(db, 'provider:plisio:settled'), db.finance.paymentEvents.filter((e) => e.type === 'settled').length], [1000, 1], 'a later run settles nothing twice');
      eq([db.finance.plisioHeld.ok, db.finance.plisioHeld.usdCents], [true, 1000], 'Plisio\'s balance is recorded for the owner');
      books(db, 'settled within the limit');
    }
    // Over the limit: the oldest settles, the next waits until the owner withdraws.
    {
      const db = world(), api = fakeApi(); db.settings.finance.plisioHeldCapCents = 1500;
      const A = await paidUsdt(db, api), B = await paidUsdt(db, api); api.balances.USDT = '20.000000';
      const t0 = Date.now();
      await runSync(db, api, t0);
      eq([A.status, B.status, USD(db, 'provider:plisio:settled'), USD(db, 'provider:plisio:clearing')], ['cleared', 'captured', 1000, 1000], '$10 counted at Plisio; the second $10 would make $20 > $15, so it waits');
      eq(finance.poolBalances(db, OWNER.id), { promo: 0, funded_pending: 1000, funded: 1000 }, 'the waiting payment\'s Tokens stay clearing');
      const v = plisio.settlementView(db);
      eq([v.capCents, v.countedCents, v.waitingCount, v.waitingCents], [1500, 1000, 1, 1000], 'the owner sees the limit, what is counted and what waits');
      const html = String(require('../lib/financehtml').financePage(db, U(db, OWNER), {}));
      ok(html.includes('Plisio settlement') && html.includes('plisioHeldCapCents'), 'Admin → Finance shows the panel and the limit setting');
      ok(!html.includes('&lt;time'), 'the check time is shown as a time, not as escaped markup (review L4)');
      ok(html.includes('/admin/finance/plisio/orders/' + B.id + '/refund') && html.includes('/admin/finance/plisio/orders/' + A.id + '/refund'), 'a refund made in Plisio can be recorded for waiting and settled payments');
      api.balances.USDT = '20.000000';
      await runSync(db, api, t0 + 60000);
      eq(B.status, 'captured', 'still waiting (nothing was withdrawn; and Plisio is asked at most every 2 minutes)');
      api.balances.USDT = '10.000000'; // the owner withdrew the $10 settled at Plisio to their own wallet
      await runSync(db, api, t0 + 3 * 60000);
      eq([B.status, USD(db, 'provider:plisio:settled'), USD(db, 'provider:plisio:clearing')], ['cleared', 2000, 0], 'after the withdrawal the waiting payment settles');
      eq(finance.poolBalances(db, OWNER.id).funded, 2000);
      books(db, 'settled after a withdrawal');
    }
    // Plisio cannot be read: nothing settles, the owner sees why.
    {
      const db = world(), api = fakeApi(); db.settings.finance.plisioHeldCapCents = 5000;
      const o = await paidUsdt(db, api); api.down.on = true;
      await runSync(db, api);
      eq([o.status, db.finance.plisioHeld.ok, USD(db, 'provider:plisio:settled')], ['captured', false, 0], 'fail closed');
      ok(/could not be read/.test(db.finance.plisioHeld.error));
      api.rates.USDT = '0';
      api.down.on = false;
      await runSync(db, api, Date.now() + 5 * 60000);
      eq(o.status, 'captured', 'a zero rate is unreadable too');
      books(db, 'Plisio unreachable');
    }
    // Owner review (12 Oct) 1: a payment whose Plisio fee is unknown keeps its Tokens but never
    // settles until the fee is recorded (a TokenBlox-paid fee would otherwise count as money).
    {
      const db = world(), api = fakeApi(); db.settings.finance.plisioHeldCapCents = 5000;
      const o = await paidUsdt(db, api, { source_rate: undefined, invoice_sum: '9.500000', invoice_commission: '0.500000', invoice_total_sum: '10.000000' });
      api.balances.USDT = '9.500000';
      const t0 = Date.now();
      await runSync(db, api, t0);
      eq([o.status, o.plisio.fee.status, finance.poolBalances(db, OWNER.id).funded_pending, USD(db, 'provider:plisio:settled')], ['captured', 'unknown', 1000, 0], 'credited, fee unknown, not settled');
      eq(plisio.settlementView(db).stopped.map((x) => x.why), ['fee'], 'shown as stopped: fee unknown');
      eq(plisio.resolveFee(db, U(db, PLAYER), o.id, '0.50', 'Plisio shows 0.50 USDT commission').error, 'Only the owner can record a Plisio fee.', 'owner only');
      ok(/less than the order total/.test(plisio.resolveFee(db, U(db, OWNER), o.id, '10', 'Plisio shows 10 USDT commission').error), 'a fee must be below the total');
      ok(plisio.resolveFee(db, U(db, OWNER), o.id, '0.50', 'Plisio shows 0.50 USDT commission paid by the shop').ok);
      ok(/already recorded/.test(plisio.resolveFee(db, U(db, OWNER), o.id, '0.50', 'Plisio shows 0.50 USDT commission paid by the shop').error), 'recorded once');
      eq([USD(db, 'expense:provider_fees'), USD(db, 'provider:plisio:clearing'), o.feeBookedCents], [50, 950, 50], 'the fee is booked once');
      await runSync(db, api, t0 + 5 * 60000);
      eq([o.status, USD(db, 'provider:plisio:settled'), USD(db, 'provider:plisio:clearing'), USD(db, 'expense:provider_fees')], ['cleared', 950, 0, 50], 'then it settles net of the fee, which is not booked twice');
      eq(finance.poolBalances(db, OWNER.id).funded, 1000, 'the player keeps exactly the package\'s Tokens');
      ok(db.auditLog.some((e) => e.action === 'finance_plisio_fee_recorded' && e.targetId === o.id), 'audited');
      books(db, 'unknown fee then recorded');
    }
    // A fee booked before an interruption (journal entry exists, fee still marked unknown) can be
    // recorded with the same figure, never booked twice; a different figure is refused.
    {
      const db = world(), api = fakeApi(); db.settings.finance.plisioHeldCapCents = 5000;
      const o = await paidUsdt(db, api, { source_rate: undefined, invoice_sum: '9.500000', invoice_commission: '0.500000', invoice_total_sum: '10.000000' });
      await runSync(db, api);
      journal.post(db, { kind: 'payment_fee', idemKey: 'order:' + o.id + ':fee', refs: { orderId: o.id, provider: 'plisio' }, lines: [{ account: 'expense:provider_fees', currency: 'USD', amount: 50 }, { account: 'provider:plisio:clearing', currency: 'USD', amount: -50 }] });
      ok(/0.50 USD is already booked/.test(plisio.resolveFee(db, U(db, OWNER), o.id, '0.40', 'Plisio shows 0.40 USDT commission').error), 'a different figure is refused');
      ok(plisio.resolveFee(db, U(db, OWNER), o.id, '0.50', 'Plisio shows 0.50 USDT commission').ok, 'the same figure is accepted');
      eq([USD(db, 'expense:provider_fees'), o.feeBookedCents, o.plisio.fee.status], [50, 50, 'ok'], 'booked once');
      books(db, 'interrupted fee booking');
    }
    // Owner review 2a: refunded in Plisio before it settled. Plisio's balance no longer holds it,
    // so it never settles (the race), and recording the refund takes its clearing Tokens back.
    {
      const db = world(), api = fakeApi(); db.settings.finance.plisioHeldCapCents = 5000;
      const o = await paidUsdt(db, api); api.balances.USDT = '0'; // refunded in Plisio's dashboard
      const t0 = Date.now();
      await runSync(db, api, t0);
      eq([o.status, USD(db, 'provider:plisio:settled'), db.finance.plisioHeld.shortfallOrderId], ['captured', 0, o.id], 'not settled: Plisio\'s balance no longer holds it');
      ok((db.finance.riskFlags || []).some((f) => f.type === 'plisio_review' && /no longer holds/.test(f.detail)), 'the owner is told');
      ok(String(require('../lib/financehtml').financePage(db, U(db, OWNER), {})).includes('no longer holds it'), 'the panel says so');
      eq(plisio.recordManualRefund(db, U(db, PLAYER), o.id, 'Refunded by hand in Plisio').error, 'Only the owner can record a Plisio refund.', 'owner only');
      ok(/at least 10/.test(plisio.recordManualRefund(db, U(db, OWNER), o.id, 'short').error), 'a reason is required');
      const r = plisio.recordManualRefund(db, U(db, OWNER), o.id, 'Refunded 10 USDT by hand in Plisio, ticket 7');
      ok(r.ok && !r.exposure, 'recorded; nothing owed');
      eq([o.status, finance.poolBalances(db, OWNER.id).funded_pending, USD(db, 'provider:plisio:clearing'), journal.balance(db, 'player:' + OWNER.id + ':token_backing')], ['refunded', 0, 0, 0], 'the clearing Tokens and their backing went back with the money');
      eq(plisio.recordManualRefund(db, U(db, OWNER), o.id, 'Refunded 10 USDT by hand in Plisio, again').error, 'This refund is already recorded.', 'a second click changes nothing');
      api.balances.USDT = '10.000000';
      await runSync(db, api, t0 + 5 * 60000);
      eq([o.status, USD(db, 'provider:plisio:settled'), db.finance.paymentEvents.filter((e) => e.type === 'refunded').length], ['refunded', 0, 1], 'a refunded payment never settles; one refund');
      ok(db.auditLog.some((e) => e.action === 'finance_plisio_manual_refund' && e.targetId === o.id), 'audited');
      books(db, 'refund before settlement');
    }
    // Policy review (October 2026): refunded before it settled after Plisio's fee was booked out
    // of clearing. The payer gets the whole total back, so clearing ends at zero and the fee part
    // leaves the settled money (before the fix clearing kept -0.50 forever and the settled money
    // read 0.50 too high once other payments settled).
    {
      const db = world(), api = fakeApi(); db.settings.finance.plisioHeldCapCents = 5000;
      const o = await paidUsdt(db, api, { source_rate: undefined, invoice_sum: '9.500000', invoice_commission: '0.500000', invoice_total_sum: '10.000000' });
      api.balances.USDT = '0';
      await runSync(db, api);
      ok(plisio.resolveFee(db, U(db, OWNER), o.id, '0.50', 'Plisio shows 0.50 USDT commission paid by the shop').ok, 'the fee is recorded');
      eq([o.status, USD(db, 'provider:plisio:clearing'), USD(db, 'expense:provider_fees')], ['captured', 950, 50], 'clearing holds the total less the fee');
      ok(plisio.recordManualRefund(db, U(db, OWNER), o.id, 'Refunded 10 USDT by hand in Plisio, ticket 9').ok, 'the refund is recorded');
      eq([o.status, USD(db, 'provider:plisio:clearing'), USD(db, 'provider:plisio:settled'), USD(db, 'expense:provider_fees')], ['refunded', 0, -50, 50], 'no clearing residue; the fee part left the settled money');
      eq(economy.position(db).clearing, 0, 'nothing is left clearing for a refunded order');
      books(db, 'refund before settlement after a booked fee');
    }
    // Owner review 2b: refunded after it settled (usable Tokens). The settled money goes down.
    {
      const db = world(), api = fakeApi(); db.settings.finance.plisioHeldCapCents = 5000;
      const o = await paidUsdt(db, api); api.balances.USDT = '10.000000';
      await runSync(db, api);
      eq([o.status, finance.poolBalances(db, OWNER.id).funded], ['cleared', 1000]);
      const r = plisio.recordManualRefund(db, U(db, OWNER), o.id, 'Refunded 10 USDT by hand in Plisio after it settled');
      ok(r.ok && !r.exposure);
      eq([o.status, finance.poolBalances(db, OWNER.id).funded, USD(db, 'provider:plisio:settled'), journal.balance(db, 'player:' + OWNER.id + ':token_backing')], ['refunded', 0, 0, 0], 'the usable Tokens and the settled money go back');
      ok(/already recorded/.test(plisio.recordManualRefund(db, U(db, OWNER), o.id, 'Refunded 10 USDT by hand in Plisio after it settled').error), 'once');
      books(db, 'refund after settlement');
    }
    // Owner review 2c: Tokens usable at once (business funds covered them), partly spent, while
    // another Plisio purchase is still clearing: the agreed hybrid rule applies.
    {
      const db = world(), api = fakeApi();
      require('./helpers/fund').fundBusiness(db, 100);
      const A = await paidUsdt(db, api);
      await runSync(db, api);
      ok(A.instant, 'A was usable at once');
      ok(economy.sell(db, U(db, OWNER), { sku: 'item:test:hat', name: 'Test hat', priceCents: 700, category: 'shop', payWith: 'tokens', testOverride: true, deliver: () => {} }).ok, 'spent 7');
      db.finance.fundingSources = []; // later purchases are not covered by business funds
      journal.post(db, { kind: 'test_withdraw_capital', lines: [{ account: 'provider:testpay:settled', currency: 'USD', amount: -10000 }, { account: 'equity:owner_capital', currency: 'USD', amount: 10000 }] });
      const B = await paidUsdt(db, api);
      await runSync(db, api, Date.now() + 5 * 60000);
      ok(!B.instant && B.status === 'captured', 'B is still clearing');
      const before = finance.poolBalances(db, OWNER.id);
      const r = plisio.recordManualRefund(db, U(db, OWNER), A.id, 'Refunded A by hand in Plisio, ticket 9');
      ok(r.ok && A.status === 'refunded', 'refund recorded');
      const after = finance.poolBalances(db, OWNER.id), owed = r.exposure ? r.exposure.tokens : 0;
      eq((before.funded + before.funded_pending) - (after.funded + after.funded_pending) + owed, 1000, 'exactly A\'s 10 Tokens are taken back or owed, once');
      // The site's refund rule decides which Tokens: with the agreed hybrid rule (PR #88:
      // payments.clearReturned / collectFromCleared) another purchase's clearing Tokens are never
      // taken; main's earlier rule takes clearing Tokens first.
      if (typeof payments.clearReturned === 'function') {
        ok(r.exposure && r.exposure.tokens === 700, 'hybrid rule: 3 final Tokens taken, 7 owed');
        eq(after, { promo: 0, funded_pending: 1000, funded: 0 }, 'hybrid rule: B\'s clearing Tokens are never taken');
      }
      ok(payments.onHold(db, OWNER.id), 'payment hold after the refund');
      ok(/already recorded/.test(plisio.recordManualRefund(db, U(db, OWNER), A.id, 'Refunded A by hand in Plisio, ticket 9').error), 'no double recovery');
      eq(finance.poolBalances(db, OWNER.id), after, 'a second click takes nothing');
      books(db, 'refund of instant Tokens partly spent');
      // The rest of the hybrid rule (PR #88), end to end on Plisio: the hold stays while Tokens are
      // owed, the 7 owed are taken when B settles at Plisio and clears, and the hold then ends on
      // its own. Plisio's settlement and the fee stay as they were.
      if (typeof payments.liftSettledHolds === 'function') {
        payments.liftSettledHolds(db);
        ok(payments.onHold(db, OWNER.id), 'the hold stays while 7 Tokens are owed');
        db.settings.finance.plisioHeldCapCents = 5000;
        api.balances.USDT = '10.050000';
        await runSync(db, api, Date.now() + 10 * 60000);
        eq([B.status, r.exposure.resolvedAt ? 'resolved' : 'open', r.exposure.recoveredTokens], ['cleared', 'resolved', 700], 'B settled at Plisio and cleared; the 7 owed were taken from it');
        eq(finance.poolBalances(db, OWNER.id), { promo: 0, funded_pending: 0, funded: 300 }, 'the player keeps B\'s other 3 Tokens');
        payments.liftSettledHolds(db);
        ok(!payments.onHold(db, OWNER.id), 'nothing is owed any more: the refund hold ended on its own');
        ok((db.auditLog || []).some((a) => a.action === 'payment_hold_lifted' && a.after?.automatic), 'the automatic lift is audited');
        books(db, 'refund debt collected from the next Plisio purchase');
      }
    }
    // Refund of a payment where TokenBlox paid Plisio's fee: the buyer gets the full $10 back, so
    // the $0.50 fee stays TokenBlox's cost and TokenBlox's money at Plisio ends $0.50 lower. That
    // part comes out of the settled money, so clearing ends at zero (policy review, October 2026:
    // a -$0.50 left in clearing made the settled money, and so the reserves, read $0.50 too high).
    {
      const db = world(), api = fakeApi(); db.settings.finance.plisioHeldCapCents = 5000;
      const o = await paidUsdt(db, api, { source_rate: '1.000000', invoice_sum: '9.500000', invoice_commission: '0.500000', invoice_total_sum: '10.000000' });
      api.balances.USDT = '0';
      await runSync(db, api);
      eq([o.status, o.feeBookedCents, USD(db, 'provider:plisio:clearing')], ['captured', 50, 950]);
      ok(plisio.recordManualRefund(db, U(db, OWNER), o.id, 'Refunded the full 10 USDT by hand in Plisio').ok);
      eq([USD(db, 'provider:plisio:clearing'), USD(db, 'provider:plisio:settled'), USD(db, 'expense:provider_fees'), finance.poolBalances(db, OWNER.id).funded_pending], [0, -50, 50, 0], 'full refund: the fee stays a cost, the Tokens go back, nothing is left clearing');
      books(db, 'refund with a TokenBlox-paid fee');
    }
    // Owner review (13 Oct): the balance check covers every coin, not only the oldest payment's.
    // BTC (oldest) is fully held, but the waiting USDT payment is not (refunded or withdrawn in
    // Plisio): nothing settles until the owner records the refund or confirms the withdrawal.
    {
      const db = world(), api = fakeApi(); db.settings.finance.plisioHeldCapCents = 5000;
      const btc = await ownerOrder(db, api, 'BTC');
      plisio.receiveCallback(db, signed(callbackFor(btc, 'completed', '0.00016080')), {}, null);
      api.ops.set(btc.plisio.txnId, { id: btc.plisio.txnId, status: 'completed' });
      const usdt = await paidUsdt(db, api);
      api.balances.BTC = '0.00016000'; api.balances.USDT = '0'; // all the BTC is there; the USDT is gone
      const t0 = Date.now();
      await runSync(db, api, t0);
      eq([btc.status, usdt.status, btc.plisio.fee.status, usdt.plisio.fee.status], ['captured', 'captured', 'ok', 'ok'], 'both credited, fees known, neither settled');
      eq([USD(db, 'provider:plisio:settled'), db.finance.plisioHeld.shortfallOrderId], [0, usdt.id], 'the BTC payment does not settle while USDT is short; the USDT payment is named');
      ok(String(require('../lib/financehtml').financePage(db, U(db, OWNER), {})).includes('/admin/finance/plisio/orders/' + usdt.id + '/withdrawn'), 'the owner can act on the short USDT payment');
      ok(plisio.recordManualRefund(db, U(db, OWNER), usdt.id, 'Refunded 10 USDT by hand in Plisio').ok, 'the owner records the USDT refund');
      await runSync(db, api, t0 + 5 * 60000);
      eq([btc.status, usdt.status, USD(db, 'provider:plisio:settled')], ['cleared', 'refunded', 1000], 'then the fully held BTC payment settles (the buyer paid its fee on top)');
      books(db, 'shortfall in another coin');
    }
    // The same shortfall, but the owner confirms the USDT was withdrawn to their wallet: both settle.
    {
      const db = world(), api = fakeApi(); db.settings.finance.plisioHeldCapCents = 5000;
      const btc = await ownerOrder(db, api, 'BTC');
      plisio.receiveCallback(db, signed(callbackFor(btc, 'completed', '0.00016080')), {}, null);
      api.ops.set(btc.plisio.txnId, { id: btc.plisio.txnId, status: 'completed' });
      const usdt = await paidUsdt(db, api);
      api.balances.BTC = '0.00016000'; api.balances.USDT = '0';
      const t0 = Date.now();
      await runSync(db, api, t0);
      eq([btc.status, usdt.status], ['captured', 'captured']);
      ok(plisio.confirmSettlement(db, U(db, OWNER), usdt.id, 'withdrawn', 'I withdrew the 10 USDT to my wallet').ok);
      await runSync(db, api, t0 + 5 * 60000);
      eq([btc.status, usdt.status], ['cleared', 'cleared'], 'confirmed withdrawal: nothing is short any more, both settle');
      books(db, 'shortfall in another coin, withdrawal confirmed');
    }
    // Owner review (13 Oct): a payment confirmed as withdrawn is not in Plisio's balance, so it is
    // not subtracted from it either. A ($10, held) and B ($10, withdrawn), balance $10, limit $5:
    // settling A would leave $10 of settled money at Plisio, over the limit, so A waits.
    {
      const db = world(), api = fakeApi(); db.settings.finance.plisioHeldCapCents = 500;
      const A = await paidUsdt(db, api), B = await paidUsdt(db, api);
      api.balances.USDT = '10.000000';
      const t0 = Date.now();
      await runSync(db, api, t0);
      eq([A.status, B.status], ['captured', 'captured'], 'both credited; the $10 balance does not hold both');
      ok(plisio.confirmSettlement(db, U(db, OWNER), B.id, 'withdrawn', 'I withdrew B\'s 10 USDT to my wallet').ok, 'B confirmed withdrawn');
      await runSync(db, api, t0 + 5 * 60000);
      eq([A.status, B.status, USD(db, 'provider:plisio:settled')], ['captured', 'captured', 0], 'A does not settle: $10 would be left at Plisio, over the $5 limit (B, oldest first, waits behind it)');
      eq(plisio.settlementView(db).countedCents, 0, 'nothing settled is counted at Plisio');
      db.settings.finance.plisioHeldCapCents = 1000;
      await runSync(db, api, t0 + 10 * 60000);
      eq([A.status, B.status, USD(db, 'provider:plisio:settled')], ['cleared', 'cleared', 2000], 'with a $10 limit both settle: A is the $10 left at Plisio, B is in the owner\'s wallet');
      eq(plisio.settlementView(db).countedCents, 1000, 'the $10 still at Plisio is counted, not B\'s withdrawn $10');
      books(db, 'withdrawn payment not subtracted');
    }
    // A payment refunded in Plisio but withdrawn instead (the owner confirms): it may settle.
    {
      const db = world(), api = fakeApi(); db.settings.finance.plisioHeldCapCents = 5000;
      const o = await paidUsdt(db, api); api.balances.USDT = '0';
      const t0 = Date.now();
      await runSync(db, api, t0);
      eq(o.status, 'captured');
      ok(plisio.confirmSettlement(db, U(db, OWNER), o.id, 'withdrawn', 'I withdrew all 10 USDT to my wallet').ok);
      ok(/Already/.test(plisio.confirmSettlement(db, U(db, OWNER), o.id, 'withdrawn', 'I withdrew all 10 USDT to my wallet').error), 'once');
      await runSync(db, api, t0 + 5 * 60000);
      eq(o.status, 'cleared', 'confirmed withdrawal: it settles');
      books(db, 'withdrawal confirmed');
    }
    // Review M3: waiting payments are valued in coin at today's price, so a falling BTC price
    // never lets settled money at Plisio pass the limit.
    {
      const db = world(), api = fakeApi(); db.settings.finance.plisioHeldCapCents = 850;
      const fig = { source_rate: '0.00001600', invoice_sum: '0.00016000', invoice_commission: '0.00000000', invoice_total_sum: '0.00016000' };
      const mk = async () => { const o = await ownerOrder(db, api, 'BTC'); o.plisio.invoiceTotalSum = fig.invoice_total_sum; plisio.receiveCallback(db, signed(callbackFor(o, 'completed', fig.invoice_total_sum, fig)), {}, null); api.ops.set(o.plisio.txnId, { id: o.plisio.txnId, status: 'completed' }); return o; };
      const A = await mk(), B = await mk();
      api.balances.BTC = '0.00032000'; api.rates.BTC = '0.00001777'; // BTC fell: 0.00016 BTC is now about $9.00
      await runSync(db, api);
      eq([A.status, B.status], ['captured', 'captured'], 'about $9.01 would be counted at Plisio, over the $8.50 limit (the old dollar figures said $8.01)');
      eq([plisio.settlementView(db).countedCents, db.finance.plisioHeld.usdCents], [0, 1801], 'nothing settled is counted yet; Plisio holds about $18.01 at the current price');
      books(db, 'BTC price fell');
    }
    // Review L2: a refused settlement sets that payment aside; the ones behind it still settle.
    {
      const db = world(), api = fakeApi(); db.settings.finance.plisioHeldCapCents = 5000;
      const A = await paidUsdt(db, api), B = await paidUsdt(db, api); api.balances.USDT = '20.000000';
      const av = payments.applyVerified;
      payments.applyVerified = (d, prov, ev, now) => (ev.type === 'settled' && ev.orderId === A.id ? { error: 'test: refused' } : av(d, prov, ev, now));
      const t0 = Date.now();
      try { await runSync(db, api, t0); } finally { payments.applyVerified = av; }
      eq([A.status, B.status, A.plisio.settleBlocked?.reason], ['captured', 'cleared', 'test: refused'], 'A is set aside, B settles');
      ok(plisio.confirmSettlement(db, U(db, OWNER), A.id, 'allow', 'Checked in Plisio, all fine').ok);
      await runSync(db, api, t0 + 5 * 60000);
      eq([A.status, A.plisio.settleAttempt], ['cleared', 1], 'allowed again, it settles under a new event id');
      books(db, 'refused settlement');
    }
    // Plisio's price_usd is used when given (more digits than rate_usd for BTC).
    {
      const api = fakeApi(); api.balances.BTC = '0.00100000'; api.prices.BTC = '62345.67'; api.balances.USDT = '2.500000';
      const h = await plisio.heldAtPlisio({ fetchImpl: api.fetchImpl });
      eq([h.coins[0].usdCents, h.coins[1].usdCents, h.usdCents], [6235, 250, 6485], '0.001 BTC at $62,345.67 = $62.35 (rounded up); 2.5 USDT at 1/rate = $2.50');
    }
    // A step that fails half way never has its unsaved changes written out by a later save (the
    // store here behaves like lib/store.js: discardUncommitted() brings back the last saved copy).
    {
      const base = world(), api = fakeApi();
      const bad = await ownerOrder(base, api), good = await ownerOrder(base, api);
      for (const o of [bad, good]) { plisio.receiveCallback(base, signed(callbackFor(o, 'completed', '0.00016080')), {}, null); api.ops.set(o.plisio.txnId, { id: o.plisio.txnId, status: 'completed' }); }
      let saved = structuredClone(base), current = structuredClone(base);
      const store = require('../lib/store'), discard = store.discardUncommitted, av = payments.applyVerified;
      store.discardUncommitted = () => { current = structuredClone(saved); };
      payments.applyVerified = (d, prov, ev, now) => {
        if (ev.orderId === bad.id) {
          d.finance.orders.find((o) => o.id === bad.id).tampered = true; d.ledger.push({ id: 'led_halfway', userId: OWNER.id, amountCents: 999 });
          // Another request queued meanwhile (a player's POST) runs right after this step fails and saves.
          require('../lib/security').serialize(async () => { const x = current; saved = structuredClone(x); });
          throw new Error('test: failed half way');
        }
        return av(d, prov, ev, now);
      };
      try { await plisio.sync(() => current, (d) => { saved = structuredClone(d); current = d; }, { fetchImpl: api.fetchImpl }); } finally { payments.applyVerified = av; store.discardUncommitted = discard; }
      const B = saved.finance.orders.find((o) => o.id === bad.id), G = saved.finance.orders.find((o) => o.id === good.id);
      eq([Boolean(B.tampered), saved.ledger.some((e) => e.id === 'led_halfway'), B.status, G.status], [false, false, 'created', 'captured'], 'the failed step left nothing behind, even for a request queued meanwhile; the other order was credited');
      ok((saved.finance.riskFlags || []).some((f) => f.detail.includes(bad.id) && /checking Plisio's answer failed/.test(f.detail)), 'the owner is told');
    }
    // Review L3: two runs never overlap.
    {
      const db = world(), api = fakeApi();
      const [r1, r2] = await Promise.all([runSync(db, api), runSync(db, api)]);
      ok(!r1.busy && r2.busy, 'the second run waits for the next tick');
    }
    // BTC at Plisio's rate; TokenBlox paid the fee: the settlement moves only the net, the fee once.
    {
      const db = world(), api = fakeApi(); db.settings.finance.plisioHeldCapCents = 5000;
      const o = await ownerOrder(db, api, 'BTC'); o.plisio.invoiceTotalSum = '0.00016000';
      plisio.receiveCallback(db, signed(callbackFor(o, 'completed', '0.00016000', { source_rate: '0.00001600', invoice_sum: '0.00015920', invoice_commission: '0.00000080', invoice_total_sum: '0.00016000' })), {}, null);
      api.ops.set(o.plisio.txnId, { id: o.plisio.txnId, status: 'completed' });
      api.balances.BTC = '0.00015920';
      await runSync(db, api);
      eq([o.status, USD(db, 'provider:plisio:settled'), USD(db, 'provider:plisio:clearing'), USD(db, 'expense:provider_fees')], ['cleared', 995, 0, 5], 'BTC: $9.95 settled, the $0.05 fee booked once');
      eq(db.finance.plisioHeld.coins.find((c) => c.coin === 'BTC').usdCents, 995, 'Plisio\'s BTC balance in dollars at Plisio\'s rate');
      eq(finance.poolBalances(db, OWNER.id).funded, 1000, 'the player keeps exactly the package\'s Tokens');
      books(db, 'BTC settlement with a fee');
    }
  }

  // ---------------- B. over HTTP on the real server ----------------
  const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-plisio-'));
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
  seed.users.push(structuredClone(OWNER), structuredClone(PLAYER));
  sstore.normalizeDb(seed);
  seed.settings.finance = { ...(seed.settings.finance || {}), packages: [{ id: 'pkg_10', priceCents: 1000, tokens: 1000, bonusTokens: 0, active: true }] };
  // Country rules are unchanged: the owner's country allows buying Tokens, and the country comes
  // from Cloudflare through the verified edge, as in production.
  seed.settings.countries = { byCountry: { IL: { token_purchase: true } } };
  const sessions = { owner: require(path.join(SANDBOX, 'lib', 'auth.js')).createSession(seed, OWNER.id, { ip: '127.0.0.1', userAgent: 'plisio-smoke' }), player: require(path.join(SANDBOX, 'lib', 'auth.js')).createSession(seed, PLAYER.id, { ip: '127.0.0.1', userAgent: 'plisio-smoke' }) };
  fs.writeFileSync(dbFile, JSON.stringify(seed, null, 2));
  const api = fakeApi();
  const stand = http.createServer(async (req, res) => { const r = await api.fetchImpl('https://api.plisio.net' + req.url); res.writeHead(r.status, { 'content-type': 'application/json' }); res.end(await r.text()); });
  await new Promise((r) => stand.listen(0, '127.0.0.1', r));
  const PORT = 6100 + Math.floor(Math.random() * 800);
  const EDGE = 'plisio-smoke-edge-secret-0123456789';
  child = spawn(process.execPath, ['server.js'], { cwd: SANDBOX, stdio: ['ignore', 'ignore', 'pipe'], env: { PATH: process.env.PATH, NODE_ENV: 'development', PORT: String(PORT), LEDGER_SECRET: process.env.LEDGER_SECRET, PF_QUIET_SECURITY_LOG: '1', PF_TEST_NO_COOLDOWNS: '1', PAYOUT_TICK_MS: '1000', PUBLIC_URL: 'https://tokenblox.example', TRUST_PROXY: 'cloudflare', CF_EDGE_SECRET: EDGE, PLISIO_SECRET_KEY: SECRET, PLISIO_OWNER_TEST: '1', PLISIO_API_BASE: 'http://127.0.0.1:' + stand.address().port + '/api/v1' } });
  child.stderr.on('data', (d) => { const t = String(d); if (/Error|TypeError|ReferenceError/.test(t) && !/^\{"security"/.test(t)) serverErrors.push(t.slice(0, 600)); if (t.includes(SECRET)) serverErrors.push('the secret key appeared in the server log'); });
  const request = (method, p, { who = null, form = null, raw = null, headers = {} } = {}) => new Promise((resolve, reject) => {
    const body = form ? new URLSearchParams(form).toString() : raw;
    const rq = http.request({ host: '127.0.0.1', port: PORT, method, path: p, headers: { 'cf-ipcountry': 'IL', 'x-tokenblox-edge': EDGE, 'cf-connecting-ip': '203.0.113.50', ...(who ? { cookie: 'pf_session=' + sessions[who] } : {}), ...(form ? { 'content-type': 'application/x-www-form-urlencoded', origin: 'http://127.0.0.1:' + PORT } : {}), ...(body ? { 'content-length': Buffer.byteLength(body) } : {}), ...headers } }, (res) => { let data = ''; res.setEncoding('utf8'); res.on('data', (c) => { data += c; }); res.on('end', () => resolve({ status: res.statusCode, location: res.headers.location || '', headers: res.headers, body: data })); });
    rq.on('error', reject); if (body) rq.write(body); rq.end();
  });
  const waitFor = async (fn, ms, what) => { const end = Date.now() + ms; while (Date.now() < end) { try { if (await fn()) return; } catch {} await new Promise((r) => setTimeout(r, 150)); } throw new Error('timed out waiting for ' + what); };
  const live = () => JSON.parse(fs.readFileSync(dbFile, 'utf8'));
  const msgOf = (r) => { try { return decodeURIComponent(new URL(r.location, 'http://x').searchParams.get('msg') || ''); } catch { return ''; } };
  try {
    await waitFor(async () => (await request('GET', '/login')).status === 200, 20000, 'server start');
    // The Crypto option is in the owner's checkout only.
    const ownerPage = await request('GET', '/wallet', { who: 'owner' });
    // The checkout form's redirect chain ends on plisio.net: the browser refuses it unless CSP
    // form-action allows it (the live bug: Bitcoin/USDT did nothing and the pop-up timed out).
    ok(/form-action [^;]*https:\/\/plisio\.net[ ;][^;]*https:\/\/\*\.plisio\.net/.test(String(ownerPage.headers['content-security-policy'] || '') + ';'), 'checkout may continue to Plisio\'s payment page (CSP form-action)');
    ok(ownerPage.body.includes('value="plisio:BTC"') && ownerPage.body.includes('value="plisio:USDT"') && ownerPage.body.includes('Owner live test'), 'the owner sees Crypto (BTC, USDT ERC-20)');
    ok(!ownerPage.body.includes('Card or crypto payment') && !ownerPage.body.includes('value="xsolla"'), 'card payments are never labelled as crypto, and there is no Xsolla option');
    const playerPage = await request('GET', '/wallet', { who: 'player' });
    ok(!playerPage.body.includes('plisio:') && playerPage.body.includes('Not on sale yet'), 'a player sees no Crypto option, and sales stay closed');
    // A player posting the Crypto option by hand is refused on the server.
    const pr = await request('POST', '/wallet/buy', { who: 'player', form: { packageId: 'pkg_10', kind: 'tokens', acceptTerms: '1', provider: 'plisio:BTC' } });
    ok(/not available/.test(msgOf(pr)), 'player refused: ' + msgOf(pr));
    eq((live().finance?.orders || []).length, 0, 'no order was made for the player');
    // The owner buys: order → /pay creates the invoice (GET) → Plisio's page.
    const buy = await request('POST', '/wallet/buy', { who: 'owner', form: { packageId: 'pkg_10', kind: 'tokens', acceptTerms: '1', provider: 'plisio:BTC' } });
    ok(/^\/wallet\/orders\/ord_[a-f0-9]{16}\/pay$/.test(buy.location), 'the owner\'s order goes to the pay step: ' + buy.location + ' ' + msgOf(buy));
    const pay = await request('GET', buy.location, { who: 'owner' });
    ok(/^https:\/\/plisio\.net\/invoice\/[a-z0-9]+$/.test(pay.location), 'redirected to Plisio\'s payment page');
    let order = live().finance.orders[0];
    eq([order.provider, order.cryptoCoin, order.status], ['plisio', 'BTC', 'created']);
    eq((await request('GET', buy.location, { who: 'owner' })).location, pay.location, 'a second visit reuses the same invoice');
    eq(api.calls.filter((u) => u.pathname.endsWith('/invoices/new')).length >= 1, true);
    ok(!JSON.stringify(live()).includes(SECRET), 'the secret key is not in the saved data');
    // Coming back from Plisio ("To the site") shows the order and credits nothing.
    const back = await request('GET', '/wallet/orders/' + order.id, { who: 'owner' });
    ok(back.status === 200 && back.body.includes('Bitcoin network') && back.body.includes('Open the Plisio payment page'), 'the order page shows the coin, network and invoice');
    eq(live().finance.orders[0].status, 'created', 'returning to the website credits nothing');
    eq((await request('GET', '/wallet/orders/' + order.id, { who: 'player' })).status, 404, 'another player cannot see the order');
    // The callback path from the setup instructions: signed → 200; forged → 422. No session, no origin.
    const cbPath = '/api/payments/webhook/plisio?json=true';
    const forged = await request('POST', cbPath, { raw: signed(callbackFor(order, 'completed', '0.00016080'), 'forged-key-xyz'), headers: { 'content-type': 'application/json' } });
    eq(forged.status, 422, 'a forged callback is refused');
    const good = await request('POST', cbPath, { raw: signed(callbackFor(order, 'completed', '0.00016080')), headers: { 'content-type': 'application/json' } });
    eq([good.status, good.body], [200, 'OK'], 'Plisio\'s signed callback is accepted at the Status URL');
    eq(live().finance.orders[0].status, 'created', 'the callback alone credits nothing');
    // Plisio's API confirms: the payout job credits once.
    api.ops.set(order.plisio.txnId, { id: order.plisio.txnId, status: 'completed' });
    await waitFor(() => live().finance.orders[0].status === 'captured', 15000, 'the payout job to confirm with Plisio');
    await request('POST', cbPath, { raw: signed(callbackFor(order, 'completed', '0.00016080')), headers: { 'content-type': 'application/json' } });
    await new Promise((r) => setTimeout(r, 2500));
    const d = live();
    const p = require(path.join(SANDBOX, 'lib', 'finance.js')).poolBalances(d, OWNER.id);
    eq(p.funded + p.funded_pending, 1000, 'exactly 10 Tokens credited once over HTTP');
    eq(require(path.join(SANDBOX, 'lib', 'journal.js')).verify(d).map((i) => i.key), [], 'the journal is sealed and balanced');
    ok(api.calls.some((u) => u.pathname.endsWith('/operations/' + order.plisio.txnId)), 'TokenBlox asked Plisio\'s API itself');
    ok(!api.calls.some((u) => /withdraw|exchange|deposit/.test(u.pathname)), 'never a withdrawal, exchange or deposit call');
    ok((await request('GET', '/wallet/orders/' + order.id, { who: 'owner' })).body.includes('Paid'), 'the order page says paid');
    // The return URLs from the setup instructions answer for a signed-in owner.
    eq((await request('GET', '/wallet', { who: 'owner' })).status, 200, 'Success/Failed URL /wallet answers');
    ok(!serverErrors.length, 'no server errors: ' + serverErrors.join(' | '));
  } finally {
    stand.close();
    if (child) { const c = child; child = null; await new Promise((r) => { c.once('exit', r); c.kill('SIGTERM'); }); }
  }
  console.log('TokenBlox Plisio tests passed (' + checks + ' checks: owner-only gate, invoice, callback hash, 13 payment outcomes, replays, review findings, HTTP flow)');
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
