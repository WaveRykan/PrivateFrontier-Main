// PayDo adapter (lib/paydo.js) against a local stand-in for PayDo's API, built from PayDo's
// public documentation. No network, no real credentials, nothing touches data/db.json.
process.env.LEDGER_SECRET = process.env.LEDGER_SECRET || 'paydo-smoke-test-key-0123456789abcdef';
process.env.PAYDO_PUBLIC_KEY = 'application-test-public';
const PROJECT_SECRET = 'paydo-test-secret-key'; // what PayDo has on file for the project
process.env.PAYDO_SECRET_KEY = PROJECT_SECRET;
process.env.PAYDO_API_TOKEN = 'paydo-test-bearer-token-0123456789';
process.env.PAYDO_IPN_IPS = '52.49.204.201,54.229.170.212';
process.env.PAYDO_SETTLE_DAYS = '7';
process.env.PUBLIC_URL = 'https://tokenblox.example';
const assert = require('node:assert/strict');
const http = require('http');
const crypto = require('crypto');
const store = require('../lib/store');
const finance = require('../lib/finance');
const journal = require('../lib/journal');
const payments = require('../lib/payments');
const paydo = require('../lib/paydo');
const economy = require('../lib/economy');
const { fundBusiness } = require('./helpers/fund');

// ---------------- fake PayDo API ----------------
const invoices = new Map(), txs = new Map(), refunds = [];
let refundMode = 'ok';
const calls = [];
const fake = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    const reply = (status, json) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(json)); };
    calls.push({ method: req.method, url: req.url, auth: req.headers.authorization, body });
    if (req.headers.authorization !== 'Bearer ' + process.env.PAYDO_API_TOKEN) return reply(401, { message: 'Full authentication is required to access this resource.' });
    if (req.method === 'POST' && req.url === '/v1/invoices/create') {
      const b = JSON.parse(body);
      const want = crypto.createHash('sha256').update([b.order.amount, b.order.currency, b.order.id, PROJECT_SECRET].join(':')).digest('hex');
      if (b.signature !== want || b.publicKey !== process.env.PAYDO_PUBLIC_KEY) return reply(422, { message: 'Wrong signature' });
      const id = crypto.randomUUID();
      invoices.set(id, { identifier: id, status: 0, amount: Number(b.order.amount), currency: b.order.currency, orderIdentifier: b.order.id, transactionIdentifier: null });
      return reply(200, { data: id, status: 1 });
    }
    let m = req.url.match(/^\/v1\/invoices\/([\w-]+)$/);
    if (req.method === 'GET' && m) { const i = invoices.get(m[1]); return i ? reply(200, { data: i, status: 1 }) : reply(422, { message: 'Invoice not found' }); }
    m = req.url.match(/^\/v1\/transactions\/([\w-]+)$/);
    if (req.method === 'GET' && m) { const t = txs.get(m[1]); return t ? reply(200, { data: t, status: 1 }) : reply(422, { message: 'Transaction not found' }); }
    if (req.method === 'POST' && req.url === '/v1/refunds/create') {
      if (refundMode === 'hang') return; // no answer: the client times out
      const b = JSON.parse(body);
      refunds.push(b);
      return reply(200, { data: '', status: 1, identifier: 'rf_' + refunds.length });
    }
    reply(404, {});
  });
});
// The payer pays (or fails) on PayDo's page: PayDo creates the transaction.
function payerPays(invoiceId, { state = 2, amount = null, currency = null, orderId = null } = {}) {
  const inv = invoices.get(invoiceId);
  const id = crypto.randomUUID();
  txs.set(id, { identifier: id, amount: amount ?? inv.amount, currency: currency || inv.currency, state, orderId: orderId || inv.orderIdentifier, commission: [] });
  if (state === 2) { inv.status = 1; inv.transactionIdentifier = id; }
  return id;
}
const ipn = (orderId, txid, state = 2) => JSON.stringify({ invoice: { id: 'x', txid, metadata: {} }, transaction: { id: txid, state, order: { id: orderId }, error: { message: '', code: '' } } });

function world() {
  const db = store.defaultDb();
  const u = (id, name, extra = {}) => ({ id, username: name, displayName: name, discordId: '5000000000000000' + id.slice(-2), accountStanding: 'good', connections: {}, createdAt: new Date(Date.now() - 40 * 86400000).toISOString(), ...extra });
  db.users = [u('usr_01', 'Alpha'), u('usr_02', 'Bravo'), u('usr_09', 'Boss', { isAdmin: true, staffRole: 'owner' })];
  store.normalizeDb(db);
  db.settings.finance = { ...(db.settings.finance || {}), packages: [{ id: 'pkg_20', priceCents: 2000, tokens: 2000, bonusTokens: 0, active: true }] };
  economy.ensureLegacyBaseline(db);
  return db;
}

