// Real Money (docs/financial/FINANCIAL_SYSTEM.md sections 5, 8, 9, 13, 14; phase F5).
//
// Real Money is kept in US cents in the finance journal (lib/journal.js), never in the Token
// ledger. A player's Real Money is the sum of their journal accounts (liabilities, so stored
// as negative numbers; shown positive):
//   player:<id>:cash:available    winnings that can be withdrawn
//   player:<id>:cash:hold         on hold (new winnings, risk review), with a release time
//   player:<id>:cash:withdrawal   reserved for a withdrawal being processed
//   match:<id>:escrow             cash stakes locked in a cash match
//   payout:in_flight              sent to the payout provider, not yet confirmed
// Every dollar is in exactly one of these, so nothing can be both withdrawable and staked.
//
// Cash stakes come only from Real Money available or from purchased, cleared (funded) Tokens,
// converted at the fixed Token price. Promotional and clearing Tokens are never accepted.
// Nothing here works while real money is off, the emergency pause is on or the reserve is
// short (open()). Network calls (payouts) never happen inside a POST.
const { id, now, money, audit, notify, appendLedger } = require('./store');
const journal = require('./journal');
const fa = require('./financeAdmin');

const CASH_MIN_STAKE = 100;     // $1
const CASH_MAX_STAKE = 10000;   // $100
const usd = (c) => '$' + (Number(c || 0) / 100).toFixed(2);
const acct = (uid, part) => 'player:' + uid + ':cash:' + part;

function fin(db) {
  const f = fa.ensure(db);
  for (const k of ['withdrawals', 'cashHolds', 'riskFlags', 'payoutEvents', 'reconciliations']) if (!Array.isArray(f[k])) f[k] = [];
  return f;
}

// ---------------- balances ----------------
function cashBalances(db, userId) {
  const get = (part) => -journal.balance(db, acct(userId, part)) || 0;
  const locked = (db.matches || []).filter((m) => m.prizeCurrency === 'USD' && (m.cashStakes || {})[userId] && !['settled', 'cancelled', 'no_contest'].includes(m.status)).reduce((s, m) => s + m.cashStakes[userId].totalCents, 0);
  const withdrawn = fin(db).withdrawals.filter((w) => w.userId === userId && w.status === 'completed').reduce((s, w) => s + w.amountCents, 0);
  // Winnings moved away by an applied appeal (cash_prize_reversed) no longer count.
  const won = (db.finance?.journal || []).filter((e) => e.kind === 'cash_prize' || e.kind === 'cash_prize_reversed').reduce((s, e) => s + e.lines.filter((l) => l.account.startsWith('player:' + userId + ':cash:')).reduce((a, l) => a - l.amount, 0), 0);
  return { available: get('available'), hold: get('hold'), withdrawal: get('withdrawal'), locked, withdrawn, totalWon: won };
}
function tokenStakeCents(db, userId) {
  const rate = Number(fa.settings(db).tokensPerUsd);
  if (!(rate > 0)) return 0;
  return Math.floor(Math.max(0, require('./finance').poolBalances(db, userId).funded) / rate);
}

// ---------------- reserves (section 13) ----------------
// Reserves (owner decision 6), from lib/economy.js so there is one definition: settled money
// against every obligation x the reserve percentage plus the chargeback reserve. Money still
// clearing at a provider is never counted.
function reserves(db, nowMs = Date.now()) {
  const p = require('./economy').position(db, nowMs);
  return { assets: p.settled, clearing: p.clearing, liabilities: p.obligationsTotal, obligations: p.obligations, chargebackReserve: p.chargebackReserve, promoReserve: 0, needed: p.required, coverage: p.obligationsTotal > 0 ? p.settled / p.obligationsTotal : null, healthy: p.healthy, shortfall: p.shortfall, available: p.available, revenue: p.revenueTotal, expenses: p.expensesTotal, verified: p.verified };
}
// Server tick: tells the owner once when reserves fall short (and once when they recover).
function reserveWatch(db) {
  const r = reserves(db);
  const f = fin(db);
  const owner = (db.users || []).find((u) => require('./roles').isOwner(u));
  const verifiedChanged = verifiedWatch(db, f, r.verified, owner);
  const was = f.reserveState?.healthy;
  if (was === r.healthy) return verifiedChanged;
  f.reserveState = { ...(f.reserveState || {}), healthy: r.healthy, at: now(), shortfallCents: r.shortfall };
  if (was === undefined && r.healthy) return true;
  if (!r.healthy) {
    require('./security').logEvent(db, { type: 'finance_reserve_short', severity: 'critical', detail: 'Reserves are ' + usd(r.shortfall) + ' short. New cash commitments are paused until they recover.' });
    if (owner) notify(db, owner.id, 'security', 'Reserves are short', 'TokenBlox needs ' + usd(r.shortfall) + ' more settled money to cover what it owes plus the reserve. New cash matches, grants and prizes are paused.', '/admin/finance');
  } else if (owner) notify(db, owner.id, 'security', 'Reserves recovered', 'Settled money covers every obligation and the reserve again.', '/admin/finance');
  return true;
}

// Real balances (lib/holdings.js, finance review October 2026): the owner is told once when a
// complete reading is short, once when readings stop while money is live, and once when they are
// verified again. The first observation is recorded silently unless it is short.
function verifiedWatch(db, f, v, owner) {
  const state = v?.state || 'unverified', was = f.reserveState?.verifiedState;
  if (state === was) return false;
  const alerted = Boolean(f.reserveState?.verifiedAlerted);
  f.reserveState = { ...(f.reserveState || {}), verifiedState: state, verifiedAt: now(), verifiedAlerted: false };
  const s = fa.settings(db), live = !require('./sandbox').on() && Boolean(s.realMoneyEnabled || s.tokenSalesEnabled);
  if (state === 'short') {
    require('./security').logEvent(db, { type: 'finance_verified_short', severity: 'critical', detail: 'Real balances read ' + usd(v.cents) + '; ' + usd(v.cents + v.shortfall) + ' is required. New grants, prizes, gift cards and cash entries are paused. Withdrawals continue.' });
    if (owner) notify(db, owner.id, 'security', 'Real balances are short', 'Real balances read ' + usd(v.cents) + '; ' + usd(v.cents + v.shortfall) + ' is required. New grants, prizes, gift cards and cash entries are paused until they cover it. Withdrawals continue.', '/admin/finance#position');
    f.reserveState.verifiedAlerted = true;
  } else if (state === 'unverified') {
    if (was !== undefined && live) {
      require('./security').logEvent(db, { type: 'finance_holdings_unverified', severity: 'high', detail: 'Real balances could not be verified: ' + String(v?.reason || '').slice(0, 200) + ' The book figures are used until they can.' });
      if (owner) notify(db, owner.id, 'security', 'Real balances not verified', String(v?.reason || 'Real balances could not be read.').slice(0, 200) + ' The book figures are used until they can be read again.', '/admin/finance#position');
      f.reserveState.verifiedAlerted = true;
    }
  } else if (alerted && owner) notify(db, owner.id, 'security', 'Balances verified again', 'Real balances cover what TokenBlox owes plus the reserve again.', '/admin/finance#position');
  return true;
}

// Cash features are open only when real money is on, nothing is paused, the reserve is
// healthy and the last integrity check found nothing critical. testOverride lets the unit
// tests exercise the machinery while real money is off.
function open(db, { testOverride = false } = {}) {
  if (testOverride && process.env.NODE_ENV !== 'production') return { ok: true };
  const s = fa.settings(db);
  if (!fa.realMoneyActive(db)) return { error: 'Real money is not available.' };
  if (s.emergencyPause) return { error: 'Real-money activity is paused.' };
  // Players see one plain message; `reason` (reserves / integrity) is for Admin and tests only.
  if (!reserves(db).healthy) return { error: 'Real Money is temporarily unavailable. Your balance is safe; try again later.', reason: 'reserves' };
  if ((db.securityState?.lastIssues || []).some((i) => i.severity === 'critical')) return { error: 'Real Money is temporarily unavailable. Your balance is safe; try again later.', reason: 'integrity' };
  return { ok: true };
}
// Exits (withdrawal requests, payouts). Normal mode: exactly open(). During the wind-down
// (lib/financeAdmin.js) players keep getting their money out even when real money, the reserve or
// a country switch would close new activity: only the emergency pause or a critical integrity
// issue closes exits, plus what a payout itself needs (payouts set up, finance storage in sync,
// the owner's two-step codes). (Finance review, October 2026.)
function exitOpen(db, { testOverride = false } = {}) {
  if (!fa.windDownOn(db)) return open(db, { testOverride });
  if (testOverride && process.env.NODE_ENV !== 'production') return { ok: true };
  if (fa.settings(db).emergencyPause) return { error: 'Real-money activity is paused.' };
  if ((db.securityState?.lastIssues || []).some((i) => i.severity === 'critical')) return { error: 'Real Money is temporarily unavailable. Your balance is safe; try again later.', reason: 'integrity' };
  if (!require('./sandbox').on() && fa.launchChecklist(db).some((c) => ['payouts', 'storage', 'mfa'].includes(c.key) && !c.ok)) return { error: 'Real money is not available.' };
  return { ok: true };
}

// countryChecked: the country was already checked with this player's own request moments ago
// (a Rematch/Double vote), because the lock itself runs in another player's request.
function blockers(db, user, feature, req = null, { countryChecked = false } = {}) {
  const payments = require('./payments');
  if (payments.onHold(db, user.id)) return 'Your account has a payment hold. Contact support.';
  if (['restricted', 'suspended'].includes(String(user.accountStanding || '')) || user.bannedAt) return 'Your account cannot use Real Money right now.';
  if (countryChecked) return '';
  try { const m = require('./countries').blockMessage(db, req, user, feature); if (m) return m; } catch { return 'Real Money is not available in your country yet.'; }
  return '';
}

// Checked again whenever a payout is started (USDT, Bitcoin or a payout provider): something that
// happened after the withdrawal was approved (a payment hold, a restricted or banned account, a
// new risk signal) stops it until staff review it in Withdrawals (hold or reject it, or hold and
// approve it again). '' when the payout may start.
function payoutBlocker(db, w) {
  const user = (db.users || []).find((u) => u.id === w.userId);
  if (!user) return 'The player\'s account was not found. Reject this withdrawal.';
  if (require('./payments').onHold(db, user.id)) return 'The player has a payment hold. Hold or reject this withdrawal in Withdrawals (or lift the hold first).';
  // An owner final settlement (ownerFinalSettlement) pays a blocked, suspended or restricted account on
  // purpose, but only while its standing is what it was when the settlement was made (old records:
  // always) (appeals review, October 2026).
  const fs = w.finalSettlement, same = fs && (!fs.standingAt || (fs.standingAt.bannedAt === (user.bannedAt || null) && fs.standingAt.standing === String(user.accountStanding || 'good')));
  if (!same && (['restricted', 'suspended'].includes(String(user.accountStanding || '')) || user.bannedAt)) return 'The player\'s account is restricted. Hold or reject this withdrawal in Withdrawals.';
  const approvedAt = Date.parse([...(w.history || [])].reverse().find((h) => h.status === 'approved')?.at || w.createdAt);
  if (fin(db).riskFlags.some((r) => r.userId === user.id && Date.parse(r.createdAt) > approvedAt)) return 'A risk signal was raised on the player after this withdrawal was approved. Review it in Withdrawals: hold it and approve it again, or reject it.';
  return '';
}

