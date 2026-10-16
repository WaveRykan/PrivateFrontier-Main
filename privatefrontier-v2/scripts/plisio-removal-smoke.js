'use strict';
// Plisio removal (owner decision, October 2026: NOWPayments replaced Plisio as the only crypto
// payment provider). Plisio is gone as a payment provider, nothing it recorded before is lost or
// misread, and the owner can still finish what was open:
//   Part A (in memory): no Plisio provider, order, callback, CSP origin or checkout option, even
//   with the old PLISIO_* variables set; historical Plisio orders, payment events, ledger and
//   journal entries keep their meaning (books balance, integrity holds, the money position,
//   analytics and every page that lists them still work); an unpaid Plisio order says checkout is
//   discontinued; the owner's Plisio history tools (fee, settle after withdrawing, refund, money
//   owed back) work once each, for the owner only, and never call Plisio.
//   Part B (HTTP, the real server.js in a throw-away folder, sandbox money mode, with the old
//   PLISIO_* variables still set): Plisio cannot be chosen or paid, its callback address is gone,
//   historical orders still show, the Plisio history panel works with a two-step code, and the
//   books still balance.
//
//   node scripts/plisio-removal-smoke.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');

process.env.LEDGER_SECRET = process.env.LEDGER_SECRET || 'plisio-removal-ledger-key-0123456789ab';
process.env.PF_QUIET_SECURITY_LOG = '1';
for (const k of ['NODE_ENV', 'TOKENBLOX_SANDBOX', 'TESTPAY_WEBHOOK_SECRET', 'NOWPAYMENTS_API_KEY', 'NOWPAYMENTS_IPN_SECRET', 'NOWPAYMENTS_PUBLIC', 'NOWPAYMENTS_OWNER_TEST']) delete process.env[k];
// Old Plisio variables still set on the server change nothing.
const LEFTOVER = { PLISIO_SECRET_KEY: 'left-over-plisio-secret-key-0000', PLISIO_PUBLIC: '1', PLISIO_OWNER_TEST: '1', PLISIO_API_BASE: 'https://api.plisio.net/api/v1', PUBLIC_URL: 'https://tokenblox.example' };
Object.assign(process.env, LEFTOVER);

const APP = path.join(__dirname, '..');
let checks = 0;
const ok = (c, m) => { assert.ok(c, m); checks++; };
const eq = (a, b, m) => { assert.deepEqual(a, b, m); checks++; };
const DAY = 86400000;
const person = (n, username, extra = {}) => ({ id: 'usr_00000000000000' + String(n).padStart(2, '0'), username, displayName: username, discordId: '97000000000000' + String(n).padStart(4, '0'), accountStanding: 'good', connections: { roblox: { connected: true, userId: String(81000 + n), username: username + 'RBX' } }, onboarding: { completedAt: new Date(Date.now() - 30 * DAY).toISOString() }, createdAt: new Date(Date.now() - 40 * DAY).toISOString(), ...extra });
const OWNER = person(1, 'Boss', { isAdmin: true, staffRole: 'owner' });
const ALPHA = person(11, 'Alpha');
const BRAVO = person(12, 'Bravo');
const PACKAGES = [{ id: 'pkg_20', priceCents: 2000, tokens: 2000, bonusTokens: 0, active: true }];

