// The backed economy (docs/financial/FINANCIAL_SYSTEM.md, "E" sections): what TokenBlox holds
// for players, what it has earned, and what it may spend.
//
// Every number here comes from the double-entry finance journal (lib/journal.js), USD cents:
//   assets       provider:<p>:settled, bank:*          money actually received and settled
//                provider:<p>:clearing                  received but not settled yet (never
//                                                        counted as available)
//   obligations  player:<id>:token_backing             $1 behind every backed Token a player holds
//   (negative)   player:<id>:cash:available|hold|withdrawal   Real Money owed to players
//                giftcard:*                            paid gift cards not redeemed yet
//                match:<id>:escrow, payout:in_flight   stakes and payouts in progress
//                deferred:*                            paid for, not delivered or not earned yet
//                reserved:*                            business money set aside (tournament and
//                                                        giveaway prizes, staff budgets, gift cards)
//                tax:*                                  taxes collected or withheld, owed to authorities
//                payable:*                              owed to sellers or creators
//   business     revenue:*  (negative = earned)  expense:*  (positive)  equity:owner_capital
//
// Reserve rule (owner decision 6, defined so nothing is counted twice):
//   required  = ceil(obligations x reserveMinPercent%) + chargeback reserve
//   chargeback reserve = chargebackReservePercent% of card/PayPal sales in the last 120 days
//   available business funds = settled assets - required   (never below 0)
// Clearing money is shown but never available. Revenue is not a separate pot of money: when a
// player spends a backed Token, the obligation behind it ends, so the same dollar stops being
// required and becomes available. That is why nothing is counted both as player money and as
// profit.
const journal = require('./journal');
const { id, now, money, audit, notify } = require('./store');

const OBLIGATIONS = [
  ['tokenBacking', /^player:.+:token_backing$/, 'Backed Tokens held by players'],
  ['cash', /^player:.+:cash:/, 'Real Money owed to players'],
  ['giftcards', /^giftcard:/, 'Unredeemed paid gift cards'],
  ['escrow', /^match:.+:escrow$/, 'Cash-match stakes in escrow'],
  ['payouts', /^payout:/, 'Payouts in flight'],
  ['deferred', /^deferred:/, 'Paid, not yet delivered or earned'],
  ['reserved', /^reserved:/, 'Set aside for prizes, budgets and gift cards'],
  ['taxes', /^tax:/, 'Taxes owed to authorities'],
  ['payables', /^payable:/, 'Owed to sellers and creators']
];
const usd = (c) => '$' + (Number(c || 0) / 100).toFixed(2);
function fa() { return require('./financeAdmin'); }
function fin(db) { return fa().ensure(db); }

function recentSalesCents(db, nowMs) {
  const since = nowMs - 120 * 86400000;
  return (db.finance?.orders || []).filter((o) => o.kind !== 'capital' && ['captured', 'settled', 'cleared', 'disputed', 'dispute_won', 'fulfilled'].includes(o.status) && Date.parse(o.createdAt) >= since).reduce((s, o) => s + Number(o.totalCents || o.priceCents || 0), 0);
}