// ---------------- cash stakes ----------------
// Can this player stake `cents` in a cash match? Returns '' or the reason.
function stakeProblem(db, user, cents, { req = null, testOverride = false, countryChecked = false } = {}) {
  const o = open(db, { testOverride }); if (o.error) return o.error;
  // A complete, fresh reading of real balances below the requirement pauses new stakes (lib/holdings.js).
  if (!testOverride && require('./economy').position(db).verified.state === 'short') return 'Cash-prize matches are temporarily unavailable. Your balance is safe; try again later.';
  if (!Number.isSafeInteger(cents) || cents < CASH_MIN_STAKE || cents > CASH_MAX_STAKE) return 'Cash entries are ' + usd(CASH_MIN_STAKE) + ' to ' + usd(CASH_MAX_STAKE) + '.';
  if (!testOverride) { const b = blockers(db, user, 'cash_match', req, { countryChecked }); if (b) return b; if (!require('./terms').accepted(db, user, 'cash')) return 'Accept the cash-prize match terms first (/terms/money/cash).'; }
  const have = cashBalances(db, user.id).available + tokenStakeCents(db, user.id);
  if (have < cents) return 'You need ' + usd(cents) + ' of Real Money or available Tokens. Pending, legacy and promotional Tokens can’t be used in cash-prize matches.';
  return '';
}

// Locks a stake: Real Money first, then purchased Tokens at the fixed price. One journal entry
// and (for Tokens) ledger entries, each with an idempotency key, so a retry can't lock twice.
function lockStake(db, match, user, cents, opts = {}) {
  const problem = stakeProblem(db, user, cents, opts);
  if (problem) return { error: problem };
  const rate = Number(fa.settings(db).tokensPerUsd) || 0;
  // The player picks the wallet (opts.source): Real Money, backed Tokens, or both (Real Money first).
  const source = ['cash', 'tokens'].includes(opts.source) ? opts.source : 'auto';
  const fromCash = source === 'tokens' ? 0 : Math.min(cents, cashBalances(db, user.id).available);
  if (source === 'cash' && fromCash < cents) return { error: 'You need ' + usd(cents) + ' of available Real Money.' };
  if (source === 'tokens' && tokenStakeCents(db, user.id) < cents) return { error: 'You need ' + usd(cents) + ' of cleared backed Tokens.' };
  const fromTokensCents = cents - fromCash;
  const tokens = fromTokensCents * rate;
  if (fromTokensCents > 0 && !(rate > 0)) return { error: 'The Token price is not set.' };
  const prev = match.cashStakes?.[user.id] || null;
  const key = 'cash:' + match.id + ':lock:' + user.id + (prev ? ':' + ((prev.locks || 1) + 1) : '');
  const lines = [{ account: 'match:' + match.id + ':escrow', currency: 'USD', amount: -cents }];
  if (fromCash) lines.push({ account: acct(user.id, 'available'), currency: 'USD', amount: fromCash });
  if (fromTokensCents) lines.push({ account: 'player:' + user.id + ':token_backing', currency: 'USD', amount: fromTokensCents });
  journal.post(db, { kind: 'cash_stake', idemKey: key, refs: { matchId: match.id, userId: user.id }, lines });
  if (tokens) appendLedger(db, { userId: user.id, amountCents: -tokens, type: 'cash_stake', pool: 'funded', matchId: match.id, idemKey: key, note: 'Purchased Tokens used for a ' + usd(cents) + ' cash entry' });
  // The platform fee is fixed by the first entry (shown on the create page and the match page),
  // so a later settings change never applies to a match already running (policy review, Oct 2026).
  if (match.cashFeePercent === undefined || match.cashFeePercent === null) match.cashFeePercent = Number(fa.settings(db).cashFeePercent);
  match.cashStakes = { ...(match.cashStakes || {}), [user.id]: prev ? { cashCents: prev.cashCents + fromCash, tokenCents: prev.tokenCents + fromTokensCents, tokens: prev.tokens + tokens, totalCents: prev.totalCents + cents, locks: (prev.locks || 1) + 1, at: now() } : { cashCents: fromCash, tokenCents: fromTokensCents, tokens, totalCents: cents, locks: 1, at: now() } };
  return { ok: true };
}

// Settles a cash match exactly once: the whole escrow is split into the fee and the prize.
// New winnings (or flagged matches) go on hold first.
function settleCash(db, match, winners, nowMs = Date.now()) {
  if (match.cashSettledAt) return { ok: true, noop: true };
  const escrow = -journal.balance(db, 'match:' + match.id + ':escrow');
  if (escrow <= 0) return { error: 'Nothing is locked in this match.' };
  const s = fa.settings(db);
  const feePercent = Number.isFinite(Number(match.cashFeePercent)) && match.cashFeePercent !== null && match.cashFeePercent !== undefined ? Number(match.cashFeePercent) : s.cashFeePercent;
  const fee = Math.round(escrow * feePercent / 100);
  const prize = escrow - fee;
  const stakes = winners.map((uid) => Number(match.cashStakes?.[uid]?.totalCents || 0));
  const total = stakes.reduce((a, b) => a + b, 0);
  const parts = winners.map((_, i) => total > 0 ? Math.floor(prize * stakes[i] / total) : Math.floor(prize / winners.length));
  parts[0] += prize - parts.reduce((a, b) => a + b, 0);
  // Two independent signals (never a shared connection alone) hold the prize for review.
  const flagged = riskScore(db, match).score >= 2;
  const holdMs = (flagged ? Math.max(s.winnerHoldDays, 7) : s.winnerHoldDays) * 86400000;
  const lines = [{ account: 'match:' + match.id + ':escrow', currency: 'USD', amount: escrow }];
  if (fee) lines.push({ account: 'revenue:match_fees', currency: 'USD', amount: -fee });
  const f = fin(db);
  winners.forEach((uid, i) => {
    if (parts[i] <= 0) return;
    lines.push({ account: acct(uid, holdMs > 0 ? 'hold' : 'available'), currency: 'USD', amount: -parts[i] });
    if (holdMs > 0) f.cashHolds.push({ id: id('chold'), userId: uid, amountCents: parts[i], matchId: match.id, reason: flagged ? 'Match under review' : 'New winnings', releaseAt: new Date(nowMs + holdMs).toISOString(), releasedAt: null, review: flagged });
  });
  journal.post(db, { kind: 'cash_prize', idemKey: 'cash:' + match.id + ':settle' + (match.cashSettleRound ? ':' + match.cashSettleRound : ''), refs: { matchId: match.id, winners }, lines });
  match.cashSettledAt = new Date(nowMs).toISOString();
  match.cashPayouts = winners.map((uid, i) => ({ userId: uid, amountCents: parts[i] }));
  match.cashFeeCents = fee;
  if (flagged) flagRisk(db, winners[0], 'cash_match_review', 'Cash match ' + match.id + ' looks unusual: ' + riskScore(db, match).reasons.join(', '));
  for (const [i, uid] of winners.entries()) notify(db, uid, 'match_result', 'Cash prize', usd(parts[i]) + ' Real Money' + (holdMs > 0 ? ' (on hold until ' + new Date(nowMs + holdMs).toISOString().slice(0, 10) + '; it may take longer if it needs a review)' : '') + '.', '/wallet');
  return { ok: true, fee, prize };
}

// An accepted match appeal (lib/appeals.js, applied by the owner): the winnings still on hold go
// back into the match, with the fee, so the match can be settled again for the new winner or
// refunded. Only while every winning of the match is still on hold; money already released is
// corrected through a balance adjustment instead.
function reverseSettlement(db, match, appealId, actorUserId) {
  if (!match.cashSettledAt) return { error: 'This cash match has no settlement to change.' };
  const holds = fin(db).cashHolds.filter((h) => h.matchId === match.id && !h.reversedAt);
  const paid = (match.cashPayouts || []).filter((x) => Number(x.amountCents) > 0);
  const held = (uid) => holds.filter((h) => h.userId === uid && !h.releasedAt).reduce((a, h) => a + h.amountCents, 0);
  if (!paid.length || paid.some((x) => held(x.userId) !== Number(x.amountCents))) return { error: 'Some of these winnings were already released, so they cannot be moved here. Correct the balances in Admin → Finance (adjustments) instead.' };
  const fee = Number(match.cashFeeCents || 0), total = paid.reduce((a, x) => a + Number(x.amountCents), 0);
  const lines = paid.map((x) => ({ account: acct(x.userId, 'hold'), currency: 'USD', amount: Number(x.amountCents) }));
  if (fee) lines.push({ account: 'revenue:match_fees', currency: 'USD', amount: fee });
  lines.push({ account: 'match:' + match.id + ':escrow', currency: 'USD', amount: -(total + fee) });
  journal.post(db, { kind: 'cash_prize_reversed', idemKey: 'cash:' + match.id + ':appeal:' + appealId, refs: { matchId: match.id, appealId }, actorUserId, lines });
  for (const h of holds) if (!h.releasedAt) { h.reversedAt = now(); h.releasedAt = h.reversedAt; h.reversedByAppeal = appealId; }
  match.cashSettleRound = Number(match.cashSettleRound || 0) + 1;
  match.cashSettledAt = null; match.cashPayouts = []; match.cashFeeCents = 0;
  return { ok: true, movedCents: total, feeCents: fee };
}

// Cancel or refund: each player gets back exactly what they put in, in the same form.
function refundCash(db, match) {
  if (match.cashRefundedAt || match.cashSettledAt) return { ok: true, noop: true };
  const lines = [];
  let total = 0;
  for (const [uid, st] of Object.entries(match.cashStakes || {})) {
    if (st.cashCents) lines.push({ account: acct(uid, 'available'), currency: 'USD', amount: -st.cashCents });
    if (st.tokenCents) {
      lines.push({ account: 'player:' + uid + ':token_backing', currency: 'USD', amount: -st.tokenCents });
      appendLedger(db, { userId: uid, amountCents: st.tokens, type: 'cash_stake_refund', pool: 'funded', matchId: match.id, returnOf: 'match:' + match.id, idemKey: 'cash:' + match.id + ':refund:' + uid, note: 'Cash entry refunded (purchased Tokens back)' });
    }
    total += st.totalCents;
  }
  if (total) journal.post(db, { kind: 'cash_refund', idemKey: 'cash:' + match.id + ':refund', refs: { matchId: match.id }, lines: [...lines, { account: 'match:' + match.id + ':escrow', currency: 'USD', amount: total }] });
  match.cashRefundedAt = now();
  return { ok: true };
}

