// Admin → Finance (phase F3): financial settings, the real-money master switch, owner grants,
// staff promotional budgets and delayed high-value actions.
//
// Hard rules (docs/financial/FINANCIAL_SYSTEM.md sections 6, 10, 14):
//   - Every change here needs the owner with a two-step code confirmed in the last few minutes.
//   - 1 Token = $1 of real backing. There are no promotional grants any more: backed Tokens and
//     Real Money are only granted out of available business funds (settled money minus every
//     obligation and the reserve, lib/economy.js). Without enough, the grant is refused.
//   - Staff never create value: they grant only from a budget the owner funded in advance.
//   - Big funded or Real Money grants wait (default 24 hours) and can be cancelled meanwhile.
//   - Real money cannot be switched on until every launch condition is met.
const { id, now, money, audit, notify } = require('./store');

const DEFAULTS = {
  realMoneyEnabled: false,
  emergencyPause: false,
  // Wind-down (shutdown mode, finance review October 2026): no new purchases, matches or funded
  // promises; balances, withdrawals, payouts, refunds and settlements carry on (setWindDown).
  windDown: false,
  windDownSince: null,
  tokensPerUsd: 1,             // owner decision: 1 Token = $1 (fixed)
  legacyTokensUsable: false,   // legacy (unbacked) Tokens are frozen (owner decision); kept and shown, never spendable
  purchaseFeeMode: 'surcharge', // 'surcharge' adds the provider fee to the price; 'absorb' pays it from business funds
  surchargeBlockedCountries: [],// countries where a surcharge is not allowed (the fee is absorbed there)
  providerFees: {},            // { provider: { percentBps, fixedCents } } estimates until the provider reports the fee
  payoutFees: {},              // { provider|default: { percentBps, fixedCents } } shown before a withdrawal
  taxRules: [],                // [{ country, kind: vat|sales|withholding, basisPoints, appliesTo: [tokens, giftcards, products] }] — legal review needed
  staffGrantMaxCents: 10000,   // largest single staff grant from a funded budget ($100)
  rateLockedAt: null,
  withdrawMinCents: 2000,        // owner decision: 20 Tokens ($20) minimum
  withdrawMaxCents: 10000,
  withdrawPerDayCount: 1,
  withdrawPerDayCents: 10000,
  withdrawPerWeekCents: 30000,
  withdrawPerMonthCents: 100000,
  withdrawMaxPending: 1,
  // Owner decision (October 2026): no waiting time for new accounts before a withdrawal, and
  // withdrawals pause for 10 minutes (not 72 hours) after a payout address change.
  destinationCooldownMinutes: 10,
  clearingDays: 0,             // owner decision: no waiting period; Tokens are usable at once when reserves cover them
  winnerHoldDays: 3,
  reserveMinPercent: 120,
  chargebackReservePercent: 10,
  cashFeePercent: 10,
  delayThresholdCents: 10000,  // $100 of paid or Real Money value
  delayHours: 24,
  // TokenBlox's withdrawal fee (owner decision): $2 + 5% of the amount, taken before payout
  // ($20 → $3 fee, $17 paid). The payout provider's own cost is paid by TokenBlox from it.
  withdrawFeeFixedCents: 200,
  withdrawFeePercent: 5,
  // Profitability estimates (Admin → Finance → Purchase margins). Entered by the owner from the
  // provider's contract and the accountant; 0 until then, and the report says so.
  refundLossBps: 0,             // expected refunds and chargebacks, % of the price
  businessTaxBps: 0,            // business tax on the margin
  secondApproverIds: [],        // optional independent approvers (none chosen yet)
  mfaWindowMinutes: 30,
  promoGrantMaxCents: 1000000, // 10,000 Tokens per owner promo grant
  staffBudgets: {},
  // Token sales (buying Tokens and paid gift cards) open on their own, before cash play: they
  // need a live payment provider, not payouts. (Owner decision: the lawyer's approval, the
  // provider's written approval and identity checks are no longer manual launch blockers; the
  // provider's own requirements still apply, because only a live, approved project takes money.)
  tokenSalesEnabled: false,
  // Plisio (owner decision, October 2026): the most settled money that may sit at Plisio and
  // count as business money. 0 until the owner sets it: no Plisio payment settles.
  plisioHeldCapCents: 0
};

