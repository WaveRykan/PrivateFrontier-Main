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

// Runs one adjustment's writes. If anything throws half way, everything it may have written is
// put back (ledger, Bonus ledger, finance journal, grants, reservations, receivables, audit,
// notifications), so a failed adjustment changes nothing. Validation happens before this.
// Puts `snap` back into `cur` keeping the existing objects and arrays (so records that callers
// already hold stay the live ones).
function restoreInPlace(cur, snap) {
  if (Array.isArray(snap)) {
    if (!Array.isArray(cur)) return snap;
    cur.length = snap.length;
    for (let i = 0; i < snap.length; i++) cur[i] = restoreInPlace(cur[i], snap[i]);
    return cur;
  }
  if (snap && typeof snap === 'object') {
    if (!cur || typeof cur !== 'object' || Array.isArray(cur)) return snap;
    for (const k of Object.keys(cur)) if (!(k in snap)) delete cur[k];
    for (const k of Object.keys(snap)) cur[k] = restoreInPlace(cur[k], snap[k]);
    return cur;
  }
  return snap;
}
function atomically(db, fn) {
  const lists = ['ledger', 'promoLedger', 'auditLog', 'notifications', 'securityEvents'];
  const lens = Object.fromEntries(lists.map((k) => [k, Array.isArray(db[k]) ? db[k].length : null]));
  const financeBefore = JSON.stringify(db.finance || {});
  try { return fn(); }
  catch (err) {
    for (const k of lists) { if (lens[k] === null) delete db[k]; else db[k].length = lens[k]; }
    db.finance = restoreInPlace(db.finance, JSON.parse(financeBefore));
    return { error: 'The adjustment could not be completed, so nothing was changed (' + String(err.message || err).slice(0, 160) + ').' };
  }
}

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

  if (type === 'bonus' && direction === 'debit' && require('./promo').balance(db, user.id) < amount) return { error: 'Only ' + money(require('./promo').balance(db, user.id)) + ' Bonus Tokens are there. Bonus Tokens never go below zero.' };
  return atomically(db, () => apply(db, owner, user, { type, direction, amount, reasonCode, reasonText, evidence, requestKey, reversesId: clean(body.reversesId, 40) || null }));
}
function apply(db, owner, user, { type, direction, amount, reasonCode, reasonText, evidence, requestKey, reversesId }) {
  const a = { id: id('adj'), userId: user.id, balanceType: type, direction, amountCents: amount, appliedCents: 0, owedCents: 0, reasonCode, reasonText, evidence: evidence || null, byUserId: owner.id, createdAt: now(), requestKey, status: 'done', refs: {}, beforeCents: balanceOf(db, user.id, type), afterCents: null, reversesId, reversedById: null };
  const note = label(REASONS, reasonCode) + ': ' + reasonText;
  if (type === 'bonus') {
    const promo = require('./promo');
    const r = direction === 'credit'
      ? promo.credit(db, { userId: user.id, amountCents: amount, type: 'adjustment', source: { kind: 'adjustment', id: a.id }, idemKey: 'adj:' + a.id, actorUserId: owner.id, note })
      : promo.debit(db, { userId: user.id, amountCents: amount, type: 'adjustment', source: { kind: 'adjustment', id: a.id }, idemKey: 'adj:' + a.id, actorUserId: owner.id, note });
    if (r.error) throw new Error(r.error);
    a.appliedCents = amount; a.refs.promoEntryId = r.entry?.id || null;
  } else if (direction === 'credit') {
    // Backed Tokens or Real Money credit: the existing owner grant (business funds, reserve check,
    // delay and optional second approver for big grants).
    const g = require('./financeAdmin').grant(db, owner, { kind: type === 'cash' ? 'cash' : 'funded_tokens', recipientId: user.id, amount: amount / 100, reason: note.slice(0, 500), reference: 'adjustment:' + a.id });
    if (g.error) throw new Error(g.error);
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
  // Backed and Real-Money credits are grants: the grant tells the player at each step (pending,
  // approved, added, cancelled), and only says "added" once the credit is recorded. Bonus credits
  // and every debit are recorded right here, so the player is told now.
  if (type === 'bonus' || direction === 'debit') {
    const what = type === 'bonus' ? money(amount).replace('Tokens', 'Bonus Tokens') : money(a.appliedCents);
    const owed = a.owedCents ? ' ' + money(a.owedCents) + ' were already spent and are recorded as owed.' : '';
    notify(db, user.id, 'wallet', direction === 'credit' ? 'Balance correction: credit' : 'Balance correction: debit', what + (direction === 'credit' ? ' added' : ' removed') + '.' + owed + ' Reason: ' + label(REASONS, reasonCode) + ' — ' + reasonText + '. You can appeal within ' + APPEAL_DAYS + ' days.', '/wallet/adjustments/' + a.id);
  }
  return { ok: true, adjustment: a };
}

// Keeps a credit adjustment in step with its grant (lib/financeAdmin.js calls this whenever a
// grant finishes, fails, is cancelled or rejected).
function grantChanged(db, grant) {
  const m = String(grant?.reference || '').match(/^adjustment:(adj_[a-f0-9]+)$/);
  const a = m && list(db).find((x) => x.id === m[1] && x.refs?.grantId === grant.id);
  if (!a || a.status !== 'waiting') return null;
  if (grant.status === 'done') { a.status = 'done'; a.appliedCents = a.amountCents; a.afterCents = balanceOf(db, a.userId, a.balanceType); a.completedAt = now(); }
  else if (['cancelled', 'failed'].includes(grant.status)) { a.status = grant.status; a.closedAt = now(); }
  return a;
}

// Undoes an adjustment with the opposite one. Everything is checked before anything changes; a
// refused reversal leaves balances, ledgers, receivables, grants and the audit log untouched.
// Refused when it would take more than the player has (no negative balances, no new debt) and
// for Real Money (deductions are locked). One reversal per adjustment; a resent form (same
// requestKey) gets the first answer back.
function reverse(db, owner, adjId, reason, requestKey) {
  if (!require('./roles').isOwner(owner)) return { error: 'Only the owner can reverse adjustments.' };
  const a = list(db).find((x) => x.id === adjId);
  if (!a) return { error: 'Adjustment not found.' };
  const key = clean(requestKey, 64) || id('rk');
  const again = list(db).find((x) => x.reversesId === a.id && x.requestKey === key);
  if (again) return { ok: true, duplicate: true, adjustment: a, reversal: again };
  if (a.reversedById) return { error: 'Already reversed.' };
  if (a.reversesId) return { error: 'This is already a reversal.' };
  if (a.status === 'waiting') return { error: 'This credit is still waiting (Admin → Finance → Pending): cancel it there instead.' };
  if (a.status !== 'done') return { error: 'Only a completed adjustment can be reversed (this one is ' + a.status + ').' };
  const why = clean(reason, 500);
  if (why.length < 10) return { error: 'Explain the reversal (10 characters or more).' };
  if (a.balanceType === 'cash') return { error: 'Real-Money deductions are not enabled, so a Real-Money credit cannot be reversed here.' };
  const user = (db.users || []).find((u) => u.id === a.userId);
  if (!user) return { error: 'The player no longer exists.' };
  // Taking a credit back needs the whole amount to still be there.
  if (a.direction === 'credit') {
    const have = a.balanceType === 'bonus' ? require('./promo').balance(db, a.userId) : require('./finance').spendable(db, a.userId, ['funded', 'funded_pending']);
    const kind = a.balanceType === 'bonus' ? 'Bonus Tokens' : 'backed Tokens';
    if (have < a.appliedCents) return { error: 'Cannot reverse: the player has only ' + money(have).replace(/Tokens?$/, kind) + ' of the ' + money(a.appliedCents).replace(/Tokens?$/, kind) + ' to take back. Nothing was changed.' };
  }
  return atomically(db, () => {
    let out;
    if (a.balanceType === 'backed' && a.direction === 'debit') {
      // Give back exactly what was taken (same pools, backing returns), and cancel what was owed.
      const finance = require('./finance');
      const entries = (db.ledger || []).filter((e) => (a.refs.entryIds || []).includes(e.id));
      out = { id: id('adj'), userId: a.userId, balanceType: 'backed', direction: 'credit', amountCents: a.appliedCents, appliedCents: a.appliedCents, owedCents: 0, reasonCode: a.reasonCode, reasonText: 'Reversal: ' + why, evidence: a.id, byUserId: owner.id, createdAt: now(), requestKey: key, status: 'done', refs: {}, beforeCents: balanceOf(db, a.userId, 'backed'), afterCents: null, reversesId: a.id, reversedById: null };
      if (entries.length) { const u = finance.unspend(db, { entries, backedCents: a.refs.backedCents || 0 }, { userId: a.userId, type: 'admin_correction_reversal', fromAccount: 'revenue:corrections', note: 'Reversal: ' + why, actorUserId: owner.id, idemKey: 'adj:' + a.id + ':reverse' }); out.refs.ledgerGroupId = u.groupId; }
      for (const rc of receivables(db)) if (rc.adjustmentId === a.id && !rc.settledAt) { rc.settledAt = now(); rc.settledBy = 'reversed'; }
      out.afterCents = balanceOf(db, a.userId, 'backed');
      list(db).push(out);
    } else {
      // Bonus Tokens either way, or a backed credit (validated above: the full amount is there,
      // so nothing is recorded as owed).
      out = apply(db, owner, user, { type: a.balanceType, direction: a.direction === 'credit' ? 'debit' : 'credit', amount: a.appliedCents, reasonCode: a.reasonCode, reasonText: 'Reversal: ' + why, evidence: a.id, requestKey: key, reversesId: a.id }).adjustment;
      if (out.owedCents > 0) throw new Error('the reversal would have left an amount owed');
    }
    a.reversedById = out.id; a.status = 'reversed'; a.reversedAt = now();
    audit(db, { actorUserId: owner.id, action: 'balance_adjustment_reversed', targetType: 'user', targetId: a.userId, after: { adjustmentId: a.id, reversalId: out.id }, reason: why });
    notify(db, a.userId, 'wallet', 'Balance correction reversed', 'A correction on your account was undone: ' + why, '/wallet/adjustments/' + a.id);
    return { ok: true, adjustment: a, reversal: out };
  });
}

function forUser(db, userId) { return list(db).filter((a) => a.userId === userId).slice().reverse(); }
function appealOpen(a, nowMs = Date.now()) { return !a.reversesId && nowMs - Date.parse(a.createdAt) < APPEAL_DAYS * 86400000; }
// The support ticket that appeals this adjustment, if the player opened one.
function appealTicket(db, a) { return (db.supportRequests || []).find((r) => r.userId === a.userId && String(r.details || '').includes(a.id)) || null; }

module.exports = { CONFIRM, APPEAL_DAYS, REASONS, TYPES, label, list, create, reverse, grantChanged, forUser, balanceOf, appealOpen, appealTicket, _test: { atomically } };