// Server tick: winnings whose hold time passed (and are not under review) become available.
function releaseHolds(db, nowMs = Date.now()) {
  const f = db.finance;
  if (!f || !Array.isArray(f.cashHolds)) return false;
  let changed = false;
  for (const h of f.cashHolds) {
    if (h.releasedAt || h.review || h.appealFrozen || Date.parse(h.releaseAt) > nowMs) continue;
    journal.post(db, { kind: 'cash_hold_release', idemKey: 'chold:' + h.id, refs: { holdId: h.id }, lines: [{ account: acct(h.userId, 'hold'), currency: 'USD', amount: h.amountCents }, { account: acct(h.userId, 'available'), currency: 'USD', amount: -h.amountCents }] });
    h.releasedAt = new Date(nowMs).toISOString();
    changed = true;
  }
  return changed;
}
// Staff with finance_risk (or the owner) clear a review hold; it then releases on schedule.
function clearReview(db, staff, holdId, reason) {
  const h = fin(db).cashHolds.find((x) => x.id === holdId);
  if (!h || h.releasedAt || !h.review) return { error: 'That hold is not under review.' };
  if (String(reason || '').trim().length < 5) return { error: 'Write a reason.' };
  if (h.userId === staff.id && !require('./roles').isOwner(staff)) return { error: 'You cannot clear a hold on your own winnings. Ask another staff member or the owner.' };
  h.review = false; h.reviewedBy = staff.id; h.reviewedAt = now(); h.reviewReason = String(reason).slice(0, 300);
  audit(db, { actorUserId: staff.id, action: 'cash_hold_review_cleared', targetType: 'user', targetId: h.userId, after: { holdId, amountCents: h.amountCents }, reason });
  return { ok: true };
}

// ---------------- fraud signals (section 14) ----------------
// Signals, never proof. A high score holds winnings and sends withdrawals to review.
function riskScore(db, match) {
  const reasons = [];
  const players = Object.keys(match.cashStakes || {});
  // Every pair of opponents is checked (one pair in 1v1, four in 2v2); any pair can raise a
  // signal. Teammates are never compared with each other.
  const sideOf = (key, captain) => { const list = Array.isArray(match[key]) && match[key].length ? match[key] : (captain ? [captain] : []); return list.filter((uid) => players.includes(uid)); };
  let creators = sideOf('creatorPlayerIds', match.creatorId), joiners = sideOf('joinerPlayerIds', match.joinerId);
  if (!creators.length || !joiners.length) { if (players.length !== 2) return { score: 0, reasons }; creators = [players[0]]; joiners = [players[1]]; }
  const weekAgo = Date.now() - 7 * 86400000;
  const sec = require('./security');
  const net = (u) => (u?.knownIps || []).filter((ip) => !sec.isPrivateAddress(ip)).map(sec.networkKey);
  const add = (text) => { if (!reasons.includes(text)) reasons.push(text); };
  for (const a of creators) for (const b of joiners) {
    const together = (db.matches || []).filter((m) => m.prizeCurrency === 'USD' && m.cashStakes && m.cashStakes[a] && m.cashStakes[b] && Date.parse(m.createdAt || 0) >= weekAgo);
    if (together.length >= 5) add('the same players played ' + together.length + ' cash matches against each other this week');
    const decided = together.filter((m) => m.cashSettledAt && m.winnerId);
    const aWins = decided.filter((m) => (m.winnerPlayerIds || [m.winnerId]).includes(a)).length;
    if (decided.length >= 3 && (aWins === 0 || aWins === decided.length)) add('one player always wins against the other');
    const ua = db.users.find((u) => u.id === a), ub = db.users.find((u) => u.id === b);
    if (net(ua).some((n) => net(ub).includes(n))) add('opponents used the same internet connection');
  }
  for (const uid of players) { const u = db.users.find((x) => x.id === uid); if (u && Date.now() - Date.parse(u.createdAt || 0) < 3 * 86400000) add('@' + u.username + ' is a new account'); }
  return { score: reasons.length, reasons };
}
function flagRisk(db, userId, type, detail) {
  fin(db).riskFlags.push({ id: id('risk'), userId, type, detail, createdAt: now() });
  require('./security').logEvent(db, { type: 'finance_' + type, severity: 'high', userId, detail });
}

// ---------------- withdrawals (section 9) ----------------
const W_TRANSITIONS = {
  requested: ['pending_review', 'approved', 'rejected', 'canceled', 'on_hold'],
  pending_review: ['approved', 'rejected', 'on_hold'],
  on_hold: ['pending_review', 'rejected'],
  approved: ['processing', 'rejected', 'on_hold'],
  processing: ['completed', 'failed', 'unknown'],
  unknown: ['completed', 'failed'],
  completed: [], rejected: [], failed: [], canceled: []
};
function wMove(w, to, by = null, note = '') {
  if (!(W_TRANSITIONS[w.status] || []).includes(to)) throw new Error('Withdrawal ' + w.id + ' cannot go from ' + w.status + ' to ' + to + '.');
  w.status = to; w.history = [...(w.history || []), { status: to, at: now(), by, note: String(note || '').slice(0, 300) }];
}
const OPEN_W = ['requested', 'pending_review', 'on_hold', 'approved', 'processing', 'unknown'];

function withdrawalProblem(db, user, cents, { req = null, testOverride = false, nowMs = Date.now(), finalSettlement = false } = {}) {
  const o = exitOpen(db, { testOverride }); if (o.error) return o.error;
  const s = fa.settings(db);
  const bal = cashBalances(db, user.id);
  if (bal.available < s.withdrawMinCents) return 'You have ' + usd(bal.available) + ' available; the minimum withdrawal is ' + usd(s.withdrawMinCents) + ' (' + usd(s.withdrawMinCents - bal.available) + ' more to go).';
  if (!Number.isSafeInteger(cents) || cents < s.withdrawMinCents) return 'The minimum withdrawal is ' + usd(s.withdrawMinCents) + '.';
  if (cents > s.withdrawMaxCents) return 'The maximum per withdrawal is ' + usd(s.withdrawMaxCents) + '.';
  if (bal.available < cents) return bal.available < s.withdrawMinCents ? 'You have ' + usd(bal.available) + ' available; the minimum withdrawal is ' + usd(s.withdrawMinCents) + ' (' + usd(s.withdrawMinCents - bal.available) + ' more to go).' : 'You have only ' + usd(bal.available) + ' available to withdraw.';
  if (finalSettlement) {
    // The owner pays a player's own Real Money (ownerFinalSettlement): a payment hold still stops it.
    // The owner's recorded confirmation that paying is legally permitted in the player's country of
    // residence stands in for the country's withdrawal rule; the country must be known (appeals review, October 2026).
    if (require('./payments').onHold(db, user.id)) return 'The player has a payment hold. Lift or settle it first.';
    // (Sandbox test money skips country rules, as every withdrawal does there.)
    const home = require('./countries').residence(user);
    if (!require('./sandbox').on() && !home) return 'The player\'s country of residence is not recorded, so paying cannot be confirmed as legal there.';
  } else if (!testOverride) {
    const b = blockers(db, user, 'withdrawal', req); if (b) return b;
    if (!require('./terms').accepted(db, user, 'withdrawals')) return 'Accept the withdrawal terms first (/terms/money/withdrawals).';
    // Owner decision (October 2026): no identity check (KYC) for withdrawals. Fraud protection stays:
    // risk review, payment holds, country blocks, limits and the payout-method cooldown.
  }
  // Owner decision (October 2026): new accounts do not wait before their first withdrawal.
  const dest = (user.payoutDestinations || []).find((d) => d.verifiedAt && !d.removedAt);
  if (!dest && !testOverride) return 'Add and verify a payout method first.';
  // A saved address whose coin was switched off since cannot be paid: refuse now rather than
  // reserve money that no payout could ever send.
  if (dest && !testOverride && !PAYOUTS[dest.provider]?.enabled()) return 'Withdrawals in ' + (PAYOUTS[dest.provider]?.label || 'that payout method') + ' are not available right now. Choose another payout method on the Wallet.';
  // The cooldown applies to a CHANGE of payout method (a first one can be used at once).
  if (dest && dest.replacedId && nowMs - Date.parse(dest.verifiedAt) < s.destinationCooldownMinutes * 60000) return 'Your payout method changed recently. Withdrawals open ' + s.destinationCooldownMinutes + ' minutes after a change.';
  const mine = fin(db).withdrawals.filter((w) => w.userId === user.id && !['rejected', 'failed', 'canceled'].includes(w.status));
  if (mine.filter((w) => OPEN_W.includes(w.status)).length >= s.withdrawMaxPending) return 'You already have a withdrawal in progress.';
  const within = (ms) => mine.filter((w) => nowMs - Date.parse(w.createdAt) < ms);
  if (within(86400000).length >= s.withdrawPerDayCount) return 'You reached the number of withdrawals allowed in 24 hours.';
  const sum = (list) => list.reduce((a, w) => a + w.amountCents, 0);
  if (sum(within(86400000)) + cents > s.withdrawPerDayCents) return 'This would go over the daily withdrawal limit (' + usd(s.withdrawPerDayCents) + ').';
  if (sum(within(7 * 86400000)) + cents > s.withdrawPerWeekCents) return 'This would go over the weekly withdrawal limit (' + usd(s.withdrawPerWeekCents) + ').';
  if (sum(within(30 * 86400000)) + cents > s.withdrawPerMonthCents) return 'This would go over the monthly withdrawal limit (' + usd(s.withdrawPerMonthCents) + ').';
  return '';
}

// Payout methods. A method is verified by the payout provider (sandbox: at once). Adding a
// second one replaces the first and starts the change cooldown.
function setPayoutDestination(db, user, { provider, label, account }) {
  const p = PAYOUTS[provider];
  if (!p || !p.enabled()) return { error: 'That payout method is not available.' };
  let acc = String(account || '').trim().slice(0, 120);
  if (acc.length < 3) return { error: 'Enter the account to pay out to.' };
  if (p.accountProblem) { const why = p.accountProblem(acc); if (why) return { error: why }; acc = p.normalize ? p.normalize(acc) : acc; }
  const prev = (user.payoutDestinations || []).find((d) => d.verifiedAt && !d.removedAt);
  if (prev && prev.provider === provider && prev.account === acc) return { ok: true, destination: prev, unchanged: true };
  for (const x of user.payoutDestinations || []) if (!x.removedAt && (x === prev || !x.verifiedAt)) x.removedAt = now();
  const d = { id: id('dest'), provider, label: String(label || provider).slice(0, 40), account: acc, accountHint: p.hint ? p.hint(acc) : acc.length > 6 ? acc.slice(0, 2) + '•••' + acc.slice(-3) : '•••', verifiedAt: p.verifiesInstantly ? now() : null, replacedId: prev ? prev.id : null, createdAt: now() };
  user.payoutDestinations = [...(user.payoutDestinations || []), d];
  audit(db, { actorUserId: user.id, action: prev ? 'payout_destination_changed' : 'payout_destination_added', targetType: 'user', targetId: user.id, after: { provider, accountHint: d.accountHint } });
  if (prev) notify(db, user.id, 'security', 'Payout method changed', 'Your payout method was changed. For your safety, withdrawals open again in ' + fa.settings(db).destinationCooldownMinutes + ' minutes.', '/wallet#real-money');
  return { ok: true, destination: d };
}

