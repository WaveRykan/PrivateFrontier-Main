// Admin → Analytics (docs/financial/FINANCIAL_SYSTEM.md section 11, phase F6).
// Every number is computed from the sealed Token ledger, the finance journal and records that
// only verified provider events create. Nothing is typed in. Customer money is never counted as
// profit: "estimated available profit" is verified money minus everything owed and reserved.
const { userBalance, money } = require('./store');
const finance = require('./finance');
const journal = require('./journal');

const DAY = 86400000;
// Token credits that create new (promotional) Tokens, as opposed to moving existing ones.
const ISSUE_TYPES = new Set(['test_credit', 'test_purchase_credit', 'admin_adjustment', 'admin_credit', 'promo_grant', 'giveaway_prize', 'tournament_prize', 'referral_reward', 'gift_card_redeem']);
const STAFF_TYPES = new Set(['admin_adjustment', 'admin_credit', 'promo_grant', 'funded_grant', 'staff_grant', 'test_purchase_credit']);

// ---- date ranges ----
const PRESETS = [['today', 'Today'], ['yesterday', 'Yesterday'], ['7d', 'Last 7 days'], ['30d', 'Last 30 days'], ['month', 'This month'], ['year', 'This year'], ['all', 'All time'], ['custom', 'Custom']];
function range(params = {}, nowMs = Date.now()) {
  const p = PRESETS.some(([k]) => k === params.range) ? params.range : '30d';
  const start = new Date(nowMs); start.setUTCHours(0, 0, 0, 0);
  const today = start.getTime();
  let from, to = nowMs;
  if (p === 'today') from = today;
  else if (p === 'yesterday') { from = today - DAY; to = today - 1; }
  else if (p === '7d') from = nowMs - 7 * DAY;
  else if (p === '30d') from = nowMs - 30 * DAY;
  else if (p === 'month') { const d = new Date(today); d.setUTCDate(1); from = d.getTime(); }
  else if (p === 'year') { const d = new Date(today); d.setUTCMonth(0, 1); from = d.getTime(); }
  else if (p === 'all') from = 0;
  else {
    const f = Date.parse(String(params.from || '') + 'T00:00:00Z'), t = Date.parse(String(params.to || '') + 'T23:59:59.999Z');
    from = Number.isFinite(f) ? f : nowMs - 30 * DAY; to = Number.isFinite(t) ? Math.min(t, nowMs) : nowMs;
    if (to < from) [from, to] = [to, from];
  }
  return { preset: p, from, to, fromIso: new Date(from).toISOString(), toIso: new Date(to).toISOString() };
}
const inRange = (iso, r) => { const t = Date.parse(iso || 0); return t >= r.from && t <= r.to; };
const capturedAt = (o) => (o.history || []).find((h) => h.status === 'captured')?.at || o.createdAt;