// The whole financial position at once.
function position(db, nowMs = Date.now()) {
  const b = journal.balances(db, 'USD');
  const s = fa().settings(db);
  const out = { settled: 0, clearing: 0, obligations: {}, obligationsTotal: 0, revenue: {}, revenueTotal: 0, expenses: {}, expensesTotal: 0, ownerCapital: 0, other: {} };
  for (const [k] of OBLIGATIONS) out.obligations[k] = 0;
  for (const [account, v] of Object.entries(b)) {
    if (!v) continue;
    if (/^provider:.+:clearing$/.test(account)) { out.clearing += v; continue; }
    if (account.startsWith('provider:') || account.startsWith('bank:')) { out.settled += v; continue; }
    const ob = OBLIGATIONS.find(([, re]) => re.test(account));
    if (ob) { out.obligations[ob[0]] += -v; out.obligationsTotal += -v; continue; }
    if (account.startsWith('revenue:')) { out.revenue[account.slice(8)] = -v; out.revenueTotal += -v; continue; }
    if (account.startsWith('expense:')) { out.expenses[account.slice(8)] = v; out.expensesTotal += v; continue; }
    if (account === 'equity:owner_capital') { out.ownerCapital += -v; continue; }
    out.other[account] = v;
  }
  out.reservePercent = s.reserveMinPercent;
  out.chargebackReserve = Math.ceil(recentSalesCents(db, nowMs) * s.chargebackReservePercent / 100);
  out.required = Math.ceil(Math.max(0, out.obligationsTotal) * s.reserveMinPercent / 100) + out.chargebackReserve;
  out.available = Math.max(0, out.settled - out.required);
  out.coverage = out.required > 0 ? out.settled / out.required : null;
  out.healthy = out.settled >= out.required;
  out.shortfall = Math.max(0, out.required - out.settled);
  out.netEarned = out.revenueTotal - out.expensesTotal; // estimated profit after recorded costs
  return out;
}

// Can TokenBlox take on a new obligation of `valueCents` from its own money? The obligation
// itself raises the requirement by the reserve percentage, so that is what must be available.
function fundingProblem(db, valueCents) {
  const p = position(db);
  const need = Math.ceil(Number(valueCents || 0) * p.reservePercent / 100);
  if (p.available >= need) return '';
  return 'Not enough available business funds: this needs ' + usd(need) + ' (' + usd(valueCents) + ' plus the ' + p.reservePercent + '% reserve) and ' + usd(p.available) + ' is available. Settled business money comes from earned revenue or a verified owner deposit.';
}

// ---------------- reservations: business money set aside before a prize is promised ----------------
// `key` names the purpose (tournament:<id>, giveaway:<id>, staff:<userId>, giftcard:<id>).
// From the business: the reserve account takes the money and the matching expense is booked
// (it is spent from TokenBlox's point of view; a release books it back). From a staff budget:
// the money moves from reserved:staff:<id> without a new expense.
function reservedLeft(db, key) { return 0 - journal.balance(db, 'reserved:' + key); }
const EXPENSE_FOR = { grant: 'expense:owner_grants', tournament: 'expense:tournament_prizes', giveaway: 'expense:giveaway_prizes', staff: 'expense:staff_budgets', giftcard: 'expense:giftcard_value', referral: 'expense:referrals', bonus: 'expense:purchase_bonus' };
function reserve(db, { key, amountCents, from = 'business', actorUserId = null, reason = '' }) {
  const amount = Math.round(Number(amountCents));
  if (!Number.isSafeInteger(amount) || amount <= 0) return { error: 'Nothing to set aside.' };
  const kind = String(key).split(':')[0];
  const lines = [{ account: 'reserved:' + key, currency: 'USD', amount: -amount }];
  if (from === 'business') {
    const problem = fundingProblem(db, amount);
    if (problem) return { error: problem };
    lines.push({ account: EXPENSE_FOR[kind] || 'expense:other_prizes', currency: 'USD', amount });
  } else if (String(from).startsWith('staff:')) {
    if (reservedLeft(db, from) < amount) return { error: 'Your funded staff budget has only ' + usd(reservedLeft(db, from)) + ' left.' };
    lines.push({ account: 'reserved:' + from, currency: 'USD', amount });
  } else return { error: 'Unknown funding source.' };
  const entry = journal.post(db, { kind: 'reserve', refs: { key, from }, note: String(reason).slice(0, 200), actorUserId, lines });
  const r = { id: id('rsv'), key, from, amountCents: amount, journalId: entry.id, byUserId: actorUserId, reason: String(reason).slice(0, 200), createdAt: now() };
  (fin(db).reservations = Array.isArray(fin(db).reservations) ? fin(db).reservations : []).push(r);
  return { ok: true, reservation: r };
}
// Gives back whatever is left of a reservation to where it came from.
function release(db, key, { actorUserId = null, reason = '' } = {}) {
  const left = reservedLeft(db, key);
  if (left <= 0) return { ok: true, releasedCents: 0 };
  const rs = (fin(db).reservations || []).filter((r) => r.key === key);
  const fromStaff = rs.length && rs.every((r) => String(r.from).startsWith('staff:')) ? rs[0].from : null;
  const kind = String(key).split(':')[0];
  const lines = [{ account: 'reserved:' + key, currency: 'USD', amount: left }, fromStaff ? { account: 'reserved:' + fromStaff, currency: 'USD', amount: -left } : { account: EXPENSE_FOR[kind] || 'expense:other_prizes', currency: 'USD', amount: -left }];
  journal.post(db, { kind: 'reserve_release', refs: { key }, note: String(reason).slice(0, 200), actorUserId, lines });
  return { ok: true, releasedCents: left };
}
// Pays backed Tokens out of a reservation (a prize, a gift card, a staff grant).
function payFromReserve(db, key, { userId, amountCents, type, fundingRef, idemKey = null, note = '', actorUserId = null, ledgerRefs = {} }) {
  const finance = require('./finance');
  const cents = finance.backingOf(db, amountCents);
  if (reservedLeft(db, key) < cents) return { error: 'Only ' + usd(reservedLeft(db, key)) + ' is set aside for this.' };
  const tx = finance.creditBacked(db, { userId, amountCents, type, fromAccount: 'reserved:' + key, fundingRef, idemKey, note, actorUserId, refs: { key }, ledgerRefs });
  return { ok: true, transaction: tx };
}