// Reserves the money at once (available → withdrawal) so it can't be spent or staked again.
// requestKey (a one-time form token) makes a double click or a retried request a no-op.
// Why the owner may settle this player's Real Money: 'ban', 'suspended', 'restricted', 'country'
// (their country of residence does not allow withdrawals), or '' (they request their own).
function settlementGround(db, user) {
  if (!user) return '';
  if (user.bannedAt) return 'ban';
  const st = String(user.accountStanding || '');
  if (['suspended', 'restricted'].includes(st)) return st;
  const c = require('./countries'), home = c.residence(user);
  return home && !c.allowed(db, home, 'withdrawal') ? 'country' : '';
}
// Owner decision (October 2026): a blocked, suspended or restricted account, or a player whose country
// does not allow withdrawals, keeps its Real Money. The owner (fresh two-step code, checked by the
// route) can pay it to the player's saved payout address after confirming that paying is legally
// permitted in their country: the same limits, fee and payout steps as any withdrawal. A settlement
// on an account with risk signals waits for the owner's review. The account's standing never changes.
function ownerFinalSettlement(db, owner, user, cents, reason, { legalConfirm = false } = {}) {
  if (!require('./roles').isOwner(owner)) return { error: 'Only the owner can make a final settlement.' };
  if (user && user.id === owner.id) return { error: 'You cannot settle your own account.' };
  const ground = settlementGround(db, user);
  if (!ground) return { error: 'This is only for blocked, suspended or restricted accounts, or players whose country does not allow withdrawals. Other players request their own withdrawals.' };
  const why = String(reason || '').trim().slice(0, 300);
  if (why.length < 10) return { error: 'Write a reason (10 characters or more).' };
  const c = require('./countries'), home = c.residence(user);
  if (!legalConfirm) return { error: 'Confirm that paying this player is legally permitted in ' + (home ? c.NAME.get(home) || home : 'their country of residence') + '.' };
  const dest = (user.payoutDestinations || []).find((d) => d.verifiedAt && !d.removedAt);
  const r = requestWithdrawal(db, user, cents, { finalSettlement: true, btcQuote: dest?.provider === 'manual_btc' ? { usdPerBtcCents: 0, quotedAt: Date.now() } : null });
  if (r.error) return r;
  const w = r.withdrawal;
  w.finalSettlement = { byUserId: owner.id, reason: why, at: now(), ground, country: home || null, legalConfirmed: true, standingAt: { bannedAt: user.bannedAt || null, standing: String(user.accountStanding || 'good') } };
  if (w.btc) w.btc.lockedUntil = w.btc.lockedAt; // no price was locked: it is priced when the payout starts
  // Risk signals keep it in review: the owner approves it in Withdrawals after checking them.
  const risky = fin(db).riskFlags.some((x) => x.userId === user.id && Date.now() - Date.parse(x.createdAt) < 30 * 86400000);
  if (w.status === 'pending_review' && !risky) wMove(w, 'approved', owner.id, 'Final settlement by the owner: ' + why);
  audit(db, { actorUserId: owner.id, action: 'withdrawal_final_settlement', targetType: 'withdrawal', targetId: w.id, after: { userId: user.id, amountCents: cents, payoutCents: w.payoutCents, status: w.status, ground, country: home || null, legalConfirmed: true }, reason: why });
  const stays = ground === 'country' ? 'Withdrawals are still not available in your country; this is a one-off payment by the owner.' : 'Your account stays ' + (ground === 'ban' ? 'blocked' : ground) + '.';
  notify(db, user.id, 'wallet', 'Real Money paid out', usd(cents) + ' of your Real Money is being prepared for payment to your saved payout address (the fee is taken as usual). ' + stays, ['ban', 'suspended'].includes(ground) ? '/ban-appeal' : '/wallet');
  return { ok: true, withdrawal: w };
}
function requestWithdrawal(db, user, cents, { requestKey = null, btcQuote = null, ...opts } = {}) {
  const f = fin(db);
  if (requestKey) { const same = f.withdrawals.find((w) => w.userId === user.id && w.requestKey === requestKey); if (same) return { ok: true, withdrawal: same, duplicate: true }; }
  const problem = withdrawalProblem(db, user, cents, opts);
  if (problem) return { error: problem };
  const quote = require('./economy').withdrawalQuote(db, user, cents);
  // A Bitcoin payout method: the BTC amount the player confirmed (a signed, unexpired price from
  // the Wallet page, lib/btcPayout.js) is locked on the withdrawal.
  const activeDest = (user.payoutDestinations || []).find((d) => d.verifiedAt && !d.removedAt);
  let btcLock = null;
  if (activeDest?.provider === 'manual_btc') {
    if (!btcQuote || !(btcQuote.usdPerBtcCents > 0 || opts.finalSettlement)) return { error: 'The Bitcoin price for this withdrawal is missing. Reload the page and confirm again.' };
    btcLock = require('./btcPayout').lockFor(btcQuote, quote.payoutCents);
  }
  const w = { id: id('wdr'), userId: user.id, amountCents: cents, feeModel: 'platform_v1', providerFeeCents: 0, providerCostCents: quote.providerCostCents, tokenbloxFeeCents: quote.tokenbloxFeeCents, withholdingCents: quote.withholdingCents, payoutCents: quote.payoutCents, withholdingCountry: require('./countries').residence(user), currency: 'USD', status: 'requested', requestKey: requestKey ? String(requestKey).slice(0, 80) : null, destinationId: (user.payoutDestinations || []).find((d) => d.verifiedAt && !d.removedAt)?.id || null, ...(btcLock ? { btc: btcLock } : {}), createdAt: now(), history: [{ status: 'requested', at: now() }] };
  journal.post(db, { kind: 'withdrawal_reserved', idemKey: 'wdr:' + w.id + ':reserve', refs: { withdrawalId: w.id }, lines: [{ account: acct(user.id, 'available'), currency: 'USD', amount: cents }, { account: acct(user.id, 'withdrawal'), currency: 'USD', amount: -cents }] });
  f.withdrawals.push(w);
  const s = fa.settings(db);
  const risky = f.riskFlags.some((r) => r.userId === user.id && Date.now() - Date.parse(r.createdAt) < 30 * 86400000) || require('./payments').onHold(db, user.id);
  wMove(w, risky || cents > s.withdrawMaxCents / 2 ? 'pending_review' : 'approved', null, risky ? 'Risk signals on the account' : 'Automatic checks passed');
  if (!opts.finalSettlement) audit(db, { actorUserId: user.id, action: 'withdrawal_requested', targetType: 'withdrawal', targetId: w.id, after: { amountCents: cents, status: w.status } });
  return { ok: true, withdrawal: w };
}

// Releases reserved money back to available exactly once (reject, cancel, failed payout).
function releaseWithdrawal(db, w, why) {
  journal.post(db, { kind: 'withdrawal_released', idemKey: 'wdr:' + w.id + ':release', refs: { withdrawalId: w.id, why }, lines: [{ account: acct(w.userId, 'withdrawal'), currency: 'USD', amount: w.amountCents }, { account: acct(w.userId, 'available'), currency: 'USD', amount: -w.amountCents }] });
}
function review(db, staff, withdrawalId, decision, reason) {
  const roles = require('./roles');
  if (!roles.can(db, staff, 'finance_withdrawal_review') && !roles.isOwner(staff)) return { error: 'You cannot review withdrawals.' };
  const w = fin(db).withdrawals.find((x) => x.id === withdrawalId);
  if (!w) return { error: 'Withdrawal not found.' };
  if (w.userId === staff.id) return { error: 'You cannot review your own withdrawal.' };
  const r = String(reason || '').trim();
  if (r.length < 5) return { error: 'Write a reason.' };
  // An approved withdrawal whose payout was not started yet can still be held or rejected (a
  // payment hold or a risk signal that came later, or a coin that was switched off). Once a payout
  // is started (processing) only the payout steps apply.
  if (!['requested', 'pending_review', 'on_hold', 'approved'].includes(w.status)) return { error: 'This withdrawal is already ' + w.status + '.' };
  // The payout signer is signing it right now (lib/autoPayout.js): it is paid or refused within a minute.
  if (w.autoPayout?.state === 'signing') return { error: 'This withdrawal is being signed for an automatic payout. Wait a minute, then stop or cancel it in Automatic payouts.' };
  // A decision the withdrawal cannot take (for example holding one that is already on hold) is
  // answered, not thrown: nothing changes.
  const steps = { approve: w.status === 'on_hold' ? ['pending_review', 'approved'] : ['approved'], reject: ['rejected'], hold: ['on_hold'] }[decision];
  if (steps && !steps.every((to, i) => (W_TRANSITIONS[i ? steps[i - 1] : w.status] || []).includes(to))) return { error: 'This withdrawal is already ' + w.status.replace(/_/g, ' ') + '.' };
  // A final settlement pays an account that cannot withdraw itself: only the owner approves it (appeals review, October 2026).
  if (decision === 'approve' && w.finalSettlement && !roles.isOwner(staff)) return { error: 'Only the owner approves a final settlement.' };
  // A hold the owner placed is decided only by the owner (security review, October 2026): a
  // rejection would let the player ask again at once and skip the hold.
  if (['approve', 'reject'].includes(decision) && w.status === 'on_hold' && !roles.isOwner(staff)) {
    const hold = (w.history || []).filter((h) => h.status === 'on_hold').pop();
    if (hold && roles.isOwner((db.users || []).find((u) => u.id === hold.by))) return { error: 'The owner put this withdrawal on hold, so only the owner can ' + decision + ' it.' };
  }
  if (decision === 'approve') { if (w.status === 'on_hold') wMove(w, 'pending_review', staff.id, r); wMove(w, 'approved', staff.id, r); }
  else if (decision === 'reject') { wMove(w, 'rejected', staff.id, r); releaseWithdrawal(db, w, 'rejected'); notify(db, w.userId, 'wallet', 'Withdrawal rejected', usd(w.amountCents) + ' is back in your available Real Money. ' + r, '/wallet'); }
  else if (decision === 'hold') wMove(w, 'on_hold', staff.id, r);
  else return { error: 'Choose approve, reject or hold.' };
  audit(db, { actorUserId: staff.id, action: 'withdrawal_' + decision, targetType: 'withdrawal', targetId: w.id, after: { status: w.status, amountCents: w.amountCents }, reason: r });
  return { ok: true, withdrawal: w };
}
function cancelWithdrawal(db, user, withdrawalId) {
  const w = fin(db).withdrawals.find((x) => x.id === withdrawalId && x.userId === user.id);
  if (!w || !['requested', 'pending_review', 'approved'].includes(w.status) || w.autoPayout?.state === 'signing') return { error: 'This withdrawal can no longer be cancelled.' };
  wMove(w, w.status === 'requested' ? 'canceled' : 'rejected', user.id, 'Cancelled by the player');
  releaseWithdrawal(db, w, 'canceled');
  audit(db, { actorUserId: user.id, action: 'withdrawal_canceled', targetType: 'withdrawal', targetId: w.id, after: { amountCents: w.amountCents, status: w.status } }); // the request had a row too (audit review, October 2026)
  return { ok: true };
}

