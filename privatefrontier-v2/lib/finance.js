// TokenBlox finance core (docs/financial/FINANCIAL_SYSTEM.md, phase F2).
//
// Every Token carries a funding class ("pool"):
//   promo           free or promotional Tokens: the starting credit, staff and owner grants,
//                   giveaways, tournament and referral prizes, tips received, Token-match
//                   winnings and every Token that existed before this module (entries without
//                   a pool are promo).
//   funded_pending  paid for, but the payment has not cleared yet.
//   funded          paid for and cleared. The only Tokens that can ever back a cash stake.
//
// Rules this module enforces (and lib/security.js integrityCheck verifies afterwards):
//   - Spending takes promo first, then funded_pending, then funded, so paid Tokens are kept.
//   - A refund returns exactly the pools that were locked.
//   - A Token-match winner gets their own stake back in its original pools; whatever they win
//     from opponents arrives as promo. Tips always arrive as promo.
//   - Nothing moves a Token to a higher pool except a credit that names a verified funding
//     reference (a cleared payment, phase F4) or the return of the same player's own locked
//     funded Tokens from the same match.
// Every movement is a normal entry in the sealed Token ledger (lib/store.js appendLedger).
const { appendLedger, id } = require('./store');

const POOLS = ['promo', 'funded_pending', 'funded'];
const SPEND_ORDER = ['promo', 'funded_pending', 'funded'];
// Highest value first: what is handed back to a winner as their own stake.
const RETURN_ORDER = ['funded', 'funded_pending', 'promo'];
const POOL_LABELS = { promo: 'Promotional', funded_pending: 'Purchased (clearing)', funded: 'Purchased' };

function poolOf(entry) { return POOLS.includes(entry?.pool) ? entry.pool : 'promo'; }
function emptyPools() { return { promo: 0, funded_pending: 0, funded: 0 }; }

function poolBalances(db, userId) {
  const out = emptyPools();
  if (!userId) return out;
  for (const e of db.ledger || []) if (e.userId === userId) out[poolOf(e)] += Number(e.amountCents || 0);
  return out;
}

// How a debit of `amount` is split across pools. Never takes more from a pool than it holds;
// if the whole balance is short (callers check the total first, so only legacy paths such as
// an owner taking back an already spent prize get here) the rest is booked on promo, exactly
// as the single-balance ledger did before.
function spendPlan(db, userId, amount, order = SPEND_ORDER) {
  const bal = poolBalances(db, userId);
  const parts = [];
  let left = amount;
  for (const pool of order) {
    if (left <= 0) break;
    const take = Math.min(left, Math.max(0, bal[pool]));
    if (take > 0) { parts.push({ pool, amountCents: take }); left -= take; }
  }
  if (left > 0) {
    const promo = parts.find((p) => p.pool === 'promo');
    if (promo) promo.amountCents += left; else parts.unshift({ pool: 'promo', amountCents: left });
  }
  return parts;
}

function checkAmount(amountCents) {
  const n = Number(amountCents);
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error('Finance refused a non-positive or invalid amount: ' + String(amountCents));
  return n;
}

// Takes Tokens out of a wallet (positive amount). One ledger entry per pool used, all sharing
// a groupId so the movement can be found, shown and reversed as one.
function debit(db, { userId, amountCents, type, order = SPEND_ORDER, ...refs }) {
  const amount = checkAmount(amountCents);
  const groupId = id('grp');
  const entries = spendPlan(db, userId, amount, order).map((part) =>
    appendLedger(db, { ...refs, userId, type, pool: part.pool, groupId, amountCents: -part.amountCents }));
  return { groupId, entries, id: entries[0].id };
}

// Adds Tokens. Only promo can be created freely; funded pools need a funding reference
// (payments, phase F4) or must be the return of the player's own locked Tokens (match code).
function credit(db, { userId, amountCents, type, pool = 'promo', fundingRef = null, returnOf = null, ...refs }) {
  const amount = checkAmount(amountCents);
  if (!POOLS.includes(pool)) throw new Error('Finance refused an unknown pool: ' + pool);
  if (pool !== 'promo' && !fundingRef && !returnOf) throw new Error('Finance refused to create ' + pool + ' Tokens without a verified funding reference.');
  return appendLedger(db, { ...refs, userId, type, pool, amountCents: amount, ...(fundingRef ? { fundingRef } : {}), ...(returnOf ? { returnOf } : {}) });
}

// What one player still has locked in one match, per pool (match_lock minus match_refund).
function heldByPool(db, matchId, userId) {
  const out = emptyPools();
  for (const e of db.ledger || []) {
    if (e.matchId !== matchId || e.userId !== userId) continue;
    if (e.type === 'match_lock' || e.type === 'match_refund') out[poolOf(e)] -= Number(e.amountCents || 0);
  }
  for (const k of POOLS) out[k] = Math.max(0, out[k]);
  return out;
}

// Returns everything a player still has locked in a match, pool by pool.
function refundHeld(db, { matchId, userId, note = '', actorUserId = null, type = 'match_refund' }) {
  const held = heldByPool(db, matchId, userId);
  const groupId = id('grp');
  const entries = [];
  for (const pool of RETURN_ORDER) {
    if (held[pool] <= 0) continue;
    entries.push(appendLedger(db, { userId, matchId, type, pool, groupId, amountCents: held[pool], note, actorUserId, ...(pool !== 'promo' ? { returnOf: 'match:' + matchId } : {}) }));
  }
  return { groupId, entries, total: entries.reduce((s, e) => s + e.amountCents, 0) };
}