// ---- overview ----
function overview(db, r, integrity = null) {
  const f = db.finance || {};
  const orders = f.orders || [];
  const paid = orders.filter((o) => !['created', 'failed', 'cancelled'].includes(o.status) && inRange(capturedAt(o), r));
  const jl = (kind, pred) => (f.journal || []).filter((e) => (!kind || e.kind === kind) && inRange(e.createdAt, r)).flatMap((e) => e.lines.filter(pred));
  const sumLines = (lines) => lines.reduce((s, l) => s + l.amount, 0);
  const ledger = (db.ledger || []).filter((e) => inRange(e.createdAt, r));
  const pos = (list) => list.reduce((s, e) => s + Math.max(0, Number(e.amountCents || 0)), 0);
  const pools = { promo: 0, funded_pending: 0, funded: 0 };
  for (const e of db.ledger || []) if (e.userId) pools[finance.poolOf(e)] += Number(e.amountCents || 0);
  const holdUsers = new Set((f.holds || []).filter((h) => !h.releasedAt).map((h) => h.userId));
  const restricted = (db.users || []).filter((u) => holdUsers.has(u.id)).reduce((s, u) => { const b = finance.poolBalances(db, u.id); return s + b.funded + b.funded_pending; }, 0);
  const cash = require('./cash');
  const reserves = cash.reserves(db);
  const withdrawals = f.withdrawals || [];
  const issues = integrity || require('./security').integrityCheck(db);
  const economy = require('./economy');
  const pos2 = economy.position(db);
  const sales = economy.sales(db).filter((o) => o.status !== 'failed' && inRange(o.deliveredAt || o.createdAt, r));
  const revenueIn = (acc) => -sumLines(jl(null, (l) => l.account === acc));
  const expenseIn = (acc) => sumLines(jl(null, (l) => l.account === acc));
  const ledgerSum = (type, pred = () => true) => pos(ledger.filter((e) => e.type === type && pred(e)));
  return {
    // Business revenue (earned) versus money held for players: never the same dollar twice.
    grossShopSalesCents: sales.reduce((s2, o) => s2 + o.paidBackedCents + o.paidCashCents + (o.paidProviderCents || 0), 0),
    legacyShopSalesTokens: sales.reduce((s2, o) => s2 + (o.paidLegacyCents || 0), 0),
    shopRevenueCents: revenueIn('revenue:shop'),
    vipRevenueCents: revenueIn('revenue:vip'),
    servicesRevenueCents: revenueIn('revenue:services'),
    purchaseFeeRevenueCents: revenueIn('revenue:purchase_fees'),
    otherRevenueCents: revenueIn('revenue:other'),
    tokensSpentShopTokens: sales.filter((o) => o.payWith === 'tokens').reduce((s2, o) => s2 + o.paidBackedCents, 0),
    backingReleasedCents: sumLines(jl('token_spend', (l) => l.account.endsWith(':token_backing'))),
    outstandingBackingCents: pos2.obligations.tokenBacking,
    giftcardLiabilityCents: pos2.obligations.giftcards,
    realMoneyLiabilityCents: pos2.obligations.cash,
    deferredRevenueCents: pos2.obligations.deferred,
    reservedCents: pos2.obligations.reserved,
    taxesPayableCents: pos2.obligations.taxes,
    taxesCollectedCents: -sumLines(jl(null, (l) => l.account.startsWith('tax:'))),
    tournamentFundingCents: expenseIn('expense:tournament_prizes'),
    tournamentAwardsTokens: ledgerSum('tournament_prize', (e) => e.pool === 'funded'),
    giveawayFundingCents: expenseIn('expense:giveaway_prizes'),
    ownerGrantsCents: expenseIn('expense:owner_grants'),
    staffGrantsTokens: ledgerSum('staff_grant'),
    chargebackLossesCents: expenseIn('expense:chargeback_losses'),
    settledMoneyCents: pos2.settled,
    clearingMoneyCents: pos2.clearing,
    requiredReserveCents: pos2.required,
    availableBusinessCents: pos2.available,
    netEarnedCents: pos2.netEarned,
    grossPaymentsCents: paid.reduce((s, o) => s + o.priceCents, 0),
    paymentsCount: paid.length,
    settledProceedsCents: sumLines(jl('payment_settled', (l) => l.account.endsWith(':settled'))),
    providerFeesCents: sumLines(jl(null, (l) => l.account === 'expense:provider_fees')),
    tokensPurchased: pos(ledger.filter((e) => e.type === 'payment_credit')),
    giftcardTokensRedeemed: pos(ledger.filter((e) => e.type === 'gift_card_redeem')),
    promoIssued: pos(ledger.filter((e) => ISSUE_TYPES.has(e.type) && finance.poolOf(e) === 'promo')),
    fundedOutstanding: pools.funded + pools.funded_pending,
    unfundedOutstanding: pools.promo,
    restrictedTokens: restricted,
    cashWinningsCents: -sumLines(jl('cash_prize', (l) => l.account.startsWith('player:'))) - sumLines(jl('cash_prize_reversed', (l) => l.account.startsWith('player:'))),
    cashMatchFeesCents: -sumLines(jl('cash_prize', (l) => l.account === 'revenue:match_fees')) - sumLines(jl('cash_prize_reversed', (l) => l.account === 'revenue:match_fees')),
    tokenMatchFees: ledger.filter((e) => e.type === 'platform_fee').reduce((sum, e) => sum + Number(e.amountCents || 0), 0),
    completedPayoutsCents: withdrawals.filter((w) => w.status === 'completed' && inRange((w.history || []).find((h) => h.status === 'completed')?.at, r)).reduce((s, w) => s + w.amountCents, 0),
    pendingWithdrawalsCents: withdrawals.filter((w) => ['requested', 'pending_review', 'on_hold', 'approved', 'processing', 'unknown'].includes(w.status)).reduce((s, w) => s + w.amountCents, 0),
    refundsCents: orders.filter((o) => o.status === 'refunded' && inRange((o.history || []).find((h) => h.status === 'refunded')?.at, r)).reduce((s, o) => s + o.priceCents, 0),
    chargebacksCents: orders.filter((o) => o.status === 'charged_back' && inRange((o.history || []).find((h) => h.status === 'charged_back')?.at, r)).reduce((s, o) => s + o.priceCents, 0),
    chargebackExposureTokens: (f.exposures || []).reduce((s, x) => s + require('./payments').exposureOpenTokens(x), 0),
    liabilitiesCents: reserves.liabilities,
    reservedPrizeCents: -(Object.entries(journal.balances(db)).filter(([k]) => k.startsWith('match:')).reduce((s, [, v]) => s + v, 0)),
    payoutReserveCents: reserves.needed,
    assetsCents: reserves.assets,
    expensesCents: reserves.expenses,
    revenueCents: reserves.revenue,
    estimatedProfitCents: pos2.netEarned, // earned revenue minus recorded costs
    revenueTotalCents: pos2.revenueTotal,
    expensesTotalCents: pos2.expensesTotal,
    coverage: reserves.coverage,
    healthy: reserves.healthy,
    reconciliationIssues: issues.length,
    criticalIssues: issues.filter((i) => i.severity === 'critical').length,
    suspicious: (f.riskFlags || []).filter((x) => inRange(x.createdAt, r)).length,
    failedPayments: orders.filter((o) => o.status === 'failed' && inRange(o.createdAt, r)).length,
    failedPayouts: withdrawals.filter((w) => w.status === 'failed' && inRange(w.createdAt, r)).length
  };
}