// ---------------- sales: shop, VIP, services ----------------
// One order per sale, with a request key so a double click or a retry never charges twice.
// The money first goes to deferred:sale:<order> (paid, not yet earned). Delivery happens in
// the same request; if it fails the player gets everything back and nothing is earned. Once
// delivered, the backed part becomes revenue, at once or spread over the service period (VIP).
// Legacy Tokens can still pay (while the owner allows it) but carry no money, so they earn
// nothing.
const REVENUE = { shop: 'revenue:shop', vip: 'revenue:vip', services: 'revenue:services', gifts: 'revenue:shop' };
function sales(db) { const f = fin(db); f.shopOrders = Array.isArray(f.shopOrders) ? f.shopOrders : []; return f.shopOrders; }
function cashAvailable(db, userId) { return 0 - journal.balance(db, 'player:' + userId + ':cash:available'); }

// `order` limits which Token pools may pay (default: the usual spending order). The gift card
// store passes ['funded'] so only backed, cleared Tokens buy real-world goods.
function sell(db, user, { sku, name, priceCents, category = 'shop', payWith = 'tokens', requestKey = null, deferDays = 0, deliver, type = 'shop_purchase', note = '', recipientId = null, testOverride = false, order: poolOrder = null }, nowMs = Date.now()) {
  const finance = require('./finance');
  const price = Math.round(Number(priceCents));
  if (!Number.isSafeInteger(price) || price <= 0) return { error: 'This item has no price.' };
  // A player under a payment hold (refund or chargeback being sorted out) cannot turn Tokens or
  // Real Money into goods; paying with Real Money also needs real money to be open.
  if (require('./payments').onHold(db, user.id)) return { error: 'Purchases are paused on your account while a payment is being checked. Contact support.' };
  if (payWith === 'cash') { const o = require('./cash').open(db, { testOverride }); if (o.error) return o; }
  if (requestKey) {
    const done = sales(db).find((o) => o.userId === user.id && o.requestKey === String(requestKey));
    if (done) return done.status === 'delivered' ? { ok: true, duplicate: true, order: done } : { error: 'This purchase was already handled.' };
  }
  const order = { id: id('sho'), userId: user.id, recipientId: recipientId || user.id, sku: String(sku), name: String(name || sku), category, priceCents: price, payWith: payWith === 'cash' ? 'cash' : 'tokens', requestKey: requestKey ? String(requestKey) : null, status: 'pending', paidBackedCents: 0, paidLegacyCents: 0, paidCashCents: 0, recognizedCents: 0, deferDays: Number(deferDays) || 0, createdAt: new Date(nowMs).toISOString() };
  const deferred = 'deferred:sale:' + order.id;
  let spent = null;
  if (order.payWith === 'cash') {
    if (cashAvailable(db, user.id) < price) return { error: 'You need ' + usd(price) + ' of available Real Money.' };
    journal.post(db, { kind: 'cash_spend', idemKey: 'sale:' + order.id + ':pay', refs: { orderId: order.id, userId: user.id }, lines: [{ account: 'player:' + user.id + ':cash:available', currency: 'USD', amount: price }, { account: deferred, currency: 'USD', amount: -price }] });
    order.paidCashCents = price;
  } else {
    const pools = poolOrder || finance.SPEND_ORDER;
    if (finance.spendable(db, user.id, pools) < price) return { error: 'You need ' + money(price) + (poolOrder ? ' of backed Tokens' : finance.legacyUsable(db) ? '' : ' of backed Tokens (legacy Tokens are frozen)') + '.' };
    spent = finance.spend(db, { userId: user.id, amountCents: price, type, toAccount: deferred, order: pools, note: note || name, refs: { orderId: order.id } });
    order.paidBackedCents = spent.backedCents; order.paidLegacyCents = spent.legacyCents; order.ledgerGroupId = spent.groupId; order.transactionIds = spent.entries.map((e) => e.id);
  }
  sales(db).push(order);
  try {
    deliver(order);
  } catch (e) {
    giveBack(db, order, spent, 'Delivery failed: ' + String(e.message || e).slice(0, 120));
    order.status = 'failed'; order.failedAt = now(); order.failReason = String(e.message || e).slice(0, 200);
    return { error: 'The item could not be delivered, so you were not charged.' };
  }
  order.status = 'delivered'; order.deliveredAt = new Date(nowMs).toISOString();
  const moneyIn = order.paidBackedCents + order.paidCashCents;
  if (moneyIn > 0 && !order.deferDays) recognize(db, order, moneyIn);
  if (order.deferDays) { order.earnFrom = order.deliveredAt; order.earnUntil = new Date(nowMs + order.deferDays * 86400000).toISOString(); }
  return { ok: true, order };
}
function recognize(db, order, cents) {
  if (cents <= 0) return;
  journal.post(db, { kind: 'revenue_earned', refs: { orderId: order.id, category: order.category }, lines: [{ account: 'deferred:sale:' + order.id, currency: 'USD', amount: cents }, { account: REVENUE[order.category] || 'revenue:other', currency: 'USD', amount: -cents }] });
  order.recognizedCents += cents;
}
// Server tick: services paid for a period (VIP) are earned day by day as they are provided.
function recognizeDue(db, nowMs = Date.now()) {
  let changed = false;
  for (const o of sales(db)) {
    if (o.status !== 'delivered' || !o.deferDays) continue;
    const total = o.paidBackedCents + o.paidCashCents + (o.paidProviderCents || 0);
    if (o.recognizedCents >= total) continue;
    const from = Date.parse(o.earnFrom), until = Date.parse(o.earnUntil);
    const due = nowMs >= until ? total : Math.floor(total * Math.max(0, nowMs - from) / Math.max(1, until - from));
    if (due > o.recognizedCents) { recognize(db, o, due - o.recognizedCents); changed = true; }
  }
  return changed;
}
// Returns a payment exactly as it came: backed and legacy Tokens to their pools, Real Money to
// the cash wallet. Only the part not yet earned leaves deferred revenue; anything already
// earned is taken back out of revenue.
function giveBack(db, order, spent, why, actorUserId = null) {
  const finance = require('./finance');
  const earned = order.recognizedCents || 0;
  if (earned > 0) journal.post(db, { kind: 'revenue_reversed', refs: { orderId: order.id }, lines: [{ account: REVENUE[order.category] || 'revenue:other', currency: 'USD', amount: earned }, { account: 'deferred:sale:' + order.id, currency: 'USD', amount: -earned }] });
  if (order.paidCashCents) journal.post(db, { kind: 'cash_refund_sale', idemKey: 'sale:' + order.id + ':refund', refs: { orderId: order.id }, lines: [{ account: 'deferred:sale:' + order.id, currency: 'USD', amount: order.paidCashCents }, { account: 'player:' + order.userId + ':cash:available', currency: 'USD', amount: -order.paidCashCents }] });
  else {
    const entries = spent?.entries || (db.ledger || []).filter((e) => (order.transactionIds || []).includes(e.id));
    finance.unspend(db, { entries, backedCents: order.paidBackedCents }, { userId: order.userId, type: 'shop_refund', fromAccount: 'deferred:sale:' + order.id, note: why, actorUserId, idemKey: 'sale:' + order.id + ':refund' });
  }
  order.recognizedCents = 0;
}
// Owner refund of a delivered sale: takes the item back (when it can be taken back), returns
// the payment and reverses any revenue already earned.
function refundSale(db, actor, orderId, reason, revokeFn = null) {
  const order = sales(db).find((o) => o.id === orderId);
  if (!order) return { error: 'Order not found.' };
  if (order.status !== 'delivered') return { error: 'Only delivered orders can be refunded (this one is ' + order.status + ').' };
  const r = String(reason || '').trim();
  if (r.length < 5) return { error: 'Write a reason (5 characters or more).' };
  if (revokeFn) revokeFn(order);
  giveBack(db, order, null, 'Refund: ' + r, actor.id);
  order.status = 'refunded'; order.refundedAt = now(); order.refundedBy = actor.id; order.refundReason = r;
  audit(db, { actorUserId: actor.id, action: 'sale_refunded', targetType: 'order', targetId: order.id, after: { priceCents: order.priceCents, backed: order.paidBackedCents, legacy: order.paidLegacyCents, cash: order.paidCashCents }, reason: r });
  notify(db, order.userId, 'wallet', 'Purchase refunded', order.name + ' was refunded: ' + r, '/transactions');
  return { ok: true, order };
}

