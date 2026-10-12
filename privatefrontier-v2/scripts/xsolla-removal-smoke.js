'use strict';
// Xsolla removal (owner decision, October 2026: Xsolla declined TokenBlox). Xsolla is gone as a
// payment provider, and nothing it recorded before is lost or misread:
//   Part A (in memory): no Xsolla provider, no Xsolla order, no Xsolla webhook; historical Xsolla
//   orders, payment events, ledger and journal entries keep their meaning (books balance, integrity
//   holds, the money position, analytics and every page that lists them still work).
//   Part B (HTTP, the real server.js in a throw-away folder, sandbox money mode): Xsolla cannot be
//   chosen or paid, its routes are gone, a historical order still shows, and the test provider
//   (standing in for every other provider) still sells Tokens.
//
//   node scripts/xsolla-removal-smoke.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');

process.env.LEDGER_SECRET = process.env.LEDGER_SECRET || 'xsolla-removal-ledger-key-0123456789ab';
process.env.PF_QUIET_SECURITY_LOG = '1';
for (const k of ['NODE_ENV', 'TOKENBLOX_SANDBOX', 'TESTPAY_WEBHOOK_SECRET']) delete process.env[k];

const APP = path.join(__dirname, '..');
let checks = 0;
const ok = (c, m) => { assert.ok(c, m); checks++; };
const eq = (a, b, m) => { assert.deepEqual(a, b, m); checks++; };
const DAY = 86400000;
const person = (n, username, extra = {}) => ({ id: 'usr_00000000000000' + String(n).padStart(2, '0'), username, displayName: username, discordId: '97000000000000' + String(n).padStart(4, '0'), accountStanding: 'good', connections: { roblox: { connected: true, userId: String(81000 + n), username: username + 'RBX' } }, onboarding: { completedAt: new Date(Date.now() - 30 * DAY).toISOString() }, notificationPreferences: {}, createdAt: new Date(Date.now() - 40 * DAY).toISOString(), ...extra });
const OWNER = person(1, 'Boss', { isAdmin: true, staffRole: 'owner' });
const ALPHA = person(11, 'Alpha');
const BRAVO = person(12, 'Bravo');
const PACKAGES = [{ id: 'pkg_20', priceCents: 2000, tokens: 2000, bonusTokens: 0, active: true, xsollaSku: 'tokenblox_pkg_20' }];

// Historical Xsolla records exactly as the removed integration left them: an order per state,
// each moved only by verified events (applyVerified), so ledger, journal and events are real.
function withHistory(store, payments, db) {
  const made = {};
  const order = (key, userId) => {
    const r = payments.createOrder(db, db.users.find((u) => u.id === userId), { packageId: 'pkg_20', providerName: 'testpay', termsVersion: 'v1' });
    assert.ok(r.order, JSON.stringify(r));
    Object.assign(r.order, { provider: 'xsolla', xsollaSku: 'tokenblox_pkg_20', xsollaOrderId: 7000 + Object.keys(made).length, xsollaToken: 'tok_old', xsollaTokenAt: new Date(Date.now() - 2 * DAY).toISOString() });
    made[key] = r.order;
    return r.order;
  };
  const ev = (o, type, n) => payments.applyVerified(db, 'xsolla', { eventId: 'xsolla:' + (960000 + n) + ':' + type, type, orderId: o.id, txnId: String(960000 + n), amountCents: o.totalCents, currency: 'USD' });
  // Every order first (a refund puts its buyer on a payment hold), then their events.
  order('waiting', ALPHA.id); order('captured', ALPHA.id); order('refunded', BRAVO.id); order('failed', BRAVO.id);
  assert.ok(ev(made.captured, 'captured', 1).applied);
  assert.ok(ev(made.refunded, 'captured', 2).applied);
  assert.ok(ev(made.refunded, 'refunded', 2).applied);
  assert.ok(ev(made.failed, 'failed', 3).applied);
  return made;
}

