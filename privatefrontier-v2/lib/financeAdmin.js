// Admin → Finance (phase F3): financial settings, the real-money master switch, owner grants,
// staff promotional budgets and delayed high-value actions.
//
// Hard rules (docs/financial/FINANCIAL_SYSTEM.md sections 6, 10, 14):
//   - Every change here needs the owner with a two-step code confirmed in the last few minutes.
//   - Token grants are promotional. Paid (funded) Tokens and Real Money can only be granted
//     from a verified funding source with enough money left. No such source can be typed in by
//     hand: they are created by verified payments (phase F4). Without one, the grant is refused.
//   - Big funded or Real Money grants wait (default 24 hours) and can be cancelled meanwhile.
//   - Real money cannot be switched on until every launch condition is met.
const { id, now, money, audit, notify, appendLedger } = require('./store');

const DEFAULTS = {
  realMoneyEnabled: false,
  emergencyPause: false,
  tokensPerUsd: 1,             // owner decision: 1 Token = $1; locked once the first paid Token exists
  rateLockedAt: null,
  withdrawMinCents: 2000,
  withdrawMaxCents: 10000,
  withdrawPerDayCount: 1,
  withdrawPerDayCents: 10000,
  withdrawPerWeekCents: 30000,
  withdrawPerMonthCents: 100000,
  withdrawMaxPending: 1,
  newAccountWaitDays: 7,
  destinationCooldownHours: 72,
  clearingDays: 7,
  winnerHoldDays: 3,
  reserveMinPercent: 120,
  chargebackReservePercent: 10,
  cashFeePercent: 10,
  delayThresholdCents: 10000,  // $100 of paid or Real Money value
  delayHours: 24,
  withdrawFeeCents: 0,          // TokenBlox's own withdrawal fee (owner decision: 0%)
  secondApproverIds: [],        // optional independent approvers (none chosen yet)
  mfaWindowMinutes: 10,
  promoGrantMaxCents: 1000000, // 10,000 Tokens per owner promo grant
  staffBudgets: {},
  legalApprovedAt: null,
  legalApprovedBy: null,
  legalNote: ''
};

// [key, label, min, max, unit] for the numeric settings form. Money is entered in dollars or
// Tokens and stored in cents.
const NUMERIC = [
  ['withdrawMinCents', 'Minimum withdrawal', 100, 100000, 'usd'],
  ['withdrawMaxCents', 'Maximum per withdrawal', 100, 1000000, 'usd'],
  ['withdrawPerDayCount', 'Withdrawals per 24 hours', 1, 50, 'count'],
  ['withdrawPerDayCents', 'Withdrawal total per day', 100, 10000000, 'usd'],
  ['withdrawPerWeekCents', 'Withdrawal total per week', 100, 10000000, 'usd'],
  ['withdrawPerMonthCents', 'Withdrawal total per month', 100, 10000000, 'usd'],
  ['withdrawMaxPending', 'Pending withdrawals per player', 1, 10, 'count'],
  ['newAccountWaitDays', 'Days before a new account can withdraw', 7, 90, 'days'],
  ['destinationCooldownHours', 'Hours after a payout method change', 72, 720, 'hours'],
  ['clearingDays', 'Days before paid Tokens clear', 7, 60, 'days'],
  ['winnerHoldDays', 'Days new winnings stay on hold', 3, 30, 'days'],
  ['reserveMinPercent', 'Minimum reserve coverage', 120, 300, 'percent'],
  ['chargebackReservePercent', 'Chargeback reserve', 0, 100, 'percent'],
  ['cashFeePercent', 'Cash-match platform fee', 0, 30, 'percent'],
  ['delayThresholdCents', 'Delay grants from', 100, 10000000, 'usd'],
  ['delayHours', 'Delay length', 24, 168, 'hours'],
  ['mfaWindowMinutes', 'Minutes a two-step code stays valid', 1, 30, 'minutes'],
  ['promoGrantMaxCents', 'Largest owner promo grant', 100, 100000000, 'tokens']
];