// Pays a Token-match winner `payout`: first their own locked stake back in its own pools
// (highest value first), then the rest (won from opponents) as promo.
function payPrize(db, { matchId, userId, payout, note = 'Match prize', type = 'match_prize' }) {
  const amount = checkAmount(payout);
  const own = heldByPool(db, matchId, userId);
  const groupId = id('grp');
  const pools = {};
  let left = amount;
  for (const pool of RETURN_ORDER) {
    if (pool === 'promo' || left <= 0) continue;
    const back = Math.min(left, own[pool]);
    if (back > 0) { pools[pool] = back; left -= back; }
  }
  if (left > 0) pools.promo = left;
  const entries = Object.entries(pools).map(([pool, cents]) =>
    appendLedger(db, { userId, matchId, type, pool, groupId, amountCents: cents, note, ...(pool !== 'promo' ? { returnOf: 'match:' + matchId } : {}) }));
  return { groupId, entries, pools };
}

// Takes back a payout pool by pool (owner decision changes). `pools` is what was paid; old
// matches without a breakdown were all promo.
function reversePayout(db, { matchId, userId, amountCents, pools = null, note = '', actorUserId = null }) {
  const parts = pools && typeof pools === 'object' ? Object.entries(pools).filter(([p, c]) => POOLS.includes(p) && Number(c) > 0) : [['promo', Number(amountCents || 0)]];
  const groupId = id('grp');
  return parts.filter(([, c]) => c > 0).map(([pool, cents]) =>
    appendLedger(db, { userId, matchId, type: 'decision_reversal', pool, groupId, amountCents: -Number(cents), note, actorUserId }));
}

// Reverses one recorded movement (all entries of its group) in the same pools.
function reverseGroup(db, firstEntry, { type = 'admin_adjustment', note = '', actorUserId = null }) {
  const group = firstEntry.groupId ? (db.ledger || []).filter((e) => e.groupId === firstEntry.groupId) : [firstEntry];
  const groupId = id('grp');
  return group.map((e) => appendLedger(db, { userId: e.userId, type, pool: poolOf(e), groupId, amountCents: -Number(e.amountCents || 0), note, actorUserId, ...(poolOf(e) !== 'promo' && Number(e.amountCents) < 0 ? { returnOf: 'txn:' + e.id } : {}) }));
}

// Wallet breakdown for pages: totals per pool, plus what is locked in unfinished matches.
function walletBreakdown(db, userId) {
  const pools = poolBalances(db, userId);
  const { userLockedBalance } = require('./store');
  const total = pools.promo + pools.funded_pending + pools.funded;
  return { ...pools, total, locked: userLockedBalance(db, userId), cashStakeable: Math.max(0, pools.funded) };
}

// Ledger checks for lib/security.js integrityCheck: pools that must never go below zero and
// any funded Tokens that appeared without a funding reference or a matching return.
function poolIssues(db) {
  const issues = [];
  const byUser = new Map();
  const lockedFunded = new Map(); // user|match|pool -> net locked
  for (const e of db.ledger || []) {
    if (e.pool !== undefined && !POOLS.includes(e.pool)) issues.push({ key: 'bad_pool:' + e.id, severity: 'critical', text: 'Transaction ' + e.id + ' has an unknown funding class.' });
    if (!e.userId) continue;
    const pool = poolOf(e), amount = Number(e.amountCents || 0);
    if (!byUser.has(e.userId)) byUser.set(e.userId, emptyPools());
    byUser.get(e.userId)[pool] += amount;
    if (pool === 'promo') continue;
    const k = e.userId + '|' + (e.matchId || '') + '|' + pool;
    if (amount < 0) { if (e.matchId) lockedFunded.set(k, (lockedFunded.get(k) || 0) - amount); continue; }
    if (e.fundingRef) continue;
    if (e.returnOf && e.matchId && (lockedFunded.get(k) || 0) >= amount) { lockedFunded.set(k, lockedFunded.get(k) - amount); continue; }
    if (e.returnOf && String(e.returnOf).startsWith('txn:')) {
      const orig = (db.ledger || []).find((x) => 'txn:' + x.id === e.returnOf);
      if (orig && orig.userId === e.userId && poolOf(orig) === pool && -Number(orig.amountCents) >= amount) continue;
    }
    issues.push({ key: 'unfunded_credit:' + e.id, severity: 'critical', text: 'Transaction ' + e.id + ' added ' + POOL_LABELS[pool] + ' Tokens without a verified funding source.' });
  }
  for (const [uid, p] of byUser) for (const pool of ['funded_pending', 'funded']) if (p[pool] < 0) issues.push({ key: 'negative_pool:' + uid + ':' + pool, severity: 'high', text: 'A player has a negative ' + POOL_LABELS[pool] + ' balance (' + (p[pool] / 100) + ' Tokens).' });
  return issues;
}

module.exports = { POOLS, SPEND_ORDER, RETURN_ORDER, POOL_LABELS, poolOf, poolBalances, spendPlan, debit, credit, heldByPool, refundHeld, payPrize, reversePayout, reverseGroup, walletBreakdown, poolIssues };
