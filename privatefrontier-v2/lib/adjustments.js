// Reason-based balance adjustments (owner decision 13, docs/discord/PROGRESS.md). Owner only,
// behind a fresh two-step code (Admin → Finance routes), with a typed confirmation sentence and a
// one-time request key. Every adjustment keeps the balance before and after, the reason,
// evidence, who and when, and the ledger/journal records it wrote. A written reason alone never
// allows taking money from outside TokenBlox: nothing here touches a bank, card or wallet.
//
//   Bonus Tokens   credit and debit (never below zero).
//   Backed Tokens  credit = an owner grant from business funds (existing grant rules: delay and
//                  second approver for big amounts); debit = takes what the player still has
//                  unlocked, the backing goes back to TokenBlox (revenue:corrections), and the rest
//                  is recorded as owed (db.finance.receivables). Never a negative balance.
//   Real Money     credit = an owner cash grant (only while real money is on); debit is LOCKED
//                  until the owner approves exact rules (not enabled).
// The player is told, sees the adjustment in the wallet and can appeal for 30 days through a
// support ticket. Reversal writes the opposite adjustment and is refused when it would push a
// balance below zero.
const { id, now, audit, notify, money } = require('./store');

const CONFIRM = 'I confirm this balance adjustment is correct';
const APPEAL_DAYS = 30;
const REASONS = [
  ['duplicate_credit', 'Duplicate credit'],
  ['incorrect_prize', 'Incorrect prize award'],
  ['fraud_credit', 'Confirmed fraud-related credit'],
  ['payment_reversal', 'Documented payment reversal'],
  ['chargeback_correction', 'Chargeback correction'],
  ['refund_correction', 'Refund correction'],
  ['accounting_mistake', 'Accounting mistake'],
  ['platform_rule', 'Applicable disclosed platform rule']
];
const TYPES = [['bonus', 'Bonus Tokens'], ['backed', 'Backed Tokens'], ['cash', 'Real Money (USD)']];
const label = (list, k) => (list.find(([x]) => x === k) || [k, k])[1];
const fin = (db) => require('./financeAdmin').ensure(db);
function list(db) { const f = fin(db); f.adjustments = Array.isArray(f.adjustments) ? f.adjustments : []; return f.adjustments; }
function receivables(db) { const f = fin(db); f.receivables = Array.isArray(f.receivables) ? f.receivables : []; return f.receivables; }
const clean = (v, max) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);

// Current balances of one type, from the authoritative records.
function balanceOf(db, userId, type) {
  if (type === 'bonus') return require('./promo').balance(db, userId);
  if (type === 'backed') return require('./finance').spendable(db, userId, ['funded', 'funded_pending']);
  if (type === 'cash') return require('./economy').cashAvailable(db, userId);
  return 0;
}