function ensure(db) {
  db.finance = db.finance && typeof db.finance === 'object' ? db.finance : {};
  for (const k of ['grants', 'pendingActions', 'fundingSources', 'journal']) if (!Array.isArray(db.finance[k])) db.finance[k] = [];
  return db.finance;
}
// Settings with the defaults filled in. The owner's minimums (and the fixed Token price) are
// enforced here too, so a lower value can never take effect even if one were saved.
const FLOORS = { clearingDays: 7, winnerHoldDays: 3, newAccountWaitDays: 7, destinationCooldownHours: 72, reserveMinPercent: 120, delayHours: 24 };
function settings(db) {
  const s = { ...DEFAULTS, ...(db.settings?.finance || {}), staffBudgets: { ...(db.settings?.finance?.staffBudgets || {}) } };
  for (const [k, min] of Object.entries(FLOORS)) s[k] = Math.max(min, Number(s[k]) || 0);
  if (!Number(s.tokensPerUsd)) s.tokensPerUsd = DEFAULTS.tokensPerUsd;
  s.withdrawFeeCents = 0; // a TokenBlox withdrawal fee needs a separate owner decision
  s.secondApproverIds = Array.isArray(s.secondApproverIds) ? s.secondApproverIds : [];
  return s;
}
function paidTokensExist(db) { return (db.ledger || []).some((e) => e.pool && e.pool !== 'promo'); }

// What must be true before real money can be switched on. All false today on purpose.
function launchChecklist(db) {
  const s = settings(db);
  const providers = require('./payments');
  return [
    ['legal', 'A lawyer approved real-money play for the allowed countries (owner records the approval)', Boolean(s.legalApprovedAt)],
    ['rate', 'The Token price is set (Tokens per $1)', Number(s.tokensPerUsd) > 0],
    ['payments', 'A payment provider approved TokenBlox in writing and is connected', providers.liveProviderConfigured()],
    ['payouts', 'A payout provider is connected (withdrawals)', providers.payoutProviderConfigured()],
    ['kyc', 'Identity and sanctions checks are connected', providers.kycProviderConfigured()],
    ['countries', 'At least one country allows cash play (Admin → Countries)', anyCashCountry(db)],
    ['storage', 'Finance data is committed to PostgreSQL first and the database is in sync', (() => { const st = require('./financeStore').status(); return st.enabled && st.ok; })()],
    ['mfa', 'The owner uses two-step codes', (db.users || []).some((u) => require('./roles').isOwner(u) && require('./mfa').enabled(u))]
  ].map(([key, label, ok]) => ({ key, label, ok }));
}
function anyCashCountry(db) {
  try { return Boolean(require('./countries').anyCashCountry(db)); } catch { return false; }
}
function realMoneyActive(db) {
  const s = settings(db);
  return Boolean(s.realMoneyEnabled && !s.emergencyPause && launchChecklist(db).every((c) => c.ok));
}

function parseSettings(db, body) {
  const s = settings(db), next = {}, errors = [];
  for (const [key, label, min, max, unit] of NUMERIC) {
    if (body[key] === undefined || body[key] === '') continue;
    const raw = Number(body[key]);
    const value = ['usd', 'tokens'].includes(unit) ? Math.round(raw * 100) : Math.round(raw);
    const shownMin = ['usd', 'tokens'].includes(unit) ? min / 100 : min, shownMax = ['usd', 'tokens'].includes(unit) ? max / 100 : max;
    if (!Number.isFinite(raw) || value < min || value > max) errors.push(label + ' must be between ' + shownMin + ' and ' + shownMax + '.');
    else next[key] = value;
  }
  const merged = { ...s, ...next };
  if (merged.withdrawMinCents > merged.withdrawMaxCents) errors.push('The minimum withdrawal cannot be above the maximum.');
  if (body.tokensPerUsd !== undefined && body.tokensPerUsd !== '') {
    const rate = Number(body.tokensPerUsd);
    if (s.rateLockedAt && rate !== Number(s.tokensPerUsd)) errors.push('The Token price is locked because paid Tokens exist. Changing it needs a reviewed migration.');
    else if (!Number.isInteger(rate) || rate < 1 || rate > 1000) errors.push('Tokens per $1 must be a whole number from 1 to 1000.');
    else next.tokensPerUsd = rate;
  }
  return { errors, next };
}

