'use strict';
// Plisio payment edge cases (finance review PL-1, October 2026), in memory with a stand-in for
// Plisio's API (no network, no real key, never touches data/db.json):
//   Crypto that Plisio received but TokenBlox did not use for Tokens (overpaid, partial, late,
//   paid again, paid to another invoice, under review) is never credited: it is recorded on the
//   order as owed back to the payer, the payer is told once, and the settlement check leaves it
//   out of Plisio's balance, so it can never hide a refund the owner made in Plisio but did not
//   record. A repeated notice records and flags nothing. A paid order stopped by a payment to
//   another invoice can be allowed to settle. The owner records a return (owner, fresh two-step
//   code, transaction id, reason, audited, once only; never blocked by the emergency pause). The
//   books never change for owed amounts.
//
//   node scripts/fx-plisio-smoke.js
const crypto = require('crypto');
const assert = require('node:assert/strict');

const SECRET = 'fx-plisio-smoke-secret-' + crypto.randomBytes(8).toString('hex');
process.env.LEDGER_SECRET = process.env.LEDGER_SECRET || 'fx-plisio-smoke-ledger-key-0123456789ab';
process.env.PF_QUIET_SECURITY_LOG = '1';
process.env.PLISIO_SECRET_KEY = SECRET;
process.env.PUBLIC_URL = 'https://tokenblox.example';
process.env.PLISIO_OWNER_TEST = '1';
for (const k of ['PLISIO_PUBLIC', 'NODE_ENV', 'PLISIO_CALLBACK_IPS', 'PLISIO_API_BASE']) delete process.env[k];

const store = require('../lib/store');
const plisio = require('../lib/plisio');
const payments = require('../lib/payments');
const finance = require('../lib/finance');
const journal = require('../lib/journal');
const economy = require('../lib/economy');
const mfa = require('../lib/mfa');
const roles = require('../lib/roles');

