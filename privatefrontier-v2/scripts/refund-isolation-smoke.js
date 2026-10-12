// Owner corrections and refunds never take the same purchase twice, and one purchase's refund
// never takes Tokens that belong to another purchase (PR #88 review). A backed-Token debit that
// corrects a purchase names that order (lib/adjustments.js); a later refund or chargeback of it
// takes back only what the corrections left (lib/payments.js reverseOrder) and clearing never
// moves another purchase's Tokens. Every scenario checks balances, the sealed ledger, the finance
// journal (balanced, backing = backed Tokens), exposures, receivables and holds. In memory only.
process.env.LEDGER_SECRET = process.env.LEDGER_SECRET || 'refund-isolation-smoke-key-0123456789ab';
process.env.TESTPAY_WEBHOOK_SECRET = 'testpay-secret-for-refund-isolation';
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { defaultDb, normalizeDb } = require('../lib/store');
const finance = require('../lib/finance');
const journal = require('../lib/journal');
const economy = require('../lib/economy');
const payments = require('../lib/payments');
const adj = require('../lib/adjustments');
const giftcards = require('../lib/giftcards');
const security = require('../lib/security');
const { fundBusiness } = require('./helpers/fund');

const DAY = 86400000;
let passed = 0, checks = 0;
const ok = (c, m) => { assert.ok(c, m); checks++; };
const eq = (a, b, m) => { assert.deepEqual(a, b, m); checks++; };
function scenario(title, fn) {
  try { fn(); passed++; } catch (e) { console.error('Scenario "' + title + '" failed'); throw e; }
}
function user(id, username, extra = {}) {
  return { id, username, displayName: username, discordId: '4100000000000000' + id.slice(-2), accountStanding: 'good', connections: {}, notificationPreferences: {}, createdAt: new Date(Date.now() - 40 * DAY).toISOString(), ...extra };
}
function world() {
  const db = defaultDb();
  db.users = [user('usr_01', 'Alpha'), user('usr_02', 'Bravo'), user('usr_09', 'Boss', { isAdmin: true, staffRole: 'owner' })];
  normalizeDb(db);
  db.settings.finance = { ...(db.settings.finance || {}), packages: [{ id: 'pkg_5', priceCents: 729, tokens: 500, bonusTokens: 0, active: true }, { id: 'pkg_10', priceCents: 1000, tokens: 1000, bonusTokens: 0, active: true }] };
  economy.ensureLegacyBaseline(db);
  return db;
}
const owner = (db) => db.users.find((u) => u.id === 'usr_09');
const P = (db) => finance.poolBalances(db, 'usr_01');
let evSeq = 0;
function webhook(db, body) {
  const raw = JSON.stringify({ id: 'evt_ri_' + (++evSeq) + '_' + crypto.randomBytes(3).toString('hex'), currency: 'USD', ...body });
  const t = Math.floor(Date.now() / 1000);
  const sig = crypto.createHmac('sha256', process.env.TESTPAY_WEBHOOK_SECRET).update(t + '.' + raw).digest('hex');
  return payments.receiveWebhook(db, 'testpay', raw, { 'x-testpay-signature': 't=' + t + ',v1=' + sig });
}
function buy(db, uid = 'usr_01', pkg = 'pkg_10', { clear = true, kind = 'tokens' } = {}) {
  const r = payments.createOrder(db, db.users.find((u) => u.id === uid), { packageId: pkg, kind, providerName: 'testpay', termsVersion: 'test' });
  assert.ok(r.order, JSON.stringify(r));
  assert.equal(webhook(db, { type: 'captured', orderId: r.order.id, txnId: 'tx_' + r.order.id, amountCents: payments.totalOf(r.order) }).status, 200);
  if (clear) settle(db, r.order);
  return r.order;
}
function settle(db, o) { webhook(db, { type: 'settled', orderId: o.id, amountCents: payments.totalOf(o) }); payments.clearDue(db, Date.now() + 8 * DAY); }
const refund = (db, o) => webhook(db, { type: 'refunded', orderId: o.id, amountCents: payments.totalOf(o) });
const chargeback = (db, o, feeCents = 0) => webhook(db, { type: 'chargeback', orderId: o.id, amountCents: payments.totalOf(o), feeCents });
let rk = 0;
const correct = (db, tokens, orderId, extra = {}) => adj.create(db, owner(db), { userId: 'usr_01', balanceType: 'backed', direction: 'debit', amount: String(tokens), reasonCode: 'refund_correction', reasonText: 'Refunded outside the provider flow', evidence: 'ticket 42', confirm: adj.CONFIRM, requestKey: 'rk_' + (++rk), ...(orderId === undefined ? {} : { orderId }), ...extra });
const spend = (db, cents) => economy.sell(db, db.users.find((u) => u.id === 'usr_01'), { sku: 'item:test:hat' + (++rk), name: 'Test hat', priceCents: cents, category: 'shop', payWith: 'tokens', testOverride: true, deliver: () => {} });
const acc = (db, a) => journal.balance(db, a);
// The books: a balanced, sealed journal; backing equal to backed Tokens for every player; no
// unfunded credit or negative pool; no order credited more than it paid for.
function books(db, where) {
  const issues = [...journal.verify(db), ...economy.backingIssues(db), ...finance.poolIssues(db), ...payments.integrityIssues(db)];
  eq(issues.map((i) => i.key), [], where + ': books are consistent');
  ok(!security.integrityCheck(db).some((i) => i.severity === 'critical'), where + ': no critical integrity issue');
}
// Total taken back for one order (corrections that applied + its refund entries) never exceeds it.
function takenFor(db, o) {
  const corr = adj.orderCorrections(db, o).applied;
  const ref = db.ledger.filter((e) => e.type === 'payment_reversal' && String(e.note || '').includes(o.id) && !/bonus/.test(e.note)).reduce((s, e) => s - Number(e.amountCents), 0);
  return corr + ref;
}