// ---------------- payouts ----------------
// Payout methods. "manual_usdt" (owner decision, October 2026): the owner pays each approved
// withdrawal by hand in USDT on Ethereum (ERC-20) and records it here (startManualPayout, then
// confirmManualPayout with the transaction hash, verified on Ethereum); nothing is sent
// automatically. It is on only with PAYOUTS_MANUAL_USDT=1, ETH_RPC_URL and PAYOUT_FROM_ADDRESS.
// "testpayout" exists for tests only. An automatic provider's send() records the intent first
// (processing, with the withdrawal id as the provider's idempotency key), so a crash can never
// lead to a second payment: a processing payout without an answer becomes "unknown" and is only
// ever settled by asking the provider (reconcile), never re-sent.
const eth = require('./eth');
const isPayoutWallet = (acc) => { const own = require('./usdtCheck').fromAddress(); return Boolean(own) && String(acc || '').trim().toLowerCase() === own; };
const PAYOUTS = {
  manual_usdt: {
    label: 'USDT (Ethereum, ERC-20)',
    manual: true,
    // The address is checked here (format and EIP-55 checksum) and confirmed by the player typing
    // it twice; nobody else can verify it, so it counts as verified once it passes.
    verifiesInstantly: true,
    // On only with PAYOUTS_MANUAL_USDT and on-chain verification set up (ETH_RPC_URL + PAYOUT_FROM_ADDRESS).
    // Also on while the automatic payout prototype pays USDT on a test network (lib/autoPayout.js).
    enabled: () => (/^(1|true|yes)$/i.test(String(process.env.PAYOUTS_MANUAL_USDT || '').trim()) && require('./usdtCheck').ready()) || require('./autoPayout').methodOn('eth'),
    // TokenBlox's own payout wallets are refused, as for Bitcoin: a transfer to itself would look paid.
    accountProblem: (acc) => eth.addressProblem(acc) || (isPayoutWallet(acc) || require('./autoPayout').isOwnWallet(acc) ? 'That is TokenBlox\'s own payout wallet. Enter your own Ethereum address.' : ''),
    normalize: (acc) => eth.checksumAddress(acc),
    hint: (acc) => acc.slice(0, 6) + '…' + acc.slice(-4)
  },
  // Manual BTC payouts (owner decision, October 2026; lib/btcPayout.js): a Bitcoin mainnet address,
  // checked here (format and checksum) and typed twice by the player. On only with
  // PAYOUTS_MANUAL_BTC and on-chain verification set up (lib/btcCheck.js).
  manual_btc: {
    label: 'Bitcoin (BTC)',
    manual: true,
    verifiesInstantly: true,
    // Also on while the automatic payout prototype pays Bitcoin on a test network (lib/autoPayout.js);
    // addresses then belong to that test network.
    enabled: () => require('./btcCheck').enabled() || require('./autoPayout').methodOn('btc'),
    accountProblem: (acc) => require('./btc').addressProblem(acc, require('./autoPayout').btcNetwork()) || (require('./btcCheck').fromAddresses().includes(require('./btc').normalize(acc)) || require('./autoPayout').isOwnWallet(acc) ? 'That is TokenBlox\'s own payout wallet. Enter your own Bitcoin address.' : ''),
    normalize: (acc) => require('./btc').normalize(acc),
    hint: (acc) => require('./btc').hint(acc)
  },
  testpayout: {
    webhookProvider: 'testpay',
    verifiesInstantly: true,
    enabled: () => process.env.NODE_ENV !== 'production' && String(process.env.TESTPAY_WEBHOOK_SECRET || '').length >= 16,
    sent: new Map(),
    async send(w) { if (this.sent.has(w.id)) return { ref: this.sent.get(w.id).ref, status: 'processing' }; const ref = 'po_' + w.id.slice(4); this.sent.set(w.id, { ref, status: 'processing', amount: w.amountCents }); return { ref, status: 'processing' }; },
    async lookup(withdrawalId) { return this.sent.get(withdrawalId) || null; }
  }
};
function payoutProvider() { return Object.entries(PAYOUTS).find(([, p]) => p.enabled()) || null; }
// Every payout method switched on, for the player's choice (USDT first, then Bitcoin).
function payoutMethods() { return Object.entries(PAYOUTS).filter(([, p]) => p.enabled()); }

// Step 1 (inside the serialized tick): approved → processing, money → payout:in_flight.
function markProcessing(db, w) {
  wMove(w, 'processing', null, 'Sent to the payout provider');
  w.payoutKey = w.id; w.sentAt = now(); w.payoutProvider = payoutProvider()?.[0] || null;
  journal.post(db, { kind: 'payout_sent', idemKey: 'wdr:' + w.id + ':sent', refs: { withdrawalId: w.id }, lines: [{ account: acct(w.userId, 'withdrawal'), currency: 'USD', amount: w.amountCents }, { account: 'payout:in_flight', currency: 'USD', amount: -w.amountCents }] });
}
// Provider confirmation (verified webhook or API lookup) completes or fails a payout once.
// Paid: the player receives payoutCents; withholding goes to the tax authority account; the
// provider fee the player was shown leaves with the payout. If the provider's real fee is
// lower, the difference goes back to the player (no hidden fee); if higher, TokenBlox pays it.
// payoutRef (the provider's or the blockchain's transaction reference) goes into the journal entry
// and is stored on the withdrawal only after that entry is written; extraRefs adds evidence to it.
function applyPayoutResult(db, w, result, source, { actualFeeCents = null, payoutRef = null, extraRefs = null } = {}) {
  if (!['processing', 'unknown'].includes(w.status)) return { ok: true, noop: true };
  const ref = payoutRef || w.payoutRef || null;
  if (result === 'paid' && w.feeModel === 'platform_v1') {
    // TokenBlox's fee is revenue; the provider's real cost is TokenBlox's expense (never the player's).
    wMove(w, 'completed', null, 'Confirmed by the payout provider (' + source + ')');
    const withheld = Number(w.withholdingCents || 0), payout = Number(w.payoutCents), feeIn = Number(w.tokenbloxFeeCents || 0);
    const realFee = Number.isSafeInteger(Number(actualFeeCents)) && Number(actualFeeCents) >= 0 ? Number(actualFeeCents) : Number(w.providerCostCents || 0);
    const lines = [{ account: 'payout:in_flight', currency: 'USD', amount: w.amountCents }, { account: 'provider:payouts:settled', currency: 'USD', amount: -(payout + realFee) }];
    if (withheld) lines.push({ account: 'tax:withheld:' + (w.withholdingCountry || 'XX'), currency: 'USD', amount: -withheld });
    if (feeIn) lines.push({ account: 'revenue:withdrawal_fees', currency: 'USD', amount: -feeIn });
    if (realFee) lines.push({ account: 'expense:provider_fees', currency: 'USD', amount: realFee });
    journal.post(db, { kind: 'payout_completed', idemKey: 'wdr:' + w.id + ':paid', refs: { withdrawalId: w.id, source, payoutRef: ref, ...(extraRefs || {}) }, lines });
    if (payoutRef) w.payoutRef = payoutRef;
    w.actualFeeCents = realFee; w.netFeeCents = feeIn - realFee;
    if (w.netFeeCents < 0) require('./economy').alertOwners(db, 'finance_withdrawal_loss', 'A withdrawal cost more than its fee', 'Withdrawal ' + w.id + ': the payout provider charged ' + usd(realFee) + ', more than the ' + usd(feeIn) + ' fee.');
    notify(db, w.userId, 'wallet', 'Withdrawal sent', usd(payout) + ' was paid out.', '/wallet');
  } else if (result === 'paid') {
    // Withdrawals requested before the platform fee (the player was shown the provider's fee).
    wMove(w, 'completed', null, 'Confirmed by the payout provider (' + source + ')');
    const shownFee = Number(w.providerFeeCents || 0), withheld = Number(w.withholdingCents || 0), payout = Number(w.payoutCents ?? w.amountCents);
    const realFee = Number.isSafeInteger(Number(actualFeeCents)) && Number(actualFeeCents) >= 0 ? Number(actualFeeCents) : shownFee;
    const lines = [{ account: 'payout:in_flight', currency: 'USD', amount: w.amountCents }, { account: 'provider:payouts:settled', currency: 'USD', amount: -(payout + realFee) }];
    if (withheld) lines.push({ account: 'tax:withheld:' + (w.withholdingCountry || 'XX'), currency: 'USD', amount: -withheld });
    if (shownFee > realFee) lines.push({ account: acct(w.userId, 'available'), currency: 'USD', amount: -(shownFee - realFee) });
    if (realFee > shownFee) lines.push({ account: 'expense:provider_fees', currency: 'USD', amount: realFee - shownFee });
    journal.post(db, { kind: 'payout_completed', idemKey: 'wdr:' + w.id + ':paid', refs: { withdrawalId: w.id, source, payoutRef: ref, ...(extraRefs || {}) }, lines });
    if (payoutRef) w.payoutRef = payoutRef;
    w.actualFeeCents = realFee;
    notify(db, w.userId, 'wallet', 'Withdrawal sent', usd(payout) + ' was paid out' + (shownFee > realFee ? ' and ' + usd(shownFee - realFee) + ' of the estimated fee came back to your wallet' : '') + '.', '/wallet');
  } else if (result === 'failed') {
    wMove(w, 'failed', null, 'Payout failed (' + source + ')');
    journal.post(db, { kind: 'payout_failed', idemKey: 'wdr:' + w.id + ':failed', refs: { withdrawalId: w.id }, lines: [{ account: 'payout:in_flight', currency: 'USD', amount: w.amountCents }, { account: acct(w.userId, 'available'), currency: 'USD', amount: -w.amountCents }] });
    notify(db, w.userId, 'wallet', 'Withdrawal failed', usd(w.amountCents) + ' is back in your available Real Money.', '/wallet');
  } else return { error: 'unknown result' };
  return { ok: true };
}
// Processing payouts with no answer for 30 minutes become "unknown" (needs reconciliation).
function markStale(db, nowMs = Date.now()) {
  let changed = false;
  for (const w of fin(db).withdrawals) if (w.status === 'processing' && !w.manualPayout && !w.autoPayout && nowMs - Date.parse(w.sentAt || w.createdAt) > 30 * 60000) { wMove(w, 'unknown', null, 'No answer from the payout provider'); changed = true; }
  return changed;
}
// Asks the provider about every unknown payout. Never sends money again.
async function reconcileUnknown(db) {
  const p = payoutProvider();
  if (!p || p[1].manual) return 0;
  let n = 0;
  for (const w of fin(db).withdrawals.filter((x) => x.status === 'unknown')) {
    const found = await p[1].lookup(w.payoutKey || w.id);
    if (!found) continue;
    if (found.status === 'paid' || found.status === 'failed') { applyPayoutResult(db, w, found.status, 'reconciliation'); n++; }
  }
  return n;
}