// Owner saves settings (route checks owner + fresh code first).
function saveSettings(db, owner, body) {
  const { errors, next } = parseSettings(db, body);
  if (errors.length) return { error: errors.join(' ') };
  const before = settings(db);
  if (body.realMoneyEnabled !== undefined) {
    const want = body.realMoneyEnabled === '1';
    if (want && !launchChecklist(db).every((c) => c.ok)) return { error: 'Real money cannot be switched on yet: every launch condition must be met first.' };
    next.realMoneyEnabled = want;
  }
  if (paidTokensExist(db) && !before.rateLockedAt) next.rateLockedAt = now();
  db.settings.finance = { ...(db.settings.finance || {}), ...next };
  audit(db, { actorUserId: owner.id, action: 'finance_settings_updated', targetType: 'settings', targetId: 'finance', before, after: settings(db) });
  return { ok: true };
}

function setEmergencyPause(db, owner, paused, reason) {
  const r = String(reason || '').trim().slice(0, 300);
  if (r.length < 5) return { error: 'Write a short reason (5 characters or more).' };
  db.settings.finance = { ...(db.settings.finance || {}), emergencyPause: Boolean(paused) };
  audit(db, { actorUserId: owner.id, action: paused ? 'finance_emergency_pause' : 'finance_emergency_resume', targetType: 'settings', targetId: 'finance', reason: r });
  require('./security').logEvent(db, { type: paused ? 'finance_paused' : 'finance_resumed', severity: 'high', userId: owner.id, detail: '@' + owner.username + (paused ? ' paused' : ' resumed') + ' new real-money activity: ' + r });
  return { ok: true };
}

function recordLegalApproval(db, owner, note) {
  const n = String(note || '').trim().slice(0, 500);
  if (n.length < 20) return { error: 'Describe the legal approval (who approved it, for which countries, date): at least 20 characters.' };
  db.settings.finance = { ...(db.settings.finance || {}), legalApprovedAt: now(), legalApprovedBy: owner.id, legalNote: n };
  audit(db, { actorUserId: owner.id, action: 'finance_legal_recorded', targetType: 'settings', targetId: 'finance', after: { note: n } });
  return { ok: true };
}

// ---- funding sources (filled by verified payments in phase F4) ----
function fundingSources(db) { return (ensure(db).fundingSources || []).filter((f) => f.verifiedAt && !f.revokedAt); }
function fundingLeft(db, source) {
  const used = ensure(db).grants.filter((g) => g.fundingSourceId === source.id && ['done', 'waiting'].includes(g.status)).reduce((s, g) => s + g.valueCents, 0);
  return Math.max(0, Number(source.amountCents || 0) - used);
}

// ---- staff promotional budgets ----
function setStaffBudget(db, owner, staff, dailyTokens, monthlyTokens) {
  const daily = Math.round(Number(dailyTokens) * 100), monthly = Math.round(Number(monthlyTokens) * 100);
  if (!Number.isInteger(daily) || !Number.isInteger(monthly) || daily < 0 || monthly < 0 || daily > 100000000 || monthly > 1000000000) return { error: 'Budgets are whole or decimal Token amounts from 0.' };
  if (monthly && daily > monthly) return { error: 'The daily budget cannot be above the monthly one.' };
  const s = settings(db);
  const before = s.staffBudgets[staff.id] || null;
  db.settings.finance = { ...(db.settings.finance || {}), staffBudgets: { ...s.staffBudgets, [staff.id]: { dailyCents: daily, monthlyCents: monthly } } };
  audit(db, { actorUserId: owner.id, action: 'finance_staff_budget', targetType: 'user', targetId: staff.id, before, after: { dailyCents: daily, monthlyCents: monthly } });
  return { ok: true };
}
function staffBudget(db, staffId) { return settings(db).staffBudgets[staffId] || null; }