// Historical Plisio records as the removed integration left them: an order per state, each moved
// only by verified events (applyVerified), so ledger, journal and events are real.
function withHistory(payments, journal, db) {
  const made = {};
  let n = 0;
  const order = (key, userId) => {
    const r = payments.createOrder(db, db.users.find((u) => u.id === userId), { packageId: 'pkg_20', providerName: 'testpay', termsVersion: 'v1' });
    assert.ok(r.order, JSON.stringify(r));
    const txnId = 'a1b2c3d4e5f6' + String(++n).padStart(12, '0');
    Object.assign(r.order, { provider: 'plisio', cryptoCoin: 'USDT', checkoutStartedAt: new Date(Date.now() - 2 * DAY).toISOString(), plisio: { txnId, invoiceUrl: 'https://plisio.net/invoice/' + txnId, coin: 'USDT', psys: 'USDT', network: 'Ethereum network (ERC-20)', invoiceTotalSum: '20.500000', status: 'new', createdAt: new Date(Date.now() - 2 * DAY).toISOString(), expiresAt: new Date(Date.now() - 2 * DAY + 3600000).toISOString() } });
    made[key] = r.order;
    return r.order;
  };
  const ev = (o, type, suffix = type) => payments.applyVerified(db, 'plisio', { eventId: 'plisio:' + o.plisio.txnId + ':' + suffix, type, orderId: o.id, txnId: o.plisio.txnId, amountCents: o.totalCents, currency: 'USD', feeCents: 0 });
  order('waiting', ALPHA.id); order('feeUnknown', ALPHA.id); order('feeKnown', BRAVO.id); order('refunded', BRAVO.id); order('failed', BRAVO.id);
  assert.ok(ev(made.feeUnknown, 'captured', 'paid').applied);
  made.feeUnknown.plisio.status = 'completed';
  made.feeUnknown.plisio.fee = { status: 'unknown', reason: 'Plisio did not report the commission' };
  assert.ok(ev(made.feeKnown, 'captured', 'paid').applied);
  // Plisio booked its commission (50¢ paid by TokenBlox) out of clearing when it credited.
  journal.post(db, { kind: 'payment_fee', idemKey: 'order:' + made.feeKnown.id + ':fee', refs: { orderId: made.feeKnown.id, provider: 'plisio' }, lines: [{ account: 'expense:provider_fees', currency: 'USD', amount: 50 }, { account: 'provider:plisio:clearing', currency: 'USD', amount: -50 }] });
  Object.assign(made.feeKnown, { feeBookedCents: 50, feeCents: 50 });
  made.feeKnown.plisio.fee = { status: 'ok', payer: 'shop', feeCents: 50 };
  made.feeKnown.plisio.owedBack = [{ id: 'owe_00000000000000aa', txnId: made.feeKnown.plisio.txnId, coin: 'USDT', amount: '1.5', kind: 'overpaid', status: 'open', recordedAt: new Date(Date.now() - DAY).toISOString() }];
  assert.ok(ev(made.refunded, 'captured', 'paid').applied);
  assert.ok(ev(made.refunded, 'refunded').applied);
  assert.ok(ev(made.failed, 'failed', 'expired').applied);
  return made;
}

