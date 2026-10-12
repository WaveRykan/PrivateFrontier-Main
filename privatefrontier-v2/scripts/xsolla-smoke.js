'use strict';
// Xsolla end to end, in sandbox mode, over HTTP on the real server.js.
//   - Webhook bodies are Xsolla's own documented examples (scripts/fixtures/xsolla/*.json, copied
//     verbatim from developers.xsolla.com "Successful payment for order" and "Order cancellation
//     (with payment and transaction details)"), with only the identifiers and amounts set for
//     the test order. They are signed exactly as Xsolla does: Signature sha1(raw body + secret).
//   - A local stand-in plays Xsolla's APIs: the Catalog API payment token, refunds, transaction
//     details and the payout report.
// No network, no real credentials, nothing touches data/db.json.
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');

const APP = path.join(__dirname, '..');
const FIX = path.join(__dirname, 'fixtures', 'xsolla');
const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-xsolla-'));
const PORT = 5800 + Math.floor(Math.random() * 900);
const LEDGER_SECRET = 'xsolla-smoke-ledger-secret-' + Date.now();
const X = { projectId: '317537', merchantId: '900001', apiKey: 'xsolla-smoke-api-key-' + crypto.randomBytes(6).toString('hex'), secret: 'xsolla-smoke-webhook-secret-' + crypto.randomBytes(6).toString('hex') };
process.env.LEDGER_SECRET = LEDGER_SECRET;
let child = null;
const serverErrors = [];
function cleanup() {
  if (child && !child.killed) child.kill('SIGKILL');
  try { fs.unlinkSync(path.join(SANDBOX, 'node_modules')); } catch {}
  try { fs.rmSync(SANDBOX, { recursive: true, force: true }); } catch {}
}
process.on('exit', cleanup);

for (const item of ['server.js', 'package.json', 'lib', 'public']) fs.cpSync(path.join(APP, item), path.join(SANDBOX, item), { recursive: true });
fs.mkdirSync(path.join(SANDBOX, 'data'), { recursive: true });
fs.symlinkSync(path.join(APP, 'node_modules'), path.join(SANDBOX, 'node_modules'), 'junction');
const lib = (name) => require(path.join(SANDBOX, 'lib', name));
const store = lib('store.js');
const dbFile = path.resolve(store.DB_FILE);
assert.ok(dbFile.startsWith(SANDBOX + path.sep));

// ---------------- data ----------------
const DAY = 86400000;
const iso = (ago) => new Date(Date.now() - ago).toISOString();
const db = store.defaultDb();
const person = (n, username, extra = {}) => ({ id: 'usr_00000000000000' + String(n).padStart(2, '0'), username, displayName: username, discordId: '92000000000000' + String(n).padStart(4, '0'), platformPreference: 'both', mainRegion: 'EU', accountStanding: 'good', connections: { roblox: { connected: true, userId: String(88000 + n), username: username + 'RBX', connectedAt: iso(30 * DAY) } }, onboarding: { completedAt: iso(30 * DAY) }, createdAt: iso(40 * DAY), ...extra });
const U = { owner: person(1, 'Boss', { isAdmin: true, staffRole: 'owner' }), alpha: person(11, 'Alpha'), bravo: person(12, 'Bravo'), charlie: person(13, 'Charlie'), delta: person(14, 'Delta'), echo: person(15, 'Echo'), foxtrot: person(16, 'Foxtrot'), golf: person(17, 'Golf'),
  // Fresh players for the card-testing limits step.
  hotel: person(18, 'Hotel'), india: person(19, 'India'), juliet: person(20, 'Juliet'), kilo: person(21, 'Kilo'), lima: person(22, 'Lima') };
db.users.push(...Object.values(U));
store.normalizeDb(db);
db.settings.finance = { ...(db.settings.finance || {}), packages: [
  { id: 'pkg_5', priceCents: 729, tokens: 500, bonusTokens: 0, active: true },
  { id: 'pkg_20', priceCents: 2000, tokens: 2000, bonusTokens: 0, active: true },
  { id: 'pkg_1', priceCents: 1000, tokens: 1000, bonusTokens: 0, active: true, xsollaSku: 'TB_1_TOKEN' }, // the owner's own SKU
  { id: 'pkg_3', priceCents: 3000, tokens: 3000, bonusTokens: 0, active: true },  // Xsolla price differs
  { id: 'pkg_9', priceCents: 900, tokens: 900, bonusTokens: 0, active: true },  // no Xsolla item
  { id: 'pkg_7', priceCents: 700, tokens: 700, bonusTokens: 0, active: true, xsollaSku: 'tokenblox_broken' } // Xsolla answers 0401-2000
] };
db.users.find((u) => u.id === U.charlie.id).residency = { code: 'DE', setAt: iso(DAY) };
const sessions = {};
for (const [k, u] of Object.entries(U)) sessions[k] = lib('auth.js').createSession(db, u.id, { ip: '127.0.0.1', userAgent: 'xsolla-smoke' });
fs.writeFileSync(dbFile, JSON.stringify(db, null, 2));

