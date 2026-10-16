'use strict';
// PayDo removal (owner decision, October 2026: NOWPayments, which replaced Plisio, is the only payment provider, BTC and USDT
// ERC-20 only; Card shows as "Soon"). PayDo is gone as a payment provider, and nothing it recorded
// before is lost or misread:
//   Part A (in memory): no PayDo provider, order, webhook, CSP origin or card limit; historical PayDo
//   orders, payment events, ledger and journal entries keep their meaning (books balance, integrity
//   holds, the money position, analytics and every page that lists them still work); the Buy pop-up
//   shows Card as "Soon" and it cannot be chosen.
//   Part B (HTTP, the real server.js in a throw-away folder, sandbox money mode, with old PAYDO_*
//   variables still set): PayDo cannot be chosen or paid, its IPN route and refund queue are gone,
//   a historical order still shows, and the test provider still sells Tokens.
//
//   node scripts/paydo-removal-smoke.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');

process.env.LEDGER_SECRET = process.env.LEDGER_SECRET || 'paydo-removal-ledger-key-0123456789abc';
process.env.PF_QUIET_SECURITY_LOG = '1';
for (const k of ['NODE_ENV', 'TOKENBLOX_SANDBOX', 'TESTPAY_WEBHOOK_SECRET']) delete process.env[k];
// Old PayDo variables still set on the server change nothing.
const LEFTOVER = { PAYDO_PUBLIC_KEY: 'left-over-public-key-000000', PAYDO_SECRET_KEY: 'left-over-secret-0000000', PAYDO_API_TOKEN: 'left-over-token-00000000000000', PAYDO_CHECKOUT_BASE: 'https://checkout.paydo.com' };
Object.assign(process.env, LEFTOVER);

const APP = path.join(__dirname, '..');
let checks = 0;
const ok = (c, m) => { assert.ok(c, m); checks++; };
const eq = (a, b, m) => { assert.deepEqual(a, b, m); checks++; };
const DAY = 86400000;
const person = (n, username, extra = {}) => ({ id: 'usr_00000000000000' + String(n).padStart(2, '0'), username, displayName: username, discordId: '98000000000000' + String(n).padStart(4, '0'), accountStanding: 'good', connections: { roblox: { connected: true, userId: String(80000 + n), username: username + 'RBX' } }, onboarding: { completedAt: new Date(Date.now() - 30 * DAY).toISOString() }, createdAt: new Date(Date.now() - 40 * DAY).toISOString(), ...extra });
const OWNER = person(1, 'Boss', { isAdmin: true, staffRole: 'owner' });
const ALPHA = person(11, 'Alpha');
const BRAVO = person(12, 'Bravo');
const PACKAGES = [{ id: 'pkg_20', priceCents: 2000, tokens: 2000, bonusTokens: 0, active: true }];

// Historical PayDo records as the removed integration left them: an order per state, each moved
// only by verified events (applyVerified), so ledger, journal and events are real.
function withHistory(payments, db) {
  const made = {};
  const order = (key, userId) => {
    const r = payments.createOrder(db, db.users.find((u) => u.id === userId), { packageId: 'pkg_20', providerName: 'testpay', termsVersion: 'v1' });
    assert.ok(r.order, JSON.stringify(r));
    Object.assign(r.order, { provider: 'paydo', providerInvoiceId: 'inv_old_' + Object.keys(made).length, invoiceCreatedAt: new Date(Date.now() - 2 * DAY).toISOString(), checkoutStartedAt: new Date(Date.now() - 2 * DAY).toISOString() });
    made[key] = r.order;
    return r.order;
  };
  const ev = (o, type, n) => payments.applyVerified(db, 'paydo', { eventId: 'paydo:' + (880000 + n) + ':' + type, type, orderId: o.id, txnId: String(880000 + n), amountCents: o.totalCents, currency: 'USD' });
  order('waiting', ALPHA.id); order('captured', ALPHA.id); order('refunded', BRAVO.id); order('failed', BRAVO.id);
  assert.ok(ev(made.captured, 'captured', 1).applied);
  assert.ok(ev(made.refunded, 'captured', 2).applied);
  assert.ok(ev(made.refunded, 'refunded', 2).applied);
  assert.ok(ev(made.failed, 'failed', 3).applied);
  made.captured.providerTxnId = '880001';
  return made;
}