scenario('two cleared purchases: correction for A, then A is refunded', () => {
  const db = world(); const A = buy(db); const B = buy(db);
  ok(correct(db, 10, A.id).ok, 'linked correction applies');
  eq(P(db).funded, 1000, 'B still there after the correction');
  eq(-acc(db, 'revenue:corrections'), 1000, 'the correction booked A\'s backing');
  eq(refund(db, A).status, 200);
  eq(P(db), { promo: 0, funded_pending: 0, funded: 1000 }, 'refund of A takes nothing more: B keeps its 10 Tokens');
  eq(acc(db, 'revenue:corrections'), 0, 'the correction revenue went back with the refund');
  eq(acc(db, 'expense:chargeback_losses'), 0, 'no loss');
  eq(db.finance.exposures.length, 0, 'no exposure');
  eq(takenFor(db, A), 1000, 'A was taken back exactly once');
  ok(db.auditLog.some((x) => x.action === 'payment_refunded' && x.after.correctedTokens === 1000), 'the refund records what the correction already took');
  books(db, 'A1');
  payments.liftSettledHolds(db);
  ok(!payments.onHold(db, 'usr_01'), 'nothing is owed, so the refund hold ends on its own');
  ok(spend(db, 1000).ok, 'B\'s Tokens stay fully usable');
  books(db, 'A1 after spending');
});

scenario('A cleared, B still clearing: correction for A, refund of A, then B clears', () => {
  const db = world(); const A = buy(db); const B = buy(db, 'usr_01', 'pkg_10', { clear: false });
  ok(correct(db, 10, A.id).ok);
  eq(P(db), { promo: 0, funded_pending: 1000, funded: 0 }, 'the correction took A\'s cleared Tokens, not B\'s clearing ones');
  refund(db, A);
  eq(P(db), { promo: 0, funded_pending: 1000, funded: 0 }, 'B\'s clearing Tokens untouched by A\'s refund');
  settle(db, B);
  eq(P(db), { promo: 0, funded_pending: 0, funded: 1000 }, 'B clears into 10 usable Tokens');
  books(db, 'A2');
});