function create(db, owner, body) {
  const roles = require('./roles');
  if (!roles.isOwner(owner)) return { error: 'Only the owner can adjust balances.' };
  const requestKey = clean(body.requestKey, 64);
  if (!requestKey) return { error: 'Reload the page and try again.' };
  const done = list(db).find((a) => a.requestKey === requestKey);
  if (done) return { ok: true, duplicate: true, adjustment: done };
  const user = (db.users || []).find((u) => u.id === clean(body.userId, 64));
  if (!user) return { error: 'Choose the player.' };
  if (user.id === owner.id) return { error: 'You cannot adjust your own balance.' };
  const type = TYPES.some(([k]) => k === body.balanceType) ? body.balanceType : null;
  if (!type) return { error: 'Choose the balance type.' };
  const direction = body.direction === 'debit' ? 'debit' : body.direction === 'credit' ? 'credit' : null;
  if (!direction) return { error: 'Choose credit or debit.' };
  const amount = Math.round(Number(body.amount) * 100);
  if (!Number.isSafeInteger(amount) || amount <= 0 || amount > 100000000) return { error: 'Enter an amount above 0.' };
  const reasonCode = REASONS.some(([k]) => k === body.reasonCode) ? body.reasonCode : null;
  if (!reasonCode) return { error: 'Choose the reason.' };
  const reasonText = clean(body.reasonText, 500);
  if (reasonText.length < 10) return { error: 'Explain the reason (10 characters or more).' };
  const evidence = clean(body.evidence, 300);
  if (['fraud_credit', 'payment_reversal', 'chargeback_correction', 'refund_correction', 'duplicate_credit'].includes(reasonCode) && evidence.length < 3) return { error: 'Add the supporting evidence or reference for this reason.' };
  if (clean(body.confirm, 80) !== CONFIRM) return { error: 'Type the confirmation sentence exactly: ' + CONFIRM };
  if (type === 'cash' && direction === 'debit') return { error: 'Real-Money deductions are not enabled. They stay locked until exact rules are approved.' };

  const a = { id: id('adj'), userId: user.id, balanceType: type, direction, amountCents: amount, appliedCents: 0, owedCents: 0, reasonCode, reasonText, evidence: evidence || null, byUserId: owner.id, createdAt: now(), requestKey, status: 'done', refs: {}, beforeCents: balanceOf(db, user.id, type), afterCents: null, reversesId: clean(body.reversesId, 40) || null, reversedById: null };
  const note = label(REASONS, reasonCode) + ': ' + reasonText;
  if (type === 'bonus') {
    const promo = require('./promo');
    if (direction === 'debit' && promo.balance(db, user.id) < amount) return { error: 'Only ' + money(promo.balance(db, user.id)) + ' Bonus Tokens are there. Bonus Tokens never go below zero.' };
    const r = direction === 'credit'
      ? promo.credit(db, { userId: user.id, amountCents: amount, type: 'adjustment', source: { kind: 'adjustment', id: a.id }, idemKey: 'adj:' + a.id, actorUserId: owner.id, note })
      : promo.debit(db, { userId: user.id, amountCents: amount, type: 'adjustment', source: { kind: 'adjustment', id: a.id }, idemKey: 'adj:' + a.id, actorUserId: owner.id, note });
    if (r.error) return { error: r.error };
    a.appliedCents = amount; a.refs.promoEntryId = r.entry?.id || null;
  } else if (direction === 'credit') {
    // Backed Tokens or Real Money credit: the existing owner grant (business funds, reserve check,
    // delay and optional second approver for big grants).
    const g = require('./financeAdmin').grant(db, owner, { kind: type === 'cash' ? 'cash' : 'funded_tokens', recipientId: user.id, amount: amount / 100, reason: note.slice(0, 500), reference: 'adjustment:' + a.id });
    if (g.error) return { error: g.error };
    a.refs.grantId = g.grant.id; a.status = g.grant.status === 'waiting' ? 'waiting' : 'done'; a.appliedCents = a.status === 'done' ? amount : 0;
  } else {
    // Backed Tokens debit: only what the player still has unlocked; the rest is recorded as owed.
    const finance = require('./finance');
    const available = finance.spendable(db, user.id, ['funded', 'funded_pending']);
    const take = Math.min(available, amount);
    if (take > 0) {
      const spent = finance.spend(db, { userId: user.id, amountCents: take, type: 'admin_correction', toAccount: 'revenue:corrections', order: ['funded', 'funded_pending'], note, actorUserId: owner.id, refs: { adjustmentId: a.id }, idemKey: 'adj:' + a.id });
      a.refs.ledgerGroupId = spent.groupId; a.refs.entryIds = spent.entries.map((e) => e.id); a.refs.backedCents = spent.backedCents;
    }
    a.appliedCents = take; a.owedCents = amount - take;
    if (a.owedCents > 0) receivables(db).push({ id: id('rcv'), userId: user.id, amountCents: a.owedCents, adjustmentId: a.id, reason: note.slice(0, 300), createdAt: now(), settledAt: null });
  }
  a.afterCents = balanceOf(db, user.id, type);
  list(db).push(a);
  audit(db, { actorUserId: owner.id, action: 'balance_adjusted', targetType: 'user', targetId: user.id, after: { adjustmentId: a.id, type, direction, amountCents: amount, appliedCents: a.appliedCents, owedCents: a.owedCents, beforeCents: a.beforeCents, afterCents: a.afterCents, status: a.status }, reason: note });
  const what = type === 'bonus' ? money(amount).replace('Tokens', 'Bonus Tokens') : type === 'cash' ? '$' + (amount / 100).toFixed(2) + ' Real Money' : money(amount);
  notify(db, user.id, 'wallet', direction === 'credit' ? 'Balance correction: credit' : 'Balance correction: debit', what + (direction === 'credit' ? ' added' : ' removed') + '. Reason: ' + label(REASONS, reasonCode) + ' — ' + reasonText + '. You can appeal within ' + APPEAL_DAYS + ' days.', '/wallet/adjustments/' + a.id);
  return { ok: true, adjustment: a };
}