// ---------------- taxes ----------------
// Owner-defined rules only (Admin → Finance). TokenBlox never invents a rate: with no rule for
// the player's country, no tax is added. Every rule is marked for legal review.
function taxRules(db) { return Array.isArray(db.settings?.finance?.taxRules) ? db.settings.finance.taxRules : []; }
function taxFor(db, user, baseCents, appliesTo) {
  const cc = (require('./countries').residence(user) || '');
  const rule = taxRules(db).find((r) => r.country === cc && (r.appliesTo || []).includes(appliesTo) && r.kind !== 'withholding');
  if (!rule) return { cents: 0, rule: null, country: cc || null };
  return { cents: Math.round(baseCents * Number(rule.basisPoints || 0) / 10000), rule, country: cc };
}
function withholdingFor(db, user, cents) {
  const cc = (require('./countries').residence(user) || '');
  const rule = taxRules(db).find((r) => r.country === cc && r.kind === 'withholding');
  return rule ? { cents: Math.round(cents * Number(rule.basisPoints || 0) / 10000), rule, country: cc } : { cents: 0, rule: null, country: cc || null };
}

// ---------------- purchase and withdrawal fees ----------------
// Provider fees are estimates set by the owner per provider until a real provider reports the
// exact fee (the settled event's fee is what the journal records). A surcharge is only added
// where the owner allows it; otherwise TokenBlox absorbs the fee from available business funds.
function feeEstimate(cfg, cents) { return Math.round(cents * Number(cfg?.percentBps || 0) / 10000) + Number(cfg?.fixedCents || 0); }
function purchaseFee(db, user, provider, baseCents) {
  const s = fa().settings(db);
  const est = feeEstimate(s.providerFees?.[provider], baseCents);
  const cc = (require('./countries').residence(user) || '');
  const surcharge = s.purchaseFeeMode === 'surcharge' && !(s.surchargeBlockedCountries || []).includes(cc);
  return { estimateCents: est, surchargeCents: surcharge ? est : 0, absorbedCents: surcharge ? 0 : est };
}
function withdrawalQuote(db, user, cents, provider = null) {
  const s = fa().settings(db);
  const providerFee = feeEstimate(s.payoutFees?.[provider || 'default'] || s.payoutFees?.default, cents);
  const tokenbloxFee = 0; // owner decision: no TokenBlox withdrawal fee
  const withholding = withholdingFor(db, user, cents).cents;
  return { requestedCents: cents, providerFeeCents: providerFee, tokenbloxFeeCents: tokenbloxFee, withholdingCents: withholding, walletDeductionCents: cents, payoutCents: Math.max(0, cents - providerFee - tokenbloxFee - withholding) };
}