// ---------------- stand-in for Xsolla's APIs ----------------
const tokens = new Map();          // token → { body, orderId }
const tokenCalls = [];             // every token request (body + X-User-Ip)
const item = (sku, usd) => ({ sku, name: { en: sku }, type: 'virtual_good', is_enabled: true, is_show_in_store: true, prices: [{ currency: 'USD', amount: usd, is_default: true, is_enabled: true }] });
// The owner's five catalog items (October 2026), with the same USD prices as the website.
const OWNER_PACKAGES = [[5, '5.99', 'tokenblox_5'], [10, '12.99', 'tokenblox_10'], [20, '23.99', 'tokenblox_20'], [50, '56.99', 'tokenblox_50'], [100, '110.99', 'tokenblox_100']];
const CATALOG = { ...Object.fromEntries(OWNER_PACKAGES.map(([, price, sku]) => [sku, item(sku, Number(price))])), tokenblox_pkg_5: item('tokenblox_pkg_5', 7.29), tokenblox_pkg_20: item('tokenblox_pkg_20', 20), TB_1_TOKEN: item('TB_1_TOKEN', 10), tokenblox_pkg_3: item('tokenblox_pkg_3', 40), tokenblox_broken: item('tokenblox_broken', 7) };
const refundCalls = [];
let refundHang = false;            // the stand-in takes a refund call and never answers
const details = new Map();         // transaction id → Get transaction answer
let paidPayoutRefs = [];           // references the payout report lists as paid
let xOrderSeq = 4400;
let payStationMode = 'normal';      // 'reject_custom' | 'reject_all': how the stand-in's Pay Station fails
const fake = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    const send = (status, json) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(json === undefined ? '' : JSON.stringify(json)); };
    const basic = (login) => 'Basic ' + Buffer.from(login + ':' + X.apiKey).toString('base64');
    const cat = req.url.match(/^\/api\/v2\/project\/317537\/admin\/items\/(virtual_items|virtual_currency\/package)\/sku\/([^/?]+)$/);
    if (req.method === 'GET' && cat) {
      if (req.headers.authorization !== basic(X.projectId)) return send(401, { statusCode: 401, errorCode: 1020, errorMessage: '[0401-1020]: Error in Authentication method occurred' });
      const item = cat[1] === 'virtual_items' ? CATALOG[decodeURIComponent(cat[2])] : null;
      return item ? send(200, item) : send(404, { statusCode: 404, errorCode: 4001, errorMessage: '[0401-4001]: Item not found' });
    }
    if (req.method === 'POST' && req.url === '/api/v3/project/' + X.projectId + '/admin/payment/token') {
      if (req.headers.authorization !== basic(X.projectId)) return send(401, { statusCode: 401, errorCode: 1020, errorMessage: '[0401-1020]: Error in Authentication method occurred' });
      const b = JSON.parse(body);
      tokenCalls.push({ body: b, userIp: req.headers['x-user-ip'] || null });
      // What staging saw: Pay Station cannot place the buyer (no country, no usable IPv4) or the
      // catalog item is broken.
      const ipOk = /^\d+\.\d+\.\d+\.\d+$/.test(String(req.headers['x-user-ip'] || '')) && !/^(10\.|127\.|192\.168\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(req.headers['x-user-ip']);
      if (payStationMode === 'reject_all' || (payStationMode === 'reject_custom' && b.custom_parameters) || (!b.user?.country?.value && !ipOk) || b.purchase.items[0].sku === 'tokenblox_broken' || !CATALOG[b.purchase.items[0].sku]) return send(422, { statusCode: 422, errorCode: 2000, errorMessage: '[0401-2000]: Exception with PayStation service', transactionId: 'f00dfeed' + String(tokenCalls.length).padStart(4, '0') });
      const token = 'tok_' + crypto.randomBytes(12).toString('hex'), orderId = ++xOrderSeq;
      tokens.set(token, { body: b, orderId });
      return send(201, { token, order_id: orderId });
    }
    if (req.headers.authorization !== basic(X.merchantId)) return send(401, { message: 'Invalid credentials' });
    let m = req.url.match(/^\/merchant\/v2\/merchants\/900001\/reports\/transactions\/(\d+)\/refund$/);
    if (req.method === 'PUT' && m) { refundCalls.push({ txid: m[1], body: JSON.parse(body) }); return refundHang ? undefined : send(204); }
    m = req.url.match(/^\/merchant\/v2\/merchants\/900001\/reports\/transactions\/(\d+)\/details$/);
    if (req.method === 'GET' && m) return details.has(m[1]) ? send(200, details.get(m[1])) : send(404, { message: 'Transaction ID not valid.' });
    if (req.method === 'GET' && req.url.startsWith('/merchant/v2/merchants/900001/reports/transfers?')) {
      const q = new URL(req.url, 'http://x').searchParams;
      if (q.get('status') !== 'paid') return send(422, { message: 'status' });
      return send(200, paidPayoutRefs.map((ref, i) => ({ id: 77000 + i, transfer_id: ref, status: 'paid', currency: 'USD' })));
    }
    send(404, {});
  });
});

// ---------------- server ----------------
// These checks open many card checkouts per player on purpose, so the card-testing limits
// (lib/cardRisk.js) are off, except in the step that tests them.
function boot(extra = { PF_TEST_NO_CARD_LIMITS: '1' }) {
  child = spawn(process.execPath, ['server.js'], { cwd: SANDBOX, stdio: ['ignore', 'ignore', 'pipe'], env: {
    ...extra, PATH: process.env.PATH, NODE_ENV: 'development', PORT: String(PORT), LEDGER_SECRET, PF_QUIET_SECURITY_LOG: '1', PF_TEST_NO_COOLDOWNS: '1', PAYOUT_TICK_MS: '1000', PUBLIC_URL: 'https://tokenblox.example', TRUST_PROXY: '1',
    TOKENBLOX_SANDBOX: '1', TESTPAY_WEBHOOK_SECRET: 'xsolla-smoke-testpay-secret-01',
    XSOLLA_SANDBOX: '1', XSOLLA_PROJECT_ID: X.projectId, XSOLLA_MERCHANT_ID: X.merchantId, XSOLLA_API_KEY: X.apiKey, XSOLLA_WEBHOOK_SECRET: X.secret,
    XSOLLA_STORE_BASE: 'http://127.0.0.1:' + fake.address().port + '/api', XSOLLA_API_BASE: 'http://127.0.0.1:' + fake.address().port + '/merchant/v2' } });
  child.stderr.on('data', (d) => { const t = String(d); if (/Error|TypeError|ReferenceError/.test(t) && !/^\{"security"/.test(t)) serverErrors.push(t.slice(0, 600)); });
  return waitFor(async () => (await request('GET', '/login')).status === 200, 20000, 'server start');
}
async function stop() { if (!child) return; const c = child; child = null; await new Promise((r) => { c.once('exit', r); c.kill('SIGTERM'); }); }
function request(method, pathname, { who = null, form = null, raw = null, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const body = form ? new URLSearchParams(form).toString() : raw;
    const req = http.request({ host: '127.0.0.1', port: PORT, method, path: pathname, headers: { ...(who ? { cookie: 'pf_session=' + sessions[who] } : {}), ...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}), ...(body ? { 'content-length': Buffer.byteLength(body) } : {}), ...headers } }, (res) => {
      let data = ''; res.setEncoding('utf8'); res.on('data', (c) => { data += c; }); res.on('end', () => resolve({ status: res.statusCode, location: res.headers.location || '', headers: res.headers, body: data }));
    });
    req.on('error', reject); if (body) req.write(body); req.end();
  });
}
async function waitFor(fn, ms, what) { const end = Date.now() + ms; while (Date.now() < end) { try { if (await fn()) return; } catch {} await new Promise((r) => setTimeout(r, 150)); } throw new Error('timed out waiting for ' + what); }
const post = (who, p, form = {}) => request('POST', p, { who, form });
const get = (who, p) => request('GET', p, { who });
const msgOf = (r) => { try { return decodeURIComponent(new URL(r.location, 'http://x').searchParams.get('msg') || ''); } catch { return ''; } };
const live = () => JSON.parse(fs.readFileSync(dbFile, 'utf8'));
const finance = lib('finance.js'), journal = lib('journal.js'), economy = lib('economy.js'), security = lib('security.js');
const pools = (d, k) => finance.poolBalances(d, U[k].id);
const order = (d, id) => d.finance.orders.find((o) => o.id === id);