let checks = 0;
const failed = [];
const ok = (c, m) => { assert.ok(c, m); checks++; };
const eq = (a, b, m) => { assert.deepEqual(a, b, m); checks++; };
async function step(name, fn) {
  try { await fn(); console.log('  ok  ' + name); } catch (e) { failed.push(name); console.log('  FAIL ' + name + '\n       ' + String(e && e.message || e).split('\n')[0]); }
}
const DAY = 86400000, MIN = 60000, T0 = Date.now();
const person = (n, username, extra = {}) => ({ id: 'usr_00000000000000' + String(n).padStart(2, '0'), username, displayName: username, discordId: '96000000000000' + String(n).padStart(4, '0'), accountStanding: 'good', connections: {}, onboarding: { completedAt: new Date(T0 - 30 * DAY).toISOString() }, notificationPreferences: {}, createdAt: new Date(T0 - 40 * DAY).toISOString(), ...extra });
const OWNER = person(1, 'Boss', { isAdmin: true, staffRole: 'owner', residency: { code: 'IL', setAt: new Date(T0).toISOString() } });
const ADMIN = person(2, 'Stafford', { isAdmin: true, staffRole: 'admin' });
function world() {
  const db = store.defaultDb();
  db.users = [structuredClone(OWNER), structuredClone(ADMIN)];
  store.normalizeDb(db);
  db.settings.finance = { ...(db.settings.finance || {}), packages: [{ id: 'pkg_10', priceCents: 1000, tokens: 1000, bonusTokens: 0, active: true }] };
  economy.ensureLegacyBaseline(db);
  return db;
}
const U = (db, u) => db.users.find((x) => x.id === u.id);
const owner = (db) => U(db, OWNER);
function signed(fields) { const body = { ...fields }; body.verify_hash = crypto.createHmac('sha1', SECRET).update(JSON.stringify(fields)).digest('hex'); return JSON.stringify(body); }
// USDT, commission 0 (simple numbers): invoice_total_sum 10 for a $10 order.
const cb = (o, status, amount, extra = {}) => ({ txn_id: o.plisio.txnId, ipn_type: 'invoice', amount, currency: 'USDT', psys_cid: 'USDT', order_number: o.id, confirmations: '3', status, source_currency: 'USD', source_amount: (o.totalCents / 100).toFixed(2), source_rate: '1.000000', invoice_commission: '0.000000', invoice_sum: '10.000000', invoice_total_sum: '10.000000', ...extra });
const send = (db, o, status, amount, extra) => plisio.receiveCallback(db, signed(cb(o, status, amount, extra)), {}, null);
function fakeApi() {
  const ops = new Map(), balances = { BTC: '0', USDT: '0' };
  let n = 0;
  const fetchImpl = async (url) => {
    const u = new URL(url);
    const json = (status, body) => ({ status, text: async () => JSON.stringify(body) });
    if (u.searchParams.get('api_key') !== SECRET) return json(401, { status: 'error' });
    if (u.pathname.endsWith('/invoices/new')) { const id = 'a1b2c3d4e5f6' + String(++n).padStart(12, '0'); ops.set(id, { id, status: 'new' }); return json(200, { status: 'success', data: { txn_id: id, invoice_url: 'https://plisio.net/invoice/' + id, invoice_total_sum: '10.000000' } }); }
    const bm = u.pathname.match(/\/balances\/([A-Z]+)$/);
    if (bm) return json(200, { status: 'success', data: { balance: balances[bm[1]] } });
    if (u.pathname.endsWith('/currencies/USD')) return json(200, { status: 'success', data: [{ cid: 'BTC', rate_usd: '0.00001600' }, { cid: 'USDT', rate_usd: '1.000000' }] });
    const m = u.pathname.match(/\/operations\/([A-Za-z0-9]+)$/);
    if (m) return ops.has(m[1]) ? json(200, { status: 'success', data: ops.get(m[1]) }) : json(404, { status: 'error' });
    return json(404, { status: 'error' });
  };
  return { fetchImpl, ops, balances };
}
async function newOrder(db, api, coin = 'USDT') {
  let r = payments.createOrder(db, owner(db), { packageId: 'pkg_10', providerName: 'plisio', coin, termsVersion: 't' });
  if (r.reused) { payments.abandonOrder(db, owner(db), r.order.id); r = payments.createOrder(db, owner(db), { packageId: 'pkg_10', providerName: 'plisio', coin, termsVersion: 't' }); }
  assert.ok(r.order, JSON.stringify(r.error));
  const inv = await plisio.createInvoice(r.order, owner(db), { fetchImpl: api.fetchImpl });
  assert.ok(inv.record, JSON.stringify(inv.error));
  r.order.plisio = inv.record;
  return r.order;
}
const runSync = (db, api, nowMs) => plisio.sync(() => db, () => {}, { fetchImpl: api.fetchImpl, nowMs });
const paidOk = (api, o, status = 'completed') => api.ops.set(o.plisio.txnId, { id: o.plisio.txnId, status });
const owedList = (o) => (o.plisio.owedBack || []).map((x) => [x.kind, x.amount, x.status]);
const settled = (db) => journal.balance(db, 'provider:plisio:settled');
const lateFlags = (db, o) => (db.finance.riskFlags || []).filter((f) => f.type === 'plisio_late_payment' && f.detail.includes(o.id));
const told = (db, o) => (db.notifications || []).filter((n) => n.title === 'Crypto payment not added' && n.href === '/wallet/orders/' + o.id);
const books = (db, where) => eq([...journal.verify(db), ...economy.backingIssues(db), ...finance.poolIssues(db), ...payments.integrityIssues(db)].map((i) => i.key), [], where + ': books balanced');
const text = (html) => String(html).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
// A and B are paid; A is then refunded by hand in Plisio and NOT recorded, so Plisio's balance is
// short by A's 10 USDT. `extra` adds one source of money Plisio received but TokenBlox did not use
// (its USDT sits in the balance too). Nothing may settle: the shortfall must still be caught.
async function shortfallCase(extra) {
  const db = world(), api = fakeApi();
  const A = await newOrder(db, api); send(db, A, 'completed', '10.000000'); paidOk(api, A);
  const B = await newOrder(db, api); send(db, B, 'completed', '10.000000'); paidOk(api, B);
  await runSync(db, api, T0);
  const journalBefore = (db.finance.journal || []).length;
  const x = await extra(db, api);
  db.settings.finance.plisioHeldCapCents = 100000;
  api.balances.USDT = (10 + x.balanceExtra).toFixed(6);
  await runSync(db, api, T0 + 10 * MIN);
  return { db, api, A, B, x, journalBefore };
}
const caught = (r, where) => {
  eq([settled(r.db), r.db.finance.plisioHeld.shortfallOrderId], [0, r.A.id], where + ': the unrecorded refund is still caught (nothing settles)');
  books(r.db, where);
};