// Server tick (async, queued with the POSTs so nothing interleaves): sends approved withdrawals
// to the payout provider. The withdrawal is marked processing and saved BEFORE the network
// call, so a crash in between can only leave it "processing" (then "unknown" → reconcile),
// never paid twice.
async function processPayouts(loadDb, saveDb) {
  const security = require('./security');
  const p = payoutProvider();
  if (!p || p[1].manual) return;
  const ids = await security.serialize(async () => {
    const db = loadDb();
    if (exitOpen(db).error) return [];
    const ready = fin(db).withdrawals.filter((w) => w.status === 'approved' && !payoutBlocker(db, w));
    for (const w of ready) markProcessing(db, w);
    if (ready.length) saveDb(db);
    return ready.map((w) => w.id);
  });
  for (const wid of ids) {
    let answer = null;
    try { answer = await p[1].send(fin(loadDb()).withdrawals.find((w) => w.id === wid)); } catch { answer = null; }
    await security.serialize(async () => {
      const db = loadDb();
      const w = fin(db).withdrawals.find((x) => x.id === wid);
      if (w && answer?.ref) { w.payoutRef = answer.ref; saveDb(db); }
    });
  }
}

// Server version of reconcileUnknown: asks the provider outside the request queue, then
// applies the answers inside it.
async function reconcileUnknownQueued(loadDb, saveDb) {
  const security = require('./security');
  const p = payoutProvider();
  if (!p || p[1].manual) return 0;
  const wanted = await security.serialize(async () => fin(loadDb()).withdrawals.filter((w) => w.status === 'unknown').map((w) => ({ id: w.id, key: w.payoutKey || w.id })));
  const answers = [];
  for (const x of wanted) { try { const found = await p[1].lookup(x.key); if (found && (found.status === 'paid' || found.status === 'failed')) answers.push([x.id, found.status]); } catch {} }
  if (!answers.length) return 0;
  return security.serialize(async () => {
    const db = loadDb();
    let n = 0;
    for (const [wid, status] of answers) { const w = fin(db).withdrawals.find((x) => x.id === wid); if (w && applyPayoutResult(db, w, status, 'reconciliation').ok) n++; }
    if (n) saveDb(db);
    return n;
  });
}