// ---------------- Xsolla's documented payloads, filled in for one order ----------------
const fixture = (name) => JSON.parse(fs.readFileSync(path.join(FIX, name), 'utf8'));
const money2 = (cents) => (cents / 100).toFixed(2);
function fill(doc, o, { txid, amountCents = Number(o.totalCents || o.priceCents), currency = 'USD', currencyType = 'real', mode = 'sandbox', dryRun = true, userExt = o.userId, xOrderId = o.xsollaOrderId, projectId = Number(X.projectId) }) {
  doc.order.id = Number(xOrderId); doc.order.mode = mode; doc.order.currency_type = currencyType; doc.order.currency = currency; doc.order.amount = money2(amountCents);
  doc.order.invoice_id = String(txid);
  doc.user.external_id = userExt;
  doc.billing.settings.project_id = projectId;
  delete doc.billing.purchase.subscription; // not a subscription purchase
  doc.billing.purchase.total = { currency, amount: amountCents / 100 };
  doc.billing.transaction.id = Number(txid); doc.billing.transaction.external_id = o.id;
  if (dryRun) doc.billing.transaction.dry_run = 1; else delete doc.billing.transaction.dry_run;
  if (doc.custom_parameters) doc.custom_parameters = { order_id: o.id };
  return doc;
}
function orderPaid(o, opts) {
  const doc = fill(fixture('order_paid.combined.json'), o, opts);
  const cents = opts.amountCents ?? Number(o.totalCents || o.priceCents);
  doc.items = [{ sku: 'tokenblox_' + o.packageId, type: 'virtual_good', is_pre_order: false, quantity: 1, amount: money2(cents), promotions: [] }];
  doc.order.promotions = []; delete doc.order.promocodes; delete doc.order.coupons; delete doc.billing.purchase.promotions; delete doc.billing.purchase.coupon;
  doc.billing.payment_details.payment = { currency: 'USD', amount: cents / 100 };
  doc.billing.payment_details.payout = { currency: 'USD', amount: Math.round(cents * 0.925) / 100 };
  return doc;
}
function orderCanceled(o, opts, code = 1) {
  const doc = fill(fixture('order_canceled.combined.json'), o, opts);
  doc.items = [{ sku: 'tokenblox_' + o.packageId, type: 'virtual_good', is_pre_order: false, quantity: 1, amount: money2(Number(o.totalCents || o.priceCents)), promotions: [] }];
  doc.order.status = 'canceled'; doc.order.promotions = []; delete doc.order.promocodes; delete doc.order.coupons;
  doc.billing.refund_details = { code, reason: code === 2 ? 'Chargeback' : code === 4 ? 'Potential fraud' : 'Requested by the game', author: 'API' };
  return doc;
}
function webhook(payload, { secret = X.secret, signed = true } = {}) {
  const raw = JSON.stringify(payload);
  const headers = { 'content-type': 'application/json', ...(signed ? { authorization: 'Signature ' + crypto.createHash('sha1').update(raw + secret).digest('hex') } : {}) };
  return request('POST', '/api/payments/webhook/xsolla', { raw, headers });
}
const codeOf = (r) => { try { return JSON.parse(r.body).error.code; } catch { return null; } };

let mfaSecret = null;
// The same purchase within the hour goes back to the order already waiting for it
// (scripts/payment-retry-smoke.js); these checks want a new order each time, so the player cancels
// the waiting one first ("Cancel this payment").
const bought = new Set();
async function buy(who, pkg, kind = 'tokens') {
  let r = await post(who, '/wallet/buy', { packageId: pkg, kind, provider: 'xsolla', acceptTerms: '1' });
  let id = (r.location.match(/ord_[a-f0-9]{16}/) || [])[0];
  if (id && bought.has(id)) {
    await post(who, '/wallet/orders/' + id + '/cancel', {});
    r = await post(who, '/wallet/buy', { packageId: pkg, kind, provider: 'xsolla', acceptTerms: '1' });
    id = (r.location.match(/ord_[a-f0-9]{16}/) || [])[0];
  }
  if (id) bought.add(id);
  assert.ok(id && /\/pay$/.test(r.location), 'buy goes to the server-side checkout: ' + r.location + ' ' + msgOf(r));
  return id;
}
async function openCheckout(who, id) {
  const r = await get(who, '/wallet/orders/' + id + '/pay');
  assert.ok([302, 303].includes(r.status), 'redirects to Pay Station: ' + r.status + ' ' + r.location);
  const url = new URL(r.location);
  assert.equal(url.origin + url.pathname, 'https://sandbox-secure.xsolla.com/paystation4/', 'sandbox Pay Station');
  return tokens.get(url.searchParams.get('token'));
}
async function paidOrder(who, pkg, txid) {
  const id = await buy(who, pkg);
  await openCheckout(who, id);
  const o = order(live(), id);
  assert.equal((await webhook(orderPaid(o, { txid }))).status, 204);
  assert.equal(order(live(), id).status, 'captured');
  return order(live(), id);
}

const passed = [];
async function step(name, fn) { try { await fn(); passed.push(name); } catch (e) { console.error('Xsolla test failed: ' + name); throw e; } }