// ---- time series for the charts ----
function series(db, r) {
  const span = r.to - r.from;
  const byMonth = span > 62 * DAY;
  const keyOf = (t) => new Date(t).toISOString().slice(0, byMonth ? 7 : 10);
  const keys = [];
  // The oldest ledger entry, in a loop: spreading every entry into Math.min overflowed the call
  // stack (a 500 on "All time") past about 125,000 entries (bug audit, October 2026).
  let startMs = r.from;
  if (!startMs) { startMs = Date.now(); for (const e of db.ledger || []) { const t = Date.parse(e.createdAt) || Date.now(); if (t < startMs) startMs = t; } }
  for (let t = startMs, guard = 0; t <= r.to && guard < 400; guard++) {
    const k = keyOf(t);
    if (!keys.includes(k)) keys.push(k);
    if (byMonth) { const d = new Date(t); d.setUTCMonth(d.getUTCMonth() + 1, 1); d.setUTCHours(0, 0, 0, 0); t = d.getTime(); } else t += DAY;
  }
  if (!keys.includes(keyOf(r.to))) keys.push(keyOf(r.to));
  const zero = () => Object.fromEntries(keys.map((k) => [k, 0]));
  const out = { purchases: zero(), payouts: zero(), promo: zero(), fees: zero(), players: zero(), cashPrizes: zero() };
  const add = (bucket, iso, v) => { if (!inRange(iso, r)) return; const k = keyOf(Date.parse(iso)); if (k in bucket) bucket[k] += v; };
  function add2(e) { add(out.cashPrizes, e.createdAt, -e.lines.filter((l) => l.account.startsWith('player:')).reduce((x, l) => x + l.amount, 0)); }
  for (const e of db.finance?.journal || []) if (e.kind === 'cash_prize' || e.kind === 'cash_prize_reversed') add2(e);
  for (const o of db.finance?.orders || []) if (!['created', 'failed', 'cancelled'].includes(o.status)) add(out.purchases, capturedAt(o), o.priceCents);
  for (const w of db.finance?.withdrawals || []) if (w.status === 'completed') add(out.payouts, (w.history || []).find((h) => h.status === 'completed')?.at, w.amountCents);
  for (const e of db.ledger || []) {
    if (ISSUE_TYPES.has(e.type) && finance.poolOf(e) === 'promo' && e.amountCents > 0) add(out.promo, e.createdAt, e.amountCents);
    if (e.type === 'platform_fee') add(out.fees, e.createdAt, e.amountCents);
  }
  const active = new Map(), { matchPlayerIds } = require('./store'); // required once, not per match (performance, October 2026)
  for (const m of db.matches || []) if (m.status === 'settled' && inRange(m.settledAt, r)) { const k = keyOf(Date.parse(m.settledAt)); if (!active.has(k)) active.set(k, new Set()); for (const uid of matchPlayerIds(m)) active.get(k).add(uid); }
  for (const [k, set] of active) if (k in out.players) out.players[k] = set.size;
  return { keys, byMonth, ...out };
}