const financeRoutes = require('../lib/financeRoutes');
function withCode(db, p) {
  const u = U(db, p), setup = mfa.beginSetup(u);
  assert.ok(!mfa.confirmSetup(u, mfa.codeAt(setup.secret, mfa.stepAt())).error);
  return { user: u, session: { userId: u.id, mfaAt: new Date().toISOString() } };
}
async function post(db, auth, pathname, body) {
  const out = {};
  const res = { writeHead(st, h) { out.status = st; out.headers = h; }, end() {}, setHeader() {} };
  const ctx = {
    req: { method: 'POST', headers: {}, socket: {} }, res, url: new URL('http://x' + pathname), pathname, db,
    saveDb() {}, send(r, status, b) { out.status = status; out.body = String(b); }, sendJson(r, status, b) { out.status = status; out.json = b; },
    redirect(r, loc) { out.status = 303; out.location = loc; out.msg = decodeURIComponent((String(loc).match(/msg=([^&#]*)/) || [])[1] || ''); },
    parseBody: async () => body, parseCookies: () => ({}),
    requireUser: () => auth || (out.status = 401, null), requireAdmin: () => (auth && auth.user.isAdmin ? auth : (out.status = 403, null)),
    requirePermission: (rq, rs, d, key) => (auth && roles.can(db, auth.user, key) ? auth : (out.status = 403, null)),
    requireView: (rq, rs, d, key) => (auth && roles.canView(d, auth.user, key) ? auth : (out.status = 403, null)), botApiAuthorized: () => false
  };
  assert.ok(await financeRoutes.handle(ctx), 'route handled: ' + pathname);
  return out;
}

(async () => {
  await step('1 control: an unrecorded refund in Plisio is caught (unchanged)', async () => {
    const r = await shortfallCase(async () => ({ balanceExtra: 0 }));
    caught(r, 'control');
  });

  await step('2 overpaid order: only its own Tokens; the extra is owed back and cannot hide a shortfall', async () => {
    const r = await shortfallCase(async (db, api) => { const c = await newOrder(db, api); send(db, c, 'mismatch', '20.000000'); paidOk(api, c, 'mismatch'); await runSync(db, api, T0 + MIN); return { balanceExtra: 20, c }; });
    caught(r, 'overpaid');
    eq([r.x.c.status, r.x.c.tokens], ['captured', 1000], 'credited with exactly its own 10 Tokens');
    eq(owedList(r.x.c), [['overpaid', '10', 'open']], '10 USDT owed back');
    eq(told(r.db, r.x.c).length, 1, 'the payer is told once, linking to the order');
  });

  await step('3 late payment on an expired order: stays failed, owed back, owner flagged, payer told', async () => {
    const r = await shortfallCase(async (db, api) => { const d = await newOrder(db, api); paidOk(api, d, 'expired'); await runSync(db, api, T0 + MIN); send(db, d, 'completed', '10.000000'); return { balanceExtra: 10, d }; });
    caught(r, 'late');
    eq([r.x.d.status, owedList(r.x.d)], ['failed', [['late', '10', 'open']]], 'never credited; recorded as owed back');
    ok(lateFlags(r.db, r.x.d).length === 1 && /Owed back to payers/.test(lateFlags(r.db, r.x.d)[0].detail), 'the owner is told where to record the return');
    eq(told(r.db, r.x.d).length, 1, 'the payer is told');
    const page = text(require('../lib/paymenthtml').orderPage(r.db, owner(r.db), r.x.d));
    ok(/10 USDT that Plisio received for this order was not added as Tokens .* owed back to you and is returned by hand, not automatically/.test(page), 'the order page explains the money (before: "Expired, Received —" and nothing else)');
  });

  await step('4 partial payments on expired orders: owed back', async () => {
    const r = await shortfallCase(async (db, api) => {
      const e = await newOrder(db, api); send(db, e, 'pending', '6.000000'); paidOk(api, e, 'expired');
      const f = await newOrder(db, api); send(db, f, 'expired', '4.000000'); paidOk(api, f, 'expired');
      await runSync(db, api, T0 + MIN); return { balanceExtra: 10, e, f };
    });
    caught(r, 'partial');
    eq([r.x.e.status, owedList(r.x.e), r.x.f.status, owedList(r.x.f)], ['failed', [['partial', '6', 'open']], 'failed', [['partial', '4', 'open']]], 'what arrived is owed back');
    send(r.db, r.x.e, 'expired', '6.000000');
    eq(owedList(r.x.e).length, 1, 'Plisio\'s own expired notice for the same amount records nothing more');
  });

  await step('5 underpaid but "completed" (Plisio tolerance): under review, owed back', async () => {
    const r = await shortfallCase(async (db, api) => { const g = await newOrder(db, api); send(db, g, 'completed', '9.500000'); paidOk(api, g); await runSync(db, api, T0 + MIN); return { balanceExtra: 10, g }; });
    caught(r, 'underpaid');
    eq([r.x.g.status, Boolean(r.x.g.plisio.review), owedList(r.x.g)], ['created', true, [['review', '9.5', 'open']]], 'not credited; owed back while under review');
    await runSync(r.db, r.api, T0 + 20 * MIN);
    eq(owedList(r.x.g).length, 1, 'checking again records nothing more');
  });

  await step('6 credited order: a repeated notice records and flags nothing; a second payment is owed back and flagged', async () => {
    const r = await shortfallCase(async (db, api) => {
      const h = await newOrder(db, api); send(db, h, 'completed', '10.000000'); paidOk(api, h); await runSync(db, api, T0 + MIN);
      eq(send(db, h, 'completed', '10.000000', { confirmations: '9' }).message, 'Recorded.');
      eq([lateFlags(db, h).length, (h.plisio.owedBack || []).length, told(db, h).length], [0, 0, 0], 'the same paid amount again: nothing');
      send(db, h, 'mismatch', '20.000000');
      return { balanceExtra: 20, h };
    });
    caught(r, 'paid again');
    eq(owedList(r.x.h), [['extra', '10', 'open']], 'the second 10 USDT is owed back (before: no record and no flag at all)');
    eq([lateFlags(r.db, r.x.h).length, told(r.db, r.x.h).length], [1, 1], 'owner flagged and payer told once');
    send(r.db, r.x.h, 'mismatch', '20.000000', { confirmations: '12' });
    eq([owedList(r.x.h).length, lateFlags(r.db, r.x.h).length, told(r.db, r.x.h).length], [1, 1, 1], 'repeats of that figure change nothing');
  });

  await step('7 settled order: repeated paid notices no longer raise a late-payment flag', async () => {
    const db = world(), api = fakeApi();
    const S = await newOrder(db, api); send(db, S, 'completed', '10.000000'); paidOk(api, S); await runSync(db, api, T0);
    db.settings.finance.plisioHeldCapCents = 100000; api.balances.USDT = '10.000000';
    await runSync(db, api, T0 + 10 * MIN);
    ok(S.settledAt && S.status !== 'captured', 'the order settled');
    send(db, S, 'completed', '10.000000', { confirmations: '30' });
    eq([lateFlags(db, S).length, (S.plisio.owedBack || []).length], [0, 0], 'no flag, nothing owed (before: plisio_late_payment on any repeat)');
    books(db, 'settled repeat');
  });

  await step('8 switched invoice after the credit: owed back; the owner can allow settling and record the return', async () => {
    const db = world(), api = fakeApi();
    const J = await newOrder(db, api); send(db, J, 'completed', '10.000000'); paidOk(api, J); await runSync(db, api, T0);
    plisio.receiveCallback(db, signed(cb(J, 'completed', '10.000000', { txn_id: 'ffffeeeeddddcccc00001111', switch_id: J.plisio.txnId })), {}, null);
    eq(owedList(J), [['other_invoice', '10', 'open']], 'the other invoice\'s money is owed back');
    db.settings.finance.plisioHeldCapCents = 100000; api.balances.USDT = '20.000000';
    await runSync(db, api, T0 + 10 * MIN);
    eq([J.status, plisio.settlementView(db).stopped.map((s) => s.why)], ['captured', ['review']], 'set aside for the owner (as before)');
    const html = String(require('../lib/financehtml').financePage(db, owner(db), {}));
    ok(html.includes('/admin/finance/plisio/orders/' + J.id + '/allow'), '"Allow settling" is offered for a review (before: only "Record refund", stuck for good)');
    ok(html.includes('id="plisio-owed"') && html.includes('/admin/finance/plisio/orders/' + J.id + '/returned'), 'the owed-back table with its form');
    eq(plisio.confirmSettlement(db, U(db, ADMIN), J.id, 'allow', 'Checked J in Plisio').error, 'Only the owner can change Plisio settlement.', 'owner only');
    ok(plisio.confirmSettlement(db, owner(db), J.id, 'allow', 'Checked in Plisio: J paid its own invoice').ok && !J.plisio.review, 'allow clears the review');
    ok(db.auditLog.some((e) => e.action === 'finance_plisio_settlement_allow' && e.targetId === J.id && e.before?.review), 'audited with the review it cleared');
    await runSync(db, api, T0 + 20 * MIN);
    eq([J.status, settled(db)], ['cleared', 1000], 'J settles; the 10 owed back is not counted (20 - 10 = J\'s 10)');
    books(db, 'switched');
  });

  await step('9 recording a return: owner, fresh code, transaction, reason, once; never blocked by the emergency pause', async () => {
    const db = world(), api = fakeApi();
    const C = await newOrder(db, api); send(db, C, 'mismatch', '20.000000'); paidOk(api, C, 'mismatch'); await runSync(db, api, T0);
    const x = C.plisio.owedBack[0], path = '/admin/finance/plisio/orders/' + C.id + '/returned', TX = '0x' + 'A'.repeat(64);
    const journalBefore = JSON.stringify(db.finance.journal || []);
    eq(plisio.recordOwedReturned(db, U(db, ADMIN), C.id, x.id, TX, 'Returned to the payer address').error, 'Only the owner can record a returned payment.', 'owner only');
    ok(/0x and 64/.test(plisio.recordOwedReturned(db, owner(db), C.id, x.id, 'a'.repeat(64), 'Returned to the payer address').error), 'USDT needs 0x and 64 hex characters');
    ok(/at least 10/.test(plisio.recordOwedReturned(db, owner(db), C.id, x.id, TX, 'short').error), 'a reason is required');
    eq(plisio.recordOwedReturned(db, owner(db), C.id, 'owe_nope', TX, 'Returned to the payer address').error, 'That amount owed back was not found.');
    const noCode = await post(db, { user: owner(db), session: {} }, path, { owed: x.id, txid: TX, reason: 'Returned 10 USDT to the address in ticket 12' });
    ok(/two-step/i.test(noCode.msg) && x.status === 'open', 'the route needs a fresh two-step code');
    db.settings.finance = { ...db.settings.finance, emergencyPause: true };
    const auth = withCode(db, OWNER);
    const done = await post(db, auth, path, { owed: x.id, txid: TX, reason: 'Returned 10 USDT to the address in ticket 12' });
    ok(/Recorded as returned/.test(done.msg) && /#plisio-owed$/.test(done.location), 'recorded through the route during the emergency pause: ' + done.msg);
    eq([x.status, x.returned.txid, x.returned.byUserId], ['returned', TX.toLowerCase(), OWNER.id], 'returned, transaction stored');
    const again = await post(db, auth, path, { owed: x.id, txid: TX, reason: 'Returned 10 USDT to the address again' });
    eq(again.msg, 'This amount is already returned.', 'a double submit records nothing');
    ok(db.auditLog.some((e) => e.action === 'finance_plisio_owed_returned' && e.targetId === C.id && e.actorUserId === OWNER.id && e.reason && e.before?.status === 'open'), 'audited (actor, before/after, reason)');
    ok(db.auditLog.some((e) => e.action === 'finance_plisio_owed_recorded' && e.targetId === C.id), 'recording audited too');
    eq([plisio.owedCoin(db, 'USDT'), JSON.stringify(db.finance.journal || [])], [0n, journalBefore], 'no longer taken out of the balance; the books never changed');
    const page = text(require('../lib/paymenthtml').orderPage(db, owner(db), C));
    ok(/10 USDT that was not used for this order was returned to you .*transaction 0xaaaa/.test(page), 'the order page says it was returned');
    books(db, 'returned');
  });

  await step('10 underpaid, then topped up: credited by the normal check; the owed amount is used for the order', async () => {
    const db = world(), api = fakeApi();
    const G = await newOrder(db, api); send(db, G, 'completed', '9.500000'); paidOk(api, G); await runSync(db, api, T0);
    eq(owedList(G), [['review', '9.5', 'open']]);
    send(db, G, 'mismatch', '10.000000'); paidOk(api, G, 'mismatch');
    await runSync(db, api, T0 + 5 * MIN);
    eq([G.status, owedList(G), plisio.owedCoin(db, 'USDT')], ['captured', [['review', '9.5', 'applied']], 0n], 'nothing left owed');
    ok(!/owed back to you/.test(text(require('../lib/paymenthtml').orderPage(db, owner(db), G))), 'the order page no longer says it is owed back');
    books(db, 'topped up');
  });

  await step('11 BTC: exact coin arithmetic', async () => {
    const db = world(), api = fakeApi();
    const o = await newOrder(db, api, 'BTC'); o.plisio.invoiceTotalSum = '0.00016080';
    plisio.receiveCallback(db, signed(cb(o, 'mismatch', '0.00020000', { currency: 'BTC', psys_cid: 'BTC', source_rate: '0.00001600', invoice_commission: '0.00000080', invoice_sum: '0.00016000', invoice_total_sum: '0.00016080' })), {}, null);
    paidOk(api, o, 'mismatch'); await runSync(db, api, T0);
    eq([o.status, owedList(o)], ['captured', [['overpaid', '0.0000392', 'open']]], '0.00020000 - 0.00016080');
    ok(/Bitcoin transaction id/.test(plisio.recordOwedReturned(db, owner(db), o.id, o.plisio.owedBack[0].id, '0x' + 'a'.repeat(64), 'Returned to the payer address').error), 'BTC needs a 64-character transaction id');
    books(db, 'btc');
  });

  await step('12 underpaid, owed amount recorded as returned, then topped up: never credited; to review, the extra owed back', async () => {
    const db = world(), api = fakeApi();
    db.settings.finance.plisioHeldCapCents = 100000;
    const G = await newOrder(db, api); send(db, G, 'completed', '9.500000'); paidOk(api, G); await runSync(db, api, T0);
    eq(owedList(G), [['review', '9.5', 'open']], '9.5 USDT owed back while under review');
    ok(plisio.recordOwedReturned(db, owner(db), G.id, G.plisio.owedBack[0].id, '0x' + 'ab'.repeat(32), 'Returned 9.5 USDT to the payer address from Support').ok, 'the owner records the 9.5 USDT as returned');
    send(db, G, 'mismatch', '10.000000'); paidOk(api, G, 'mismatch');
    await runSync(db, api, T0 + 5 * MIN);
    const credited = (db.ledger || []).filter((e) => e.userId === G.userId && e.type === 'payment_credit').reduce((s, e) => s + e.amountCents, 0);
    eq([G.status, credited, finance.poolBalances(db, G.userId).funded_pending + finance.poolBalances(db, G.userId).funded], ['created', 0, 0], 'not credited (before: captured, 10 Tokens for the 0.5 USDT kept)');
    ok(G.plisio.review, 'the order stays in review');
    eq(owedList(G), [['review', '9.5', 'returned'], ['review', '0.5', 'open']], 'the new 0.5 USDT is owed back too');
    eq(plisio.owedCoin(db, 'USDT'), 500000000000000000n, 'only the 0.5 USDT is left out of the balance');
    const flags = () => (db.finance.riskFlags || []).filter((f) => f.type === 'plisio_review' && f.detail.includes(G.id));
    eq(flags().length, 2, 'the owner is flagged for the underpayment and once more for the top-up on returned money');
    ok(flags().some((f) => /already recorded as returned/.test(f.detail)), 'the second flag says money from this invoice was already returned');
    send(db, G, 'mismatch', '10.000000', { confirmations: '9' }); await runSync(db, api, T0 + 15 * MIN);
    eq([flags().length, owedList(G).length, G.status], [2, 2, 'created'], 'checking again flags and records nothing more');
    books(db, 'returned then topped up');
  });

  if (failed.length) { console.error('\n' + failed.length + ' part(s) failed: ' + failed.join(' | ')); process.exit(1); }
  console.log('\nTokenBlox plisio fix checks passed (' + checks + ' checks)');
})().catch((e) => { console.error(e); process.exit(1); });