// ---------------- manual USDT payouts (owner, two-step code checked by the route) ----------------
// Manual payouts need ETH_RPC_URL and PAYOUT_FROM_ADDRESS (lib/usdtCheck.js); without both they
// cannot be switched on, started or completed. There is no checklist-only way to mark one paid.
// 1. startManualPayout: an approved withdrawal becomes "processing" (money → payout:in_flight) so
//    the player can no longer cancel it. The address it goes to is the player's verified payout
//    address, copied onto the withdrawal at this moment. Only one manual payout can be unresolved
//    at a time (the payout wallet is shared, and its nonces must belong to one payout).
// 2. It starts as "preparing": the payout job reads the payout wallet's nonce from every node
//    (all must agree, with nothing waiting to be mined) and stores it (startNonce) before the owner
//    is shown what to send. Only then the owner sends exactly payoutCents in USDT on Ethereum to that
//    address from the payout wallet, with that nonce.
// 3. confirmManualPayout records the owner's claim: the transaction hash (used once), the USDT
//    amount (must equal the payout) and the network fee TokenBlox paid. A hash alone is not proof
//    of payment: the payout job (verifyManualPayouts) reads the transaction from Ethereum and
//    completes the payout only once it succeeded, moved exactly the payout in USDT from the payout
//    wallet to the player's address after the request, and has at least 12 confirmations. A
//    transaction that breaks a rule is rejected (the owner is alerted and records the right
//    transaction or "not sent"); nothing is paid on a rejected or unconfirmed claim. Completing goes
//    through applyPayoutResult with the transaction hash in the journal entry (payout:in_flight →
//    provider:payouts:settled, the TokenBlox fee to revenue, the network fee to expenses).
//    Each recorded transaction is kept as a payout attempt with its nonce; a claim whose nonce was
//    taken for good by another transaction (replaced or dropped) is rejected.
// 4. failManualPayout ("not sent") only records a request. No node can prove that a transaction was
//    never broadcast (it may be private, stuck or mined much later), so the money goes back to the
//    player only with a cancellation transaction: 0 ETH from the payout wallet to itself, no data,
//    succeeded, mined after the request, with a nonce at or above every nonce a payout attempt
//    could have used (requiredCancelNonce: the nonce stored before sending, every attempt's nonce,
//    every nonce a node saw pending at the request), final with 12 confirmations, seen identically
//    by every node (ETH_RPC_URL_2 when set), in two checks 5 minutes apart, 30 minutes after the
//    request, with no USDT to the player since the request. A transfer stops it for good. Without a
//    provable cancellation the money stays held; there is no other way to return it.
//    A claim being checked blocks "not sent" until it is rejected.
// 5. For 30 days after a refund the payout job keeps looking for USDT reaching the player (a payout
//    signed with a higher nonce than the cancellation could still be mined): if it appears, the
//    owners are alerted and the player gets a payment hold (no withdrawals) until the owner reviews.
// Every step is audited and raises a security event.
const usdtCheck = require('./usdtCheck');
const TX_HASH = /^0x[0-9a-fA-F]{64}$/;
// A "not sent" refund waits this long after the request (so a transfer sent just before is mined
// and seen first). Tests may shorten it outside production.
const notSentWaitMs = () => (process.env.NODE_ENV !== 'production' && /^\d+$/.test(process.env.PF_TEST_NOT_SENT_WAIT_MS || '') ? Number(process.env.PF_TEST_NOT_SENT_WAIT_MS) : 30 * 60000);
// Starting a payout needs manual payouts switched on; one already started can always be finished.
function manualCheck(db, actor, withdrawalId, status) {
  if (!require('./roles').isOwner(actor)) return { error: 'Only the owner records manual payouts.' };
  if (!usdtCheck.ready()) return { error: 'Manual payouts need on-chain verification: ' + usdtCheck.setupProblem() };
  if (status === 'approved' && !PAYOUTS.manual_usdt.enabled()) return { error: 'Manual USDT payouts are not switched on (PAYOUTS_MANUAL_USDT).' };
  const w = fin(db).withdrawals.find((x) => x.id === withdrawalId);
  if (!w) return { error: 'Withdrawal not found.' };
  if (w.userId === actor.id) return { error: 'You cannot pay out your own withdrawal.' };
  if (w.status !== status) return { error: 'This withdrawal is ' + w.status.replace(/_/g, ' ') + ', not ' + status + '.' };
  // Bitcoin payouts have their own steps (lib/btcPayout.js); these USDT steps never touch them.
  if (w.manualPayout?.asset === 'BTC' || w.payoutProvider === 'manual_btc') return { error: 'This is a Bitcoin payout. Use the Bitcoin payout steps.' };
  return { w };
}
function manualAudit(db, actor, action, w, detail, reason = '') {
  const who = actor ? '@' + actor.username : 'The payout check';
  audit(db, { actorUserId: actor?.id || null, action: 'withdrawal_manual_' + action, targetType: 'withdrawal', targetId: w.id, after: { status: w.status, amountCents: w.amountCents, payoutCents: w.payoutCents, ...detail }, reason });
  require('./security').logEvent(db, { type: 'finance_manual_payout_' + action, severity: 'high', userId: w.userId, detail: who + ' ' + action.replace(/_/g, ' ') + ' manual payout ' + w.id + ' (' + usd(w.payoutCents) + ')' });
}
function startManualPayout(db, actor, withdrawalId) {
  const c = manualCheck(db, actor, withdrawalId, 'approved'); if (c.error) return c;
  const w = c.w;
  if (exitOpen(db).error) return { error: exitOpen(db).error };
  const user = (db.users || []).find((u) => u.id === w.userId);
  const anyDest = (user?.payoutDestinations || []).find((d) => d.id === w.destinationId && d.verifiedAt && !d.removedAt);
  if (anyDest?.provider === 'manual_btc') return { error: 'This withdrawal is paid in Bitcoin. Use the Bitcoin payout steps.' };
  const dest = anyDest?.provider === 'manual_usdt' ? anyDest : null;
  if (!dest) return { error: 'The player\'s payout address changed or is missing since this withdrawal was requested. Reject it (the money goes back to the player) and ask them to request again.' };
  if (eth.addressProblem(dest.account)) return { error: 'The saved address is not a valid Ethereum address. Reject this withdrawal.' };
  if (isPayoutWallet(dest.account)) return { error: 'The player\'s address is the payout wallet itself. Reject this withdrawal.' };
  const blocked = payoutBlocker(db, w); if (blocked) return { error: blocked };
  if (w.autoPayout?.state === 'signing') return { error: 'This withdrawal is being signed for an automatic payout right now.' };
  // One unresolved manual payout at a time: they share the payout wallet and its nonces.
  const busy = fin(db).withdrawals.find((x) => x.id !== w.id && x.status === 'processing' && x.manualPayout && x.manualPayout.asset !== 'BTC');
  if (busy) return { error: 'Another manual payout (' + busy.id + ') is not resolved yet. Finish it first: it must be paid on Ethereum or refunded with a proven cancellation.' };
  markProcessing(db, w);
  w.payoutProvider = 'manual_usdt';
  // "preparing" until the payout job has stored the wallet's nonce; nothing may be sent before.
  w.manualPayout = { address: dest.account, network: 'ethereum', asset: 'USDT', amountUsdt: (w.payoutCents / 100).toFixed(2), startedBy: actor.id, startedAt: now(), phase: 'preparing' };
  manualAudit(db, actor, 'started', w, { address: dest.account });
  return { ok: true, withdrawal: w };
}
const hashUsed = (db, w, hash) => fin(db).withdrawals.some((x) => x.id !== w.id && [x.manualPayout?.txHash, x.manualPayout?.claim?.txHash].some((h) => String(h || '').toLowerCase() === hash.toLowerCase()));
// Completes a claim verified on Ethereum. The hash goes into the journal entry first and is stored
// on the withdrawal only once that entry is written.
function completeManualPayout(db, w, evidence) {
  const claim = w.manualPayout.claim;
  const r = applyPayoutResult(db, w, 'paid', 'manual', { actualFeeCents: claim.networkFeeCents, payoutRef: claim.txHash, extraRefs: { verification: 'verified_onchain', network: 'ethereum', asset: 'USDT' } });
  if (r.error) return r;
  Object.assign(w.manualPayout, { txHash: claim.txHash, amountUsdt: claim.amountUsdt, networkFeeCents: claim.networkFeeCents, confirmedBy: claim.by, confirmedAt: now(), verification: { state: 'verified_onchain', at: now(), ...evidence } });
  delete w.manualPayout.claim;
  manualAudit(db, null, 'verified', w, { txHash: w.manualPayout.txHash, networkFeeCents: claim.networkFeeCents, verification: 'verified_onchain' });
  return { ok: true, withdrawal: w, completed: true };
}
function confirmManualPayout(db, actor, withdrawalId, { txHash, amountUsdt, networkFee, nonce } = {}) {
  const c = manualCheck(db, actor, withdrawalId, 'processing'); if (c.error) return c;
  const w = c.w;
  if (!w.manualPayout) return { error: 'This payout was not started as a manual payout.' };
  if (!sendable(w)) return { error: 'This payout is still being prepared: the payout wallet\'s nonce is read from Ethereum first. Do not send anything until the payout shows what to send.' };
  const hash = String(txHash || '').trim();
  if (!TX_HASH.test(hash)) return { error: 'Enter the transaction hash: 0x followed by 64 letters and digits.' };
  if (hashUsed(db, w, hash)) return { error: 'That transaction hash is already recorded for another payout.' };
  if (w.manualPayout.notSent?.cancelTxHash?.toLowerCase() === hash.toLowerCase()) return { error: 'That hash is recorded as the cancellation transaction.' };
  const sent = String(amountUsdt ?? '').trim();
  if (!/^\d+(\.\d{1,6})?$/.test(sent) || !/^\d+(\.\d{1,2})?0*$/.test(sent) || Math.round(Number(sent) * 100) !== w.payoutCents) return { error: 'Send and record exactly ' + w.manualPayout.amountUsdt + ' USDT (the payout shown to the player).' };
  const feeRaw = String(networkFee ?? '').trim();
  const feeCents = /^\d+(\.\d{1,2})?$/.test(feeRaw) ? Math.round(Number(feeRaw) * 100) : NaN;
  if (!Number.isSafeInteger(feeCents) || feeCents < 0 || feeCents > 5000) return { error: 'Enter the network fee you paid in dollars (0 to 50).' };
  const nonceRaw = String(nonce ?? '').trim();
  if (nonceRaw && !/^\d{1,9}$/.test(nonceRaw)) return { error: 'The nonce is a whole number (your wallet shows it with the transaction).' };
  const replaced = w.manualPayout.claim?.txHash || null;
  w.manualPayout.claim = { txHash: hash, amountUsdt: Number(sent).toFixed(2), networkFeeCents: feeCents, by: actor.id, at: now() };
  w.manualPayout.verification = { state: 'pending', since: now(), reason: 'Waiting for the payout check to read the transaction from Ethereum.' };
  // Every transaction the owner records is kept as a payout attempt with its nonce, so a later
  // "not sent" refund can require a cancellation that covers it.
  w.manualPayout.attempts = [...(w.manualPayout.attempts || []).filter((a) => a.txHash.toLowerCase() !== hash.toLowerCase()), { txHash: hash, declaredNonce: nonceRaw ? Number(nonceRaw) : null, nonce: null, status: 'recorded', at: now(), by: actor.id }];
  // Recording a transaction withdraws a "not sent" request that has not been refunded.
  const withdrawnNotSent = w.manualPayout.notSent && !w.manualPayout.notSent.refundedAt ? w.manualPayout.notSent : null;
  if (withdrawnNotSent) delete w.manualPayout.notSent;
  manualAudit(db, actor, replaced ? 'claim_replaced' : 'claimed', w, { txHash: hash, networkFeeCents: feeCents, ...(nonceRaw ? { declaredNonce: Number(nonceRaw) } : {}), ...(replaced ? { replacedTxHash: replaced } : {}), ...(withdrawnNotSent ? { withdrewNotSentFrom: withdrawnNotSent.at } : {}) });
  return { ok: true, withdrawal: w, pending: true };
}
// Ready to send: the wallet's nonce is stored (older records without a phase count once it is).
const sendable = (w) => Number.isInteger(w.manualPayout?.startNonce) && w.manualPayout.phase !== 'preparing';
const attemptOf = (w, hash) => (w.manualPayout.attempts || []).find((a) => a.txHash.toLowerCase() === String(hash).toLowerCase());
function rejectClaim(db, w, txHash, reason, detail = {}) {
  w.manualPayout.rejectedClaims = [...(w.manualPayout.rejectedClaims || []), { ...w.manualPayout.claim, rejectedAt: now(), reason }].slice(-10);
  delete w.manualPayout.claim;
  w.manualPayout.verification = { state: 'rejected', at: now(), reason };
  manualAudit(db, null, 'claim_rejected', w, { txHash, ...detail }, reason);
  require('./economy').alertOwners(db, 'finance_manual_payout_rejected', 'A USDT payout did not check out', 'Withdrawal ' + w.id + ' (' + usd(w.payoutCents) + '): ' + reason + ' Record the right transaction, or "Not sent" if nothing was sent.');
}
// Applies one answer of the Ethereum check (inside the request queue). The claim must still be
// the one that was checked. `info` is what the node knows about the transaction (sender, nonce)
// and `nonces` the payout wallet's nonces, for replaced or dropped transactions.
function applyManualCheck(db, withdrawalId, txHash, result, { info = null, nonces = null } = {}) {
  const w = fin(db).withdrawals.find((x) => x.id === withdrawalId);
  if (!w || w.status !== 'processing' || w.manualPayout?.claim?.txHash !== txHash) return false;
  const attempt = attemptOf(w, txHash);
  let changed = false;
  if (attempt && info && info.nonce !== null && attempt.nonce !== info.nonce) {
    if (attempt.declaredNonce !== null && attempt.declaredNonce !== info.nonce) { rejectClaim(db, w, txHash, 'The transaction uses nonce ' + info.nonce + ', not the nonce ' + attempt.declaredNonce + ' you recorded.'); return true; }
    attempt.nonce = info.nonce; changed = true;
  }
  if (result.state === 'verified') { if (attempt) attempt.status = 'paid'; return completeManualPayout(db, w, { reason: result.reason, ...result.detail }).ok === true; }
  if (result.state === 'rejected') { if (attempt) attempt.status = 'rejected'; rejectClaim(db, w, txHash, result.reason, result.detail || {}); return true; }
  // Not on the chain: once the payout wallet's nonce has moved past this transaction's nonce for
  // good (final), another transaction took that nonce and this one can never be mined.
  const knownNonce = attempt ? (attempt.nonce ?? attempt.declaredNonce) : null;
  if (result.state === 'pending' && !info?.blockNumber && knownNonce !== null && knownNonce !== undefined && nonces && nonces.final > knownNonce && !/confirmations/.test(result.reason)) {
    if (attempt) attempt.status = 'replaced';
    rejectClaim(db, w, txHash, 'Nonce ' + knownNonce + ' was used by another transaction from the payout wallet, so this transaction was replaced or dropped and can never be mined. If a replacement paid the player, record that transaction.');
    return true;
  }
  const before = w.manualPayout.verification || {};
  // Same answer as last time: nothing to save (the database is not rewritten every minute).
  if (before.reason === result.reason && before.state === result.state) return changed;
  w.manualPayout.verification = { state: result.state, since: before.since || now(), checkedAt: now(), reason: result.reason, ...(result.detail ? { detail: result.detail } : {}) };
  return true;
}
// The lowest nonce a cancellation must use: every nonce a payout attempt could have used. That is
// the wallet's next nonce when the payout started, every recorded attempt's nonce, and every nonce
// a node saw pending when "not sent" was first checked. null while the start nonce is unknown.
function requiredCancelNonce(w) {
  const mp = w.manualPayout || {}, ns = mp.notSent || {};
  if (!Number.isInteger(mp.startNonce) || !Number.isInteger(ns.pendingSeen)) return null;
  const attempts = (mp.attempts || []).map((a) => a.nonce ?? a.declaredNonce).filter((n) => Number.isInteger(n));
  return Math.max(mp.startNonce, ns.pendingSeen - 1, ...attempts);
}
// Applies one answer of the "not sent" check (inside the request queue). The request must still be
// the one that was checked, with no transaction recorded since. A refund needs the same proof in two
// checks at least PROOF_GAP_MS apart, and NOT_SENT_WAIT after the request.
const PROOF_GAP_MS = 5 * 60000;
function applyNotSentCheck(db, withdrawalId, requestedAt, result, nowMs = Date.now()) {
  const w = fin(db).withdrawals.find((x) => x.id === withdrawalId);
  const ns = w?.manualPayout?.notSent;
  if (!w || w.status !== 'processing' || !ns || ns.at !== requestedAt || ns.refundedAt || w.manualPayout.claim) return false;
  const at = new Date(nowMs).toISOString();
  ns.checkedAt = at; ns.lastState = result.state;
  if (!Number.isInteger(ns.pendingSeen) && result.nonces) ns.pendingSeen = result.nonces.pending;
  if (result.nonces) ns.walletPending = result.nonces.pending > result.nonces.mined;
  if (result.state === 'sent') {
    const first = ns.state !== 'blocked';
    Object.assign(ns, { state: 'blocked', reason: result.reason, found: result.found, provenAt: null, provenBlockHash: null });
    if (first) {
      manualAudit(db, null, 'not_sent_blocked', w, { found: result.found }, result.reason);
      require('./economy').alertOwners(db, 'finance_manual_payout_not_sent_blocked', 'A "not sent" refund was stopped', 'Withdrawal ' + w.id + ' (' + usd(w.payoutCents) + '): ' + result.reason);
    }
    return true;
  }
  // Once USDT was seen going to the player, the request stays stopped even if a later answer no
  // longer shows it (a re-org or a node that lost it); the owner records the transaction instead,
  // or asks again with "Not sent".
  if (ns.state === 'blocked') return true;
  if (result.state === 'proven') {
    const same = ns.provenAt && ns.provenBlockHash === result.blockHash && ns.provenNonce === result.nonce;
    if (!same) { Object.assign(ns, { state: 'waiting', provenAt: at, provenBlockHash: result.blockHash, provenNonce: result.nonce, reason: result.reason + ' Checking again in ' + Math.round(PROOF_GAP_MS / 60000) + ' minutes before refunding.' }); return true; }
    if (nowMs - Date.parse(ns.provenAt) >= PROOF_GAP_MS && nowMs - Date.parse(ns.at) >= notSentWaitMs()) {
      const r = applyPayoutResult(db, w, 'failed', 'manual');
      if (r.error) return false;
      Object.assign(ns, { state: 'refunded', refundedAt: at, reason: result.reason });
      Object.assign(w.manualPayout, { failedBy: ns.by, failedAt: at, failReason: ns.why });
      manualAudit(db, null, 'not_sent', w, { cancelTxHash: ns.cancelTxHash, cancelNonce: result.nonce, cancelBlockHash: result.blockHash, nodes: result.nodes }, ns.why);
      return true;
    }
    ns.reason = result.reason + ' Refund after ' + Math.round(notSentWaitMs() / 60000) + ' minutes from the request and a second matching check.';
    return true;
  }
  Object.assign(ns, { state: result.state === 'unproven' ? 'needs_proof' : result.state, reason: result.reason, provenAt: null, provenBlockHash: null, provenNonce: null });
  return true;
}
// Payout job: reads each started payout's wallet nonce, each claimed transaction and each "not
// sent" request from Ethereum outside the request queue, then applies the answers inside it. Never
// sends money.
async function verifyManualPayouts(loadDb, saveDb, { nowMs = Date.now() } = {}) {
  if (!usdtCheck.ready()) return 0;
  const security = require('./security');
  const work = await security.serialize(async () => {
    const list = fin(loadDb()).withdrawals.filter((w) => w.status === 'processing' && w.manualPayout && w.manualPayout.asset !== 'BTC');
    return {
      starts: list.filter((w) => !sendable(w)).map((w) => w.id),
      watch: fin(loadDb()).withdrawals.filter((w) => w.status === 'failed' && w.manualPayout?.asset !== 'BTC' && w.manualPayout?.notSent?.refundedAt && !w.manualPayout.lateTransfer && Date.parse(w.manualPayout.notSent.refundedAt) > nowMs - WATCH_AFTER_REFUND_MS).map((w) => ({ id: w.id, address: w.manualPayout.address, payoutCents: w.payoutCents, sinceMs: Date.parse(w.createdAt) })),
      claims: list.filter((w) => w.manualPayout.claim?.txHash).map((w) => ({ id: w.id, txHash: w.manualPayout.claim.txHash, address: w.manualPayout.address, payoutCents: w.payoutCents, notBeforeMs: Date.parse(w.createdAt) })),
      notSent: list.filter((w) => !w.manualPayout.claim && w.manualPayout.notSent && !w.manualPayout.notSent.refundedAt).map((w) => ({ id: w.id, at: w.manualPayout.notSent.at, cancelTxHash: w.manualPayout.notSent.cancelTxHash || null, address: w.manualPayout.address, payoutCents: w.payoutCents, sinceMs: Date.parse(w.createdAt), requestedAtMs: Date.parse(w.manualPayout.notSent.at) }))
    };
  });
  if (!work.starts.length && !work.claims.length && !work.notSent.length && !work.watch.length) return 0;
  const urls = usdtCheck.nodeUrls();
  // The payout wallet as every node sees it; any failing node leaves it unknown (nothing is
  // prepared and no claim is rejected as replaced this round).
  let nonces = null, nonceProblem = '';
  try { nonces = await usdtCheck.walletState(urls); } catch (err) { nonceProblem = 'Could not read the payout wallet from every Ethereum node: ' + String(err.message || err).replace(/https?:\/\/\S+/g, '[node]').slice(0, 160); }
  const watchFound = [];
  for (const x of work.watch) { try { const r = await usdtCheck.transfersAfterRefund({ ...x, nowMs }); if (r.found.length) watchFound.push([x, r.found]); } catch {} }
  const answers = [];
  for (const x of work.claims) {
    let result, info = null;
    try {
      const results = [];
      for (const url of urls) results.push(usdtCheck.check(await usdtCheck.fetchEvidence(x.txHash, url), x));
      // The transaction as every node knows it: its nonce counts only when all nodes report the same.
      const infos = [];
      for (const url of urls) infos.push(await usdtCheck.txInfo(x.txHash, url));
      info = infos.every((i) => i && i.nonce === infos[0].nonce && i.from === infos[0].from) ? { ...infos[0], blockNumber: infos.every((i) => i.blockNumber) ? infos[0].blockNumber : null } : (infos.some(Boolean) ? { ...infos.find(Boolean), nonce: null } : null);
      // Every node must verify the same thing; a rejection on any node rejects.
      result = results.find((r) => r.state === 'rejected') || (results.every((r) => r.state === 'verified') ? results[0] : results.find((r) => r.state === 'error') || results.find((r) => r.state !== 'verified') || results[0]);
    } catch (err) { result = { state: 'error', reason: 'Could not read the transaction: ' + String(err.message || err).slice(0, 200) }; }
    answers.push([x, result, info]);
  }
  // The first not-sent check also records the pending nonce it saw, so read the state again inside.
  const notSentAnswers = [];
  for (const x of work.notSent) notSentAnswers.push([x, x]);
  const evidence = [];
  for (const [x] of notSentAnswers) {
    const required = await security.serialize(async () => { const w = fin(loadDb()).withdrawals.find((y) => y.id === x.id); return w ? requiredCancelNonce(w) : null; });
    // Until the start nonce and the pending nonce are known, ask with an impossible requirement:
    // the answer still reports transfers and nonces, but can never prove a cancellation.
    let result;
    try { result = await usdtCheck.notSentEvidence({ ...x, requiredNonce: required === null ? Number.MAX_SAFE_INTEGER : required, nowMs }); } catch (err) { result = { state: 'error', reason: 'Could not check Ethereum: ' + String(err.message || err).slice(0, 200) }; }
    if (required === null && result.state !== 'sent' && result.state !== 'error') result = { ...result, state: 'unproven', invalid: false, reason: result.state === 'proven' || /nonce/.test(result.reason) ? 'Recording the payout wallet\'s nonces first; checking again in a minute.' : result.reason };
    evidence.push([x, result]);
  }
  return security.serialize(async () => {
    const db = loadDb();
    let n = 0;
    for (const id of work.starts) {
      const w = fin(db).withdrawals.find((y) => y.id === id);
      if (!w || w.status !== 'processing' || !w.manualPayout || w.manualPayout.asset === 'BTC' || sendable(w)) continue;
      // Prepared only when every node agrees on the wallet's nonce with nothing waiting to be mined.
      const problem = !nonces ? nonceProblem : !nonces.agree ? (nonces.nodes.some((x) => x.pending > x.mined) ? 'The payout wallet has a transaction waiting to be mined. Wait until it is mined (or replaced) before this payout can be prepared.' : 'The Ethereum nodes disagree about the payout wallet\'s nonce; waiting until they agree.') : '';
      if (problem) { if (w.manualPayout.prepareProblem !== problem) { w.manualPayout.prepareProblem = problem; n++; } continue; }
      Object.assign(w.manualPayout, { startNonce: nonces.mined, startNonceAt: new Date(nowMs).toISOString(), phase: 'send' });
      delete w.manualPayout.prepareProblem;
      manualAudit(db, null, 'prepared', w, { startNonce: nonces.mined, nodes: urls.length });
      n++;
    }
    // A transfer recorded for any payout is that payout, not a late one. While another payout to
    // the same address is open, its transaction may not be recorded yet: wait until it resolves.
    const known = new Set(fin(db).withdrawals.flatMap((y) => { const mp = y.manualPayout || {}; return [mp.txHash, mp.claim?.txHash, ...(mp.attempts || []).map((a) => a.txHash), ...(mp.rejectedClaims || []).map((r) => r.txHash)]; }).filter(Boolean).map((h) => String(h).toLowerCase()));
    for (const [x, all] of watchFound) {
      const w = fin(db).withdrawals.find((y) => y.id === x.id);
      if (!w || w.manualPayout?.lateTransfer) continue;
      if (fin(db).withdrawals.some((y) => y.id !== w.id && y.status === 'processing' && y.manualPayout && y.manualPayout.asset !== 'BTC' && String(y.manualPayout.address).toLowerCase() === String(w.manualPayout.address).toLowerCase())) continue;
      const found = all.filter((f) => !known.has(String(f.txHash).toLowerCase()));
      if (!found.length) continue;
      w.manualPayout.lateTransfer = { at: new Date(nowMs).toISOString(), found };
      require('./payments').hold(db, w.userId, 'USDT reached your payout address after withdrawal ' + w.id + ' was returned to you; the owner is checking it', null, 'review', 'a payment on your account needs a check');
      manualAudit(db, null, 'late_transfer_after_refund', w, { found });
      require('./economy').alertOwners(db, 'finance_manual_payout_late_transfer', 'USDT went out after a "not sent" refund', 'Withdrawal ' + w.id + ' (' + usd(w.payoutCents) + ') was refunded, but USDT then reached the player: ' + found.map((f) => f.txHash).join(', ') + '. The player may have been paid twice. Their account is on a payment hold (no withdrawals) until you review it.');
      n++;
    }
    for (const [x, result, info] of answers) if (applyManualCheck(db, x.id, x.txHash, result, { info, nonces })) n++;
    for (const [x, result] of evidence) if (applyNotSentCheck(db, x.id, x.at, result, nowMs)) n++;
    if (n) saveDb(db);
    return answers.filter(([, r]) => r.state === 'verified').length;
  });
}
// "Not sent": records the request (and, when given, the cancellation transaction). The payout job
// refunds the player only with a final cancellation that covers every payout attempt.
function failManualPayout(db, actor, withdrawalId, reason, { cancelTxHash } = {}) {
  const c = manualCheck(db, actor, withdrawalId, 'processing'); if (c.error) return c;
  const w = c.w;
  if (!w.manualPayout) return { error: 'This payout was not started as a manual payout.' };
  const why = String(reason || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  if (why.length < 10) return { error: 'Write why nothing was sent (at least 10 characters).' };
  if (w.manualPayout.claim) return { error: 'A transaction is recorded for this payout and is being checked on Ethereum. "Not sent" is possible only if that check rejects it.' };
  const cancel = String(cancelTxHash || '').trim();
  if (cancel && !TX_HASH.test(cancel)) return { error: 'The cancellation transaction hash is 0x followed by 64 letters and digits.' };
  if (cancel && (hashUsed(db, w, cancel) || attemptOf(w, cancel))) return { error: 'That hash is recorded as a payout transaction, not a cancellation.' };
  const previous = w.manualPayout.notSent || null;
  if (previous && previous.cancelTxHash && cancel && previous.cancelTxHash.toLowerCase() === cancel.toLowerCase() && previous.state !== 'blocked') return { error: 'That cancellation is already recorded and being checked.' };
  // A repeated request keeps the first request time, so the cancellation must still come after it.
  w.manualPayout.notSent = { ...(previous || {}), by: actor.id, at: previous?.at || now(), why: why.slice(0, 300), cancelTxHash: cancel || previous?.cancelTxHash || null, state: 'checking', reason: 'Waiting for the payout check to look at Ethereum.', provenAt: null, provenBlockHash: null, provenNonce: null };
  manualAudit(db, actor, previous ? 'not_sent_updated' : 'not_sent_requested', w, { cancelTxHash: w.manualPayout.notSent.cancelTxHash, ...(previous ? { previousState: previous.state } : {}) }, why);
  return { ok: true, withdrawal: w, pending: true, needsCancellation: !w.manualPayout.notSent.cancelTxHash };
}
// After a "not sent" refund, the payout job keeps watching the player's address this long.
const WATCH_AFTER_REFUND_MS = 30 * 86400000;

module.exports = { reverseSettlement, ownerFinalSettlement, settlementGround, payoutMethods, startManualPayout, confirmManualPayout, failManualPayout, requiredCancelNonce, WATCH_AFTER_REFUND_MS, verifyManualPayouts, applyManualCheck, applyNotSentCheck, notSentWaitMs, TX_HASH, setPayoutDestination, reconcileUnknownQueued, processPayouts, CASH_MIN_STAKE, CASH_MAX_STAKE, cashBalances, tokenStakeCents, reserves, reserveWatch, open, stakeProblem, lockStake, settleCash, refundCash, releaseHolds, clearReview, riskScore, requestWithdrawal, review, cancelWithdrawal, withdrawalProblem, payoutBlocker, markProcessing, applyPayoutResult, markStale, reconcileUnknown, PAYOUTS, payoutProvider, W_TRANSITIONS };
module.exports.exitOpen = exitOpen; // wind-down exits (finance review, October 2026)