// ---- players ----
function playerFinance(db, u) {
  const mine = (db.ledger || []).filter((e) => e.userId === u.id);
  const pos = (pred) => mine.filter(pred).reduce((s, e) => s + Math.max(0, Number(e.amountCents)), 0);
  const neg = (pred) => -mine.filter(pred).reduce((s, e) => s + Math.min(0, Number(e.amountCents)), 0);
  const orders = (db.finance?.orders || []).filter((o) => o.userId === u.id);
  const cash = require('./cash').cashBalances(db, u.id);
  const pools = finance.poolBalances(db, u.id);
  const settled = (db.matches || []).filter((m) => m.status === 'settled' && require('./store').matchPlayerIds(m).includes(u.id));
  return {
    user: u, pools, total: userBalance(db, u.id), locked: require('./store').userLockedBalance(db, u.id), cash,
    purchasesCents: orders.filter((o) => o.kind === 'tokens' && !['created', 'failed', 'cancelled'].includes(o.status)).reduce((s, o) => s + o.priceCents, 0),
    giftcardsBought: orders.filter((o) => o.kind === 'giftcard' && !['created', 'failed', 'cancelled'].includes(o.status)).length,
    giftcardsRedeemed: mine.filter((e) => e.type === 'gift_card_redeem' && e.amountCents > 0).length,
    tokensReceived: pos((e) => e.amountCents > 0 && !['match_refund', 'cash_stake_refund', 'payment_cleared'].includes(e.type)),
    tokensSpent: neg((e) => e.amountCents < 0 && !['match_lock', 'payment_cleared'].includes(e.type)),
    fromStaff: pos((e) => STAFF_TYPES.has(e.type) && e.amountCents > 0),
    winningsCents: cash.totalWon,
    tokenWins: pos((e) => e.type === 'match_prize'),
    losses: settled.filter((m) => !(m.winnerPlayerIds || [m.winnerId]).includes(u.id)).length,
    wins: settled.filter((m) => (m.winnerPlayerIds || [m.winnerId]).includes(u.id)).length,
    withdrawnCents: cash.withdrawn,
    shopSpendingTokens: neg((e) => ['shop_purchase', 'shop_gift', 'shop_tool', 'roblox_unlink'].includes(e.type)),
    vipPurchasesTokens: neg((e) => e.type === 'vip_purchase'),
    tournamentAwardsTokens: pos((e) => e.type === 'tournament_prize'),
    ownerGrantsTokens: pos((e) => e.type === 'funded_grant'),
    staffGrantsTokens: pos((e) => e.type === 'staff_grant'),
    matchEntrySpendingTokens: neg((e) => e.type === 'match_lock') - pos((e) => e.type === 'match_refund'),
    matchWinningsTokens: pos((e) => e.type === 'match_prize'),
    shopRefundsTokens: pos((e) => e.type === 'shop_refund'),
    roblox: u.connections?.roblox?.connected ? u.connections.roblox.username : null,
    discord: u.discordUsername || u.discordId || null,
    refundsCents: orders.filter((o) => o.status === 'refunded').reduce((s, o) => s + o.priceCents, 0),
    chargebacks: orders.filter((o) => o.status === 'charged_back').length,
    holds: (db.finance?.holds || []).filter((h) => h.userId === u.id && !h.releasedAt),
    flags: (db.finance?.riskFlags || []).filter((x) => x.userId === u.id)
  };
}
// Where every Token credit came from, newest first.
function originOf(db, e) {
  if (e.fundingRef?.startsWith('order:')) return 'Payment ' + e.fundingRef.slice(6);
  if (e.fundingRef?.startsWith('grant:')) return 'Owner grant ' + e.fundingRef.slice(6).split('|')[0] + ' (business funds)';
  if (e.fundingRef?.startsWith('staffgrant:')) return 'Staff grant ' + e.fundingRef.slice(11) + ' (staff budget) by @' + ((db.users || []).find((u) => u.id === e.actorUserId)?.username || '?');
  if (e.fundingRef?.startsWith('tournament:')) return 'Tournament prize ' + e.fundingRef.slice(11) + ' (funded)';
  if (e.fundingRef?.startsWith('giveaway:')) return 'Giveaway prize ' + e.fundingRef.slice(9) + ' (funded)';
  if (e.fundingRef?.startsWith('giftcard:')) return 'Gift card ' + e.fundingRef.slice(9).split(':')[0];
  if (e.fundingRef?.startsWith('referral:')) return 'Referral reward (business funds)';
  if (e.fundingRef?.startsWith('bonus:')) return 'Purchase bonus (business funds)';
  if (e.fundingRef?.startsWith('transfer:')) return 'Transfer of backed Tokens';
  if (e.returnOf) return 'Returned stake (' + e.returnOf + ')';
  if (e.actorUserId && e.actorUserId !== e.userId) return 'Staff @' + ((db.users || []).find((u) => u.id === e.actorUserId)?.username || e.actorUserId);
  if (e.matchId) return 'Match ' + e.matchId;
  if (e.tournamentId) return 'Tournament ' + e.tournamentId;
  if (e.giveawayId) return 'Giveaway ' + e.giveawayId;
  if (e.tipId) return 'Tip ' + e.tipId;
  return e.type;
}