(async () => {
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));
  process.env.PAYDO_API_BASE = 'http://127.0.0.1:' + fake.address().port + '/v1';
  let passed = 0;
  const t = async (name, fn) => { try { await fn(); passed++; } catch (e) { console.error('PayDo test failed: ' + name); throw e; } };
  const db = world();
  const sync = (nowMs) => paydo.sync(() => db, () => {}, { nowMs });
  const buy = (uid) => { const r = payments.createOrder(db, db.users.find((x) => x.id === uid), { packageId: 'pkg_20', providerName: 'paydo', termsVersion: 'v1' }); assert.ok(r.order, JSON.stringify(r)); return r; };
  const later = (ms) => Date.now() + ms;

  await t('configuration and checkout route', async () => {
    assert.equal(paydo.configured(), true);
    assert.ok(payments.provider('paydo'), 'enabled with credentials');
    assert.equal(payments.liveProviderConfigured(), true);
    const { order, url } = buy('usr_01');
    assert.equal(url, '/wallet/orders/' + order.id + '/pay', 'checkout goes through a GET that creates the invoice');
    const saved = process.env.PAYDO_API_TOKEN; delete process.env.PAYDO_API_TOKEN;
    assert.equal(paydo.configured(), false, 'off without the token');
    assert.equal(payments.provider('paydo'), null);
    process.env.PAYDO_API_TOKEN = saved;
  });

  await t('invoice: signed, authenticated, opens PayDo checkout', async () => {
    const order = db.finance.orders[0];
    const r = await paydo.createInvoice(order);
    assert.ok(r.invoiceId, JSON.stringify(r));
    assert.equal(r.url, 'https://checkout.paydo.com/en/payment/invoice-preprocessing/' + r.invoiceId);
    const sent = JSON.parse(calls.at(-1).body);
    assert.equal(sent.order.amount, '20.00');
    assert.equal(sent.order.id, order.id);
    assert.equal(sent.signature, paydo.signature('20.00', 'USD', order.id, process.env.PAYDO_SECRET_KEY));
    assert.equal(sent.resultUrl, 'https://tokenblox.example/wallet/orders/' + order.id);
    order.providerInvoiceId = r.invoiceId; order.invoiceCreatedAt = new Date().toISOString();
    const saved = process.env.PAYDO_SECRET_KEY; process.env.PAYDO_SECRET_KEY = 'wrong-secret-key';
    assert.match((await paydo.createInvoice(order)).error, /Wrong signature/);
    process.env.PAYDO_SECRET_KEY = saved;
  });

  await t('IPN is only a hint: wrong address refused, nothing credited until PayDo confirms', async () => {
    const order = db.finance.orders[0];
    const txid = payerPays(order.providerInvoiceId);
    assert.equal(paydo.receiveIpn(db, ipn(order.id, txid), '203.0.113.9').status, 403, 'not from PayDo\'s addresses');
    assert.equal(paydo.receiveIpn(db, ipn(order.id, txid), '52.49.204.201').status, 200);
    assert.equal(paydo.receiveIpn(db, ipn(order.id, txid), '52.49.204.201').status, 200, 'retries are fine');
    assert.equal(paydo.notices(db).length, 1, 'recorded once');
    assert.equal(order.status, 'created', 'nothing happens on the notification itself');
    assert.equal(finance.poolBalances(db, 'usr_01').funded_pending + finance.poolBalances(db, 'usr_01').funded, 0);
    const r = await sync();
    assert.equal(r.applied, 1);
    assert.equal(order.status, 'captured');
    assert.equal(order.providerTxnId, txid);
    assert.equal(finance.poolBalances(db, 'usr_01').funded_pending, 2000, 'no business money yet, so the Tokens wait');
    assert.equal(journal.balance(db, 'player:usr_01:token_backing'), -2000);
    assert.equal((await sync()).applied, 0, 'a second check changes nothing');
  });

  await t('a forged IPN for an unpaid order is refused by the API check', async () => {
    const { order } = buy('usr_02');
    const r = await paydo.createInvoice(order); order.providerInvoiceId = r.invoiceId;
    const fakeTx = payerPays(r.invoiceId, { state: 2, orderId: 'ord_ffffffffffffffff' }); // a real payment for another order
    paydo.receiveIpn(db, ipn(order.id, fakeTx), '54.229.170.212');
    await sync();
    assert.equal(order.status, 'created', 'a transaction for a different order never pays this one');
    assert.ok(paydo.notices(db).some((n) => n.txid === fakeTx && n.status === 'refused'));
  });

  await t('wrong amount or currency is refused', async () => {
    const { order } = buy('usr_02');
    const r = await paydo.createInvoice(order); order.providerInvoiceId = r.invoiceId;
    const cheap = payerPays(r.invoiceId, { amount: 2 });
    paydo.receiveIpn(db, ipn(order.id, cheap), '52.49.204.201');
    await sync();
    assert.equal(order.status, 'created');
    assert.ok(db.finance.paymentEvents.some((e) => e.provider === 'paydo' && /amount or currency/.test(e.result)));
  });

  await t('reconciliation: a payment without any IPN is found through its invoice; failures are recorded', async () => {
    fundBusiness(db, 500);
    const { order } = buy('usr_02');
    const r = await paydo.createInvoice(order); order.providerInvoiceId = r.invoiceId; order.invoiceCreatedAt = new Date(Date.now() - 120000).toISOString();
    payerPays(r.invoiceId); // the IPN never arrives
    await sync();
    assert.equal(order.status, 'captured');
    assert.equal(order.instant, true, 'business money covers it: usable at once');
    assert.equal(finance.poolBalances(db, 'usr_02').funded, 2000);
    const { order: o2 } = buy('usr_02');
    const r2 = await paydo.createInvoice(o2); o2.providerInvoiceId = r2.invoiceId;
    const bad = payerPays(r2.invoiceId, { state: 3 });
    paydo.receiveIpn(db, ipn(o2.id, bad, 3), '52.49.204.201');
    await sync();
    assert.equal(o2.status, 'failed');
  });

  await t('settlement only after the settle period and a fresh check', async () => {
    const order = db.finance.orders[0];
    await sync(later(3 * 86400000));
    assert.equal(order.status, 'captured', 'not yet');
    await sync(later(8 * 86400000));
    assert.equal(order.status, 'settled');
    payments.clearDue(db, later(8 * 86400000));
    assert.equal(order.status, 'cleared');
    assert.equal(finance.poolBalances(db, 'usr_01').funded, 2000);
  });

  await t('refund: queued by the owner, sent once, applied when PayDo accepts', async () => {
    const order = db.finance.orders.find((o) => o.userId === 'usr_02' && o.providerTxnId && ['captured', 'settled', 'cleared'].includes(o.status));
    order.refundRequest = { status: 'queued', reason: 'Asked by the player', at: new Date().toISOString() };
    await sync();
    assert.equal(order.refundRequest.status, 'sent');
    assert.equal(order.status, 'refunded');
    assert.equal(refunds.length, 1);
    assert.equal(refunds[0].transactionIdentifier, order.providerTxnId);
    assert.equal(refunds[0].amount, 20);
    assert.equal(finance.poolBalances(db, 'usr_02').funded, 0, 'the Tokens left with the refund');
    await sync();
    assert.equal(refunds.length, 1, 'never sent twice');
  });

  await t('refund with no answer becomes unknown and is never resent', async () => {
    const order = db.finance.orders[0];
    refundMode = 'hang';
    order.refundRequest = { status: 'queued', reason: 'Test of a lost answer', at: new Date().toISOString() };
    await paydo.sync(() => db, () => {}, { timeoutMs: 300 }).catch(() => {});
    assert.equal(order.refundRequest.status, 'unknown');
    assert.equal(order.status, 'cleared', 'not refunded on our side until confirmed');
    refundMode = 'ok';
    const before = refunds.length;
    await sync();
    assert.equal(refunds.length, before, 'an unknown refund is checked by hand, never resent');
  });

  await t('refund left "sending" by a crash becomes unknown after 30 minutes, once, never resent', async () => {
    const { order } = buy('usr_01');
    const inv = await paydo.createInvoice(order); order.providerInvoiceId = inv.invoiceId;
    paydo.receiveIpn(db, ipn(order.id, payerPays(inv.invoiceId)), '52.49.204.201');
    await sync();
    assert.equal(order.status, 'captured');
    // What step 1 saves before calling PayDo; the server then stopped before the answer was recorded.
    order.refundRequest = { status: 'sending', reason: 'Asked by the player', at: new Date().toISOString(), sentAt: new Date().toISOString() };
    const before = refunds.length;
    const events = () => (db.securityEvents || []).filter((e) => e.type === 'finance_refund_problem').reduce((n, e) => n + (e.count || 1), 0);
    const ev0 = events();
    await sync(later(10 * 60000));
    assert.equal(order.refundRequest.status, 'sending', 'an answer may still be on its way');
    await sync(later(31 * 60000));
    assert.equal(order.refundRequest.status, 'unknown', 'no answer after 30 minutes: checked by hand');
    assert.match(order.refundRequest.error, /never sent again/);
    assert.equal(events() - ev0, 1, 'the owner is told once');
    assert.match(db.securityEvents.filter((e) => e.type === 'finance_refund_problem').at(-1).detail, new RegExp(order.id));
    await sync(later(2 * 3600000));
    assert.equal(events() - ev0, 1);
    assert.equal(refunds.length, before, 'never resent');
    assert.equal(order.status, 'captured', 'not refunded on our side until confirmed');
  });

  await t('ledger and journal stay consistent', async () => {
    assert.deepEqual(journal.verify(db), []);
    assert.deepEqual(economy.backingIssues(db), []);
  });

  fake.closeAllConnections(); fake.close();
  console.log('TokenBlox PayDo adapter tests passed (' + passed + ' groups, local stand-in for the PayDo API)');
})().catch((e) => { console.error(e); process.exit(1); });