// ---- grants ----
const KINDS = { promo_tokens: 'Promotional Tokens', funded_tokens: 'Paid (funded) Tokens', cash: 'Real Money' };

function grant(db, owner, input, nowMs = Date.now()) {
  const roles = require('./roles');
  if (!roles.isOwner(owner)) return { error: 'Only the owner can make financial grants here. Staff give promotional Tokens from the player page, within their budget.' };
  const kind = Object.keys(KINDS).includes(String(input.kind)) ? String(input.kind) : null;
  const recipient = (db.users || []).find((u) => u.id === String(input.recipientId || ''));
  const reason = String(input.reason || '').trim().slice(0, 500), reference = String(input.reference || '').trim().slice(0, 120);
  const amount = Math.round(Number(input.amount) * 100);
  if (!kind) return { error: 'Choose what to grant.' };
  if (!recipient) return { error: 'Choose the player.' };
  if (recipient.id === owner.id) return { error: 'You cannot grant to your own account.' };
  if (!Number.isSafeInteger(amount) || amount <= 0) return { error: 'Enter an amount above 0.' };
  if (reason.length < 5) return { error: 'Write a reason (5 characters or more).' };
  const s = settings(db), fin = ensure(db);
  const record = { id: id('grt'), kind, recipientId: recipient.id, amountCents: amount, valueCents: 0, reason, reference: reference || null, byUserId: owner.id, createdAt: new Date(nowMs).toISOString(), status: 'done', fundingSourceId: null, transactionIds: [], mfa: true };

  if (kind === 'promo_tokens') {
    if (amount > s.promoGrantMaxCents) return { error: 'One promotional grant can be at most ' + money(s.promoGrantMaxCents) + ' (Financial settings).' };
    const tx = appendLedger(db, { userId: recipient.id, amountCents: amount, type: 'promo_grant', pool: 'promo', note: reason, actorUserId: owner.id });
    record.transactionIds.push(tx.id);
    fin.grants.push(record);
    audit(db, { actorUserId: owner.id, action: 'finance_grant', targetType: 'user', targetId: recipient.id, after: { grantId: record.id, kind, amountCents: amount, transactionId: tx.id, reference: record.reference }, reason });
    notify(db, recipient.id, 'wallet', 'You received Tokens', money(amount) + ' (promotional) · ' + reason, '/wallet');
    if (amount >= 100000) require('./security').logEvent(db, { type: 'large_promo_grant', severity: 'medium', userId: owner.id, detail: '@' + owner.username + ' granted ' + money(amount) + ' (promotional) to @' + recipient.username + ': ' + reason.slice(0, 120) });
    return { ok: true, grant: record, message: money(amount) + ' promotional Tokens granted to @' + recipient.username + '.' };
  }

  // Paid Tokens or Real Money: only from verified business money that is still available.
  if (kind === 'cash' && !realMoneyActive(db)) return { error: 'Real Money cannot be granted while real money is switched off.' };
  const rate = Number(s.tokensPerUsd);
  if (kind === 'funded_tokens' && !(rate > 0)) return { error: 'Set the Token price first (Financial settings).' };
  // Value in US cents: Real Money is already cents; paid Tokens are worth tokens / rate.
  const valueCents = kind === 'cash' ? amount : Math.ceil(amount / rate);
  const source = fundingSources(db).find((f) => f.id === String(input.fundingSourceId || ''));
  if (!source) return { error: 'No verified funding source was chosen. Paid Tokens and Real Money can only come from verified business money (a confirmed payment into the promotion reserve). Typing an amount can never create it.' };
  const left = fundingLeft(db, source);
  if (left < valueCents) return { error: 'That funding source has only $' + (left / 100).toFixed(2) + ' left; this grant needs $' + (valueCents / 100).toFixed(2) + '.' };
  record.valueCents = valueCents;
  record.fundingSourceId = source.id;
  if (valueCents >= s.delayThresholdCents) {
    record.status = 'waiting';
    record.executeAfter = new Date(nowMs + s.delayHours * 3600000).toISOString();
    fin.grants.push(record);
    // With independent approvers chosen (optional), the grant also needs one of them to approve.
    const needsApproval = s.secondApproverIds.length > 0;
    fin.pendingActions.push({ id: id('pact'), kind: 'grant', grantId: record.id, createdAt: record.createdAt, executeAfter: record.executeAfter, status: 'waiting', byUserId: owner.id, needsApproval, approvedBy: null, approvedAt: null });
    audit(db, { actorUserId: owner.id, action: 'finance_grant_queued', targetType: 'user', targetId: recipient.id, after: { grantId: record.id, kind, amountCents: amount, valueCents, executeAfter: record.executeAfter }, reason });
    notify(db, owner.id, 'security', 'Big grant waiting', KINDS[kind] + ' for @' + recipient.username + ' runs at ' + record.executeAfter + ' unless you cancel it.', '/admin/finance#pending');
    return { ok: true, grant: record, message: 'Grant waiting ' + s.delayHours + ' hours (it can be cancelled until then).' };
  }
  fin.grants.push(record);
  return executeGrant(db, record);
}