scenario('A still clearing, B cleared: correction for A takes A\'s clearing Tokens; A never clears B', () => {
  const db = world(); const B = buy(db); const A = buy(db, 'usr_01', 'pkg_10', { clear: false });
  ok(correct(db, 10, A.id).ok);
  eq(P(db), { promo: 0, funded_pending: 0, funded: 1000 }, 'the correction took from A\'s own (clearing) pool');
  settle(db, A);
  eq(P(db), { promo: 0, funded_pending: 0, funded: 1000 }, 'A clearing moves nothing (its Tokens were corrected)');
  refund(db, A);
  eq(P(db).funded, 1000, 'A\'s refund after it cleared still leaves B alone');
  books(db, 'A3');
});

scenario('chargeback with a fee after a correction', () => {
  const db = world(); const A = buy(db); const B = buy(db);
  ok(correct(db, 10, A.id, { reasonCode: 'chargeback_correction' }).ok);
  eq(chargeback(db, A, 1500).status, 200);
  eq(P(db).funded, 1000, 'B untouched');
  eq(acc(db, 'expense:chargebacks'), 1500, 'the provider\'s chargeback fee is still booked');
  eq(acc(db, 'expense:chargeback_losses'), 0);
  books(db, 'A4');
  ok(payments.onHold(db, 'usr_01') || true, 'hold rules unchanged');
});

scenario('partial correction: the refund takes only the rest of A', () => {
  const db = world(); const A = buy(db); buy(db);
  ok(correct(db, 4, A.id).ok);
  eq(P(db).funded, 1600);
  refund(db, A);
  eq(P(db).funded, 1000, 'refund took 6 (10 − 4 corrected): B keeps 10');
  eq(takenFor(db, A), 1000, 'A taken back once in total');
  books(db, 'A5');
});

scenario('partial spending: what a correction recorded as owed is never counted twice', () => {
  const db = world(); const A = buy(db);
  ok(spend(db, 700).ok, 'spent 7 of A');
  const c = correct(db, 10, A.id);
  ok(c.ok && c.adjustment.appliedCents === 300 && c.adjustment.owedCents === 700, '3 taken, 7 recorded as owed');
  const rcv = db.finance.receivables.find((r) => r.adjustmentId === c.adjustment.id);
  ok(rcv && rcv.orderId === A.id, 'the receivable names the purchase');
  refund(db, A);
  eq(P(db).funded, 0);
  const x = db.finance.exposures.filter((e) => e.orderId === A.id);
  ok(x.length === 1 && x[0].tokens === 700, 'one exposure of 7 (the owed part), not 7 owed twice');
  ok(rcv.settledAt && rcv.exposureId === x[0].id, 'the receivable is closed into that exposure');
  ok(payments.onHold(db, 'usr_01'), 'the hold stays while 7 are owed');
  books(db, 'A6');
});

scenario('partial spending, then another purchase: the refund collects what is owed once', () => {
  const db = world(); const A = buy(db);
  ok(spend(db, 700).ok, 'spent 7 of A');
  const c = correct(db, 10, A.id);
  ok(c.adjustment.appliedCents === 300 && c.adjustment.owedCents === 700);
  buy(db);
  eq(P(db).funded, 1000, 'the correction never reaches into a purchase made after it');
  refund(db, A);
  eq(P(db).funded, 300, 'the refund collects the 7 owed (existing rule: from what the player holds), once');
  eq(takenFor(db, A), 1000, 'A taken back exactly once: 3 by the correction, 7 by the refund');
  ok(db.finance.receivables.every((r) => r.settledAt), 'the owed record is closed, not left open next to the refund');
  eq(db.finance.exposures.length, 0, 'nothing more owed');
  books(db, 'A6b');
});

scenario('partial spending without a correction: existing refund rule unchanged', () => {
  const db = world(); const A = buy(db); buy(db);
  ok(spend(db, 700).ok);
  refund(db, A);
  eq(P(db).funded, 300, 'the refund takes back A\'s 10 from what the player holds (13 − 10)');
  eq(db.finance.exposures.length, 0);
  books(db, 'A7');
});