// [key, label, min, max, unit] for the numeric settings form. Money is entered in dollars or
// Tokens and stored in cents.
const NUMERIC = [
  ['withdrawMinCents', 'Minimum withdrawal', 2000, 100000, 'usd'],
  ['withdrawFeeFixedCents', 'Withdrawal fee: fixed part', 0, 10000, 'usd'],
  ['withdrawFeePercent', 'Withdrawal fee: percent of the amount', 0, 30, 'percent'],
  ['withdrawMaxCents', 'Maximum per withdrawal', 100, 1000000, 'usd'],
  ['withdrawPerDayCount', 'Withdrawals per 24 hours', 1, 50, 'count'],
  ['withdrawPerDayCents', 'Withdrawal total per day', 100, 10000000, 'usd'],
  ['withdrawPerWeekCents', 'Withdrawal total per week', 100, 10000000, 'usd'],
  ['withdrawPerMonthCents', 'Withdrawal total per month', 100, 10000000, 'usd'],
  ['withdrawMaxPending', 'Pending withdrawals per player', 1, 10, 'count'],
  ['destinationCooldownMinutes', 'Minutes after a payout address change', 10, 4320, 'minutes'],
  ['clearingDays', 'Extra days before settled payments count as cleared', 0, 60, 'days'],
  ['winnerHoldDays', 'Days new winnings stay on hold', 3, 30, 'days'],
  ['reserveMinPercent', 'Minimum reserve coverage', 120, 300, 'percent'],
  ['chargebackReservePercent', 'Chargeback reserve', 0, 100, 'percent'],
  ['cashFeePercent', 'Cash-match platform fee', 0, 30, 'percent'],
  ['delayThresholdCents', 'Delay grants from', 100, 10000000, 'usd'],
  ['delayHours', 'Delay length', 24, 168, 'hours'],
  ['mfaWindowMinutes', 'Minutes a two-step code stays valid', 1, 30, 'minutes'],
  ['staffGrantMaxCents', 'Largest single staff grant (from a funded budget)', 100, 10000000, 'usd'],
  ['plisioHeldCapCents', 'Plisio: most settled money left at Plisio', 0, 10000000, 'usd']
];

function ensure(db) {
  db.finance = db.finance && typeof db.finance === 'object' ? db.finance : {};
  for (const k of ['grants', 'pendingActions', 'fundingSources', 'journal']) if (!Array.isArray(db.finance[k])) db.finance[k] = [];
  return db.finance;
}
// Settings with the defaults filled in. The owner's minimums (and the fixed Token price) are
// enforced here too, so a lower value can never take effect even if one were saved.
const FLOORS = { withdrawMinCents: 2000, clearingDays: 0, winnerHoldDays: 3, destinationCooldownMinutes: 10, reserveMinPercent: 120, delayHours: 24 };
function settings(db) {
  const s = { ...DEFAULTS, ...(db.settings?.finance || {}), staffBudgets: { ...(db.settings?.finance?.staffBudgets || {}) } };
  for (const [k, min] of Object.entries(FLOORS)) s[k] = Math.max(min, Number(s[k]) || 0);
  s.tokensPerUsd = 1; // owner decision: 1 Token = $1 everywhere
  s.purchaseFeeMode = s.purchaseFeeMode === 'absorb' ? 'absorb' : 'surcharge';
  for (const k of ['surchargeBlockedCountries', 'taxRules']) s[k] = Array.isArray(s[k]) ? s[k] : [];
  for (const k of ['providerFees', 'payoutFees']) s[k] = s[k] && typeof s[k] === 'object' ? s[k] : {};
  for (const k of ['withdrawFeeFixedCents', 'withdrawFeePercent', 'refundLossBps', 'businessTaxBps']) s[k] = Number.isSafeInteger(Number(s[k])) && Number(s[k]) >= 0 ? Number(s[k]) : DEFAULTS[k];
  s.secondApproverIds = Array.isArray(s.secondApproverIds) ? s.secondApproverIds : [];
  return s;
}
function paidTokensExist(db) { return (db.ledger || []).some((e) => e.pool && e.pool !== 'promo'); }