// Runs a funded or Real Money grant: checks the source again at the moment it runs.
function executeGrant(db, record) {
  const recipient = (db.users || []).find((u) => u.id === record.recipientId);
  const source = fundingSources(db).find((f) => f.id === record.fundingSourceId);
  const own = record.status === 'waiting' ? record.valueCents : 0; // a waiting grant already counts against its source
  if (!recipient || !source || fundingLeft(db, source) + own < record.valueCents) { record.status = 'failed'; record.failedReason = 'The funding source no longer covers this grant.'; return { error: record.failedReason }; }
  if (record.kind === 'cash') {
    // Real Money ledger postings arrive with the finance journal (phase F5).
    record.status = 'failed'; record.failedReason = 'Real Money grants need the Real Money wallet (phase F5).'; return { error: record.failedReason };
  }
  const tx = require('./finance').credit(db, { userId: recipient.id, amountCents: record.amountCents, type: 'funded_grant', pool: 'funded', fundingRef: 'grant:' + record.id + '|source:' + source.id, note: record.reason, actorUserId: record.byUserId, idemKey: 'grant:' + record.id });
  // The verified money behind the grant now backs the recipient's purchased Tokens.
  require('./journal').post(db, { kind: 'funded_grant', idemKey: 'grant:' + record.id + ':backing', refs: { grantId: record.id, fundingSourceId: source.id, userId: recipient.id }, lines: [{ account: 'expense:funded_grants', currency: 'USD', amount: record.valueCents }, { account: 'player:' + recipient.id + ':token_backing', currency: 'USD', amount: -record.valueCents }] });
  record.status = 'done'; record.doneAt = now(); record.transactionIds.push(tx.id);
  audit(db, { actorUserId: record.byUserId, action: 'finance_grant', targetType: 'user', targetId: recipient.id, after: { grantId: record.id, kind: record.kind, amountCents: record.amountCents, valueCents: record.valueCents, fundingSourceId: source.id, transactionId: tx.id }, reason: record.reason });
  notify(db, recipient.id, 'wallet', 'You received Tokens', money(record.amountCents) + ' · ' + record.reason, '/wallet');
  return { ok: true, grant: record, message: 'Grant done.' };
}