// Undoes an adjustment with the opposite one. Refused when it would take more than the player
// has (no negative balances) and for Real Money (deductions are locked).
function reverse(db, owner, adjId, reason, requestKey) {
  const a = list(db).find((x) => x.id === adjId);
  if (!a) return { error: 'Adjustment not found.' };
  if (a.reversedById) return { error: 'Already reversed.' };
  if (a.reversesId) return { error: 'This is already a reversal.' };
  if (a.status === 'waiting') return { error: 'This credit is still waiting (Admin → Finance → Pending): cancel it there instead.' };
  const why = clean(reason, 500);
  if (why.length < 10) return { error: 'Explain the reversal (10 characters or more).' };
  if (a.balanceType === 'cash') return { error: 'Real-Money deductions are not enabled, so a Real-Money credit cannot be reversed here.' };
  let r;
  if (a.balanceType === 'backed' && a.direction === 'debit') {
    // Give back exactly what was taken (same pools, backing returns), and cancel what was owed.
    const finance = require('./finance');
    const entries = (db.ledger || []).filter((e) => (a.refs.entryIds || []).includes(e.id));
    const out = { id: id('adj'), userId: a.userId, balanceType: 'backed', direction: 'credit', amountCents: a.appliedCents, appliedCents: a.appliedCents, owedCents: 0, reasonCode: a.reasonCode, reasonText: 'Reversal: ' + why, evidence: a.id, byUserId: owner.id, createdAt: now(), requestKey: clean(requestKey, 64) || id('rk'), status: 'done', refs: {}, beforeCents: balanceOf(db, a.userId, 'backed'), afterCents: null, reversesId: a.id, reversedById: null };
    if (entries.length) { const u = finance.unspend(db, { entries, backedCents: a.refs.backedCents || 0 }, { userId: a.userId, type: 'admin_correction_reversal', fromAccount: 'revenue:corrections', note: 'Reversal: ' + why, actorUserId: owner.id, idemKey: 'adj:' + a.id + ':reverse' }); out.refs.ledgerGroupId = u.groupId; }
    for (const rc of receivables(db)) if (rc.adjustmentId === a.id && !rc.settledAt) { rc.settledAt = now(); rc.settledBy = 'reversed'; }
    out.afterCents = balanceOf(db, a.userId, 'backed');
    list(db).push(out); r = { ok: true, adjustment: out };
  } else {
    r = create(db, owner, { requestKey: clean(requestKey, 64) || id('rk'), userId: a.userId, balanceType: a.balanceType, direction: a.direction === 'credit' ? 'debit' : 'credit', amount: a.appliedCents / 100, reasonCode: a.reasonCode, reasonText: 'Reversal: ' + why, evidence: a.id, confirm: CONFIRM, reversesId: a.id });
    if (r.error) return { error: r.error.replace('Only', 'Cannot reverse: only') };
    if (a.balanceType === 'backed' && r.adjustment.owedCents > 0) {
      // Reversing a backed credit must not leave a debt behind: undo it fully or not at all.
      return { error: 'Cannot reverse: the player no longer has the Tokens.' };
    }
  }
  a.reversedById = r.adjustment.id; a.status = 'reversed'; a.reversedAt = now();
  audit(db, { actorUserId: owner.id, action: 'balance_adjustment_reversed', targetType: 'user', targetId: a.userId, after: { adjustmentId: a.id, reversalId: r.adjustment.id }, reason: why });
  notify(db, a.userId, 'wallet', 'Balance correction reversed', 'A correction on your account was undone: ' + why, '/wallet/adjustments/' + a.id);
  return { ok: true, adjustment: a, reversal: r.adjustment };
}

function forUser(db, userId) { return list(db).filter((a) => a.userId === userId).slice().reverse(); }
function appealOpen(a, nowMs = Date.now()) { return !a.reversesId && nowMs - Date.parse(a.createdAt) < APPEAL_DAYS * 86400000; }
// The support ticket that appeals this adjustment, if the player opened one.
function appealTicket(db, a) { return (db.supportRequests || []).find((r) => r.userId === a.userId && String(r.details || '').includes(a.id)) || null; }

module.exports = { CONFIRM, APPEAL_DAYS, REASONS, TYPES, label, list, create, reverse, forUser, balanceOf, appealOpen, appealTicket };