// What must be true before real money can be switched on. All false today on purpose.
function launchChecklist(db) {
  const s = settings(db);
  const providers = require('./payments');
  return [
    ['rate', 'The Token price is fixed at 1 Token = $1', Number(s.tokensPerUsd) === 1],
    ['reserves', 'Settled money covers every obligation plus the reserve', require('./economy').position(db).healthy],
    ['payments', 'A payment provider is connected with live credentials', providers.liveProviderConfigured()],
    ['payouts', 'Withdrawals can be paid: manual USDT payouts are on with on-chain checks (PAYOUTS_MANUAL_USDT, ETH_RPC_URL, PAYOUT_FROM_ADDRESS), manual Bitcoin payouts are on with on-chain checks (PAYOUTS_MANUAL_BTC, BTC_API_URL, BTC_API_URL_2, PAYOUT_BTC_FROM_ADDRESSES), or a payout provider is connected', providers.payoutProviderConfigured()],
    ['countries', 'At least one country allows cash play (Admin → Countries)', anyCashCountry(db)],
    ['storage', 'Finance data is committed to PostgreSQL first and the database is in sync', (() => { const st = require('./financeStore').status(); return st.enabled && st.ok; })()],
    ['mfa', 'The owner uses two-step codes', (db.users || []).some((u) => require('./roles').isOwner(u) && require('./mfa').enabled(u))]
  ].map(([key, label, ok]) => ({ key, label, ok }));
}
function anyCashCountry(db) {
  try { return Boolean(require('./countries').anyCashCountry(db)); } catch { return false; }
}
// What must be true before Tokens can be sold for real money. Cash-prize matches and
// withdrawals still need the full launch checklist above.
function tokenSalesChecklist(db) {
  const s = settings(db);
  const providers = require('./payments'), security = require('./security');
  return [
    ['provider', 'A payment provider is connected with LIVE credentials (not sandbox)', providers.liveProviderConfigured()],
    ['rate', 'The Token price is fixed at 1 Token = $1', Number(s.tokensPerUsd) === 1],
    ['countries', 'At least one country allows buying Tokens (Admin → Countries)', (() => { try { return require('./countries').anyCountryFor(db, 'token_purchase'); } catch { return false; } })()],
    ['edge', 'Buyer countries come from Cloudflare (TRUST_PROXY=cloudflare and CF_EDGE_SECRET)', String(process.env.TRUST_PROXY || '').toLowerCase() === 'cloudflare' && Boolean(security.edgeSecret())],
    // A Plisio payment only becomes usable cash-match money once it settles, and it settles only
    // within this limit (lib/plisio.js settleWaiting): at $0 bought Tokens would never clear
    // unless business funds already cover them.
    ['plisio_settlement', 'Plisio settlement limit is set above $0 (Holds and reserves → "Plisio: most settled money left at Plisio")', !require('./plisio').live() || Number(s.plisioHeldCapCents) > 0],
    ['storage', 'Finance data is committed to PostgreSQL first and the database is in sync', (() => { const st = require('./financeStore').status(); return st.enabled && st.ok; })()],
    ['mfa', 'The owner uses two-step codes', (db.users || []).some((u) => require('./roles').isOwner(u) && require('./mfa').enabled(u))]
  ].map(([key, label, ok]) => ({ key, label, ok }));
}
// Buying Tokens / paid gift cards: on in the development sandbox (test money), when real money
// is fully on, or when the owner switched Token sales on with every condition above met.
function tokenSalesActive(db) {
  const s = settings(db);
  if (s.windDown) return false;
  if (s.emergencyPause) return false;
  // While real money is on, the "Stop Token sales" switch works too once it was pressed (finance
  // review, October 2026); saved data from before has no tokenSalesChangedAt, so nothing changes.
  if (realMoneyActive(db)) return s.tokenSalesChangedAt ? Boolean(s.tokenSalesEnabled) : true;
  return Boolean(s.tokenSalesEnabled && tokenSalesChecklist(db).every((c) => c.ok));
}