(async () => {
  // ---------------- A. in memory ----------------
  {
    const store = require('../lib/store'), payments = require('../lib/payments'), journal = require('../lib/journal'), security = require('../lib/security'), economy = require('../lib/economy'), finance = require('../lib/finance');
    process.env.TESTPAY_WEBHOOK_SECRET = 'plisio-removal-testpay-0123'; // the test provider makes the historical orders
    const db = store.defaultDb();
    db.users = [structuredClone(OWNER), structuredClone(ALPHA), structuredClone(BRAVO)];
    store.normalizeDb(db);
    db.settings.finance = { ...(db.settings.finance || {}), packages: PACKAGES };
    ok(!fs.existsSync(path.join(APP, 'lib', 'plisio.js')), 'lib/plisio.js is gone');
    ok(!('plisio' in payments.PROVIDERS) && payments.provider('plisio') === null, 'Plisio is not a payment provider, even with its old variables set');
    eq(Object.keys(payments.PROVIDERS).filter((k) => k !== 'testpay').sort(), ['nowpayments'], 'NOWPayments is the only real payment provider');
    eq(payments.createOrder(db, db.users[1], { packageId: 'pkg_20', providerName: 'plisio', coin: 'USDT', termsVersion: 'v1' }).error, 'That payment method is not available.', 'no new Plisio order');
    eq(payments.receiveWebhook(db, 'plisio', JSON.stringify({ txn_id: 'x', verify_hash: 'y' }), {}).status, 404, 'a Plisio callback is an unknown provider');
    eq((db.finance?.paymentEvents || []).length, 0, 'and records nothing');
    ok(!/plisio/i.test(require('../lib/csp').policy('n')), 'the security policy allows no Plisio page');
    ok(!payments.liveProviderConfigured(), 'old Plisio variables never count as a live provider');
    eq(require('../lib/holdings').sources(), [], 'Plisio\'s balance is no longer read');
    const made = withHistory(payments, journal, db);
    delete process.env.TESTPAY_WEBHOOK_SECRET;
    eq([made.waiting.status, made.feeUnknown.status, made.feeKnown.status, made.refunded.status, made.failed.status], ['created', 'captured', 'captured', 'refunded', 'failed'], 'historical Plisio orders in every state');
    eq(journal.verify(db), [], 'the journal balances with historical Plisio entries');
    ok(journal.journal(db).some((e) => (e.lines || []).some((l) => /^provider:plisio:/.test(l.account))), 'Plisio accounts are still in the journal');
    eq(security.integrityCheck(db).filter((i) => i.severity === 'critical'), [], 'integrity holds');
    eq(economy.backingIssues(db), [], 'backing holds');
    ok(Number.isFinite(economy.position(db).required), 'the money position reads historical Plisio money');
    ok(require('../lib/analytics').overview(db, { range: 'all' }) !== null, 'analytics reads them');
    // An unpaid Plisio order is never cancelled by the clean-ups and never changed by the player.
    made.waiting.createdAt = new Date(Date.now() - 3 * DAY).toISOString();
    payments.expireUnopened(db);
    eq(made.waiting.status, 'created', 'the daily clean-up leaves it as it was');
    ok(/Plisio crypto checkout has been discontinued/.test(payments.abandonOrder(db, db.users[1], made.waiting.id).error || ''), 'Cancel is refused with the discontinued message');
    eq([made.waiting.status, made.waiting.abandonedAt], ['created', undefined], 'it keeps its status');
    ok(!payments.reusable(made.waiting), 'a retry never goes back to it');
    // Pages.
    const owner = db.users[0], alpha = db.users[1], bravo = db.users[2];
    const ph = require('../lib/paymenthtml');
    ok(/Crypto \(Plisio\) · Tether \(USDT\)/.test(String(ph.ordersPage(db, alpha))), 'the player\'s orders still name the method');
    const waitingPage = String(ph.orderPage(db, alpha, made.waiting));
    ok(/Plisio crypto checkout has been discontinued/.test(waitingPage) && waitingPage.includes('href="/support"'), 'an unpaid Plisio order explains itself and points to Support');
    ok(!waitingPage.includes(made.waiting.id + '/pay"') && !waitingPage.includes(made.waiting.id + '/cancel"') && !waitingPage.includes('plisio.net') && !/Nothing was charged/i.test(waitingPage), 'no payment page, no cancel, no Plisio link, no claim that nothing was charged');
    ok(/1\.5 USDT on the Ethereum network \(ERC-20\) received for this order was not added as Tokens/.test(String(ph.orderPage(db, bravo, made.feeKnown))), 'money owed back on a Plisio order is still shown to the player');
    let fin = String(require('../lib/financehtml').financePage(db, owner, { mfaAt: new Date().toISOString() }, ''));
    ok(/Plisio history/.test(fin) && /2 confirmed but not settled, 1 amount\(s\) owed back, 1 unpaid/.test(fin), 'Admin → Finance shows what is open from Plisio');
    ok(/earlier Plisio order/.test(fin) && !/webhook\/plisio|PLISIO_/.test(fin), 'Plisio is listed as removed; no Plisio setup or callback address');
    ok(/NOWPayments \(crypto: (no coin has a payout wallet|[A-Z][^)]*\))/.test(fin), 'NOWPayments is the provider listed');
    const pop = String(require('../lib/v9html').tokenPopup(db, alpha));
    ok(!/plisio/i.test(pop), 'the Buy pop-up has no Plisio option or wording');
    // The owner's Plisio history tools: owner only, once each, never calling Plisio.
    const hist = require('../lib/plisioHistory');
    const fetchCalls = []; const realFetch = globalThis.fetch; globalThis.fetch = async (u) => { fetchCalls.push(String(u)); throw new Error('no network'); };
    try {
      ok(/owner/.test(hist.resolveFee(db, alpha, made.feeUnknown.id, '0.40', 'Read in the Plisio dashboard').error || ''), 'only the owner records a fee');
      ok(/first/.test(hist.settleWithdrawn(db, owner, made.feeUnknown.id, 'Withdrew everything to the USDT wallet').error || ''), 'a payment with an unknown fee cannot be settled yet');
      ok(hist.resolveFee(db, owner, made.feeUnknown.id, '0.40', 'Read in the Plisio dashboard').ok, 'the owner records Plisio\'s fee');
      eq(made.feeUnknown.feeBookedCents, 40, 'booked out of clearing');
      ok(hist.settleWithdrawn(db, owner, made.feeUnknown.id, 'Withdrew everything to the USDT wallet').ok, 'then settles it after withdrawing from Plisio');
      ok(made.feeUnknown.settledAt && made.feeUnknown.status === 'cleared', 'settled and cleared (the clearing window is 0 days)');
      eq(finance.poolBalances(db, ALPHA.id).funded >= 2000, true, 'its Tokens are usable');
      eq(hist.settleWithdrawn(db, owner, made.feeUnknown.id, 'Withdrew everything to the USDT wallet again').error, 'That Plisio payment is not waiting to settle.', 'once');
      ok(hist.recordOwedReturned(db, owner, made.feeKnown.id, 'owe_00000000000000aa', '0x' + 'ef'.repeat(32), 'Returned 1.5 USDT to Bravo\'s address').ok, 'money owed back recorded as returned');
      eq(hist.recordOwedReturned(db, owner, made.feeKnown.id, 'owe_00000000000000aa', '0x' + 'ef'.repeat(32), 'Returned 1.5 USDT to Bravo\'s address').error, 'This amount is already returned.', 'once');
      const r = hist.recordManualRefund(db, owner, made.feeKnown.id, 'Refunded in Plisio before it was removed');
      ok(r.ok && made.feeKnown.status === 'refunded', 'a refund made by hand is recorded');
      eq(journal.balance(db, 'provider:plisio:clearing'), 0, 'Plisio\'s clearing money ends at zero');
      eq(hist.recordManualRefund(db, owner, made.feeKnown.id, 'Refunded in Plisio again by mistake').error, 'This refund is already recorded.', 'once');
    } finally { globalThis.fetch = realFetch; }
    eq(fetchCalls, [], 'Plisio was never called');
    eq(journal.verify(db), [], 'the books still balance');
    eq(economy.backingIssues(db), [], 'backing still holds');
    fin = String(require('../lib/financehtml').financePage(db, owner, { mfaAt: new Date().toISOString() }, ''));
    ok(/0 confirmed but not settled, 0 amount\(s\) owed back, 1 unpaid/.test(fin), 'nothing open from Plisio any more, apart from the unpaid order');
  }
  console.log('Part A passed (' + checks + ' checks)');

  // ---------------- B. over HTTP ----------------
  const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-noplisio-'));
  let child = null;
  const serverErrors = [];
  process.on('exit', () => { if (child && !child.killed) child.kill('SIGKILL'); try { fs.unlinkSync(path.join(SANDBOX, 'node_modules')); } catch {} try { fs.rmSync(SANDBOX, { recursive: true, force: true }); } catch {} });
  for (const item of ['server.js', 'package.json', 'lib', 'public']) fs.cpSync(path.join(APP, item), path.join(SANDBOX, item), { recursive: true });
  fs.mkdirSync(path.join(SANDBOX, 'data'), { recursive: true });
  fs.symlinkSync(path.join(APP, 'node_modules'), path.join(SANDBOX, 'node_modules'), 'junction');
  const sstore = require(path.join(SANDBOX, 'lib', 'store.js')), spayments = require(path.join(SANDBOX, 'lib', 'payments.js')), sjournal = require(path.join(SANDBOX, 'lib', 'journal.js')), smfa = require(path.join(SANDBOX, 'lib', 'mfa.js'));
  const dbFile = path.resolve(sstore.DB_FILE);
  assert.ok(dbFile.startsWith(SANDBOX + path.sep));
  const TESTPAY = 'plisio-removal-testpay-0123';
  process.env.TESTPAY_WEBHOOK_SECRET = TESTPAY;
  const seed = sstore.defaultDb();
  seed.users.push(structuredClone(OWNER), structuredClone(ALPHA), structuredClone(BRAVO));
  sstore.normalizeDb(seed);
  seed.settings.finance = { ...(seed.settings.finance || {}), packages: PACKAGES, tokenSalesEnabled: true };
  const made = withHistory(spayments, sjournal, seed);
  delete process.env.TESTPAY_WEBHOOK_SECRET;
  const ownerUser = seed.users.find((u) => u.id === OWNER.id);
  const setup = smfa.beginSetup(ownerUser);
  assert.ok(!smfa.confirmSetup(ownerUser, smfa.codeAt(setup.secret, smfa.stepAt())).error);
  const sauth = require(path.join(SANDBOX, 'lib', 'auth.js'));
  const sessions = Object.fromEntries([['owner', OWNER], ['alpha', ALPHA]].map(([k, u]) => [k, sauth.createSession(seed, u.id, { ip: '127.0.0.1', userAgent: 'plisio-removal' })]));
  // The owner's session has just confirmed a two-step code (the code used at setup cannot be used again).
  for (const sess of seed.sessions || []) if (sess.userId === OWNER.id) sess.mfaAt = new Date().toISOString();
  fs.writeFileSync(dbFile, JSON.stringify(seed, null, 2));
  const PORT = 9400 + Math.floor(Math.random() * 400);
  const env = { PATH: process.env.PATH, NODE_ENV: 'development', PORT: String(PORT), LEDGER_SECRET: process.env.LEDGER_SECRET, PF_QUIET_SECURITY_LOG: '1', PF_TEST_NO_COOLDOWNS: '1', TOKENBLOX_SANDBOX: '1', TESTPAY_WEBHOOK_SECRET: TESTPAY, ...LEFTOVER, PUBLIC_URL: 'http://127.0.0.1:' + PORT };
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
    ok(wallet.status === 200 && !/value="plisio/.test(wallet.body) && !/Plisio/.test(wallet.body), 'the wallet offers no Plisio option and never names it');
    ok(!/plisio\.net/i.test(String(wallet.headers['content-security-policy'] || '')), 'the security policy allows no Plisio page');
    const buy = await request('POST', '/wallet/buy', { who: 'alpha', form: { packageId: 'pkg_20', kind: 'tokens', provider: 'plisio:USDT', acceptTerms: '1' } });
    ok(/not available/i.test(msgOf(buy)), 'buying with Plisio is refused: ' + msgOf(buy));
    eq(live().finance.orders.length, ordersBefore, 'no order was created');
    const good = await request('POST', '/wallet/buy', { who: 'alpha', form: { packageId: 'pkg_20', kind: 'tokens', provider: 'testpay', acceptTerms: '1' } });
    ok(/\/wallet\/orders\/ord_[a-f0-9]{16}/.test(good.location), 'buying with another provider works: ' + good.location + ' ' + msgOf(good));
    const pay = await request('GET', '/wallet/orders/' + made.waiting.id + '/pay', { who: 'alpha' });
    ok(/discontinued/.test(msgOf(pay)) && /contact Support/.test(msgOf(pay)) && !/plisio\.net/.test(pay.location), 'a historical Plisio order never opens a payment page: ' + msgOf(pay));
    const page = await request('GET', '/wallet/orders/' + made.waiting.id, { who: 'alpha' });
    ok(page.status === 200 && /Plisio crypto checkout has been discontinued/.test(page.body), 'its order page explains it');
    const snapshot = JSON.parse(JSON.stringify(live().finance));
    const cb = await request('POST', '/api/payments/webhook/plisio?json=true', { raw: JSON.stringify({ txn_id: made.waiting.plisio.txnId, order_number: made.waiting.id, status: 'completed', verify_hash: 'x' }) });
    eq(cb.status, 404, 'Plisio\'s callback address is gone');
    eq(live().finance.paymentEvents.length, snapshot.paymentEvents.length, 'no payment event was recorded');
    // The Plisio history panel works over HTTP (owner + two-step code).
    const fin = await request('GET', '/admin/finance', { who: 'owner' });
    ok(fin.status === 200 && /id="plisio-history"/.test(fin.body), 'Admin → Finance shows Plisio history');
    const fee = await request('POST', '/admin/finance/plisio/orders/' + made.feeUnknown.id + '/fee', { who: 'owner', form: { fee: '0.40', reason: 'Read in the Plisio dashboard' } });
    ok(/Fee recorded/.test(msgOf(fee)), 'fee recorded: ' + msgOf(fee));
    const settle = await request('POST', '/admin/finance/plisio/orders/' + made.feeUnknown.id + '/settle', { who: 'owner', form: { reason: 'Withdrew everything to the USDT wallet' } });
    ok(/Settled/.test(msgOf(settle)), 'settled: ' + msgOf(settle));
    const after = live().finance;
    eq(after.orders.find((o) => o.id === made.feeUnknown.id).status, 'cleared', 'the historical payment cleared');
    eq(after.orders.filter((o) => o.provider === 'plisio' && o.id !== made.feeUnknown.id), snapshot.orders.filter((o) => o.provider === 'plisio' && o.id !== made.feeUnknown.id), 'the other historical Plisio orders are untouched');
    eq(after.paymentEvents.filter((e) => e.provider === 'plisio' && !/:settled/.test(e.eventId)), seed.finance.paymentEvents.filter((e) => e.provider === 'plisio'), 'and so are their events');
    eq(sjournal.verify(live()), [], 'the books still balance');
    eq((await request('GET', '/healthz')).status, 200, 'the server is healthy');
    eq(serverErrors, [], 'no server errors (no missing module, no broken route)');
  } finally {
    if (child) child.kill('SIGKILL');
  }
  console.log('TokenBlox Plisio removal checks passed (' + checks + ' checks: no Plisio provider, order, callback, CSP origin or checkout option; historical Plisio orders, events, ledger and journal intact and readable; the owner\'s Plisio history tools work once each without calling Plisio)');
})().catch((err) => { console.error(err); process.exit(1); });