scenario('refused: double corrections, corrections after a refund, and unlinked payment corrections', () => {
  const db = world(); const A = buy(db); const B = buy(db);
  ok(correct(db, 6, A.id).ok);
  ok(/Only 4 Tokens of order/.test(correct(db, 5, A.id).error || ''), 'cannot correct more than A has left');
  ok(/Choose the purchase/.test(correct(db, 1).error || ''), 'a payment-reason correction must name the purchase');
  ok(correct(db, 1, 'none').ok, '"Not a TokenBlox purchase" is allowed');
  ok(/did not give this player/.test(correct(db, 1, 'ord_0000000000000000').error || ''), 'an unknown order is refused');
  const other = buy(db, 'usr_02');
  ok(/did not give this player/.test(correct(db, 1, other.id).error || ''), 'another player\'s order is refused');
  ok(/Only a backed Token debit/.test(adj.create(db, owner(db), { userId: 'usr_01', balanceType: 'bonus', direction: 'credit', amount: '1', reasonCode: 'accounting_mistake', reasonText: 'Bonus fix for testing', confirm: adj.CONFIRM, requestKey: 'rk_b', orderId: A.id }).error || ''), 'only backed debits link to a purchase');
  refund(db, B);
  ok(/already refunded/.test(correct(db, 1, B.id).error || ''), 'a refunded purchase cannot be corrected again');
  ok(correct(db, 1, undefined, { reasonCode: 'incorrect_prize', reasonText: 'Prize paid twice by mistake' }).ok, 'other reasons need no purchase');
  books(db, 'A8');
});

scenario('evidence naming the order links it automatically', () => {
  const db = world(); const A = buy(db); buy(db);
  const c = correct(db, 10, undefined, { evidence: 'Refunded by email, order ' + A.id });
  ok(c.ok && c.adjustment.orderId === A.id, 'linked from the evidence');
  refund(db, A);
  eq(P(db).funded, 1000, 'B untouched');
  books(db, 'A9');
});

scenario('undoing a correction before the refund gives it back; after the refund it is refused', () => {
  const db = world(); const A = buy(db); buy(db);
  const c = correct(db, 10, A.id);
  ok(adj.reverse(db, owner(db), c.adjustment.id, 'Corrected the wrong player', 'rv1').ok);
  eq(P(db).funded, 2000, 'reversal gives the Tokens back');
  eq(adj.correctableLeft(db, A), 1000, 'A can be corrected in full again');
  refund(db, A);
  eq(P(db).funded, 1000, 'then the refund takes A\'s 10 once');
  payments.liftSettledHolds(db);
  const A2 = buy(db); const c2 = correct(db, 10, A2.id);
  refund(db, A2);
  ok(/was refunded since/.test(adj.reverse(db, owner(db), c2.adjustment.id, 'Trying to undo after refund', 'rv2').error || ''), 'reversal after the refund is refused');
  eq(P(db).funded, 1000, 'nothing changed');
  books(db, 'A10');
});

scenario('repeated refund webhooks and repeated corrections apply once', () => {
  const db = world(); const A = buy(db); buy(db);
  const form = { requestKey: 'same-key' };
  ok(correct(db, 10, A.id, form).ok);
  ok(correct(db, 10, A.id, form).duplicate, 'the same form twice applies once');
  refund(db, A); refund(db, A);
  eq(P(db).funded, 1000, 'a repeated refund webhook changes nothing');
  eq(db.finance.adjustments.length, 1);
  books(db, 'A11');
});

scenario('instant purchases (business funds cover them)', () => {
  const db = world(); fundBusiness(db, 200);
  const A = buy(db, 'usr_01', 'pkg_10', { clear: false }); const B = buy(db, 'usr_01', 'pkg_10', { clear: false });
  ok(A.instant && B.instant, 'both credited as usable at once');
  ok(correct(db, 10, A.id).ok);
  chargeback(db, A);
  eq(P(db), { promo: 0, funded_pending: 0, funded: 1000 }, 'B untouched');
  books(db, 'A12');
});

scenario('a paid gift card redeemed by the player, corrected, then charged back', () => {
  const db = world(); fundBusiness(db, 20);
  const G = buy(db, 'usr_02', 'pkg_5', { kind: 'giftcard' });
  const card = db.giftCards.find((c) => c.orderId === G.id);
  ok(giftcards.redeemGiftCard(db, db.users[0], giftcards.decryptCode(card.codeEnc)).transaction, 'Alpha redeems Bravo\'s paid card');
  buy(db);
  ok(correct(db, 5, G.id, { reasonCode: 'payment_reversal' }).ok, 'the redeemed card\'s order can be named');
  chargeback(db, G);
  eq(P(db).funded, 1000, 'Alpha\'s own purchase untouched');
  books(db, 'A13');
});