// ---- staff and owner audit (money actions only) ----
const FINANCE_ACTIONS = /token_admin_adjustment|token_request|gift_card|finance_|withdrawal_|cash_hold|payment_|order_|country_rules|mfa_|vip_granted|giveaway|tournament_prize|staff_match_decision|match_decision|ledger_resealed|security_settings/;
function auditRows(db, r, filters = {}) {
  const who = String(filters.actor || '').toLowerCase().replace(/^@/, '');
  const act = String(filters.action || '').toLowerCase();
  return (db.auditLog || []).filter((e) => FINANCE_ACTIONS.test(e.action) && inRange(e.createdAt, r))
    .filter((e) => !who || String((db.users || []).find((u) => u.id === e.actorUserId)?.username || '').toLowerCase().includes(who))
    .filter((e) => !act || String(e.action).includes(act))
    .slice().reverse();
}

// ---- alerts ----
function alerts(db, nowMs = Date.now(), integrity = null) {
  const out = [];
  const add = (tone, title, text) => out.push({ tone, title, text });
  const f = db.finance || {};
  const res = require('./cash').reserves(db);
  if (!res.healthy) add('critical', 'Reserves are short', 'Verified money covers ' + (res.coverage === null ? '0' : Math.floor(res.coverage * 100)) + '% of what is owed and reserved. New cash activity is paused.');
  const issues = integrity || require('./security').integrityCheck(db);
  const crit = issues.filter((i) => i.severity === 'critical');
  if (crit.length) add('critical', 'Ledger or journal inconsistency', crit.slice(0, 3).map((i) => i.text).join(' '));
  if (issues.some((i) => /unfunded_credit|credit_without_payment|grant_without_funding/.test(i.key))) add('critical', 'Unfunded paid Tokens', 'Paid Tokens exist without a verified funding source.');
  const dayAgo = nowMs - DAY;
  const events = (db.securityEvents || []).filter((e) => Date.parse(e.lastAt || e.at) >= dayAgo);
  const grants = events.filter((e) => ['large_promo_grant', 'large_token_adjustment', 'staff_mint_limit', 'gift_card_override'].includes(e.type));
  if (grants.length) add('warning', 'Unusual grants in the last 24 hours', grants.length + ' large or limited grants: ' + grants.slice(0, 2).map((e) => e.detail).join(' · '));
  const dupes = events.filter((e) => /payment_webhook_refused|payment_event_refused/.test(e.type));
  if (dupes.length) add('warning', 'Refused payment events', dupes.length + ' forged, replayed or mismatched provider events in the last 24 hours.');
  const ws = f.withdrawals || [];
  const last24 = ws.filter((w) => Date.parse(w.createdAt) >= dayAgo).length, prior = ws.filter((w) => Date.parse(w.createdAt) < dayAgo && Date.parse(w.createdAt) >= nowMs - 30 * DAY).length / 29;
  if (last24 >= 5 && last24 > 3 * Math.max(1, prior)) add('warning', 'Withdrawal spike', last24 + ' withdrawals in 24 hours (usually about ' + prior.toFixed(1) + ' a day).');
  const promo24 = (db.ledger || []).filter((e) => ISSUE_TYPES.has(e.type) && finance.poolOf(e) === 'promo' && e.amountCents > 0 && Date.parse(e.createdAt) >= dayAgo).reduce((s, e) => s + e.amountCents, 0);
  if (promo24 >= 1000000) add('warning', 'Large promotional distribution', money(promo24) + ' of promotional Tokens issued in 24 hours.');
  const cb = new Map();
  for (const o of f.orders || []) if (o.status === 'charged_back') cb.set(o.userId, (cb.get(o.userId) || 0) + 1);
  const repeat = [...cb.entries()].filter(([, n]) => n >= 2);
  if (repeat.length) add('warning', 'Repeated chargebacks', repeat.length + ' account(s) with two or more chargebacks.');
  const coord = (f.riskFlags || []).filter((x) => x.type === 'cash_match_review' && Date.parse(x.createdAt) >= nowMs - 7 * DAY);
  if (coord.length) add('warning', 'Suspicious cash matches', coord.length + ' cash match(es) held for review this week.');
  if (require('./financeAdmin').settings(db).emergencyPause) add('warning', 'Emergency pause is on', 'New real-money activity is stopped.');
  return out;
}

