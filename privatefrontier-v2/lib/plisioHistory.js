// Plisio history (Plisio was removed, October 2026: NOWPayments replaced it as the only crypto
// payment provider). Nothing here talks to Plisio, uses a Plisio key or takes a payment: Plisio
// orders, payment events, ledger and journal entries ("provider:plisio:…") stay exactly as they
// were and are read like any other provider's. What is left is the owner's bookkeeping for Plisio
// payments that were still open when it was removed (Admin → Finance → Plisio history; owner +
// two-step code, audited, each once):
//   - record a refund the owner made by hand (the normal refund rules take the Tokens back),
//   - record Plisio's fee for a payment whose fee was unclear,
//   - settle a confirmed payment once its money was withdrawn from Plisio to TokenBlox's wallet,
//   - record money owed back to a payer as returned.
// An unpaid Plisio order says checkout is discontinued (payments.RETIRED / discontinued).
const REFUNDABLE = ['captured', 'settled', 'cleared', 'dispute_won'];
const OWED_KINDS = { overpaid: 'paid more than the invoice', partial: 'the invoice ended with only part paid', late: 'paid after the order had ended', extra: 'paid again after the order was paid', other_invoice: 'paid to another Plisio invoice for this order', review: 'paid, but it could not be confirmed for the order' };
const COINS = { BTC: { label: 'Bitcoin (BTC)', psys: 'BTC', network: 'Bitcoin network' }, USDT: { label: 'Tether (USDT)', psys: 'USDT', network: 'Ethereum network (ERC-20)' } };
const isOwner = (u) => Boolean(u) && require('./roles').isOwner(u);
const cleanReason = (r) => String(r || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
function coin(id) { return COINS[String(id || '').toUpperCase()] || null; }
function owedOf(order) { return Array.isArray(order?.plisio?.owedBack) ? order.plisio.owedBack : []; }
function plisioOrder(db, orderId) { return (db.finance?.orders || []).find((x) => x.id === orderId && x.provider === 'plisio' && x.plisio?.txnId) || null; }
function ownerAudit(db, actor, action, o, why, before, after) {
  require('./store').audit(db, { actorUserId: actor.id, action: 'finance_plisio_' + action, targetType: 'order', targetId: o.id, reason: why, before, after });
  require('./security').logEvent(db, { type: 'finance_plisio_' + action, severity: 'high', userId: o.userId, detail: '@' + actor.username + ' ' + action.replace(/_/g, ' ') + ' for order ' + o.id + ': ' + why });
}
// A refund the owner made by hand (in Plisio before it was removed, or from TokenBlox's wallet),
// for the order's full total, through the same refund path as every provider. Once per order.
function recordManualRefund(db, actor, orderId, reason, nowMs = Date.now()) {
  if (!isOwner(actor)) return { error: 'Only the owner can record a Plisio refund.' };
  const o = plisioOrder(db, orderId);
  if (!o) return { error: 'Plisio order not found.' };
  if (o.status === 'refunded') return { error: 'This refund is already recorded.' };
  if (!REFUNDABLE.includes(o.status)) return { error: 'Only a paid Plisio order can be refunded (this one is ' + o.status + ').' };
  const why = cleanReason(reason);
  if (why.length < 10) return { error: 'Write what you refunded and how (at least 10 characters).' };
  const before = { status: o.status, settledAt: o.settledAt || null };
  const r = require('./payments').applyVerified(db, 'plisio', { provider: 'plisio', eventId: 'plisio:' + o.plisio.txnId + ':refunded', type: 'refunded', orderId: o.id, txnId: o.plisio.txnId, amountCents: Number(o.totalCents || o.priceCents), currency: 'USD', feeCents: 0 }, nowMs);
  if (!r.applied) return { error: r.duplicate ? 'This refund is already recorded.' : 'The refund could not be recorded: ' + String(r.error || 'refused') };
  o.plisio.manualRefund = { at: new Date(nowMs).toISOString(), byUserId: actor.id, reason: why.slice(0, 300) };
  const x = (db.finance.exposures || []).find((e) => e.orderId === o.id);
  ownerAudit(db, actor, 'manual_refund', o, why, before, { status: o.status, owedTokens: x ? x.tokens : 0 });
  return { ok: true, order: o, exposure: x || null };
}
// Plisio's commission for a confirmed payment whose figures were unclear (fee "unknown"), as the
// owner read it in Plisio: TokenBlox's cost in dollars. Booked once out of clearing.
function resolveFee(db, actor, orderId, feeDollars, reason, nowMs = Date.now()) {
  if (!isOwner(actor)) return { error: 'Only the owner can record a Plisio fee.' };
  const o = plisioOrder(db, orderId);
  if (!o || o.status !== 'captured') return { error: 'That Plisio payment is not waiting to settle.' };
  if (o.plisio.fee?.status === 'ok') return { error: 'This payment\'s fee is already recorded.' };
  const total = Number(o.totalCents || o.priceCents), raw = String(feeDollars ?? '').trim();
  const cents = /^\d+(\.\d{1,2})?$/.test(raw) ? Math.round(Number(raw) * 100) : NaN;
  if (!Number.isSafeInteger(cents) || cents < 0 || cents >= total) return { error: 'Enter TokenBlox\'s part of Plisio\'s fee in dollars, from 0 up to less than the order total.' };
  const why = cleanReason(reason);
  if (why.length < 10) return { error: 'Write where the figure comes from (at least 10 characters).' };
  const before = { fee: o.plisio.fee || null };
  const booked = (db.finance?.journal || []).find((e) => e.idemKey === 'order:' + o.id + ':fee');
  if (booked) { const amt = (booked.lines || []).find((l) => l.account === 'expense:provider_fees')?.amount || 0; if (amt !== cents) return { error: 'A fee of ' + (amt / 100).toFixed(2) + ' USD is already booked for this payment; enter that figure.' }; }
  else if (cents > 0) require('./journal').post(db, { kind: 'payment_fee', idemKey: 'order:' + o.id + ':fee', refs: { orderId: o.id, provider: 'plisio' }, lines: [{ account: 'expense:provider_fees', currency: 'USD', amount: cents }, { account: 'provider:plisio:clearing', currency: 'USD', amount: -cents }] });
  o.plisio.fee = { status: 'ok', payer: cents > 0 ? 'shop' : 'client_or_none', feeCents: cents, buyerFeeCents: null, source: 'owner', invoiceSum: o.plisio.fee?.invoiceSum || null, at: new Date(nowMs).toISOString(), byUserId: actor.id };
  o.feeBookedCents = cents;
  o.feeCents = cents;
  require('./economy').recordOrderMargin(db, o, { settlementCents: total - cents - Number(o.taxCents || 0), source: 'plisio_owner_fee' });
  ownerAudit(db, actor, 'fee_recorded', o, why, before, { feeCents: cents });
  return { ok: true, order: o };
}
// A confirmed Plisio payment that had not settled when Plisio was removed: the owner withdrew its
// money from Plisio to TokenBlox's wallet and settles it (the fee must be known first). Its Tokens
// then become usable after the clearing window, as for any provider.
function settleWithdrawn(db, actor, orderId, reason, nowMs = Date.now()) {
  if (!isOwner(actor)) return { error: 'Only the owner can settle a Plisio payment.' };
  const o = plisioOrder(db, orderId);
  if (!o || o.status !== 'captured' || o.settledAt) return { error: 'That Plisio payment is not waiting to settle.' };
  if (o.plisio.fee?.status !== 'ok') return { error: 'Record Plisio\'s fee for this payment first.' };
  const why = cleanReason(reason);
  if (why.length < 10) return { error: 'Write where the money went (at least 10 characters).' };
  const n = Number(o.plisio.settleAttempt || 0);
  const r = require('./payments').applyVerified(db, 'plisio', { provider: 'plisio', eventId: 'plisio:' + o.plisio.txnId + ':settled' + (n ? ':' + n : ''), type: 'settled', orderId: o.id, txnId: o.plisio.txnId, amountCents: Number(o.totalCents || o.priceCents), currency: 'USD', feeCents: Number(o.feeBookedCents || 0) }, nowMs);
  if (!r.applied) return { error: r.duplicate ? 'This payment is already settled.' : 'It could not be settled: ' + String(r.error || 'refused') };
  o.plisio.withdrawnConfirmed = { at: new Date(nowMs).toISOString(), byUserId: actor.id, reason: why.slice(0, 300) };
  delete o.plisio.settleBlocked; delete o.plisio.review;
  require('./payments').clearDue(db, nowMs);
  ownerAudit(db, actor, 'settled_after_removal', o, why, { status: 'captured' }, { status: o.status, settledAt: o.settledAt });
  return { ok: true, order: o };
}
// Money owed back to a payer returned by hand. Nothing in the books changes. Once only.
function recordOwedReturned(db, actor, orderId, owedId, txid, reason, nowMs = Date.now()) {
  if (!isOwner(actor)) return { error: 'Only the owner can record a returned payment.' };
  const o = plisioOrder(db, orderId), x = o ? owedOf(o).find((y) => y.id === owedId) : null;
  if (!x) return { error: 'That amount owed back was not found.' };
  if (x.status !== 'open') return { error: 'This amount is already ' + x.status + '.' };
  const tx = String(txid || '').trim();
  const okTx = x.coin === 'BTC' ? /^[0-9a-fA-F]{64}$/.test(tx) : x.coin === 'USDT' ? /^0x[0-9a-fA-F]{64}$/.test(tx) : /^(0x)?[0-9a-fA-F]{64}$/.test(tx);
  if (!okTx) return { error: x.coin === 'BTC' ? 'Enter the Bitcoin transaction id of the return (64 characters).' : 'Enter the transaction hash of the return (0x and 64 characters).' };
  const why = cleanReason(reason);
  if (why.length < 10) return { error: 'Write what you returned and to which address (at least 10 characters).' };
  const before = { owedId: x.id, status: x.status };
  x.status = 'returned';
  x.returned = { at: new Date(nowMs).toISOString(), byUserId: actor.id, txid: tx.toLowerCase(), reason: why.slice(0, 300) };
  ownerAudit(db, actor, 'owed_returned', o, why, before, { owedId: x.id, status: x.status, coin: x.coin, amount: x.amount, txid: x.returned.txid });
  return { ok: true, order: o, owed: x };
}
// For Admin → Finance → Plisio history: what is still open from Plisio.
function view(db) {
  const all = (db.finance?.orders || []).filter((o) => o.provider === 'plisio');
  const unsettled = all.filter((o) => o.status === 'captured' && !o.settledAt && o.plisio?.txnId);
  const unpaid = all.filter((o) => o.status === 'created');
  const refundable = all.filter((o) => REFUNDABLE.includes(o.status) && o.plisio?.txnId).slice(-50).reverse();
  const owedAll = all.flatMap((o) => owedOf(o).map((x) => ({ order: o, owed: x })));
  const owedOpen = owedAll.filter((r) => r.owed.status === 'open');
  const owedDone = owedAll.filter((r) => r.owed.status !== 'open').slice(-20).reverse();
  const journal = require('./journal');
  return { count: all.length, unsettled, unpaid, refundable, owedOpen, owedDone, clearingCents: journal.balance(db, 'provider:plisio:clearing'), settledCents: journal.balance(db, 'provider:plisio:settled') };
}

module.exports = { REFUNDABLE, OWED_KINDS, coin, owedOf, recordManualRefund, resolveFee, settleWithdrawn, recordOwedReturned, view };