(async () => {
  // ---------------- A. in memory ----------------
  {
    const store = require('../lib/store'), payments = require('../lib/payments'), journal = require('../lib/journal'), security = require('../lib/security'), economy = require('../lib/economy');
    process.env.TESTPAY_WEBHOOK_SECRET = 'xsolla-removal-testpay-0123'; // the test provider makes the historical orders
    const db = store.defaultDb();
    db.users = [structuredClone(OWNER), structuredClone(ALPHA), structuredClone(BRAVO)];
    store.normalizeDb(db);
    db.settings.finance = { ...(db.settings.finance || {}), packages: PACKAGES };
    ok(!fs.existsSync(path.join(APP, 'lib', 'xsolla.js')), 'lib/xsolla.js is gone');
    ok(!('xsolla' in payments.PROVIDERS) && payments.provider('xsolla') === null, 'Xsolla is not a payment provider');
    eq(payments.createOrder(db, db.users[1], { packageId: 'pkg_20', providerName: 'xsolla', termsVersion: 'v1' }).error, 'That payment method is not available.', 'no new Xsolla order');
    eq(payments.receiveWebhook(db, 'xsolla', JSON.stringify({ notification_type: 'order_paid' }), { authorization: 'Signature x' }).status, 404, 'an Xsolla webhook is an unknown provider');
    eq((db.finance?.paymentEvents || []).length, 0, 'and records nothing');
    ok(!/xsolla/i.test(require('../lib/csp').policy('n')), 'the security policy no longer allows Xsolla pages');
    ok(!('xsollaRequestProfile' in require('../lib/financeAdmin').settings(db)), 'no Xsolla setting');
    const made = withHistory(store, payments, db);
    delete process.env.TESTPAY_WEBHOOK_SECRET;
    eq([made.waiting.status, made.captured.status, made.refunded.status, made.failed.status], ['created', 'captured', 'refunded', 'failed'], 'historical Xsolla orders in every state');
    // The books still read the same.
    eq(journal.verify(db), [], 'the journal balances with historical Xsolla entries');
    ok(journal.journal(db).some((e) => (e.lines || []).some((l) => /^provider:xsolla:/.test(l.account))), 'Xsolla accounts are still in the journal');
    eq(security.integrityCheck(db).filter((i) => i.severity === 'critical'), [], 'integrity holds');
    eq(economy.backingIssues(db), [], 'backing holds');
    const pos = economy.position(db);
    ok(pos && Number.isFinite(pos.required), 'the money position reads historical Xsolla money');
    ok(require('../lib/analytics').overview(db, { range: 'all' }) !== null, 'analytics reads them');
    // A later Xsolla event (a late webhook replayed through applyVerified, or a refund) never moves
    // a historical order backwards; applyVerified records it like any provider event.
    const before = JSON.stringify(made.refunded);
    payments.applyVerified(db, 'xsolla', { eventId: 'xsolla:960002:refund-again', type: 'refunded', orderId: made.refunded.id, txnId: '960002', amountCents: made.refunded.totalCents, currency: 'USD' });
    eq(JSON.parse(JSON.stringify(made.refunded)).status, JSON.parse(before).status, 'a refunded order stays refunded');
    // Pages that list them.
    const owner = db.users[0], alpha = db.users[1];
    const ph = require('../lib/paymenthtml');
    const orders = String(ph.ordersPage(db, alpha));
    ok(/Card \(Xsolla\)/.test(orders), 'the player\'s orders still name the method');
    ok(!orders.includes(made.waiting.id + '/cancel'), 'and offer no way to cancel or change an unpaid one');
    const waitingPage = String(ph.orderPage(db, alpha, made.waiting));
    ok(/Xsolla card checkout has been discontinued/.test(waitingPage) && !waitingPage.includes('/pay"'), 'an unpaid Xsolla order offers no payment page');
    // Whether Xsolla charged the player cannot be checked any more: the page never claims they were
    // not charged, never says it is still waiting for confirmation, and points to Support.
    ok(!/Nothing was charged/i.test(waitingPage) && !/waiting for the payment provider to confirm/.test(waitingPage), 'it never claims nothing was charged, or that a confirmation may still come');
    ok(new RegExp('If you believe you were charged for it, contact Support with order ' + made.waiting.id).test(waitingPage) && waitingPage.includes('href="/support"'), 'it tells the player to contact Support with the order number');
    eq(made.waiting.status, 'created', 'the order keeps its status (never marked paid or refunded for this)');
    const fin = String(require('../lib/financehtml').financePage(db, owner, { mfaAt: new Date().toISOString() }, ''));
    ok(/earlier Xsolla order/.test(fin) && /captured 1/.test(fin) && /were never settled/.test(fin), 'Admin → Finance lists historical Xsolla orders read-only');
    ok(!/XSOLLA_|\/admin\/finance\/xsolla|Xsolla SKU|webhook\/xsolla/.test(fin), 'no Xsolla setup, links or SKU column');
    ok(!/value="xsolla"/.test(String(require('../lib/v9html').tokenPopup(db, alpha))), 'the buy pop-up has no Xsolla option');
  }
  console.log('Part A passed (' + checks + ' checks)');

  // ---------------- B. over HTTP ----------------
  const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-noxsolla-'));
  let child = null;
  const serverErrors = [];
  process.on('exit', () => { if (child && !child.killed) child.kill('SIGKILL'); try { fs.unlinkSync(path.join(SANDBOX, 'node_modules')); } catch {} try { fs.rmSync(SANDBOX, { recursive: true, force: true }); } catch {} });
  for (const item of ['server.js', 'package.json', 'lib', 'public']) fs.cpSync(path.join(APP, item), path.join(SANDBOX, item), { recursive: true });
  fs.mkdirSync(path.join(SANDBOX, 'data'), { recursive: true });
  fs.symlinkSync(path.join(APP, 'node_modules'), path.join(SANDBOX, 'node_modules'), 'junction');
  const sstore = require(path.join(SANDBOX, 'lib', 'store.js')), spayments = require(path.join(SANDBOX, 'lib', 'payments.js'));
  const dbFile = path.resolve(sstore.DB_FILE);
  assert.ok(dbFile.startsWith(SANDBOX + path.sep));
  const TESTPAY = 'xsolla-removal-testpay-0123';
  process.env.TESTPAY_WEBHOOK_SECRET = TESTPAY;
  const seed = sstore.defaultDb();
  seed.users.push(structuredClone(OWNER), structuredClone(ALPHA), structuredClone(BRAVO));
  sstore.normalizeDb(seed);
  seed.settings.finance = { ...(seed.settings.finance || {}), packages: PACKAGES, tokenSalesEnabled: true };
  const made = withHistory(sstore, spayments, seed);
  delete process.env.TESTPAY_WEBHOOK_SECRET;
  const sauth = require(path.join(SANDBOX, 'lib', 'auth.js'));
  const sessions = Object.fromEntries([['owner', OWNER], ['alpha', ALPHA]].map(([k, u]) => [k, sauth.createSession(seed, u.id, { ip: '127.0.0.1', userAgent: 'xsolla-removal' })]));
  fs.writeFileSync(dbFile, JSON.stringify(seed, null, 2));
  const PORT = 9300 + Math.floor(Math.random() * 600);
  const env = { PATH: process.env.PATH, NODE_ENV: 'development', PORT: String(PORT), LEDGER_SECRET: process.env.LEDGER_SECRET, PF_QUIET_SECURITY_LOG: '1', PF_TEST_NO_COOLDOWNS: '1', TOKENBLOX_SANDBOX: '1', TESTPAY_WEBHOOK_SECRET: TESTPAY,
    // Old Xsolla variables still set on the server change nothing.
    XSOLLA_PROJECT_ID: '317537', XSOLLA_API_KEY: 'left-over-key-000000000000', XSOLLA_WEBHOOK_SECRET: 'left-over-secret-0000000', XSOLLA_MERCHANT_ID: '900001', XSOLLA_SANDBOX: '1' };
  child = spawn(process.execPath, ['server.js'], { cwd: SANDBOX, stdio: ['ignore', 'ignore', 'pipe'], env });
  child.stderr.on('data', (d) => { const t = String(d); if (/Error|TypeError|ReferenceError|Cannot find module/.test(t) && !/^\{"security"/.test(t)) serverErrors.push(t.slice(0, 600)); });
  const request = (method, p, { who = null, form = null, raw = null, headers = {} } = {}) => new Promise((resolve, reject) => {
    const body = form ? new URLSearchParams(form).toString() : raw;
    const rq = http.request({ host: '127.0.0.1', port: PORT, method, path: p, headers: { ...(who ? { cookie: 'pf_session=' + sessions[who] } : {}), ...(form ? { 'content-type': 'application/x-www-form-urlencoded', origin: 'http://127.0.0.1:' + PORT } : {}), ...(raw ? { 'content-type': 'application/json' } : {}), ...(body ? { 'content-length': Buffer.byteLength(body) } : {}), ...headers } }, (res) => { let data = ''; res.setEncoding('utf8'); res.on('data', (x) => { data += x; }); res.on('end', () => resolve({ status: res.statusCode, location: res.headers.location || '', headers: res.headers, body: data })); });
    rq.on('error', reject); if (body) rq.write(body); rq.end();
  });
  const waitFor = async (fn, ms, what) => { const end = Date.now() + ms; while (Date.now() < end) { try { if (await fn()) return; } catch {} await new Promise((r) => setTimeout(r, 150)); } throw new Error('timed out waiting for ' + what); };
  const live = () => JSON.parse(fs.readFileSync(dbFile, 'utf8'));
  const msgOf = (r) => { try { return decodeURIComponent(new URL(r.location, 'http://x').searchParams.get('msg') || ''); } catch { return ''; } };
  try {
    await waitFor(async () => (await request('GET', '/login')).status === 200, 20000, 'server start');
    const ordersBefore = live().finance.orders.length;
    // Xsolla cannot be chosen.
    const wallet = await request('GET', '/wallet?buy=1', { who: 'alpha' });
    ok(wallet.status === 200 && !wallet.body.includes('value="xsolla"') && !/Xsolla/.test(wallet.body.replace(/Card \(Xsolla\)/g, '')), 'the wallet offers no Xsolla option');
    ok(!/xsolla\.com/i.test(String(wallet.headers['content-security-policy'] || '')), 'the security policy allows no Xsolla page');
    const buy = await request('POST', '/wallet/buy', { who: 'alpha', form: { packageId: 'pkg_20', kind: 'tokens', provider: 'xsolla', acceptTerms: '1' } });
    ok(/not available/i.test(msgOf(buy)), 'buying with Xsolla is refused: ' + msgOf(buy));
    eq(live().finance.orders.length, ordersBefore, 'no order was created');
    // The other providers still sell (the test provider stands in for them here).
    const good = await request('POST', '/wallet/buy', { who: 'alpha', form: { packageId: 'pkg_20', kind: 'tokens', provider: 'testpay', acceptTerms: '1' } });
    ok(/\/wallet\/orders\/ord_[a-f0-9]{16}/.test(good.location), 'buying with another provider works: ' + good.location + ' ' + msgOf(good));
    // A historical unpaid Xsolla order never opens a payment page.
    const pay = await request('GET', '/wallet/orders/' + made.waiting.id + '/pay', { who: 'alpha' });
    ok(/discontinued/.test(msgOf(pay)) && /contact Support/.test(msgOf(pay)) && !/Nothing was charged/i.test(msgOf(pay)) && !/xsolla\.com/.test(pay.location), 'its payment page never opens, and the message points to Support: ' + msgOf(pay));
    const page = await request('GET', '/wallet/orders/' + made.waiting.id, { who: 'alpha' });
    ok(page.status === 200 && /Xsolla card checkout has been discontinued/.test(page.body) && !/Nothing was charged/i.test(page.body), 'its order page explains it');
    eq(live().finance.orders.find((o) => o.id === made.waiting.id).status, 'created', 'and the order itself is unchanged');
    // The player cannot cancel or otherwise change it either: it keeps its status and fields.
    const cancelled = await request('POST', '/wallet/orders/' + made.waiting.id + '/cancel', { who: 'alpha', form: {} });
    const still = live().finance.orders.find((o) => o.id === made.waiting.id);
    ok(still.status === 'created' && !still.abandonedAt && !still.cancelledAt && cancelled.status !== 500, 'cancelling it changes nothing');
    const mine = await request('GET', '/wallet/orders', { who: 'alpha' });
    ok(mine.status === 200 && /Card \(Xsolla\)/.test(mine.body), 'historical orders still show with their method');
    // The webhook and the admin routes are gone; nothing changes.
    const snapshot = JSON.stringify(live().finance);
    const hook = await request('POST', '/api/payments/webhook/xsolla', { raw: JSON.stringify({ notification_type: 'order_paid', order: { id: 7001 } }), headers: { authorization: 'Signature 0000' } });
    eq(hook.status, 404, 'the Xsolla webhook address answers 404');
    for (const p of ['/admin/finance/xsolla/check', '/admin/finance/xsolla/diagnose']) ok((await request('GET', p, { who: 'owner' })).status !== 200, p + ' is gone');
    for (const p of ['/admin/finance/xsolla/settle', '/admin/finance/xsolla/profile']) ok((await request('POST', p, { who: 'owner', form: { payoutRef: 'x', profile: 'full' } })).status !== 200, p + ' is gone');
    const refund = await request('POST', '/admin/finance/orders/' + made.captured.id + '/refund', { who: 'owner', form: { reason: 'Testing an Xsolla refund' } });
    ok(refund.status !== 200 && !/queued/i.test(msgOf(refund)), 'an Xsolla refund cannot be queued: ' + refund.status + ' ' + msgOf(refund));
    const after = JSON.parse(JSON.stringify(live().finance));
    eq(after.orders.filter((o) => o.provider === 'xsolla'), JSON.parse(snapshot).orders.filter((o) => o.provider === 'xsolla'), 'historical Xsolla orders are untouched');
    eq(after.paymentEvents.filter((e) => e.provider === 'xsolla'), seed.finance.paymentEvents.filter((e) => e.provider === 'xsolla'), 'and so are their events');
    eq(require(path.join(SANDBOX, 'lib', 'journal.js')).verify(live()), [], 'the books still balance');
    eq((await request('GET', '/healthz')).status, 200, 'the server is healthy');
    eq(serverErrors, [], 'no server errors (no missing module, no broken route)');
  } finally {
    if (child) child.kill('SIGKILL');
  }
  console.log('TokenBlox Xsolla removal checks passed (' + checks + ' checks: no Xsolla provider, order, webhook or admin route; historical Xsolla orders, events, ledger and journal intact and readable)');
})().catch((err) => { console.error(err); process.exit(1); });