// ---- CSV export (owner only) ----
function csv(rows) {
  const cell = (v) => { let s = v === null || v === undefined ? '' : String(v); if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = "'" + s; return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
  return rows.map((r) => r.map(cell).join(',')).join('\r\n') + '\r\n';
}
function exportRows(db, type, r) {
  const name = (id) => (db.users || []).find((u) => u.id === id)?.username || '';
  if (type === 'ledger') return [['id', 'time_utc', 'user', 'type', 'pool', 'amount_tokens', 'balance_after', 'match', 'funding_ref', 'actor', 'note'], ...(db.ledger || []).filter((e) => inRange(e.createdAt, r)).map((e) => [e.id, e.createdAt, name(e.userId), e.type, finance.poolOf(e), (e.amountCents / 100).toFixed(2), e.balanceAfterCents !== undefined ? (e.balanceAfterCents / 100).toFixed(2) : '', e.matchId || '', e.fundingRef || e.returnOf || '', name(e.actorUserId), e.note || ''])];
  if (type === 'journal') return [['id', 'time_utc', 'kind', 'account', 'currency', 'amount', 'refs'], ...(db.finance?.journal || []).filter((e) => inRange(e.createdAt, r)).flatMap((e) => e.lines.map((l) => [e.id, e.createdAt, e.kind, l.account, l.currency, (l.amount / 100).toFixed(2), JSON.stringify(e.refs || {})]))];
  if (type === 'audit') return [['id', 'time_utc', 'actor', 'role', 'action', 'target', 'reason', 'after'], ...auditRows(db, r).map((e) => [e.id, e.createdAt, name(e.actorUserId), e.actorRole || '', e.action, (e.targetType || '') + ':' + (e.targetId || ''), e.reason || '', JSON.stringify(e.after || {})])];
  if (type === 'players') return [['user', 'id', 'promo', 'purchased_clearing', 'purchased', 'real_money_available', 'on_hold', 'pending_withdrawal', 'purchases_usd', 'winnings_usd', 'withdrawn_usd', 'chargebacks'], ...(db.users || []).map((u) => { const p = playerFinance(db, u); return [u.username, u.id, (p.pools.promo / 100).toFixed(2), (p.pools.funded_pending / 100).toFixed(2), (p.pools.funded / 100).toFixed(2), (p.cash.available / 100).toFixed(2), (p.cash.hold / 100).toFixed(2), (p.cash.withdrawal / 100).toFixed(2), (p.purchasesCents / 100).toFixed(2), (p.winningsCents / 100).toFixed(2), (p.withdrawnCents / 100).toFixed(2), p.chargebacks]; })];
  // Who is owed what, from every obligation in the journal (lib/economy.js playerClaims), then the
  // earmarks, anything unattributed and the reconciliation (finance review, October 2026). Balances
  // now, not a range.
  if (type === 'claims') {
    const c = require('./economy').playerClaims(db), d = (v) => (Number(v || 0) / 100).toFixed(2);
    const head = ['user', 'id', 'backed_tokens_usd', 'real_money_available', 'real_money_on_hold', 'real_money_withdrawal_reserved', 'cash_stakes_escrow', 'payouts_in_flight', 'paid_gift_cards_unredeemed', 'paid_not_delivered', 'grants_waiting', 'total_claim_usd', 'owed_to_tokenblox_usd', 'net_usd'];
    const blank = (label, id, amount) => [label, id, ...Array(9).fill(''), d(amount), '', ''];
    return [head,
      ...c.rows.filter((x) => x.total || x.owedToTokenblox).map((x) => [name(x.userId) || '', x.userId, ...['backedTokens', 'cashAvailable', 'cashHold', 'cashWithdrawal', 'escrow', 'payoutInFlight', 'giftCards', 'paidNotDelivered', 'grantsWaiting'].map((k) => d(x[k])), d(x.total), d(x.owedToTokenblox), d(x.net)]),
      ...Object.entries(c.earmarks).map(([k, v]) => blank('EARMARK', k, v)),
      ...Object.entries(c.unattributed).map(([k, v]) => blank('UNATTRIBUTED', k, v)),
      blank('PLAYERS_TOTAL', '', c.playersTotal), blank('OBLIGATIONS_TOTAL', '', c.obligationsTotal), blank('DIFFERENCE', '', c.difference)];
  }
  return null;
}

module.exports = { PRESETS, range, overview, series, playerFinance, originOf, auditRows, alerts, csv, exportRows, inRange };
