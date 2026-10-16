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
  // Checked against real balances (lib/holdings.js, finance review, October 2026): a complete,
  // fresh reading can only lower what is available, never raise it above the books. Anything
  // unverified changes nothing. healthy, shortfall and coverage stay book figures.
  out.verified = require('./holdings').status(db, out, nowMs);
  out.countedSettled = ['verified', 'short'].includes(out.verified.state) ? Math.min(out.settled, out.verified.cents) : out.settled;
  out.available = Math.max(0, out.countedSettled - out.required);
  return out;
}

// Can TokenBlox take on a new obligation of `valueCents` from its own money? The obligation
// itself raises the requirement by the reserve percentage, so that is what must be available.
// `freedCents`: business-funded obligations the same action ends first (a reservation that is
// released back to the business before the new one is made), so the check matches the state the
// new reservation will really see.
function fundingProblem(db, valueCents, freedCents = 0) { return fundingProblemEach(db, [valueCents], freedCents); }
// The same check for several obligations set aside one after another (a batch of gift cards):
// it repeats reserve()'s own check for each one in turn, with the reserve rounded as each step
// rounds it, so when this passes no card in the batch can fail half way.
function fundingProblemEach(db, amounts, freedCents = 0) {
  const p = position(db);
  const list = (amounts || []).map((a) => Number(a || 0));
  const value = list.reduce((s, a) => s + a, 0);
  const requiredWith = (ob) => Math.ceil(Math.max(0, ob) * p.reservePercent / 100) + p.chargebackReserve;
  const freed = Math.max(0, Number(freedCents) || 0);
  const startOb = Math.max(0, p.obligationsTotal - freed);
  const available = freed > 0 ? Math.max(0, p.countedSettled - requiredWith(startOb)) : p.available;
  const base = freed > 0 ? requiredWith(startOb) : p.required;
  let ob = startOb, need = 0;
  for (const a of list) { need = Math.max(need, requiredWith(ob) + Math.ceil(a * p.reservePercent / 100) - base); ob += a; }
  if (available >= need) return '';
  return 'Not enough available business funds: this needs ' + usd(need) + ' (' + usd(value) + ' plus the ' + p.reservePercent + '% reserve) and ' + usd(available) + ' is available. Settled business money comes from earned revenue or a verified owner deposit.';
}