(async () => {
  // ---------------- A. in memory ----------------
  {
    const store = require('../lib/store'), payments = require('../lib/payments'), journal = require('../lib/journal'), security = require('../lib/security'), economy = require('../lib/economy');
    process.env.TESTPAY_WEBHOOK_SECRET = 'paydo-removal-testpay-0123'; // the test provider makes the historical orders
    const db = store.defaultDb();
    db.users = [structuredClone(OWNER), structuredClone(ALPHA), structuredClone(BRAVO)];
    store.normalizeDb(db);
    db.settings.finance = { ...(db.settings.finance || {}), packages: PACKAGES };
    ok(!fs.existsSync(path.join(APP, 'lib', 'paydo.js')), 'lib/paydo.js is gone');
    ok(!('paydo' in payments.PROVIDERS) && payments.provider('paydo') === null, 'PayDo is not a payment provider, even with its old variables set');
    eq(Object.keys(payments.PROVIDERS).filter((k) => k !== 'testpay').sort(), ['nowpayments'], 'NOWPayments is the only real payment provider');
    eq(payments.createOrder(db, db.users[1], { packageId: 'pkg_20', providerName: 'paydo', termsVersion: 'v1' }).error, 'That payment method is not available.', 'no new PayDo order');
    eq(payments.receiveWebhook(db, 'paydo', JSON.stringify({ transaction: { id: 'x' } }), {}).status, 404, 'a PayDo notification is an unknown provider');
    eq((db.finance?.paymentEvents || []).length, 0, 'and records nothing');
    ok(!/paydo/i.test(require('../lib/csp').policy('n')), 'the security policy allows no PayDo page');
    const cardRisk = require('../lib/cardRisk');
    eq([cardRisk.CARD_PROVIDERS.size, cardRisk.isCardProvider('paydo')], [0, false], 'no card provider is connected (the card limits wait for one)');
    const made = withHistory(payments, db);
    delete process.env.TESTPAY_WEBHOOK_SECRET;
    eq([made.waiting.status, made.captured.status, made.refunded.status, made.failed.status], ['created', 'captured', 'refunded', 'failed'], 'historical PayDo orders in every state');
    eq(journal.verify(db), [], 'the journal balances with historical PayDo entries');
    ok(journal.journal(db).some((e) => (e.lines || []).some((l) => /^provider:paydo:/.test(l.account))), 'PayDo accounts are still in the journal');
    eq(security.integrityCheck(db).filter((i) => i.severity === 'critical'), [], 'integrity holds');
    eq(economy.backingIssues(db), [], 'backing holds');
    ok(Number.isFinite(economy.position(db).required), 'the money position reads historical PayDo money');
    ok(require('../lib/analytics').overview(db, { range: 'all' }) !== null, 'analytics reads them');
    // An unpaid PayDo order is never cancelled by the clean-ups and never changed by the player.
    made.waiting.createdAt = new Date(Date.now() - 3 * DAY).toISOString();
    payments.expireUnopened(db);
    eq(made.waiting.status, 'created', 'the daily clean-up leaves it as it was');
    ok(/PayDo card checkout has been discontinued/.test(payments.abandonOrder(db, db.users[1], made.waiting.id).error || ''), 'Cancel is refused with the discontinued message');
    eq([made.waiting.status, made.waiting.abandonedAt], ['created', undefined], 'it keeps its status');
    // Pages.
    const owner = db.users[0], alpha = db.users[1];
    const ph = require('../lib/paymenthtml');
    ok(/Card \(PayDo\)/.test(String(ph.ordersPage(db, alpha))), 'the player\'s orders still name the method');
    const waitingPage = String(ph.orderPage(db, alpha, made.waiting));
    ok(/PayDo card checkout has been discontinued/.test(waitingPage) && waitingPage.includes('href="/support"'), 'an unpaid PayDo order explains itself and points to Support');
    ok(!waitingPage.includes(made.waiting.id + '/pay"') && !waitingPage.includes(made.waiting.id + '/cancel"') && !/Nothing was charged/i.test(waitingPage), 'no payment page, no cancel, no claim that nothing was charged');
    const fin = String(require('../lib/financehtml').financePage(db, owner, { mfaAt: new Date().toISOString() }, ''));
    ok(/earlier PayDo order/.test(fin) && /captured 1/.test(fin), 'Admin → Finance lists historical PayDo orders read-only');
    ok(!/ipn\/paydo|PAYDO_/.test(fin) && !fin.includes('/admin/finance/orders/' + made.captured.id + '/refund'), 'no PayDo setup, IPN address or refund button');
    ok(/Card and other methods<\/td><td>Soon/.test(fin), 'Admin → Finance says card payments are coming soon');
    const pop = String(require('../lib/v9html').tokenPopup(db, alpha));
    ok(!/value="paydo"/.test(pop) && /<b>Card<\/b><small>Soon<\/small>/.test(pop) && /<b>Card and other methods<\/b><small>Soon<\/small>/.test(pop), 'the Buy pop-up shows Card and other methods as Soon');
    ok(/<button class="pay-option is-off" type="button" disabled data-off aria-disabled="true">/.test(pop), 'and it cannot be chosen (a disabled button that sends nothing)');
  }
  console.log('Part A passed (' + checks + ' checks)');

  // ---------------- B. over HTTP ----------------
  const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-nopaydo-'));
  let child = null;
  const serverErrors = [];
  process.on('exit', () => { if (child && !child.killed) child.kill('SIGKILL'); try { fs.unlinkSync(path.join(SANDBOX, 'node_modules')); } catch {} try { fs.rmSync(SANDBOX, { recursive: true, force: true }); } catch {} });
  for (const item of ['server.js', 'package.json', 'lib', 'public']) fs.cpSync(path.join(APP, item), path.join(SANDBOX, item), { recursive: true });
  fs.mkdirSync(path.join(SANDBOX, 'data'), { recursive: true });
  fs.symlinkSync(path.join(APP, 'node_modules'), path.join(SANDBOX, 'node_modules'), 'junction');
  const sstore = require(path.join(SANDBOX, 'lib', 'store.js')), spayments = require(path.join(SANDBOX, 'lib', 'payments.js'));
  const dbFile = path.resolve(sstore.DB_FILE);
  assert.ok(dbFile.startsWith(SANDBOX + path.sep));
  const TESTPAY = 'paydo-removal-testpay-0123';
  process.env.TESTPAY_WEBHOOK_SECRET = TESTPAY;
  const seed = sstore.defaultDb();
  seed.users.push(structuredClone(OWNER), structuredClone(ALPHA), structuredClone(BRAVO));
  sstore.normalizeDb(seed);
  seed.settings.finance = { ...(seed.settings.finance || {}), packages: PACKAGES, tokenSalesEnabled: true };
  const made = withHistory(spayments, seed);
  delete process.env.TESTPAY_WEBHOOK_SECRET;
  const sauth = require(path.join(SANDBOX, 'lib', 'auth.js'));
  const sessions = Object.fromEntries([['owner', OWNER], ['alpha', ALPHA]].map(([k, u]) => [k, sauth.createSession(seed, u.id, { ip: '127.0.0.1', userAgent: 'paydo-removal' })]));
  fs.writeFileSync(dbFile, JSON.stringify(seed, null, 2));
  const PORT = 9900 + Math.floor(Math.random() * 500);
  const env = { PATH: process.env.PATH, NODE_ENV: 'development', PORT: String(PORT), LEDGER_SECRET: process.env.LEDGER_SECRET, PF_QUIET_SECURITY_LOG: '1', PF_TEST_NO_COOLDOWNS: '1', TOKENBLOX_SANDBOX: '1', TESTPAY_WEBHOOK_SECRET: TESTPAY, ...LEFTOVER };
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
    const wallet = await request('GET', '/wallet?buy=1', { who: 'alpha' });
    ok(wallet.status === 200 && !wallet.body.includes('value="paydo"') && !/PayDo/.test(wallet.body.replace(/Card \(PayDo\)/g, '')), 'the wallet offers no PayDo option');
    ok(!/paydo\.com/i.test(String(wallet.headers['content-security-policy'] || '')), 'the security policy allows no PayDo page');
    const buy = await request('POST', '/wallet/buy', { who: 'alpha', form: { packageId: 'pkg_20', kind: 'tokens', provider: 'paydo', acceptTerms: '1' } });
    ok(/not available/i.test(msgOf(buy)), 'buying with PayDo is refused: ' + msgOf(buy));
    eq(live().finance.orders.length, ordersBefore, 'no order was created');
    const good = await request('POST', '/wallet/buy', { who: 'alpha', form: { packageId: 'pkg_20', kind: 'tokens', provider: 'testpay', acceptTerms: '1' } });
    ok(/\/wallet\/orders\/ord_[a-f0-9]{16}/.test(good.location), 'buying with another provider works: ' + good.location + ' ' + msgOf(good));
    const pay = await request('GET', '/wallet/orders/' + made.waiting.id + '/pay', { who: 'alpha' });
    ok(/discontinued/.test(msgOf(pay)) && /contact Support/.test(msgOf(pay)) && !/paydo\.com/.test(pay.location), 'a historical PayDo order never opens a payment page: ' + msgOf(pay));
    const page = await request('GET', '/wallet/orders/' + made.waiting.id, { who: 'alpha' });
    ok(page.status === 200 && /PayDo card checkout has been discontinued/.test(page.body), 'its order page explains it');
    const cancelled = await request('POST', '/wallet/orders/' + made.waiting.id + '/cancel', { who: 'alpha', form: {} });
    const still = live().finance.orders.find((o) => o.id === made.waiting.id);
    ok(still.status === 'created' && !still.abandonedAt && cancelled.status !== 500, 'cancelling it changes nothing');
    ok(/Card \(PayDo\)/.test((await request('GET', '/wallet/orders', { who: 'alpha' })).body), 'historical orders still show with their method');
    const snapshot = JSON.parse(JSON.stringify(live().finance));
    const ipn = await request('POST', '/api/payments/ipn/paydo', { raw: JSON.stringify({ invoice: { id: made.waiting.providerInvoiceId }, transaction: { id: 'tx' } }) });
    // The address is no longer a provider callback, so the server refuses the JSON body before
    // routing (415) — and there is no route behind it either (404 for a form body).
    ok([404, 415].includes(ipn.status), 'the PayDo IPN address is refused: ' + ipn.status);
    const ipnForm = await request('POST', '/api/payments/ipn/paydo', { form: { invoice: made.waiting.providerInvoiceId } });
    eq(ipnForm.status, 404, 'and has no route behind it');
    eq(live().finance.paymentEvents.length, snapshot.paymentEvents.length, 'no payment event was recorded');
    const refund = await request('POST', '/admin/finance/orders/' + made.captured.id + '/refund', { who: 'owner', form: { reason: 'Testing a PayDo refund' } });
    ok(!/queued/i.test(msgOf(refund)) && !live().finance.orders.find((o) => o.id === made.captured.id).refundRequest, 'a PayDo refund cannot be queued: ' + refund.status + ' ' + msgOf(refund));
    const after = live().finance;
    eq(after.orders.filter((o) => o.provider === 'paydo'), snapshot.orders.filter((o) => o.provider === 'paydo'), 'historical PayDo orders are untouched');
    eq(after.paymentEvents.filter((e) => e.provider === 'paydo'), seed.finance.paymentEvents.filter((e) => e.provider === 'paydo'), 'and so are their events');
    eq(require(path.join(SANDBOX, 'lib', 'journal.js')).verify(live()), [], 'the books still balance');
    eq((await request('GET', '/healthz')).status, 200, 'the server is healthy');
    eq(serverErrors, [], 'no server errors (no missing module, no broken route)');
  } finally {
    if (child) child.kill('SIGKILL');
  }
  console.log('TokenBlox PayDo removal checks passed (' + checks + ' checks: no PayDo provider, order, IPN, refund queue, CSP origin or card option; historical PayDo orders, events, ledger and journal intact and readable; Card shows Soon)');
})().catch((err) => { console.error(err); process.exit(1); });