(async () => {
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));
  await boot();

  await step('owner two-step code and business funds (sandbox test provider)', async () => {
    const r = await post('owner', '/admin/finance/mfa/start', {});
    mfaSecret = (r.body.match(/class="fin-secret"><code>([A-Z2-7 ]+)<\/code>/) || [])[1]?.replace(/ /g, '');
    const mfa = lib('mfa.js');
    assert.match((await post('owner', '/admin/finance/mfa/confirm', { code: mfa.codeAt(mfaSecret, mfa.stepAt()) })).body, /Two-step codes are on/);
    const c = await post('owner', '/admin/finance/capital', { amount: '500' });
    const cap = (c.location.match(/ord_[a-f0-9]{16}/) || [])[0];
    assert.ok(cap, 'deposits use a provider that takes any amount (not Xsolla): ' + msgOf(c));
    assert.equal(order(live(), cap).provider, 'testpay');
    await post('owner', '/wallet/orders/' + cap + '/sandbox', { action: 'pay' });
    assert.match(msgOf(await post('owner', '/admin/finance/sandbox/order', { orderId: cap, action: 'settle' })), /applied/);
    assert.ok(economy.position(live()).available > 0);
  });

  await step('webhook security and user validation', async () => {
    const o = { id: 'ord_0000000000000000', userId: U.alpha.id, packageId: 'pkg_5', totalCents: 729, xsollaOrderId: '1' };
    let r = await webhook(orderPaid(o, { txid: 1 }), { signed: false });
    assert.deepEqual([r.status, codeOf(r)], [400, 'INVALID_SIGNATURE']);
    r = await webhook(orderPaid(o, { txid: 1 }), { secret: 'not-the-secret-key' });
    assert.deepEqual([r.status, codeOf(r)], [400, 'INVALID_SIGNATURE']);
    assert.equal((await webhook({ notification_type: 'user_validation', settings: { project_id: 317537 }, user: { id: U.alpha.id } })).status, 204);
    r = await webhook({ notification_type: 'user_validation', settings: { project_id: 317537 }, user: { id: 'usr_ffffffffffffffff' } });
    assert.deepEqual([r.status, codeOf(r)], [400, 'INVALID_USER']);
  });

  let alphaOrder;
  await step('checkout: Catalog API token with the package SKU (project_id:api_key)', async () => {
    const id = await buy('alpha', 'pkg_20');
    const t = await openCheckout('alpha', id);
    assert.equal(t.body.sandbox, true);
    assert.deepEqual(t.body.purchase.items, [{ sku: 'tokenblox_pkg_20', quantity: 1 }]);
    assert.equal(t.body.settings.external_id, id);
    assert.equal(t.body.user.id.value, U.alpha.id);
    alphaOrder = order(live(), id);
    assert.equal(alphaOrder.xsollaOrderId, String(t.orderId), 'Xsolla\'s order id is kept');
    const again = await get('alpha', '/wallet/orders/' + id + '/pay');
    assert.equal(tokens.size, 1, 'the token is reused (' + again.status + ')');
  });

  await step('buyer location: residence, public IPv4; private and Railway addresses never sent', async () => {
    const xs = lib('xsolla.js');
    const fakeReq = (remote, headers = {}) => ({ socket: { remoteAddress: remote }, headers });
    const saved = { ...process.env };
    try {
      process.env.TRUST_PROXY = '1';
      delete process.env.XSOLLA_SANDBOX; delete process.env.XSOLLA_DEFAULT_COUNTRY;
      assert.deepEqual(xs.buyerLocation({ residency: { code: 'IL' } }, fakeReq('127.0.0.1')), { country: 'IL', source: 'residence' });
      assert.deepEqual(xs.buyerLocation({}, fakeReq('10.0.0.2', { 'x-forwarded-for': '203.0.113.7' })), { ip: '203.0.113.7', source: 'ip' });
      for (const ip of ['100.64.3.9', '10.1.2.3', '192.168.1.5', '2001:db8::1']) assert.ok(xs.buyerLocation({}, fakeReq('10.0.0.2', { 'x-forwarded-for': ip })).error, ip + ' is never sent to Xsolla');
      process.env.XSOLLA_DEFAULT_COUNTRY = 'il';
      assert.deepEqual(xs.buyerLocation({}, fakeReq('100.64.0.2')), { country: 'IL', source: 'default', allowModify: true });
      delete process.env.XSOLLA_DEFAULT_COUNTRY; process.env.XSOLLA_SANDBOX = '1';
      assert.equal(xs.buyerLocation({}, fakeReq('100.64.0.2')).country, 'US', 'sandbox falls back to US (changeable on the payment page)');
    } finally { for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]; Object.assign(process.env, saved); }
  });

  await step('every token request carries a country or a public IPv4 (the cause of 0401-2000)', async () => {
    const first = tokenCalls[0];
    assert.deepEqual(first.body.user.country, { value: 'US', allow_modify: true }, 'no residence, local address: sandbox default country');
    const viaIp = await buy('alpha', 'pkg_5');
    const r1 = await request('GET', '/wallet/orders/' + viaIp + '/pay', { who: 'alpha', headers: { 'x-forwarded-for': '203.0.113.7' } });
    assert.ok([302, 303].includes(r1.status) && /sandbox-secure/.test(r1.location), r1.location);
    assert.equal(tokenCalls.at(-1).userIp, '203.0.113.7');
    assert.equal(tokenCalls.at(-1).body.user.country, undefined, 'the public IPv4 lets Xsolla find the country');
    const viaRailway = await buy('alpha', 'pkg_5');
    await request('GET', '/wallet/orders/' + viaRailway + '/pay', { who: 'alpha', headers: { 'x-forwarded-for': '100.64.3.9' } });
    assert.equal(tokenCalls.at(-1).userIp, null, 'a Railway-internal address is never sent');
    assert.equal(tokenCalls.at(-1).body.user.country.value, 'US');
    const de = await buy('charlie', 'pkg_5');
    await openCheckout('charlie', de);
    assert.deepEqual(tokenCalls.at(-1).body.user.country, { value: 'DE', allow_modify: false }, 'residence (stored as residency.code) is used');
    assert.ok(tokenCalls.every((c) => c.body.user.country?.value || c.userIp), 'never a request without a country or IPv4');
  });

  await step('catalog check, the owner\'s own SKU, and Xsolla\'s errors kept for the owner', async () => {
    const one = await buy('alpha', 'pkg_1');
    const t = await openCheckout('alpha', one);
    assert.deepEqual(t.body.purchase.items, [{ sku: 'TB_1_TOKEN', quantity: 1 }], 'the $10 package uses the SKU set for it');
    assert.equal(order(live(), one).xsollaSku, 'TB_1_TOKEN');
    const before = tokenCalls.length;
    const tryPay = async (pkg) => { const id = await buy('bravo', pkg); const r = await get('bravo', '/wallet/orders/' + id + '/pay'); return { id, r }; };
    let x = await tryPay('pkg_9');
    assert.match(msgOf(x.r), /This package cannot be bought right now\. No payment has been confirmed for this order\./, 'a package missing from the catalog says so');
    assert.match(order(live(), x.id).xsollaError.reason, /no catalog item with SKU "tokenblox_pkg_9"/);
    x = await tryPay('pkg_3');
    assert.match(order(live(), x.id).xsollaError.reason, /no enabled USD price of \$30\.00 \(it has 40 USD\)/);
    assert.equal(tokenCalls.length, before, 'no token is requested for an item that cannot be sold');
    x = await tryPay('pkg_7');
    const e = order(live(), x.id).xsollaError;
    assert.equal(e.status, 422); assert.equal(e.errorCode, 2000);
    assert.match(e.errorMessage, /0401-2000/); assert.match(e.transactionId, /^f00dfeed/);
    assert.equal(e.sku, 'tokenblox_broken'); assert.match(e.location, /country US/);
    const page = await get('owner', '/admin/finance/xsolla/check');
    assert.equal(page.status, 200);
    assert.match(page.body, /TB_1_TOKEN/); assert.match(page.body, /found \(virtual item\)/);
    assert.match(page.body, /no catalog item with SKU &quot;tokenblox_pkg_9&quot;|no catalog item with SKU "tokenblox_pkg_9"/);
    assert.match(page.body, /f00dfeed/, 'the Xsolla request id is shown for support');
    assert.doesNotMatch(page.body, new RegExp(X.apiKey + '|' + X.secret));
    assert.notEqual((await get('alpha', '/admin/finance/xsolla/check')).status, 200, 'owner only');
  });

  await step('checkout diagnostic: tells our fault from the provider fault; a profile switch fixes ours', async () => {
    assert.notEqual((await get('alpha', '/admin/finance/xsolla/diagnose')).status, 200, 'owner only');
    let page = await get('owner', '/admin/finance/xsolla/diagnose');
    assert.equal(page.status, 200);
    assert.match(page.body, /Checkout works/);
    assert.equal((page.body.match(/token issued/g) || []).length, 5, 'every request shape works when Pay Station is fine');
    assert.doesNotMatch(page.body, new RegExp(X.apiKey + '|' + X.secret), 'no credential on the page');
    // Pay Station refuses one optional part: TokenBlox can fix it by itself.
    payStationMode = 'reject_custom';
    page = await get('owner', '/admin/finance/xsolla/diagnose');
    assert.match(page.body, /Fixable in TokenBlox/);
    assert.match(page.body, /<option value="no_custom" selected>/, 'the working profile is preselected');
    assert.match(msgOf(await post('owner', '/admin/finance/xsolla/profile', { profile: 'no_custom' })), /now uses: Without custom_parameters/);
    assert.equal(live().settings.finance.xsollaRequestProfile, 'no_custom');
    const o = await paidOrder('foxtrot', 'pkg_5', 970001);
    assert.ok(!tokenCalls.at(-1).body.custom_parameters, 'checkout leaves custom_parameters out');
    assert.equal(o.status, 'captured', 'and the verified payment is still credited');
    assert.equal(pools(live(), 'foxtrot').funded + pools(live(), 'foxtrot').funded_pending, 500);
    // Xsolla's reported payout gives the margin at once: $6.74 settled − $5 backing = $1.74 (the backing is never profit).
    const m = order(live(), o.id).margin;
    assert.deepEqual([m.source, m.settlementCents, m.backingCents, m.marginCents, m.country], ['xsolla_reported', 674, 500, 174, 'US']);
    assert.equal(order(live(), o.id).xsollaDetails.country, 'US');
    assert.equal(order(live(), o.id).taxCents, 0, 'TokenBlox adds no VAT to an Xsolla order (Xsolla charges it)');
    // Pay Station refuses everything, even Xsolla's own minimal example: Xsolla must act.
    payStationMode = 'reject_all';
    page = await get('owner', '/admin/finance/xsolla/diagnose');
    assert.match(page.body, /Needs Xsolla/);
    assert.match(page.body, /Hello Xsolla Support/);
    assert.match(page.body, /request ID f00dfeed\d{4}/, 'the support message lists the request ids');
    assert.match(page.body, /Project ID 317537/);
    assert.ok((live().finance.xsollaDiagnostics || []).length >= 3, 'each run is kept for the record');
    payStationMode = 'normal';
    await post('owner', '/admin/finance/xsolla/profile', { profile: 'full' });
  });

  await step('order_paid (combined, documented payload) → 20 backed Tokens, once', async () => {
    const paid = orderPaid(alphaOrder, { txid: 910001 });
    assert.equal(paid.billing.notification_type, 'payment', 'the official example nests the payment in billing');
    assert.equal((await webhook(paid)).status, 204);
    let d = live();
    const o = order(d, alphaOrder.id);
    assert.equal(o.status, 'captured');
    assert.equal(o.providerTxnId, '910001');
    assert.equal(o.instant, true);
    assert.equal(o.xsollaDetails.format, 'combined');
    assert.equal(o.xsollaDetails.payoutCents, 1850);
    assert.equal(pools(d, 'alpha').funded, 2000);
    assert.equal(-journal.balance(d, 'player:' + U.alpha.id + ':token_backing'), 2000);
    // Retries, two copies at once, and the same transaction in the old separate format.
    const rs = await Promise.all([webhook(paid), webhook(paid)]);
    assert.deepEqual(rs.map((r) => r.status), [204, 204]);
    const separate = { notification_type: 'payment', settings: { project_id: 317537, merchant_id: 900001 }, purchase: { total: { currency: 'USD', amount: 20 } }, user: { id: U.alpha.id }, transaction: { id: 910001, external_id: alphaOrder.id, dry_run: 1 } };
    assert.equal((await webhook(separate)).status, 204);
    // Old-format order_paid without billing only repeats the item side.
    const itemsOnly = orderPaid(alphaOrder, { txid: 910001 }); delete itemsOnly.billing;
    assert.equal((await webhook(itemsOnly)).status, 204);
    d = live();
    assert.equal(pools(d, 'alpha').funded, 2000, 'never credited twice');
    assert.equal(d.finance.paymentEvents.filter((e) => e.provider === 'xsolla' && e.eventId === 'xsolla:910001:payment').length, 1);
    const other = await webhook(orderPaid(alphaOrder, { txid: 910002 }));
    assert.equal(other.status, 400, 'a second transaction for a paid order is refused');
    assert.equal(pools(live(), 'alpha').funded, 2000);
  });

  await step('every mismatch is refused and nothing is credited', async () => {
    const id = await buy('bravo', 'pkg_20');
    await openCheckout('bravo', id);
    const o = order(live(), id);
    const cases = [
      ['amount', orderPaid(o, { txid: 920001, amountCents: 200 })],
      ['currency', orderPaid(o, { txid: 920001, currency: 'EUR' })],
      ['virtual currency', orderPaid(o, { txid: 920001, currencyType: 'virtual' })],
      ['real payment on the sandbox', orderPaid(o, { txid: 920001, mode: 'default', dryRun: false })],
      ['mode and test flag disagree', orderPaid(o, { txid: 920001, mode: 'default', dryRun: true })],
      ['another buyer', orderPaid(o, { txid: 920001, userExt: U.charlie.id })],
      ['another Xsolla order', orderPaid(o, { txid: 920001, xOrderId: 999999 })],
      ['another project', orderPaid(o, { txid: 920001, projectId: 1 })],
      ['unknown order', orderPaid({ ...o, id: 'ord_0000000000000000', xsollaOrderId: '1' }, { txid: 920001 })]
    ];
    for (const [what, payload] of cases) assert.equal((await webhook(payload)).status, 400, what);
    assert.equal((await webhook(cases[0][1])).status, 400, 'a refused webhook sent again stays refused (never a silent 204)');
    assert.equal(live().finance.paymentEvents.filter((e) => e.provider === 'xsolla' && String(e.eventId).startsWith('xsolla:920001:payment#refused')).length >= 1, true, 'refusals are kept for review');
    assert.equal(order(live(), id).status, 'created');
    assert.equal(pools(live(), 'bravo').funded, 0);
    assert.equal((await webhook(orderPaid(o, { txid: 920001 }))).status, 204, 'the correct one passes');
    assert.equal(pools(live(), 'bravo').funded, 2000);
  });

  await step('order_canceled (refund, documented payload) → reversed once', async () => {
    const o = await paidOrder('charlie', 'pkg_5', 930001);
    assert.equal(pools(live(), 'charlie').funded, 500);
    const cancel = orderCanceled(o, { txid: 930001 }, 1);
    assert.equal(cancel.billing.notification_type, 'refund');
    assert.equal((await webhook(cancel)).status, 204);
    let d = live();
    assert.equal(order(d, o.id).status, 'refunded');
    assert.equal(pools(d, 'charlie').funded, 0);
    // Retries and the old separate refund for the same transaction change nothing.
    assert.equal((await webhook(cancel)).status, 204);
    assert.equal((await webhook({ notification_type: 'refund', settings: { project_id: 317537 }, refund_details: { code: 1 }, transaction: { id: 930001, external_id: o.id, dry_run: 1 } })).status, 204);
    d = live();
    assert.equal(journal.journal(d).filter((e) => e.kind === 'payment_refunded' && e.refs?.orderId === o.id).length, 1, 'reversed once');
    assert.equal(journal.balance(d, 'player:' + U.charlie.id + ':token_backing') + 0, 0);
  });

  await step('order_canceled with code 2 after spending → chargeback, exposure, hold, alert', async () => {
    const o = await paidOrder('delta', 'pkg_20', 940001);
    const shop = lib('shop.js');
    const item = shop.ITEMS.find((i) => !i.hidden && shop.onSale(i) && i.type === 'avatar' && shop.priceFor(i).priceCents > 0 && shop.priceFor(i).priceCents <= 1000);
    assert.match(msgOf(await post('delta', '/shop/buy', { type: 'avatar', itemId: item.id, requestKey: 'xs_shop_1' })), /is yours/);
    assert.equal((await webhook(orderCanceled(o, { txid: 940001 }, 2))).status, 204);
    const d = live();
    assert.equal(order(d, o.id).status, 'charged_back');
    assert.equal(pools(d, 'delta').funded, 0);
    assert.ok(d.finance.exposures.some((x) => x.orderId === o.id));
    assert.ok(d.finance.holds.some((h) => h.userId === U.delta.id && !h.releasedAt));
    assert.ok((d.securityEvents || []).some((e) => /chargeback/.test(e.type)));
    assert.equal((await webhook(orderCanceled(o, { txid: 940001 }, 2))).status, 204, 'resent chargeback');
    assert.equal(journal.journal(live()).filter((e) => e.kind === 'payment_chargeback' && e.refs?.orderId === o.id).length, 1, 'charged back once');
  });

  await step('cancellation before any credit (code 4, as in Xsolla\'s example) → order fails', async () => {
    const id = await buy('alpha', 'pkg_5');
    await openCheckout('alpha', id);
    assert.equal((await webhook(orderCanceled(order(live(), id), { txid: 950001 }, 4))).status, 204);
    assert.equal(order(live(), id).status, 'failed');
    assert.equal((await webhook(orderPaid(order(live(), id), { txid: 950001 }))).status, 400, 'the failed transaction cannot pay the order afterwards');
    // The player pays again in the same checkout with another card: that transaction is accepted.
    const before = pools(live(), 'alpha').funded + pools(live(), 'alpha').funded_pending;
    assert.equal((await webhook(orderPaid(order(live(), id), { txid: 950002 }))).status, 204, 'a later, different transaction pays the order');
    assert.equal(order(live(), id).status, 'captured');
    assert.equal(pools(live(), 'alpha').funded + pools(live(), 'alpha').funded_pending, before + 500, 'credited once');
  });

  await step('a refund while the order is disputed takes the Tokens back', async () => {
    const o = await paidOrder('echo', 'pkg_5', 950101);
    const before = pools(live(), 'echo').funded + pools(live(), 'echo').funded_pending;
    const dispute = { notification_type: 'dispute', settings: { project_id: Number(X.projectId) }, transaction: { id: 950101, external_id: o.id, dry_run: 1 }, user: { id: o.userId }, dispute: { status: 'new' } };
    assert.equal((await webhook(dispute)).status, 204);
    assert.equal(order(live(), o.id).status, 'disputed');
    assert.equal((await webhook(orderCanceled(order(live(), o.id), { txid: 950101 }, 4))).status, 204, 'a fraud refund during a dispute is applied');
    assert.equal(order(live(), o.id).status, 'refunded');
    assert.equal(pools(live(), 'echo').funded + pools(live(), 'echo').funded_pending, before - 500, 'the Tokens are taken back');
  });

  await step('owner refund: sent to Xsolla once, applied by the signed order_canceled', async () => {
    const o = await paidOrder('alpha', 'pkg_5', 960001);
    assert.match(msgOf(await post('owner', '/admin/finance/orders/' + o.id + '/refund', { reason: 'Bought by mistake' })), /Refund queued/);
    await waitFor(() => refundCalls.some((c) => c.txid === '960001'), 15000, 'refund sent');
    await waitFor(() => order(live(), o.id).refundRequest?.status === 'sent', 5000, 'refund marked sent');
    assert.equal(order(live(), o.id).status, 'captured', 'not refunded until Xsolla confirms');
    assert.equal((await webhook(orderCanceled(o, { txid: 960001 }, 1))).status, 204);
    assert.equal(order(live(), o.id).status, 'refunded');
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(refundCalls.filter((c) => c.txid === '960001').length, 1, 'sent once');
  });

  await step('settlement: an unverified payout counts for nothing', async () => {
    const before = economy.position(live());
    const today = new Date().toISOString().slice(0, 10);
    assert.match(msgOf(await post('owner', '/admin/finance/xsolla/settle', { payoutRef: 'PAYOUT-NOT-REAL', from: today, to: today })), /queued/);
    await waitFor(() => { const s = live().finance.xsollaSettlements.find((x) => x.ref === 'PAYOUT-NOT-REAL'); return s && s.status !== 'queued' && s.status !== 'checking'; }, 15000, 'payout check');
    const d = live();
    assert.equal(d.finance.xsollaSettlements.find((x) => x.ref === 'PAYOUT-NOT-REAL').status, 'refused');
    assert.equal(order(d, alphaOrder.id).status, 'captured', 'still clearing');
    assert.equal(economy.position(d).settled, before.settled, 'settled money unchanged');
    assert.ok((d.securityEvents || []).some((e) => e.type === 'finance_payout_unverified'));
  });

  await step('settlement: verified payout + per-transaction checks; real fee booked', async () => {
    paidPayoutRefs = ['XS-PAYOUT-2026-10-A'];
    const bravo = live().finance.orders.find((o) => o.userId === U.bravo.id && o.status === 'captured');
    details.set('910001', { transaction_details: { status: 'done', project: 317537, user_id: U.alpha.id, amount: 20, currency: 'USD' }, finance_details: { payout: { amount: 18.5, currency: 'USD' } } });
    details.set(bravo.providerTxnId, { transaction_details: { status: 'refunded', project: 317537, user_id: U.bravo.id }, finance_details: { payout: { amount: 18.5, currency: 'USD' } } });
    const feesBefore = journal.balance(live(), 'expense:provider_fees');
    const today = new Date().toISOString().slice(0, 10);
    await post('owner', '/admin/finance/xsolla/settle', { payoutRef: 'XS-PAYOUT-2026-10-A', from: today, to: today });
    await waitFor(() => live().finance.xsollaSettlements.find((x) => x.ref === 'XS-PAYOUT-2026-10-A')?.status === 'done', 15000, 'payout reconciled');
    const d = live();
    const s = d.finance.xsollaSettlements.find((x) => x.ref === 'XS-PAYOUT-2026-10-A');
    assert.equal(order(d, alphaOrder.id).status, 'cleared', 'verified order settled');
    assert.equal(order(d, alphaOrder.id).settlementRef, 'XS-PAYOUT-2026-10-A');
    assert.equal(order(d, bravo.id).status, 'captured', 'Xsolla says refunded: not settled');
    assert.ok(s.skipped.some((k) => k.orderId === bravo.id && /refunded/.test(k.why)));
    assert.equal(journal.balance(d, 'expense:provider_fees') - feesBefore, 150, 'fee = $20 − $18.50 payout');
    assert.ok(-journal.balance(d, 'player:' + U.alpha.id + ':token_backing') >= 2000, 'what players are owed never changes');
    assert.match(msgOf(await post('owner', '/admin/finance/xsolla/settle', { payoutRef: 'XS-PAYOUT-2026-10-A', from: today, to: today })), /already/);
  });

  await step('settlement: a dispute won after its payout was reconciled is settled by a later payout, after Xsolla\'s check', async () => {
    // Echo's refund during a dispute (above) left nothing owed: the tick ends that hold on its own.
    await waitFor(() => !live().finance.holds.some((h) => h.userId === U.echo.id && !h.releasedAt), 15000, 'the refund hold to end');
    const won = await paidOrder('echo', 'pkg_5', 975001);
    const plain = await paidOrder('foxtrot', 'pkg_5', 975002);
    const dispute = (status) => ({ notification_type: 'dispute', settings: { project_id: Number(X.projectId) }, transaction: { id: 975001, external_id: won.id, dry_run: 1 }, user: { id: won.userId }, dispute: { status } });
    assert.equal((await webhook(dispute('new'))).status, 204);
    assert.equal(order(live(), won.id).status, 'disputed');
    // Both were paid ten days ago, so their own payout period lies before the next payout's.
    await stop();
    const d0 = live(), back = new Date(Date.now() - 10 * DAY).toISOString();
    for (const id of [won.id, plain.id]) { const o = order(d0, id); o.createdAt = back; for (const h of o.history) if (h.status !== 'disputed') h.at = back; }
    fs.writeFileSync(dbFile, JSON.stringify(d0, null, 2));
    await boot();
    assert.equal((await webhook(dispute('won'))).status, 204);
    let d = live();
    assert.equal(order(d, won.id).status, 'captured', 'a won dispute returns the order to clearing');
    assert.ok(order(d, won.id).disputeWonAt, 'and records when it was won');
    assert.ok(!d.finance.holds.some((h) => h.orderId === won.id && !h.releasedAt), 'the dispute hold ended');
    const today = new Date().toISOString().slice(0, 10);
    const reconcile = async (ref) => {
      paidPayoutRefs.push(ref);
      assert.match(msgOf(await post('owner', '/admin/finance/xsolla/settle', { payoutRef: ref, from: today, to: today })), /queued/);
      await waitFor(() => live().finance.xsollaSettlements.find((x) => x.ref === ref)?.status === 'done', 15000, 'payout ' + ref + ' reconciled');
      return live().finance.xsollaSettlements.find((x) => x.ref === ref);
    };
    // Xsolla still shows the transaction as disputed: nothing settles without its check.
    details.set('975001', { transaction_details: { status: 'dispute', project: 317537, user_id: U.echo.id }, finance_details: { payout: { amount: 6.74, currency: 'USD' } } });
    details.set('975002', { transaction_details: { status: 'done', project: 317537, user_id: U.foxtrot.id }, finance_details: { payout: { amount: 6.74, currency: 'USD' } } });
    let s = await reconcile('XS-PAYOUT-2026-10-B');
    d = live();
    assert.equal(order(d, won.id).status, 'captured', 'Xsolla says dispute: not settled');
    assert.ok(s.skipped.some((k) => k.orderId === won.id && /dispute/.test(k.why)), 'the won-dispute order was checked with Xsolla');
    assert.equal(order(d, plain.id).status, 'captured', 'an earlier order without a won dispute is not looked at, even though Xsolla says done');
    assert.ok(!s.skipped.some((k) => k.orderId === plain.id));
    // Xsolla's check now says done: the next payout settles it, once.
    details.set('975001', { transaction_details: { status: 'done', project: 317537, user_id: U.echo.id }, finance_details: { payout: { amount: 6.74, currency: 'USD' } } });
    s = await reconcile('XS-PAYOUT-2026-10-C');
    d = live();
    assert.equal(order(d, won.id).status, 'cleared', 'settled by the later payout');
    assert.equal(order(d, won.id).settlementRef, 'XS-PAYOUT-2026-10-C');
    assert.equal(order(d, won.id).feeCents, 729 - 674, 'Xsolla\'s real fee booked');
    assert.equal(order(d, plain.id).status, 'captured');
    s = await reconcile('XS-PAYOUT-2026-10-D');
    d = live();
    assert.equal(journal.journal(d).filter((e) => e.kind === 'payment_settled' && e.refs?.orderId === won.id).length, 1, 'never settled twice');
    assert.ok(!s.skipped.some((k) => k.orderId === won.id), 'a settled order is not checked again');
    assert.deepEqual(journal.verify(d), []);
  });

  await step('history, Admin pages and no credentials in pages', async () => {
    assert.equal((await get('alpha', '/transactions')).status, 200);
    const f = await get('owner', '/admin/finance');
    assert.match(f.body, /\/api\/payments\/webhook\/xsolla/);
    assert.match(f.body, /tokenblox_pkg_20/, 'the SKUs to create are listed');
    assert.match(f.body, /XS-PAYOUT-2026-10-A/);
    assert.doesNotMatch(f.body, new RegExp(X.apiKey + '|' + X.secret));
    assert.equal((await get('owner', '/admin/analytics?range=all')).status, 200);
    assert.match((await get('owner', '/admin/analytics/export.csv?type=journal')).body, /payment_captured/);
  });

  await step('the owner sets an Xsolla SKU per package', async () => {
    const pk = live().settings.finance.packages;
    const form = {};
    pk.forEach((p, i) => { form['id' + i] = p.id; form['price' + i] = String(p.priceCents / 100); form['tokens' + i] = String(p.tokens / 100); form['bonus' + i] = '0'; form['active' + i] = '1'; form['sku' + i] = p.id === 'pkg_20' ? 'TB_20_TOKENS' : (p.xsollaSku || ''); });
    assert.match(msgOf(await post('owner', '/admin/finance/packages', form)), /Packages saved/);
    const after = live().settings.finance.packages;
    assert.equal(after.find((p) => p.id === 'pkg_20').xsollaSku, 'TB_20_TOKENS');
    assert.equal(after.find((p) => p.id === 'pkg_1').xsollaSku, 'TB_1_TOKEN');
    form.sku0 = 'bad sku!';
    assert.match(msgOf(await post('owner', '/admin/finance/packages', form)), /SKU may only use/);
  });

  await step('the owner\'s five packages: saved, reloaded, sold with their own SKU and price, refunded, charged back', async () => {
    const form = {};
    OWNER_PACKAGES.forEach(([t, price, sku], i) => { form['id' + i] = 'pkg_' + t; form['price' + i] = price; form['tokens' + i] = String(t); form['bonus' + i] = '0'; form['active' + i] = '1'; form['sku' + i] = sku; });
    assert.match(msgOf(await post('owner', '/admin/finance/packages', form)), /Packages saved/, 'all five save in Admin → Finance');
    assert.deepEqual(live().settings.finance.packages.map((p) => [p.id, p.tokens, p.priceCents, p.xsollaSku, p.active]), OWNER_PACKAGES.map(([t, price, sku]) => ['pkg_' + t, t * 100, Math.round(Number(price) * 100), sku, true]), 'stored exactly');
    const admin = (await get('owner', '/admin/finance')).body;
    for (const [, price, sku] of OWNER_PACKAGES) assert.ok(admin.includes('value="' + price + '"') && admin.includes('value="' + sku + '"'), 'Admin → Finance shows ' + price + ' / ' + sku + ' after a reload');
    assert.match(msgOf(await post('owner', '/admin/finance/packages', form)), /Packages saved/, 'saving the reloaded form again works');
    const walletPage = await get('golf', '/wallet');
    const shopPage = walletPage.body.slice(walletPage.body.indexOf('id="tokenPop"'));
    for (const [, price] of OWNER_PACKAGES) assert.ok(shopPage.includes('$' + price), 'the Wallet pop-up shows $' + price);
    // The checkout form ends on Xsolla's Pay Station, so the security policy must allow it there.
    assert.match(String(walletPage.headers['content-security-policy'] || ''), /form-action [^;]*https:\/\/sandbox-secure\.xsolla\.com/, 'checkout may continue to Xsolla');
    const before = journal.balance(live(), 'revenue:token_markup');
    const orders = {};
    for (const [i, [t, price, sku]] of OWNER_PACKAGES.entries()) {
      const had = pools(live(), 'golf').funded + pools(live(), 'golf').funded_pending;
      const id = await buy('golf', 'pkg_' + t);
      const tok = await openCheckout('golf', id);
      assert.equal(tok.body.purchase.items[0].sku, sku, t + ' Tokens check out as ' + sku);
      let o = order(live(), id);
      assert.equal(o.xsollaSku, sku);
      assert.equal(o.totalCents, Math.round(Number(price) * 100), 'Xsolla is asked for exactly $' + price);
      const paid = orderPaid(o, { txid: 990001 + i }); paid.items[0].sku = sku;
      assert.equal((await webhook(paid)).status, 204);
      assert.equal((await webhook(paid)).status, 204, 'a repeated webhook is fine');
      o = order(live(), id);
      assert.equal(o.status, 'captured');
      assert.equal(pools(live(), 'golf').funded + pools(live(), 'golf').funded_pending - had, t * 100, t + ' Tokens credited once');
      assert.equal(o.backingCents, t * 100, '$1 per Token is backing');
      assert.equal(o.markupCents, o.priceCents - t * 100, 'the rest is markup');
      orders[t] = o;
    }
    assert.equal(journal.balance(live(), 'revenue:token_markup') - before, -(99 + 299 + 399 + 699 + 1099), 'markup of all five');
    // Refund the 10-Token purchase and charge back the 50-Token purchase (out of order, then resent).
    assert.equal((await webhook(orderCanceled(orders[50], { txid: 990004 }, 2))).status, 204);
    assert.equal((await webhook(orderCanceled(orders[10], { txid: 990002 }, 1))).status, 204);
    assert.equal((await webhook(orderCanceled(orders[50], { txid: 990004 }, 2))).status, 204);
    const d = live();
    assert.equal(order(d, orders[10].id).status, 'refunded');
    assert.equal(order(d, orders[50].id).status, 'charged_back');
    assert.equal(pools(d, 'golf').funded + pools(d, 'golf').funded_pending, (5 + 20 + 100) * 100, 'only the refunded and charged-back Tokens were taken back');
    assert.equal(journal.balance(d, 'revenue:token_markup') - before, -(99 + 399 + 1099), 'their markup is reversed');
    assert.deepEqual(economy.backingIssues(d), [], 'every Token is backed');
    assert.deepEqual(journal.verify(d), []);
  });

  await step('owner refund left "sending" by a crash: unknown after 30 minutes, once, never resent', async () => {
    const o = await paidOrder('foxtrot', 'pkg_5', 960002);
    refundHang = true;
    assert.match(msgOf(await post('owner', '/admin/finance/orders/' + o.id + '/refund', { reason: 'Bought by mistake' })), /Refund queued/);
    await waitFor(() => refundCalls.some((c) => c.txid === '960002'), 15000, 'refund sent');
    assert.equal(order(live(), o.id).refundRequest.status, 'sending', 'saved as sending before the call');
    // The server stops while Xsolla's answer is on its way (redeploy, out-of-memory kill).
    const c = child; child = null;
    await new Promise((r) => { c.once('exit', r); c.kill('SIGKILL'); });
    refundHang = false;
    const problems = (d) => (d.securityEvents || []).filter((e) => e.type === 'finance_refund_problem' && (e.detail || '').includes(o.id));
    await boot();
    await new Promise((r) => setTimeout(r, 2500)); // two payout ticks
    assert.equal(order(live(), o.id).refundRequest.status, 'sending', 'within 30 minutes an answer may still come');
    await stop();
    const d0 = live(), rr = order(d0, o.id).refundRequest;
    rr.sentAt = new Date(Date.parse(rr.sentAt) - 31 * 60000).toISOString(); // 31 minutes later
    fs.writeFileSync(dbFile, JSON.stringify(d0, null, 2));
    await boot();
    await waitFor(() => order(live(), o.id).refundRequest?.status === 'unknown', 15000, 'refund marked unknown');
    await new Promise((r) => setTimeout(r, 2500));
    const d = live();
    assert.match(order(d, o.id).refundRequest.error, /never sent again/);
    assert.equal(problems(d).length, 1, 'one security event for the owner');
    assert.equal(problems(d)[0].count, 1);
    assert.equal(refundCalls.filter((x) => x.txid === '960002').length, 1, 'never sent again');
    assert.equal(order(d, o.id).status, 'captured', 'not refunded on our side until Xsolla confirms');
  });

  await step('restart: records intact and consistent', async () => {
    await stop(); await boot();
    const d = live();
    assert.deepEqual(security.integrityCheck(d).filter((i) => i.severity === 'critical'), []);
    assert.deepEqual(economy.backingIssues(d), []);
    assert.deepEqual(journal.verify(d), []);
  });

  await step('card-testing limits: refused before Xsolla is asked, per player and per network', async () => {
    await stop(); await boot({});
    const lib2 = lib('cardRisk.js');
    // A player who keeps opening card checkouts: the sixth in an hour is refused, Xsolla never sees it.
    const opened = [];
    for (let i = 0; i < lib2.CARD.userPerHour; i++) {
      const id = await buy('hotel', 'pkg_20');
      const r = await request('GET', '/wallet/orders/' + id + '/pay', { who: 'hotel', headers: { 'x-forwarded-for': '198.51.100.' + (10 + i) } });
      assert.ok([302, 303].includes(r.status) && /xsolla\.com/.test(r.location), 'card checkout ' + (i + 1) + ' opens: ' + r.location);
      opened.push(id);
      await post('hotel', '/wallet/orders/' + id + '/cancel', {});
    }
    const calls = tokenCalls.length;
    const id6 = await buy('hotel', 'pkg_20');
    const r6 = await request('GET', '/wallet/orders/' + id6 + '/pay', { who: 'hotel', headers: { 'x-forwarded-for': '198.51.100.99' } });
    assert.match(msgOf(r6), /several card payments in the last hour[\s\S]*Nothing was charged[\s\S]*crypto/);
    assert.equal(tokenCalls.length, calls, 'Xsolla was not asked for the refused checkout');
    assert.ok(!order(live(), id6).checkoutStartedAt, 'the refused order never reached a payment page');
    assert.ok((live().securityEvents || []).some((e) => e.type === 'card_checkout_limited' && e.userId === U.hotel.id), 'the refusal is a security event');
    // Reopening a checkout that is still valid is never limited (it creates nothing new).
    const d1 = live(); const o1 = order(d1, opened[0]); o1.status = 'created'; delete o1.abandonedAt; delete o1.cancelledAt; delete o1.cancelReason; fs.writeFileSync(dbFile, JSON.stringify(d1, null, 2));
    await stop(); await boot({});
    const again = await request('GET', '/wallet/orders/' + opened[0] + '/pay', { who: 'hotel', headers: { 'x-forwarded-for': '198.51.100.10' } });
    assert.ok([302, 303].includes(again.status) && /xsolla\.com/.test(again.location), 'a still-valid checkout reopens');
    // One public network: three accounts may open card checkouts there in a day, the fourth may not.
    const NET = { 'x-forwarded-for': '203.0.113.77' };
    for (const who of ['india', 'juliet', 'kilo']) {
      const id = await buy(who, 'pkg_20');
      const r = await request('GET', '/wallet/orders/' + id + '/pay', { who, headers: NET });
      assert.ok([302, 303].includes(r.status) && /xsolla\.com/.test(r.location), who + ' opens a card checkout from the shared network');
    }
    const before = tokenCalls.length;
    const idB = await buy('lima', 'pkg_20');
    const rb = await request('GET', '/wallet/orders/' + idB + '/pay', { who: 'lima', headers: NET });
    assert.match(msgOf(rb), /limited to 3 accounts a day/);
    assert.equal(tokenCalls.length, before, 'Xsolla was not asked');
    // Behind a private or shared address (Railway's proxy, CGNAT) players are never grouped together.
    const rp = await request('GET', '/wallet/orders/' + idB + '/pay', { who: 'lima', headers: { 'x-forwarded-for': '100.64.3.9' } });
    assert.ok(!/accounts a day/.test(msgOf(rp)), 'a shared private address is not counted as one network: ' + msgOf(rp));
    // The network mark on an order is a keyed hash, never the address.
    const d2 = live();
    assert.ok(d2.finance.orders.filter((o) => o.checkoutNet).every((o) => /^[0-9a-f]{24}$/.test(o.checkoutNet)) && !JSON.stringify(d2.finance.orders).includes('203.0.113.77'), 'no address is stored on orders');
    await stop(); await boot();
  });

  await stop();
  fake.close();
  if (serverErrors.length) { console.error(serverErrors.join('\n')); throw new Error('the server logged errors'); }
  console.log('TokenBlox Xsolla sandbox tests passed (' + passed.length + ' steps over HTTP, Xsolla\'s documented combined payloads, signed webhooks)');
})().catch(async (e) => { if (child) child.kill('SIGKILL'); console.error(e); process.exit(1); });