// ---------------- reservations: business money set aside before a prize is promised ----------------
// `key` names the purpose (tournament:<id>, giveaway:<id>, staff:<userId>, giftcard:<id>).
// From the business: the reserve account takes the money and the matching expense is booked
// (it is spent from TokenBlox's point of view; a release books it back). From a staff budget:
// the money moves from reserved:staff:<id> without a new expense.
function reservedLeft(db, key) { return 0 - journal.balance(db, 'reserved:' + key); }
const EXPENSE_FOR = { grant: 'expense:owner_grants', tournament: 'expense:tournament_prizes', giveaway: 'expense:giveaway_prizes', staff: 'expense:staff_budgets', giftcard: 'expense:giftcard_value', referral: 'expense:referrals', bonus: 'expense:purchase_bonus' };
// restore: puts back a reservation that was released a moment ago in the same step (a refused
// change), so the business funds check is skipped: that money was already set aside.
const PAUSED = 'The emergency pause is on, so nothing new can be funded until it ends.';
// settles: the reservation pays a promise made earlier (an unpaid old prize, an owner balance
// adjustment that corrects an existing claim), so the wind-down does not refuse it.
function reserve(db, { key, amountCents, from = 'business', actorUserId = null, reason = '', restore = false, settles = false }) {
  const amount = Math.round(Number(amountCents));
  if (!Number.isSafeInteger(amount) || amount <= 0) return { error: 'Nothing to set aside.' };
  // The emergency pause stops new value that staff or the owner fund (grants, staff budgets, gift
  // cards, giveaways, prizes). Money already set aside is still paid out, and automatic steps
  // (purchase bonuses, referral rewards) carry on (finance review, October 2026).
  if (actorUserId && !restore && require('./financeAdmin').settings(db).emergencyPause) return { error: PAUSED };
  const kind = String(key).split(':')[0];
  // Wind-down (lib/financeAdmin.js): no new promise is funded. The purchase bonus honours a payment
  // already made, and a restore puts back money set aside a moment ago (finance review, October 2026).
  if (!restore && !settles && kind !== 'bonus' && require('./financeAdmin').windDownOn(db)) return { error: require('./financeAdmin').WIND_DOWN };
  const lines = [{ account: 'reserved:' + key, currency: 'USD', amount: -amount }];
  if (from === 'business') {
    const problem = restore ? '' : fundingProblem(db, amount);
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
// Where the money still set aside under `key` came from, as [{ from, amountCents }]. Payouts and
// earlier releases use the oldest money first, so what is left belongs to the newest
// reservations (a prize re-funded by another staff member, or a card enabled again by someone
// else, goes back to whoever funded it last). Anything beyond the recorded reservations goes to
// the source of the first one. `limitCents`: only that much, newest money first (a partial
// release when a promised amount goes down).
function releaseShares(db, key, limitCents = null) {
  let left = reservedLeft(db, key);
  if (limitCents !== null) left = Math.min(left, Math.round(Number(limitCents) || 0));
  if (left <= 0) return [];
  const rs = (fin(db).reservations || []).filter((r) => r.key === key);
  const shares = [];
  const add = (from, cents) => { const s = shares.find((x) => x.from === from); if (s) s.amountCents += cents; else shares.push({ from, amountCents: cents }); };
  for (let i = rs.length - 1; i >= 0 && left > 0; i--) {
    const take = Math.min(left, Math.max(0, Math.round(Number(rs[i].amountCents) || 0)));
    if (take > 0) { add(String(rs[i].from || 'business'), take); left -= take; }
  }
  if (left > 0) add(rs.length ? String(rs[0].from || 'business') : 'business', left);
  return shares;
}
// Why reserve() would refuse `amountCents` from `from` once `releasing` (a key whose
// reservation is given back first, with release()) has been released. Changes nothing.
function reserveProblem(db, { amountCents, from = 'business', releasing = null }) {
  const amount = Math.round(Number(amountCents));
  if (!Number.isSafeInteger(amount) || amount <= 0) return 'Nothing to set aside.';
  const back = releasing ? releaseShares(db, releasing) : [];
  // The wind-down refuses new funding, not a smaller promise (what is released covers it).
  if (require('./financeAdmin').windDownOn(db) && amount > back.reduce((sum, s) => sum + s.amountCents, 0)) return require('./financeAdmin').WIND_DOWN;
  const returned = (source) => back.filter((s) => s.from === source).reduce((sum, s) => sum + s.amountCents, 0);
  if (from === 'business') return fundingProblem(db, amount, returned('business'));
  if (String(from).startsWith('staff:')) {
    const budget = reservedLeft(db, from) + returned(from);
    return budget < amount ? 'Your funded staff budget has only ' + usd(budget) + ' left.' : '';
  }
  return 'Unknown funding source.';
}
// Gives back whatever is left of a reservation to where it came from (see releaseShares), or only
// `amountCents` of it, when a promised amount goes down.
function release(db, key, { actorUserId = null, reason = '', amountCents = null } = {}) {
  const all = reservedLeft(db, key);
  const left = amountCents === null ? all : Math.min(all, Math.round(Number(amountCents) || 0));
  if (left <= 0) return { ok: true, releasedCents: 0 };
  const kind = String(key).split(':')[0];
  const lines = [{ account: 'reserved:' + key, currency: 'USD', amount: left }];
  for (const s of releaseShares(db, key, left)) {
    const account = String(s.from).startsWith('staff:') ? 'reserved:' + s.from : EXPENSE_FOR[kind] || 'expense:other_prizes';
    const line = lines.find((l) => l.account === account);
    if (line) line.amount -= s.amountCents; else lines.push({ account, currency: 'USD', amount: -s.amountCents });
  }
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
// hold: the item is delivered later by a supplier (Kinguin gift cards, lib/kinguin.js). The
// payment is taken and kept in deferred:sale:<id> (status 'awaiting_delivery', no revenue yet)
// until completeHeld (delivered: earned) or releaseHeld (not delivered: paid back exactly as it
// came). Without hold nothing changes.
// earnFromMs: a service period that starts later (VIP bought on top of VIP that has not ended)
// is earned over the days it pays for, not from the day of purchase.
function sell(db, user, { sku, name, priceCents, category = 'shop', payWith = 'tokens', requestKey = null, deferDays = 0, earnFromMs = null, deliver, type = 'shop_purchase', note = '', recipientId = null, testOverride = false, order: poolOrder = null, hold = false }, nowMs = Date.now()) {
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
  const order = { id: id('sho'), userId: user.id, recipientId: recipientId || user.id, sku: String(sku), name: String(name || sku), category, priceCents: price, payWith: payWith === 'cash' ? 'cash' : payWith === 'bonus' ? 'bonus' : 'tokens', requestKey: requestKey ? String(requestKey) : null, status: 'pending', paidBackedCents: 0, paidLegacyCents: 0, paidCashCents: 0, recognizedCents: 0, deferDays: Number(deferDays) || 0, createdAt: new Date(nowMs).toISOString() };
  const deferred = 'deferred:sale:' + order.id;
  let spent = null;
  const promo = require('./promo');
  if (order.payWith === 'bonus') {
    // Bonus Tokens (promotional, separate ledger): only when the owner allows this category for
    // this player, paid in full (never mixed), and never counted as revenue.
    const block = promo.spendBlock(db, user, promo.categoryOf(order.sku, order.category));
    if (block) return { error: block };
    if (promo.balance(db, user.id) < price) return { error: 'Insufficient spendable Tokens for this purchase. You have ' + money(promo.balance(db, user.id)) + ' Bonus Tokens; this costs ' + money(price) + '.' };
    const d = promo.debit(db, { userId: user.id, amountCents: price, type: type || 'shop_purchase', source: { kind: 'sale', id: order.id }, idemKey: 'sale:' + order.id + ':bonus', note: note || name });
    if (d.error) return { error: d.error };
    order.paidBonusCents = price; order.bonusEntryId = d.entry.id; order.promoPolicy = { mode: promo.playerMode(user), category: promo.categoryOf(order.sku, order.category) };
  } else if (order.payWith === 'cash') {
    if (cashAvailable(db, user.id) < price) return { error: 'You need ' + usd(price) + ' of available Real Money.' };
    journal.post(db, { kind: 'cash_spend', idemKey: 'sale:' + order.id + ':pay', refs: { orderId: order.id, userId: user.id }, lines: [{ account: 'player:' + user.id + ':cash:available', currency: 'USD', amount: price }, { account: deferred, currency: 'USD', amount: -price }] });
    order.paidCashCents = price;
  } else {
    const pools = poolOrder || finance.SPEND_ORDER;
    if (finance.spendable(db, user.id, pools) < price) {
      // Never say "no balance" when the player has Bonus Tokens that cannot pay for this.
      const bonus = promo.featureOn(db) ? promo.balance(db, user.id) : 0;
      const why = bonus > 0 ? (promo.spendBlock(db, user, promo.categoryOf(order.sku, order.category)) ? ' Your ' + money(bonus) + ' Bonus Tokens can\'t be used for this purchase.' : ' You can pay with your Bonus Tokens instead (choose Pay with Bonus Tokens).') : '';
      return { error: 'Insufficient spendable Tokens for this purchase. You need ' + money(price) + (poolOrder ? ' of backed Tokens' : finance.legacyUsable(db) ? '' : ' of backed Tokens (legacy Tokens are frozen)') + '.' + why };
    }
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
  if (hold) { order.status = 'awaiting_delivery'; order.held = true; return { ok: true, order }; }
  order.status = 'delivered'; order.deliveredAt = new Date(nowMs).toISOString();
  const moneyIn = order.paidBackedCents + order.paidCashCents;
  if (moneyIn > 0 && !order.deferDays) recognize(db, order, moneyIn);
  if (order.deferDays) { const fromMs = Math.max(nowMs, Number(earnFromMs) || 0); order.earnFrom = new Date(fromMs).toISOString(); order.earnUntil = new Date(fromMs + order.deferDays * 86400000).toISOString(); }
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
  if (order.paidBonusCents) { require('./promo').credit(db, { userId: order.userId, amountCents: order.paidBonusCents, type: 'shop_refund', source: { kind: 'sale', id: order.id }, idemKey: 'sale:' + order.id + ':bonus-refund', actorUserId, note: why }); order.recognizedCents = 0; return; }
  if (order.paidCashCents) journal.post(db, { kind: 'cash_refund_sale', idemKey: 'sale:' + order.id + ':refund', refs: { orderId: order.id }, lines: [{ account: 'deferred:sale:' + order.id, currency: 'USD', amount: order.paidCashCents }, { account: 'player:' + order.userId + ':cash:available', currency: 'USD', amount: -order.paidCashCents }] });
  else {
    const entries = spent?.entries || (db.ledger || []).filter((e) => (order.transactionIds || []).includes(e.id));
    finance.unspend(db, { entries, backedCents: order.paidBackedCents }, { userId: order.userId, type: 'shop_refund', fromAccount: 'deferred:sale:' + order.id, note: why, actorUserId, idemKey: 'sale:' + order.id + ':refund' });
  }
  order.recognizedCents = 0;
}
// A held sale (see sell) was delivered: it becomes an ordinary delivered sale and is earned.
function completeHeld(db, orderId, nowMs = Date.now()) {
  const order = sales(db).find((o) => o.id === orderId);
  if (!order || order.status !== 'awaiting_delivery') return { error: 'This order is not waiting for delivery.' };
  order.status = 'delivered'; order.deliveredAt = new Date(nowMs).toISOString();
  recognize(db, order, order.paidBackedCents + order.paidCashCents);
  return { ok: true, order };
}
// A held sale could not be delivered: the payment goes back exactly as it came, once.
function releaseHeld(db, orderId, why, actorUserId = null) {
  const order = sales(db).find((o) => o.id === orderId);
  if (!order || order.status !== 'awaiting_delivery') return { error: 'This order is not waiting for delivery.' };
  giveBack(db, order, null, String(why || 'Not delivered').slice(0, 160), actorUserId);
  order.status = 'failed'; order.failedAt = now(); order.failReason = String(why || 'Not delivered').slice(0, 200);
  return { ok: true, order };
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
  // A tax the payment provider collects (as merchant of record) is never added again here.
  const rule = taxRules(db).find((r) => r.country === cc && (r.appliesTo || []).includes(appliesTo) && r.kind !== 'withholding' && !PROVIDER_COLLECTS.has(r.collection));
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
  // A provider whose fees the buyer pays to it directly (NOWPayments: fee paid by user) costs
  // TokenBlox nothing and gets no surcharge (it would charge the buyer twice).
  if (require('./payments').PROVIDERS[provider]?.customerPaysFees) return { estimateCents: 0, surchargeCents: 0, absorbedCents: 0 };
  const s = fa().settings(db);
  const est = feeEstimate(s.providerFees?.[provider], baseCents);
  const cc = (require('./countries').residence(user) || '');
  const surcharge = s.purchaseFeeMode === 'surcharge' && !(s.surchargeBlockedCountries || []).includes(cc);
  return { estimateCents: est, surchargeCents: surcharge ? est : 0, absorbedCents: surcharge ? 0 : est };
}
// Exact integer rounding (half up) of a share of an amount in cents: bps / 10000.
function shareOf(cents, bps) { return Math.floor((cents * bps + 5000) / 10000); }
// What a withdrawal costs and pays. Owner decision: TokenBlox's fee is $2 + 5% of the amount
// (settings withdrawFeeFixedCents / withdrawFeePercent), shown before the player confirms. The
// payout provider's own cost is TokenBlox's (providerCostCents, an estimate until the provider
// reports it); it never reduces the player's payout. Tax withholding applies only where the
// owner entered a rule.
function withdrawalQuote(db, user, cents, provider = null) {
  const s = fa().settings(db);
  const amount = Math.max(0, Math.round(Number(cents)) || 0);
  const tokenbloxFee = Math.min(amount, s.withdrawFeeFixedCents + shareOf(amount, s.withdrawFeePercent * 100));
  const withholding = Math.min(amount - tokenbloxFee, withholdingFor(db, user, amount).cents);
  const providerCost = feeEstimate(s.payoutFees?.[provider || 'default'] || s.payoutFees?.default, amount);
  return { requestedCents: amount, tokenbloxFeeCents: tokenbloxFee, providerFeeCents: 0, providerCostCents: providerCost, withholdingCents: withholding, walletDeductionCents: amount, payoutCents: amount - tokenbloxFee - withholding, netFeeCents: tokenbloxFee - providerCost };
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
// ---------------- claims: who is owed what (finance review, October 2026) ----------------
// Every obligation account in the journal, split per player (directly, or through the records of
// pooled accounts), then non-player earmarks (prizes, budgets, taxes, payables), then whatever no
// record explains. `difference` = obligations − players − earmarks: 0 when every dollar owed is
// explained by a player's claim or an earmark (it equals the unattributed total otherwise). owedToTokenblox (open exposures, unsettled receivables) is outside the journal and
// is only shown next to each claim.
const CLAIM_COLS = ['backedTokens', 'cashAvailable', 'cashHold', 'cashWithdrawal', 'escrow', 'payoutInFlight', 'giftCards', 'paidNotDelivered', 'grantsWaiting'];
function playerClaims(db, nowMs = Date.now()) {
  const finance = require('./finance'), b = journal.balances(db, 'USD'), f = db.finance || {};
  const rows = new Map(), earmarks = {}, unattributed = {};
  const row = (uid) => { if (!rows.has(uid)) rows.set(uid, Object.fromEntries([...CLAIM_COLS, 'owedToTokenblox'].map((k) => [k, 0]))); return rows.get(uid); };
  const loose = (acc, v) => { if (v) unattributed[acc] = (unattributed[acc] || 0) + v; };
  const matches = new Map((db.matches || []).map((x) => [x.id, x]));
  const shop = new Map(sales(db).map((x) => [x.id, x]));
  const orders = new Map((f.orders || []).map((x) => [x.id, x]));
  const grants = new Map((f.grants || []).map((x) => [x.id, x]));
  let m;
  for (const [acc, v0] of Object.entries(b)) {
    const v = -v0; // obligations are negative in the journal
    if (!v || !OBLIGATIONS.some(([, re]) => re.test(acc))) continue;
    if ((m = /^player:(.+):token_backing$/.exec(acc))) row(m[1]).backedTokens += v;
    else if ((m = /^player:(.+):cash:(available|hold|withdrawal)$/.exec(acc))) row(m[1])['cash' + m[2][0].toUpperCase() + m[2].slice(1)] += v;
    else if ((m = /^match:(.+):escrow$/.exec(acc))) {
      let split = 0;
      for (const [uid, st] of Object.entries(matches.get(m[1])?.cashStakes || {})) { const c = Number(st?.totalCents || 0); row(uid).escrow += c; split += c; }
      loose(acc, v - split);
    } else if (acc === 'payout:in_flight') {
      let split = 0;
      for (const w of (f.withdrawals || []).filter((x) => ['processing', 'unknown'].includes(x.status))) { row(w.userId).payoutInFlight += Number(w.amountCents || 0); split += Number(w.amountCents || 0); }
      loose(acc, v - split);
    } else if ((m = /^giftcard:(.+):backing$/.exec(acc))) { const o = orders.get(m[1]); if (o) row(o.userId).giftCards += v; else loose(acc, v); }
    else if ((m = /^deferred:sale:(.+)$/.exec(acc))) { const o = shop.get(m[1]); if (o) row(o.userId).paidNotDelivered += v; else loose(acc, v); }
    else if ((m = /^reserved:grant:(.+)$/.exec(acc))) { const g = grants.get(m[1]); if (g && g.status === 'waiting') row(g.recipientId).grantsWaiting += v; else loose(acc, v); }
    else if (acc.startsWith('reserved:')) earmarks['reserved:' + acc.split(':')[1]] = (earmarks['reserved:' + acc.split(':')[1]] || 0) + v;
    else if (acc.startsWith('tax:')) earmarks.tax = (earmarks.tax || 0) + v;
    else if (acc.startsWith('payable:')) earmarks.payable = (earmarks.payable || 0) + v;
    else loose(acc, v);
  }
  // Owed TO TokenBlox (not in the journal): open exposures and unsettled receivables.
  const payments = require('./payments');
  for (const x of f.exposures || []) { const t = payments.exposureOpenTokens(x); if (t > 0) row(x.userId).owedToTokenblox += finance.backingOf(db, t); }
  // Match receivables are for legacy (unbacked) Tokens: not a dollar debt (review finding, Oct 2026).
  for (const rc of f.receivables || []) if (!rc.settledAt && !rc.matchId && Number(rc.amountCents) > 0) row(rc.userId).owedToTokenblox += finance.backingOf(db, Number(rc.amountCents));
  const out = [...rows.entries()].map(([userId, r]) => { const total = CLAIM_COLS.reduce((a, k) => a + r[k], 0); return { userId, ...r, total, net: total - r.owedToTokenblox }; });
  const sum = (o) => Object.values(o).reduce((a, x) => a + x, 0);
  const playersTotal = out.reduce((a, r) => a + r.total, 0), earmarksTotal = sum(earmarks), unattributedTotal = sum(unattributed);
  const obligationsTotal = position(db, nowMs).obligationsTotal;
  return { rows: out, playersTotal, earmarks, earmarksTotal, unattributed, unattributedTotal, obligationsTotal, difference: obligationsTotal - playersTotal - earmarksTotal };
}
// The pooled accounts must match their records (finance review, October 2026): escrow against the
// match's recorded stakes, payouts in flight against the payouts being sent, Real Money on hold
// against the open holds. Severity high: the owner is alerted; nothing freezes (cash.open closes
// only on a critical issue).
function claimIssues(db) {
  const b = journal.balances(db, 'USD'), f = db.finance || {}, issues = [];
  const ids = new Set();
  for (const mt of db.matches || []) {
    ids.add(mt.id);
    if (mt.prizeCurrency !== 'USD') continue;
    const have = -(b['match:' + mt.id + ':escrow'] || 0);
    const want = mt.cashSettledAt || mt.cashRefundedAt ? 0 : Object.values(mt.cashStakes || {}).reduce((a, x) => a + Number(x?.totalCents || 0), 0);
    if (have !== want) issues.push({ key: 'escrow_mismatch:' + mt.id, severity: 'high', text: 'Cash match ' + mt.id + ' holds ' + usd(have) + ' in escrow but its recorded stakes are ' + usd(want) + '.' });
  }
  for (const [acc, v] of Object.entries(b)) { const mm = /^match:(.+):escrow$/.exec(acc); if (mm && v && !ids.has(mm[1])) issues.push({ key: 'escrow_mismatch:' + mm[1], severity: 'high', text: usd(-v) + ' is in escrow for a match that does not exist (' + mm[1] + ').' }); }
  const inFlight = -(b['payout:in_flight'] || 0);
  const sent = (f.withdrawals || []).filter((x) => ['processing', 'unknown'].includes(x.status)).reduce((a, x) => a + Number(x.amountCents || 0), 0);
  if (inFlight !== sent) issues.push({ key: 'payout_in_flight_mismatch', severity: 'high', text: usd(inFlight) + ' is recorded as payouts in flight but the payouts being sent add up to ' + usd(sent) + '.' });
  const held = new Map(), acct = new Map();
  for (const h of f.cashHolds || []) if (!h.releasedAt) held.set(h.userId, (held.get(h.userId) || 0) + Number(h.amountCents || 0));
  for (const [acc, v] of Object.entries(b)) { const mm = /^player:(.+):cash:hold$/.exec(acc); if (mm && v) acct.set(mm[1], -v); }
  for (const uid of new Set([...held.keys(), ...acct.keys()])) if ((held.get(uid) || 0) !== (acct.get(uid) || 0)) issues.push({ key: 'cash_hold_mismatch:' + uid, severity: 'high', text: 'A player has ' + usd(acct.get(uid) || 0) + ' Real Money on hold but open holds add up to ' + usd(held.get(uid) || 0) + '.' });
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

// ---------------- purchase margins and profitability ----------------
// Margin = actual settlement (what the provider pays TokenBlox after its fees and the taxes it
// keeps) − the Tokens' backing ($1 per Token, owed to the player, never profit) − other costs.
// The owner is told when a price loses money; prices are never changed automatically.
const PROVIDER_COLLECTS = new Set(['provider_included', 'provider_added']);
// Tax inside a tax-inclusive price: price − price / (1 + rate), exact integer, half up.
function includedTax(cents, bps) { const d = 10000 + bps; return cents - Math.floor((cents * 20000 + d) / (2 * d)); }
function alertOwners(db, type, title, text) {
  require('./security').logEvent(db, { type, severity: 'high', detail: text });
  for (const u of db.users || []) if (require('./roles').isOwner(u)) notify(db, u.id, 'security', title, text, '/admin/finance#margins');
}
// Records the real margin of a Token or gift card order once the settlement is known.
function recordOrderMargin(db, order, { settlementCents, source }) {
  if (!['tokens', 'giftcard'].includes(order.kind)) return null;
  const settled = Math.round(Number(settlementCents));
  if (!Number.isSafeInteger(settled)) return null;
  const backing = require('./payments').backingCents(db, order);
  order.margin = { settlementCents: settled, backingCents: backing, marginCents: settled - backing, source, country: order.xsollaDetails?.country || order.buyerCountry || null, at: now() };
  if (order.margin.marginCents < 0 && !order.marginAlertAt) {
    order.marginAlertAt = now();
    alertOwners(db, 'finance_negative_margin', 'A Token sale lost money', 'Order ' + order.id + ' (' + usd(order.priceCents) + ' for ' + money(order.tokens) + (order.margin.country ? ', ' + order.margin.country : '') + '): ' + usd(settled) + ' settled, ' + usd(backing) + ' owed to the player as backing, margin ' + usd(order.margin.marginCents) + '.');
  }
  return order.margin;
}
// Estimated margin of every package in every country where Tokens can be bought (or, before
// any country sells Tokens, in every country with a tax rule plus all the others together).
function marginEstimates(db) {
  const s = fa().settings(db), payments = require('./payments'), countries = require('./countries'), finance = require('./finance');
  // Token sales go through NOWPayments now (Xsolla, PayDo and Plisio were removed, October
  // 2026), and its buyers pay every NOWPayments and network fee themselves (fee paid by user):
  // TokenBlox's own provider cost per sale is nothing.
  const buyerPays = Boolean(require('./payments').PROVIDERS.nowpayments?.customerPaysFees);
  const pf = buyerPays ? null : s.providerFees?.nowpayments || null;
  const selling = countries.COUNTRIES.filter((c) => countries.allowed(db, c.code, 'token_purchase')).map((c) => c.code);
  const rules = taxRules(db).filter((r) => r.kind !== 'withholding' && (r.appliesTo || []).includes('tokens'));
  const groups = rules.filter((r) => !selling.length || selling.includes(r.country)).map((r) => ({ label: countries.NAME.get(r.country) || r.country, countries: [r.country], rule: r }));
  const others = selling.filter((c) => !rules.some((r) => r.country === c));
  if (!selling.length || others.length) groups.push({ label: selling.length ? others.length + ' other countr' + (others.length === 1 ? 'y' : 'ies') + ' (no tax rule entered)' : 'Countries without a tax rule', countries: others, rule: null });
  const missing = [];
  if (!pf && !buyerPays) missing.push('NOWPayments fees (Admin → Finance → Fees, provider "nowpayments")');
  if (!s.refundLossBps) missing.push('expected refunds and chargebacks');
  if (!s.businessTaxBps) missing.push('business tax');
  // No tax rule is never read as "no VAT": those countries are shown without tax and listed here.
  if (!selling.length || others.length) missing.push('VAT / sales tax for ' + (selling.length ? others.length + ' selling countr' + (others.length === 1 ? 'y' : 'ies') : 'countries') + ' without a tax rule (shown as if no tax)');
  const rows = [];
  for (const pkg of payments.packages(db)) for (const g of groups) {
    const price = pkg.priceCents, backing = finance.backingOf(db, pkg.tokens);
    const tax = g.rule && g.rule.collection === 'provider_included' ? includedTax(price, Number(g.rule.basisPoints || 0)) : 0;
    const providerFee = pf ? shareOf(price, Number(pf.percentBps || 0)) + Number(pf.fixedCents || 0) : 0;
    const methodFee = pf ? shareOf(price, Number(pf.methodBps || 0)) : 0;
    const fxFee = pf ? shareOf(price, Number(pf.fxBps || 0)) : 0;
    const settlementFee = pf ? Number(pf.settlementCents || 0) : 0;
    const settlement = price - tax - providerFee - methodFee - fxFee - settlementFee;
    const refunds = shareOf(price, s.refundLossBps);
    const beforeTax = settlement - backing - refunds;
    const businessTax = beforeTax > 0 ? shareOf(beforeTax, s.businessTaxBps) : 0;
    const margin = beforeTax - businessTax;
    rows.push({ packageId: pkg.id, tokens: pkg.tokens, priceCents: price, group: g.label, countries: g.countries, taxCents: tax, taxNote: g.rule ? (g.rule.collection === 'provider_included' ? 'included, kept by the provider' : g.rule.collection === 'provider_added' ? 'added at checkout by the provider' : 'added at checkout by TokenBlox') : 'no rule entered', providerFeeCents: providerFee, methodFeeCents: methodFee, fxFeeCents: fxFee, settlementFeeCents: settlementFee, settlementCents: settlement, backingCents: backing, refundsCents: refunds, businessTaxCents: businessTax, marginCents: margin, loses: margin <= 0 });
  }
  return { rows, missing, sellingCountries: selling.length, losing: rows.filter((r) => r.loses) };
}
// Real margins from settled orders, by country, and what withdrawals earned after provider costs.
function actualMargins(db) {
  const byCountry = new Map();
  for (const o of fin(db).orders || []) {
    if (!o.margin || ['refunded', 'charged_back'].includes(o.status)) continue;
    const k = o.margin.country || '??', g = byCountry.get(k) || { country: k, orders: 0, settlementCents: 0, backingCents: 0, marginCents: 0, losses: 0 };
    g.orders++; g.settlementCents += o.margin.settlementCents; g.backingCents += o.margin.backingCents; g.marginCents += o.margin.marginCents; if (o.margin.marginCents < 0) g.losses++;
    byCountry.set(k, g);
  }
  const done = (fin(db).withdrawals || []).filter((w) => w.status === 'completed' && w.feeModel === 'platform_v1');
  const withdrawals = { count: done.length, feesCents: done.reduce((a, w) => a + Number(w.tokenbloxFeeCents || 0), 0), providerCostsCents: done.reduce((a, w) => a + Number(w.actualFeeCents || 0), 0) };
  withdrawals.netCents = withdrawals.feesCents - withdrawals.providerCostsCents;
  return { countries: [...byCountry.values()].sort((a, b) => b.orders - a.orders), withdrawals };
}
// After the owner changes prices, fees or taxes: tell the owner (once per situation) when a
// package would lose money anywhere Tokens are sold. Nothing is changed automatically.
function checkPriceProfitability(db) {
  const est = marginEstimates(db);
  const sig = est.losing.map((r) => r.packageId + '@' + r.group).sort().join('|');
  const f = fin(db);
  if (sig === (f.lastPriceAlertSig || '')) return est;
  f.lastPriceAlertSig = sig;
  if (est.losing.length) alertOwners(db, 'finance_unprofitable_price', 'A Token price loses money', est.losing.length + ' package/country combination' + (est.losing.length === 1 ? '' : 's') + ' would lose money, for example ' + money(est.losing[0].tokens) + ' for ' + usd(est.losing[0].priceCents) + ' in ' + est.losing[0].group + ' (estimated margin ' + usd(est.losing[0].marginCents) + '). Prices were not changed.');
  return est;
}

module.exports = { shareOf, recordOrderMargin, marginEstimates, actualMargins, alertOwners, checkPriceProfitability, recognizeSale: recognize, OBLIGATIONS, position, playerClaims, claimIssues, CLAIM_COLS, fundingProblem, fundingProblemEach, reservedLeft, reserve, release, releaseShares, reserveProblem, payFromReserve, sales, sell, recognizeDue, refundSale, completeHeld, releaseHeld, cashAvailable, taxRules, taxFor, withholdingFor, purchaseFee, withdrawalQuote, feeEstimate, backingIssues, legacyTotal, ensureLegacyBaseline, legacyIssues, usd };