function realMoneyActive(db) {
  const s = settings(db);
  // Development sandbox (lib/sandbox.js, never in production): test money only.
  if (require('./sandbox').on()) return !s.emergencyPause;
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
  if (body.tokensPerUsd !== undefined && body.tokensPerUsd !== '' && Number(body.tokensPerUsd) !== 1) errors.push('The Token price is fixed: 1 Token = $1.');
  if (body.legacyTokensUsable !== undefined) next.legacyTokensUsable = body.legacyTokensUsable === '1';
  if (body.purchaseFeeMode !== undefined) next.purchaseFeeMode = body.purchaseFeeMode === 'absorb' ? 'absorb' : 'surcharge';
  if (body.surchargeBlockedCountries !== undefined) next.surchargeBlockedCountries = String(body.surchargeBlockedCountries).toUpperCase().split(/[^A-Z]+/).filter((c) => /^[A-Z]{2}$/.test(c));
  // Percentages with up to two decimals, stored as basis points (exact integers).
  const bpsField = (key, label, max) => { if (body[key] === undefined || body[key] === '') return; const v = Math.round(Number(body[key]) * 100); if (!Number.isSafeInteger(v) || v < 0 || v > max * 100) errors.push(label + ' must be between 0% and ' + max + '%.'); else next[key.replace(/Percent$/, 'Bps')] = v; };
  bpsField('refundLossPercent', 'Expected refunds and chargebacks', 50);
  bpsField('businessTaxPercent', 'Business tax', 60);
  const fee = (pfx) => {
    const pct = Number(body[pfx + 'Percent'] || 0), fixed = Math.round(Number(body[pfx + 'Fixed'] || 0) * 100);
    if (!(pct >= 0 && pct <= 20) || !(fixed >= 0 && fixed <= 2000)) { errors.push('Fees must be 0–20% plus $0–$20.'); return null; }
    const out = { percentBps: Math.round(pct * 100), fixedCents: fixed };
    // Purchase costs beyond the provider's own fee (payment method, currency conversion, settlement).
    if (pfx === 'providerFee') {
      const method = Number(body.providerMethodPercent || 0), fx = Number(body.providerFxPercent || 0), settle = Math.round(Number(body.providerSettlementFixed || 0) * 100);
      if (!(method >= 0 && method <= 20) || !(fx >= 0 && fx <= 20) || !(settle >= 0 && settle <= 2000)) { errors.push('Payment method and conversion fees must be 0–20%, settlement $0–$20.'); return null; }
      const extra = { methodBps: Math.round(method * 100), fxBps: Math.round(fx * 100), settlementCents: settle };
      for (const [k, v] of Object.entries(extra)) if (v) out[k] = v;
    }
    return out;
  };
  if (body.providerFeeName) { const f = fee('providerFee'); if (f) next.providerFees = { ...s.providerFees, [String(body.providerFeeName).toLowerCase().replace(/[^a-z0-9_]/g, '')]: f }; }
  if (body.payoutFeeName) { const f = fee('payoutFee'); if (f) next.payoutFees = { ...s.payoutFees, [String(body.payoutFeeName).toLowerCase().replace(/[^a-z0-9_]/g, '') || 'default']: f }; }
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
  if (body.tokenSalesEnabled !== undefined) {
    const want = body.tokenSalesEnabled === '1';
    // With real money fully on, Token sales were on anyway: switching them back on needs nothing more.
    if (want && !realMoneyActive(db) && !tokenSalesChecklist(db).every((c) => c.ok)) return { error: 'Token sales cannot be switched on yet: every condition must be met first.' };
    next.tokenSalesEnabled = want;
    next.tokenSalesChangedAt = now();
  }
  db.settings.finance = { ...(db.settings.finance || {}), ...next };
  audit(db, { actorUserId: owner.id, action: 'finance_settings_updated', targetType: 'settings', targetId: 'finance', before, after: settings(db) });
  return { ok: true };
}