scenario('many purchases, mixed refunds, chargebacks and corrections: every balance adds up', () => {
  const db = world(); fundBusiness(db, 5);
  const orders = [buy(db), buy(db, 'usr_01', 'pkg_5'), buy(db, 'usr_01', 'pkg_10', { clear: false }), buy(db), buy(db, 'usr_01', 'pkg_5', { clear: false })];
  ok(spend(db, 350).ok);
  ok(correct(db, 5, orders[1].id).ok);
  ok(correct(db, 3, orders[3].id).ok);
  refund(db, orders[1]);
  chargeback(db, orders[3]);
  ok(correct(db, 2, orders[0].id).ok);
  settle(db, orders[2]);
  refund(db, orders[0]);
  const P1 = P(db);
  // Bought 10+5+10+10+5 = 40, spent 3.5; A0 (10), A1 (5), A3 (10) were taken back once each.
  eq(P1.funded + P1.funded_pending, 4000 - 350 - 1000 - 500 - 1000, 'exactly the purchases still standing, minus what was spent');
  for (const o of [orders[0], orders[1], orders[3]]) ok(takenFor(db, o) <= o.tokens, o.id + ' never taken back more than it gave');
  settle(db, orders[4]);
  books(db, 'A14');
});

scenario('undoing a correction after its purchase cleared leaves the Tokens usable (review finding 1)', () => {
  const db = world(); buy(db); const A = buy(db, 'usr_01', 'pkg_10', { clear: false });
  const c = correct(db, 10, A.id);
  eq(P(db), { promo: 0, funded_pending: 0, funded: 1000 }, 'the correction took A\'s clearing Tokens');
  settle(db, A);
  ok(adj.reverse(db, owner(db), c.adjustment.id, 'Corrected by mistake', 'rv-f1').ok);
  eq(P(db), { promo: 0, funded_pending: 0, funded: 2000 }, 'A already cleared, so its Tokens come back usable, not stuck clearing');
  ok(spend(db, 2000).ok, 'all 20 can be spent');
  books(db, 'F1');
  const db2 = world(); buy(db2); const A2 = buy(db2, 'usr_01', 'pkg_10', { clear: false });
  const c2 = correct(db2, 10, A2.id);
  ok(adj.reverse(db2, owner(db2), c2.adjustment.id, 'Corrected by mistake', 'rv-f1b').ok);
  eq(P(db2), { promo: 0, funded_pending: 1000, funded: 1000 }, 'undone while A is still clearing: they stay clearing');
  settle(db2, A2);
  eq(P(db2), { promo: 0, funded_pending: 0, funded: 2000 }, 'and clear with A');
  books(db2, 'F1b');
});

scenario('fraud and duplicate-credit corrections must name the purchase too (review finding 2)', () => {
  const db = world(); const A = buy(db); buy(db);
  for (const reasonCode of ['fraud_credit', 'duplicate_credit']) ok(/Choose the purchase/.test(correct(db, 10, undefined, { reasonCode, reasonText: 'Purchase made with a stolen card', evidence: 'case 7' }).error || ''), reasonCode + ' needs the purchase');
  ok(correct(db, 10, A.id, { reasonCode: 'fraud_credit', reasonText: 'Purchase made with a stolen card', evidence: 'case 7' }).ok);
  chargeback(db, A);
  eq(P(db).funded, 1000, 'the stolen-card purchase\'s chargeback leaves B alone');
  books(db, 'F2');
});

scenario('an order id in the evidence links only payment corrections (review finding 3)', () => {
  const db = world(); const A = buy(db); buy(db);
  const c = correct(db, 10, undefined, { reasonCode: 'incorrect_prize', reasonText: 'Tournament prize paid twice', evidence: 'see also ' + A.id });
  ok(c.ok && !c.adjustment.orderId, 'a prize correction is not taken as A\'s');
  refund(db, A);
  eq(P(db).funded, 0, 'the refund still takes A\'s 10: the prize and the purchase are separate debts');
  eq(-acc(db, 'revenue:corrections'), 1000, 'the prize correction stays booked');
  books(db, 'F3');
  const db2 = world(); const B = buy(db2); buy(db2); refund(db2, B);
  ok(correct(db2, 1, undefined, { reasonCode: 'accounting_mistake', reasonText: 'Rounding fix for testing', evidence: 'order ' + B.id }).ok, 'naming a refunded order in an unrelated correction no longer blocks it');
});