function cancelPending(db, owner, actionId, reason) {
  const fin = ensure(db);
  const a = fin.pendingActions.find((x) => x.id === actionId);
  if (!a || a.status !== 'waiting') return { error: 'That action is not waiting any more.' };
  a.status = 'cancelled'; a.cancelledAt = now(); a.cancelledBy = owner.id;
  const g = fin.grants.find((x) => x.id === a.grantId);
  if (g && g.status === 'waiting') { g.status = 'cancelled'; g.cancelledAt = a.cancelledAt; }
  audit(db, { actorUserId: owner.id, action: 'finance_pending_cancelled', targetType: 'finance_action', targetId: a.id, reason: String(reason || '').slice(0, 300) });
  return { ok: true };
}

// ---- optional independent approval (second person) ----
// The owner names approvers (staff with finance_view who use two-step codes). While the list is
// empty, nothing changes. An approver can approve or reject a waiting grant, never their own.
function setSecondApprovers(db, owner, userIds) {
  const roles = require('./roles'), mfa = require('./mfa');
  const ids = [...new Set((Array.isArray(userIds) ? userIds : [userIds]).filter(Boolean).map(String))];
  for (const uid of ids) {
    const u = (db.users || []).find((x) => x.id === uid);
    if (!u || roles.isOwner(u)) return { error: 'An approver must be a staff member other than the owner.' };
    if (!roles.can(db, u, 'finance_view')) return { error: '@' + u.username + ' needs the Finance (view) permission first.' };
    if (!mfa.enabled(u)) return { error: '@' + u.username + ' must set up two-step codes first.' };
  }
  const before = settings(db).secondApproverIds;
  db.settings.finance = { ...(db.settings.finance || {}), secondApproverIds: ids };
  audit(db, { actorUserId: owner.id, action: 'finance_second_approvers', targetType: 'settings', targetId: 'finance', before, after: ids });
  return { ok: true };
}
function decidePending(db, approver, actionId, approve, reason) {
  const fin = ensure(db);
  const a = fin.pendingActions.find((x) => x.id === actionId);
  if (!a || a.status !== 'waiting' || !a.needsApproval) return { error: 'This action does not need an approval.' };
  if (!settings(db).secondApproverIds.includes(approver.id)) return { error: 'You are not an independent approver.' };
  if (a.byUserId === approver.id) return { error: 'Nobody can approve their own action.' };
  const r = String(reason || '').trim();
  if (r.length < 5) return { error: 'Write a reason.' };
  if (approve) { a.approvedBy = approver.id; a.approvedAt = now(); }
  else { a.status = 'cancelled'; a.cancelledAt = now(); a.cancelledBy = approver.id; const g = fin.grants.find((x) => x.id === a.grantId); if (g && g.status === 'waiting') { g.status = 'cancelled'; g.cancelledAt = a.cancelledAt; } }
  audit(db, { actorUserId: approver.id, action: approve ? 'finance_pending_approved' : 'finance_pending_rejected', targetType: 'finance_action', targetId: a.id, reason: r });
  return { ok: true };
}

// Server tick: runs waiting actions whose time has come. Returns true when something changed.
function runDueActions(db, nowMs = Date.now()) {
  const fin = db.finance;
  if (!fin || !Array.isArray(fin.pendingActions)) return false;
  let changed = false;
  for (const a of fin.pendingActions) {
    if (a.status !== 'waiting' || Date.parse(a.executeAfter) > nowMs) continue;
    if (a.needsApproval && !a.approvedBy) continue; // waits for the independent approver
    const g = fin.grants.find((x) => x.id === a.grantId);
    const r = g && g.status === 'waiting' ? executeGrant(db, g) : { error: 'Grant not found.' };
    a.status = r.ok ? 'done' : 'failed'; a.ranAt = new Date(nowMs).toISOString(); if (r.error) a.error = r.error;
    changed = true;
  }
  return changed;
}

module.exports = { setSecondApprovers, decidePending, DEFAULTS, NUMERIC, KINDS, ensure, settings, launchChecklist, realMoneyActive, paidTokensExist, saveSettings, setEmergencyPause, recordLegalApproval, fundingSources, fundingLeft, setStaffBudget, staffBudget, grant, executeGrant, cancelPending, runDueActions };