// Wind-down (owner, fresh two-step code checked by the route): stops new obligations only. Exits
// (withdrawals, payouts) stay open even when real money, a country or the reserve would close
// them; only the emergency pause or a critical integrity issue closes them (cash.exitOpen).
const WIND_DOWN = 'TokenBlox is winding down: nothing new can be bought, staked or funded. Balances, withdrawals and refunds are not affected.';
function windDownOn(db) { return db?.settings?.finance?.windDown === true; }
function setWindDown(db, owner, on, reason) {
  if (!require('./roles').isOwner(owner)) return { error: 'Only the owner can start or end the wind-down.' };
  const r = String(reason || '').trim().slice(0, 300);
  if (r.length < 5) return { error: 'Write a short reason (5 characters or more).' };
  const before = { windDown: windDownOn(db), windDownSince: db.settings?.finance?.windDownSince || null };
  if (before.windDown === Boolean(on)) return { error: on ? 'The wind-down is already on.' : 'The wind-down is not on.' };
  db.settings.finance = { ...(db.settings.finance || {}), windDown: Boolean(on), windDownSince: on ? now() : null };
  audit(db, { actorUserId: owner.id, action: on ? 'finance_wind_down_on' : 'finance_wind_down_off', targetType: 'settings', targetId: 'finance', before, after: { windDown: Boolean(on), windDownSince: db.settings.finance.windDownSince }, reason: r });
  require('./security').logEvent(db, { type: on ? 'finance_wind_down' : 'finance_wind_down_ended', severity: 'high', userId: owner.id, detail: '@' + owner.username + (on ? ' started the wind-down (no new purchases, matches or funded promises; withdrawals and refunds continue): ' : ' ended the wind-down: ') + r });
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


// ---- funding sources: verified owner deposits (capital orders, lib/payments.js) ----
// Kept for traceability; what can be spent is the available business funds (lib/economy.js).
function fundingSources(db) { return (ensure(db).fundingSources || []).filter((f) => f.verifiedAt && !f.revokedAt); }
function fundingLeft(db) { return require('./economy').position(db).available; }

// ---- staff budgets: funded in advance by the owner ----
// The owner sets daily and monthly caps and moves business money into reserved:staff:<id>.
// Staff grants are paid out of that reserve only; when it is empty, staff cannot grant.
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
function fundStaffBudget(db, owner, staff, dollars, reason) {
  const roles = require('./roles');
  if (!roles.isOwner(owner)) return { error: 'Only the owner can fund staff budgets.' };
  if (!staff || !staff.isAdmin || roles.isOwner(staff)) return { error: 'Choose a staff member.' };
  const cents = Math.round(Number(dollars) * 100);
  const r = String(reason || '').trim();
  if (r.length < 5) return { error: 'Write a reason (5 characters or more).' };
  const res = require('./economy').reserve(db, { key: 'staff:' + staff.id, amountCents: cents, from: 'business', actorUserId: owner.id, reason: r });
  if (res.error) return res;
  audit(db, { actorUserId: owner.id, action: 'finance_staff_budget_funded', targetType: 'user', targetId: staff.id, after: { amountCents: cents, reservationId: res.reservation.id }, reason: r });
  return { ok: true };
}
function defundStaffBudget(db, owner, staff, reason) {
  if (!require('./roles').isOwner(owner)) return { error: 'Only the owner can do this.' };
  const r = require('./economy').release(db, 'staff:' + staff.id, { actorUserId: owner.id, reason: String(reason || 'Budget returned') });
  audit(db, { actorUserId: owner.id, action: 'finance_staff_budget_returned', targetType: 'user', targetId: staff.id, after: { releasedCents: r.releasedCents }, reason: String(reason || '').slice(0, 300) || null });
  return { ok: true, releasedCents: r.releasedCents };
}
// Staff grants and gift cards funded from the same staff budget count together, so splitting value
// between the two never passes a limit (finance review, October 2026).
function staffGrantedSince(db, staffId, sinceMs) {
  const grants = (ensure(db).grants || []).filter((g) => g.kind === 'staff_tokens' && g.byUserId === staffId && Date.parse(g.createdAt) >= sinceMs && g.status === 'done').reduce((s2, g) => s2 + g.amountCents, 0);
  // A disabled card still counts for what was redeemed from it before it was disabled.
  const cards = (db.giftCards || []).filter((c) => c.fundedFrom === 'staff:' + staffId && Date.parse(c.createdAt) >= sinceMs).reduce((s2, c) => s2 + Number(c.amountCents || 0) * (c.disabledAt ? (c.redemptions || []).length : Number(c.maxRedemptions || 1)), 0);
  return grants + cards;
}
// A staff grant: backed Tokens from the staff member's funded budget, within their caps.
function staffGrant(db, staff, recipient, tokens, reason, nowMs = Date.now()) {
  const amount = Math.round(Number(tokens) * 100);
  const r = String(reason || '').trim().slice(0, 500);
  const s = settings(db), b = staffBudget(db, staff.id), economy = require('./economy');
  if (!recipient) return { error: 'Choose the player.' };
  if (recipient.id === staff.id) return { error: 'You cannot grant to yourself.' };
  if (!Number.isSafeInteger(amount) || amount <= 0) return { error: 'Enter an amount above 0.' };
  if (amount > s.staffGrantMaxCents) return { error: 'One staff grant can be at most ' + money(s.staffGrantMaxCents) + '.' };
  if (r.length < 5) return { error: 'Write a reason (5 characters or more).' };
  if (!b) return { error: 'You have no grant budget. The owner sets and funds staff budgets.' };
  if (s.emergencyPause) return { error: 'The emergency pause is on, so nothing new can be funded until it ends.' };
  if (s.windDown) return { error: WIND_DOWN };
  if (b.dailyCents && staffGrantedSince(db, staff.id, nowMs - 86400000) + amount > b.dailyCents) return { error: 'This would pass your daily grant limit.' };
  if (b.monthlyCents && staffGrantedSince(db, staff.id, nowMs - 30 * 86400000) + amount > b.monthlyCents) return { error: 'This would pass your monthly grant limit.' };
  const record = { id: id('grt'), kind: 'staff_tokens', recipientId: recipient.id, amountCents: amount, valueCents: amount, reason: r, byUserId: staff.id, createdAt: new Date(nowMs).toISOString(), status: 'done', fundingSourceId: 'staff:' + staff.id, transactionIds: [] };
  const paid = economy.payFromReserve(db, 'staff:' + staff.id, { userId: recipient.id, amountCents: amount, type: 'staff_grant', fundingRef: 'staffgrant:' + record.id, idemKey: 'grant:' + record.id, note: r, actorUserId: staff.id });
  if (paid.error) return { error: paid.error };
  record.transactionIds.push(paid.transaction.id);
  ensure(db).grants.push(record);
  audit(db, { actorUserId: staff.id, action: 'finance_staff_grant', targetType: 'user', targetId: recipient.id, after: { grantId: record.id, amountCents: amount, fundingSource: 'staff budget', transactionId: paid.transaction.id }, reason: r });
  notify(db, recipient.id, 'wallet', 'You received Tokens', money(amount) + ' · ' + r, '/wallet');
  return { ok: true, grant: record };
}

// ---- owner grants ----
const KINDS = { funded_tokens: 'Backed Tokens', cash: 'Real Money' };

// Backed Tokens or Real Money from available business funds. The money is set aside at once
// (reserved:grant:<id>), so a waiting grant cannot be promised twice; cancelling returns it.
// What the player is told about a grant, step by step. Only "added" says the money arrived, and
// only after the credit is recorded (executeGrant). A grant made for a balance adjustment links
// to the player's adjustment page.
function grantValue(record) { return record.kind === 'cash' ? '$' + (record.valueCents / 100).toFixed(2) + ' Real Money' : money(record.amountCents); }
function tellRecipient(db, record, step, extra = '') {
  const adj = String(record.reference || '').match(/^adjustment:(adj_[a-f0-9]+)$/);
  const href = adj ? '/wallet/adjustments/' + adj[1] : '/wallet';
  const what = grantValue(record);
  const texts = {
    waiting: ['Credit pending', what + ' will be added after a waiting period (from ' + record.executeAfter + '). It has not been added yet; you will be told when it is.'],
    waiting_approval: ['Credit waiting for approval', what + ' needs an independent approval and a waiting period (from ' + record.executeAfter + '). It has not been added yet; you will be told when it is.'],
    approved: ['Credit approved', what + ' was approved and will be added from ' + record.executeAfter + '. It has not been added yet.'],
    cancelled: ['Credit cancelled', 'The pending credit of ' + what + ' was cancelled and will not be added.' + extra],
    failed: ['Credit not completed', 'The pending credit of ' + what + ' could not be completed, so nothing was added.' + extra]
  };
  const [title, message] = texts[step];
  notify(db, record.recipientId, 'wallet', title, message, href);
}
function grantSettled(db, record) { try { require('./adjustments').grantChanged(db, record); } catch {} }

function grant(db, owner, input, nowMs = Date.now()) {
  const roles = require('./roles'), economy = require('./economy');
  if (!roles.isOwner(owner)) return { error: 'Only the owner can make financial grants here. Staff grant from the budget the owner funded for them.' };
  const kind = Object.keys(KINDS).includes(String(input.kind)) ? String(input.kind) : null;
  const recipient = (db.users || []).find((u) => u.id === String(input.recipientId || ''));
  const reason = String(input.reason || '').trim().slice(0, 500), reference = String(input.reference || '').trim().slice(0, 120);
  const amount = Math.round(Number(input.amount) * 100);
  if (!kind) return { error: 'Choose what to grant (backed Tokens or Real Money). Unbacked Tokens no longer exist.' };
  if (!recipient) return { error: 'Choose the player.' };
  if (recipient.id === owner.id) return { error: 'You cannot grant to your own account.' };
  if (!Number.isSafeInteger(amount) || amount <= 0) return { error: 'Enter an amount above 0.' };
  if (reason.length < 5) return { error: 'Write a reason (5 characters or more).' };
  if (kind === 'cash' && !realMoneyActive(db)) return { error: 'Real Money cannot be granted while real money is switched off.' };
  const s = settings(db), fin = ensure(db);
  const valueCents = amount; // 1 Token = $1, Real Money is already in cents
  const record = { id: id('grt'), kind, recipientId: recipient.id, amountCents: amount, valueCents, reason, reference: reference || null, byUserId: owner.id, createdAt: new Date(nowMs).toISOString(), status: 'done', fundingSourceId: 'business', transactionIds: [], mfa: true };
  // A balance adjustment credit (lib/adjustments.js) corrects an existing claim, so the wind-down
  // lets it through (owner only, two-step code, audited).
  const held = economy.reserve(db, { key: 'grant:' + record.id, amountCents: valueCents, from: 'business', actorUserId: owner.id, reason, settles: input.fromAdjustment === true && /^adjustment:adj_[a-f0-9]+$/.test(reference) }); // only the balance-adjustment code path (a boolean a form post cannot send) settles an old promise during the wind-down
  if (held.error) return { error: held.error };
  record.reservationId = held.reservation.id;
  // Grants to the same player within 24 hours count together, so splitting a big grant into small
  // ones does not skip the waiting period (security review, October 2026).
  const recentCents = fin.grants.filter((g) => g.recipientId === recipient.id && g.kind !== 'staff_tokens' && ['done', 'waiting'].includes(g.status) && Date.parse(g.createdAt) > nowMs - 86400000).reduce((sum, g) => sum + Number(g.valueCents || 0), 0);
  if (valueCents + recentCents >= s.delayThresholdCents) {
    record.status = 'waiting';
    record.executeAfter = new Date(nowMs + s.delayHours * 3600000).toISOString();
    fin.grants.push(record);
    // With independent approvers chosen (optional), the grant also needs one of them to approve.
    const needsApproval = s.secondApproverIds.length > 0;
    fin.pendingActions.push({ id: id('pact'), kind: 'grant', grantId: record.id, createdAt: record.createdAt, executeAfter: record.executeAfter, status: 'waiting', byUserId: owner.id, needsApproval, approvedBy: null, approvedAt: null });
    audit(db, { actorUserId: owner.id, action: 'finance_grant_queued', targetType: 'user', targetId: recipient.id, after: { grantId: record.id, kind, amountCents: amount, valueCents, executeAfter: record.executeAfter, fundingSource: 'business funds' }, reason });
    notify(db, owner.id, 'security', 'Big grant waiting', KINDS[kind] + ' for @' + recipient.username + ' runs at ' + record.executeAfter + ' unless you cancel it.', '/admin/finance#pending');
    tellRecipient(db, record, needsApproval ? 'waiting_approval' : 'waiting');
    return { ok: true, grant: record, message: 'Grant waiting ' + s.delayHours + ' hours (it can be cancelled until then).' + (valueCents < s.delayThresholdCents ? ' Grants to this player in the last 24 hours count together.' : '') };
  }
  fin.grants.push(record);
  return executeGrant(db, record);
}

// Pays a grant out of its reservation.
function executeGrant(db, record) {
  const economy = require('./economy');
  const recipient = (db.users || []).find((u) => u.id === record.recipientId);
  if (!recipient) { record.status = 'failed'; record.failedReason = 'The player no longer exists.'; economy.release(db, 'grant:' + record.id, { reason: 'grant failed' }); grantSettled(db, record); return { error: record.failedReason }; }
  let txId = null;
  if (record.kind === 'cash') {
    const s = settings(db);
    require('./journal').post(db, { kind: 'cash_grant', idemKey: 'grant:' + record.id + ':cash', refs: { grantId: record.id, userId: recipient.id }, lines: [{ account: 'reserved:grant:' + record.id, currency: 'USD', amount: record.valueCents }, { account: 'player:' + recipient.id + ':cash:hold', currency: 'USD', amount: -record.valueCents }] });
    const f = ensure(db); f.cashHolds = Array.isArray(f.cashHolds) ? f.cashHolds : [];
    f.cashHolds.push({ id: id('chold'), userId: recipient.id, amountCents: record.valueCents, grantId: record.id, reason: 'Owner grant', releaseAt: new Date(Date.now() + s.winnerHoldDays * 86400000).toISOString(), releasedAt: null, review: false });
  } else {
    const paid = economy.payFromReserve(db, 'grant:' + record.id, { userId: recipient.id, amountCents: record.amountCents, type: 'funded_grant', fundingRef: 'grant:' + record.id + '|business', idemKey: 'grant:' + record.id, note: record.reason, actorUserId: record.byUserId });
    if (paid.error) { record.status = 'failed'; record.failedReason = paid.error; grantSettled(db, record); tellRecipient(db, record, 'failed'); return { error: paid.error }; }
    txId = paid.transaction.id;
  }
  record.status = 'done'; record.doneAt = now(); if (txId) record.transactionIds.push(txId);
  audit(db, { actorUserId: record.byUserId, action: 'finance_grant', targetType: 'user', targetId: recipient.id, after: { grantId: record.id, kind: record.kind, amountCents: record.amountCents, valueCents: record.valueCents, fundingSource: 'business funds', transactionId: txId }, reason: record.reason });
  grantSettled(db, record);
  const adjRef = String(record.reference || '').match(/^adjustment:(adj_[a-f0-9]+)$/);
  notify(db, recipient.id, 'wallet', record.kind === 'cash' ? 'You received Real Money' : 'You received Tokens', (record.kind === 'cash' ? '$' + (record.valueCents / 100).toFixed(2) : money(record.amountCents)) + ' · ' + record.reason, adjRef ? '/wallet/adjustments/' + adjRef[1] : '/wallet');
  return { ok: true, grant: record, message: 'Grant done.' };
}

function cancelPending(db, owner, actionId, reason) {
  const fin = ensure(db);
  const a = fin.pendingActions.find((x) => x.id === actionId);
  if (!a || a.status !== 'waiting') return { error: 'That action is not waiting any more.' };
  a.status = 'cancelled'; a.cancelledAt = now(); a.cancelledBy = owner.id;
  const g = fin.grants.find((x) => x.id === a.grantId);
  if (g && g.status === 'waiting') { g.status = 'cancelled'; g.cancelledAt = a.cancelledAt; require('./economy').release(db, 'grant:' + g.id, { actorUserId: owner.id, reason: 'grant cancelled' }); grantSettled(db, g); tellRecipient(db, g, 'cancelled'); }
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
  const g = fin.grants.find((x) => x.id === a.grantId);
  if (approve && g && g.recipientId === approver.id) return { error: 'Nobody can approve a grant to themselves.' };
  if (approve) { a.approvedBy = approver.id; a.approvedAt = now(); if (g && g.status === 'waiting') tellRecipient(db, g, 'approved'); }
  else { a.status = 'cancelled'; a.cancelledAt = now(); a.cancelledBy = approver.id; if (g && g.status === 'waiting') { g.status = 'cancelled'; g.cancelledAt = a.cancelledAt; require('./economy').release(db, 'grant:' + g.id, { actorUserId: approver.id, reason: 'grant rejected' }); grantSettled(db, g); tellRecipient(db, g, 'cancelled', ' It was not approved.'); } }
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
    // Real Money is paid only while real money is on and not paused (as grant() checks); until
    // then the grant keeps waiting, its money set aside, and can still be cancelled.
    if (g && g.status === 'waiting' && g.kind === 'cash' && !realMoneyActive(db)) continue;
    const r = g && g.status === 'waiting' ? executeGrant(db, g) : { error: 'Grant not found.' };
    a.status = r.ok ? 'done' : 'failed'; a.ranAt = new Date(nowMs).toISOString(); if (r.error) a.error = r.error;
    changed = true;
  }
  return changed;
}

module.exports = { setSecondApprovers, decidePending, DEFAULTS, NUMERIC, KINDS, ensure, settings, launchChecklist, realMoneyActive, tokenSalesChecklist, tokenSalesActive, paidTokensExist, saveSettings, setEmergencyPause, WIND_DOWN, windDownOn, setWindDown, fundingSources, fundingLeft, setStaffBudget, staffBudget, staffGrantedSince, fundStaffBudget, defundStaffBudget, staffGrant, grant, executeGrant, cancelPending, runDueActions };