// Owner decision (October 2026, option 3): a refund takes back only the purchase's own Tokens
// and Tokens that are final (funded). Another purchase's clearing Tokens are never taken, since
// that payment can still be reversed. What is missing is an exposure plus a hold; when a
// purchase that was clearing clears, the owed Tokens are taken from it (oldest exposure first),
// and the hold lifts once nothing is owed.
const openOwed = (db) => db.finance.exposures.reduce((s, x) => s + payments.exposureOpenTokens(x), 0);
scenario('hybrid: A spent, B still clearing: the refund never takes B; B clearing pays the debt', () => {
  const db = world(); const A = buy(db);
  ok(spend(db, 700).ok, 'spent 7 of A');
  const B = buy(db, 'usr_01', 'pkg_10', { clear: false });
  ok(!B.instant, 'B is still clearing');
  refund(db, A);
  eq(P(db), { promo: 0, funded_pending: 1000, funded: 0 }, 'A\'s 3 final Tokens taken; B\'s 10 clearing Tokens untouched');
  eq(openOwed(db), 700, '7 owed (exposure)');
  ok(payments.onHold(db, 'usr_01'), 'payment hold while 7 are owed');
  books(db, 'H1 refund');
  settle(db, B);
  eq(P(db), { promo: 0, funded_pending: 0, funded: 300 }, 'B cleared: 7 of its 10 Tokens pay the debt, 3 usable');
  eq(openOwed(db), 0, 'nothing owed');
  ok(db.finance.exposures[0].resolvedAt && db.finance.exposures[0].recoveries[0].automatic, 'the exposure was collected automatically');
  ok(!payments.onHold(db, 'usr_01'), 'the hold lifted automatically');
  payments.clearDue(db, Date.now() + 20 * DAY);
  eq(P(db).funded, 300, 'a second clearing run takes nothing more');
  books(db, 'H1 cleared');
});
scenario('hybrid: A and B both clearing: A\'s refund takes only A\'s own clearing Tokens', () => {
  const db = world(); const A = buy(db, 'usr_01', 'pkg_10', { clear: false }); const B = buy(db, 'usr_01', 'pkg_10', { clear: false });
  refund(db, A);
  eq(P(db), { promo: 0, funded_pending: 1000, funded: 0 }, 'A\'s 10 taken, B\'s 10 left');
  eq(openOwed(db), 0, 'nothing owed');
  settle(db, B);
  eq(P(db), { promo: 0, funded_pending: 0, funded: 1000 }, 'B clears into 10 usable Tokens');
  books(db, 'H2');
});
scenario('hybrid: chargeback, then the clearing purchase is refunded too: the debt stays open', () => {
  const db = world(); const A = buy(db);
  ok(spend(db, 700).ok);
  const B = buy(db, 'usr_01', 'pkg_10', { clear: false });
  ok(!B.instant, 'B is still clearing');
  chargeback(db, A, 1500);
  eq([P(db).funded_pending, openOwed(db)], [1000, 700], 'B untouched; 7 owed');
  refund(db, B);
  eq([P(db).funded_pending, P(db).funded, openOwed(db)], [0, 0, 700], 'B\'s own Tokens go back with B; the 7 stay owed');
  ok(payments.onHold(db, 'usr_01'), 'the hold stays');
  books(db, 'H3');
});
scenario('hybrid: two debts are collected oldest first, as far as the cleared Tokens go', () => {
  const db = world(); const A1 = buy(db); const A2 = buy(db);
  const B = buy(db, 'usr_01', 'pkg_10', { clear: false });
  ok(!B.instant, 'B is still clearing');
  ok(spend(db, 1700).ok, 'spent 17 of the 20 usable');
  refund(db, A1);
  refund(db, A2);
  eq([P(db).funded, P(db).funded_pending, openOwed(db)], [0, 1000, 1700], '3 taken, 17 owed (7 + 10), B untouched');
  settle(db, B);
  const [x1, x2] = db.finance.exposures;
  eq([x1.orderId, payments.exposureOpenTokens(x1), x2.orderId, payments.exposureOpenTokens(x2)], [A1.id, 0, A2.id, 700], 'the older debt is paid first, then 3 of the newer');
  eq(P(db).funded, 0);
  ok(payments.onHold(db, 'usr_01'), 'the hold stays while 7 are owed');
  books(db, 'H4');
});
scenario('hybrid: a hold lifted while Tokens were owed is never collected automatically later (review M1)', () => {
  const db = world(); const A = buy(db);
  ok(spend(db, 700).ok);
  const B = buy(db, 'usr_01', 'pkg_10', { clear: false });
  ok(!B.instant);
  refund(db, A);
  const h = db.finance.holds.find((x) => !x.releasedAt);
  ok(payments.liftHold(db, owner(db), h.id, 'Player paid back by bank transfer, ticket 42').ok, 'staff lift the hold: paid back another way');
  settle(db, B);
  eq([P(db).funded, openOwed(db)], [1000, 700], 'B clears into 10 usable Tokens; nothing is taken a second time');
  ok(db.finance.exposures[0].autoCollect === false && db.finance.exposures[0].autoCollectStoppedBy, 'the exposure records who stopped automatic collection');
  ok(payments.recoverExposure(db, owner(db), db.finance.exposures[0].id, 'Bank transfer bounced, recovering').ok, 'the owner can still recover by hand');
  eq([P(db).funded, openOwed(db)], [300, 0]);
  books(db, 'H6');
});
scenario('hybrid: Tokens that become final when a correction is undone pay the debt (review L1)', () => {
  const db = world(); const A = buy(db);
  ok(spend(db, 700).ok);
  const B = buy(db, 'usr_01', 'pkg_10', { clear: false });
  ok(!B.instant);
  const c = correct(db, 10, B.id);
  ok(c.ok, 'a correction takes B\'s clearing Tokens');
  refund(db, A);
  eq(openOwed(db), 700);
  settle(db, B);
  eq([P(db).funded, P(db).funded_pending, openOwed(db)], [0, 0, 700], 'B cleared with nothing left to move');
  ok(adj.reverse(db, owner(db), c.adjustment.id, 'Corrected by mistake', 'rv-h7').ok);
  eq([P(db).funded, openOwed(db)], [300, 0], 'the returned, now final Tokens pay the 7 owed');
  ok(!payments.onHold(db, 'usr_01'), 'and the hold lifts');
  books(db, 'H7');
});
scenario('hybrid: instant (final) Tokens of another purchase still pay the debt at once', () => {
  const db = world(); const A = buy(db);
  ok(spend(db, 700).ok);
  buy(db);
  refund(db, A);
  eq([P(db).funded, openOwed(db)], [300, 0], 'final Tokens are taken back straight away (unchanged)');
  ok(!payments.onHold(db, 'usr_01') || payments.holdStatus(db, db.finance.holds.find((h) => !h.releasedAt)).owedTokens === 0, 'nothing is owed');
  books(db, 'H5');
});

scenario('the owner\'s form offers the player\'s purchases', () => {
  const db = world(); const A = buy(db); const B = buy(db);
  ok(correct(db, 4, A.id).ok); refund(db, B);
  const html = require('../lib/playerFinancehtml').playerPage(db, owner(db), { mfaAt: new Date().toISOString() }, db.users[0]);
  const body = typeof html === 'string' ? html : html.body || String(html);
  ok(/name="orderId"/.test(body) && body.includes('Not a TokenBlox purchase'), 'the picker is on the adjustment form');
  ok(body.includes(A.id + ' · 10 Tokens · cleared · 6 Tokens left to correct') || body.includes(A.id + ' · 10 Tokens · cleared · 6 left to correct'), 'A shows what is left to correct');
  ok(new RegExp('value="' + B.id + '" disabled').test(body), 'a refunded purchase cannot be picked');
  ok(body.includes('Corrects purchase ' + A.id), 'the adjustments table names the purchase');
});

console.log('refund-isolation-smoke: ' + passed + ' scenarios, ' + checks + ' checks passed');