// ---------------- integrity: backed Tokens and their backing must match ----------------
function backingIssues(db) {
  const finance = require('./finance');
  const rate = finance.tokenRate(db);
  const tokens = new Map();
  for (const e of db.ledger || []) if (e.userId && (e.pool === 'funded' || e.pool === 'funded_pending')) tokens.set(e.userId, (tokens.get(e.userId) || 0) + Number(e.amountCents || 0));
  const backing = new Map();
  for (const [acc, v] of Object.entries(journal.balances(db))) { const m = /^player:(.+):token_backing$/.exec(acc); if (m && v) backing.set(m[1], -v); }
  // Backed Tokens locked in a cash stake already moved their backing into the escrow.
  const issues = [];
  for (const uid of new Set([...tokens.keys(), ...backing.keys()])) {
    const want = Math.floor(Math.max(0, tokens.get(uid) || 0) / rate), have = backing.get(uid) || 0;
    if (want !== have) issues.push({ key: 'backing_mismatch:' + uid, severity: 'critical', text: 'A player holds ' + money(tokens.get(uid) || 0) + ' backed Tokens but ' + usd(have) + ' is recorded behind them.' });
  }
  return issues;
}
// Legacy Tokens can only shrink: their total may never rise above what existed when the backed
// economy started (recorded once in settings.finance.legacyBaseline).
// Legacy Tokens players hold, counting what is locked in unfinished matches as still theirs (so
// refunds and prizes paid out of legacy stakes do not look like new Tokens).
function legacyTotal(db) {
  const active = new Set((db.matches || []).filter((m) => !['settled', 'cancelled', 'no_contest'].includes(m.status)).map((m) => m.id));
  let t = 0;
  for (const e of db.ledger || []) {
    if (!e.userId || (e.pool && e.pool !== 'promo')) continue;
    if (e.matchId && active.has(e.matchId) && (e.type === 'match_lock' || e.type === 'match_refund')) continue;
    t += Number(e.amountCents || 0);
  }
  return t;
}
// Recorded once, at the first start of the backed economy (server.js). Never changed after.
function ensureLegacyBaseline(db) {
  db.settings = db.settings || {};
  db.settings.finance = db.settings.finance || {};
  if (db.settings.finance.legacyBaseline) return false;
  db.settings.finance.legacyBaseline = { at: now(), totalCents: legacyTotal(db) };
  return true;
}
function legacyIssues(db) {
  const base = db.settings?.finance?.legacyBaseline;
  if (!base) return [];
  const t = legacyTotal(db);
  return t > base.totalCents ? [{ key: 'legacy_supply_grew', severity: 'critical', text: 'Legacy (unbacked) Tokens grew from ' + money(base.totalCents) + ' to ' + money(t) + ': something created Tokens without backing.' }] : [];
}

module.exports = { recognizeSale: recognize, OBLIGATIONS, position, fundingProblem, reservedLeft, reserve, release, payFromReserve, sales, sell, recognizeDue, refundSale, cashAvailable, taxRules, taxFor, withholdingFor, purchaseFee, withdrawalQuote, feeEstimate, backingIssues, legacyTotal, ensureLegacyBaseline, legacyIssues, usd };
