// TokenBlox finance core (docs/financial/FINANCIAL_SYSTEM.md, phases F2 and E).
//
// 1 Token = $1 of real financial backing. Every Token carries a funding class ("pool"):
//   funded_pending  paid for, the payment has not cleared yet (backed).
//   funded          paid for and cleared, or given from verified business money (backed).
//   promo           LEGACY, unbacked: every Token that existed before the backed economy
//                   (entries without a pool are promo). Kept exactly as it is, never deleted
//                   and never turned into backed Tokens. Nothing can create new legacy Tokens
//                   any more except returning legacy Tokens a player already had (refunds, a
//                   legacy match prize paid out of legacy stakes, a reversal). Legacy Tokens can
//                   never be withdrawn, staked for Real Money or earn TokenBlox revenue, and the
//                   owner can freeze them completely (settings.finance.legacyTokensUsable).
//
// Rules this module enforces (and lib/security.js integrityCheck verifies afterwards):
//   - A debit never takes more than the player has: it is refused (INSUFFICIENT), never booked
//     as a negative balance.
//   - Spending takes legacy first (it is worth nothing to TokenBlox), then backed Tokens. The
//     backed part moves its USD backing out of the player's liability in the finance journal,
//     into the account the caller names (revenue, unearned revenue, escrow).
//   - A refund returns exactly the pools that were locked.
//   - Token matches without a cash prize are legacy-only; backed Tokens play for Real Money in
//     cash-prize matches (lib/cash.js).
//   - A transfer between players keeps the funding class and moves its backing with it.
const { appendLedger, id } = require('./store');

const POOLS = ['promo', 'funded_pending', 'funded'];
// Tokens whose payment could not be backed at once (funded_pending) are not spendable until the
// payment settles; everything else is usable immediately.
const SPEND_ORDER = ['promo', 'funded'];
// Highest value first: what is handed back to a winner as their own stake.
const RETURN_ORDER = ['funded', 'funded_pending', 'promo'];
const POOL_LABELS = { promo: 'Legacy (unbacked)', funded_pending: 'Backed (clearing)', funded: 'Backed' };
const BACKED = ['funded_pending', 'funded'];
// Legacy Token matches use only legacy Tokens, so backed value can never become free value.
const LEGACY_ONLY = ['promo'];

function poolOf(entry) { return POOLS.includes(entry?.pool) ? entry.pool : 'promo'; }
function emptyPools() { return { promo: 0, funded_pending: 0, funded: 0 }; }

function poolBalances(db, userId) {
  const out = emptyPools();
  if (!userId) return out;
  for (const e of db.ledger || []) if (e.userId === userId) out[poolOf(e)] += Number(e.amountCents || 0);
  return out;
}

// Owner decision (final): legacy Tokens are frozen unless the owner explicitly unfreezes them.
function legacyUsable(db) { return db?.settings?.finance?.legacyTokensUsable === true; }
function tokenRate(db) { return Math.max(1, Number(require('./financeAdmin').settings(db).tokensPerUsd) || 1); }

// What a player can spend right now in a given order of pools (frozen legacy Tokens excluded).
function spendable(db, userId, order = SPEND_ORDER) {
  const bal = poolBalances(db, userId);
  return order.filter((p) => p !== 'promo' || legacyUsable(db)).reduce((s, p) => s + Math.max(0, bal[p]), 0);
}

// How a debit of `amount` is split across pools. Never takes more from a pool than it holds.
// When the pools in `order` cannot cover the amount it throws INSUFFICIENT, unless `partial`
// is set (used only to take back what is left after an owner decision change); the rest is
// then returned as `shortfall` for the caller to record as money owed, never as a negative
// balance.
// `includeFrozen` is only for the owner removing legacy Tokens (removal is not spending).
function spendPlan(db, userId, amount, order = SPEND_ORDER, { partial = false, includeFrozen = false } = {}) {
  const bal = poolBalances(db, userId);
  const parts = [];
  let left = amount;
  for (const pool of order) {
    if (left <= 0) break;
    if (pool === 'promo' && !legacyUsable(db) && !partial && !includeFrozen) continue;
    const take = Math.min(left, Math.max(0, bal[pool]));
    if (take > 0) { parts.push({ pool, amountCents: take }); left -= take; }
  }
  if (left > 0 && !partial) throw Object.assign(new Error('Not enough Tokens: ' + (amount - left) + ' of ' + amount + ' available.'), { code: 'INSUFFICIENT', available: amount - left });
  parts.shortfall = Math.max(0, left);
  return parts;
}

function checkAmount(amountCents) {
  const n = Number(amountCents);
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error('Finance refused a non-positive or invalid amount: ' + String(amountCents));
  return n;
}

// Takes Tokens out of a wallet (positive amount). One ledger entry per pool used, all sharing
// a groupId so the movement can be found, shown and reversed as one. Match entries are
// legacy-only (see LEGACY_ONLY).
function debit(db, { userId, amountCents, type, order = SPEND_ORDER, partial = false, includeFrozen = false, ...refs }) {
  const amount = checkAmount(amountCents);
  if (type === 'match_lock') order = LEGACY_ONLY;
  const groupId = id('grp');
  const plan = spendPlan(db, userId, amount, order, { partial, includeFrozen: includeFrozen && type === 'admin_adjustment' });
  const entries = plan.map((part) =>
    appendLedger(db, { ...refs, userId, type, pool: part.pool, groupId, amountCents: -part.amountCents }));
  return { groupId, entries, id: entries[0]?.id || null, shortfall: plan.shortfall, pools: Object.fromEntries(plan.map((p) => [p.pool, p.amountCents])) };
}

// USD backing of an amount of backed Tokens (1 Token = $1, so 100 units = 100 cents).
function backingOf(db, tokens) { return Math.floor(Number(tokens || 0) / tokenRate(db)); }
function backedPart(pools) { return BACKED.reduce((s, p) => s + Number(pools?.[p] || 0), 0); }

// Spends Tokens on something TokenBlox sells or holds. The backed part's USD leaves the
// player's backing liability and goes to `toAccount` (for example deferred:shop:<order>, then
// revenue when delivered). Legacy Tokens carry no money, so nothing is booked for them.
function spend(db, { userId, amountCents, type, toAccount, order = SPEND_ORDER, idemKey = null, refs = {}, ...ledgerRefs }) {
  if (!toAccount) throw new Error('spend needs the account that receives the backing');
  const d = debit(db, { userId, amountCents, type, order, ...ledgerRefs });
  const backedCents = backingOf(db, backedPart(d.pools));
  let journalEntry = null;
  if (backedCents > 0) journalEntry = require('./journal').post(db, { kind: 'token_spend', idemKey: idemKey ? idemKey + ':backing' : null, refs: { userId, groupId: d.groupId, type, ...refs }, lines: [{ account: 'player:' + userId + ':token_backing', currency: 'USD', amount: backedCents }, { account: toAccount, currency: 'USD', amount: -backedCents }] });
  return { ...d, backedCents, legacyCents: Number(d.pools.promo || 0), journalId: journalEntry?.id || null };
}

// Gives back exactly what a spend took (a failed delivery or a refund). The backing returns
// from `fromAccount` to the player's liability.
function unspend(db, spent, { userId, type, fromAccount, note = '', actorUserId = null, idemKey = null }) {
  const groupId = id('grp');
  const entries = (spent.entries || []).map((e) => appendLedger(db, { userId, type, pool: poolOf(e), groupId, amountCents: -Number(e.amountCents), note, actorUserId, ...(poolOf(e) !== 'promo' ? { returnOf: 'txn:' + e.id } : {}) }));
  if (spent.backedCents > 0) require('./journal').post(db, { kind: 'token_unspend', idemKey, refs: { userId, groupId }, lines: [{ account: fromAccount, currency: 'USD', amount: spent.backedCents }, { account: 'player:' + userId + ':token_backing', currency: 'USD', amount: -spent.backedCents }] });
  return { groupId, entries };
}

// Moves Tokens from one player to another keeping their funding class: legacy stays legacy,
// backed stays backed and its USD backing moves too. Tokens still clearing cannot be passed on.
function transfer(db, { fromId, toId, amountCents, outType = 'transfer_out', inType = 'transfer_in', note = '', inNote = null, ...refs }) {
  const d = debit(db, { userId: fromId, amountCents, type: outType, order: ['promo', 'funded'], note, ...refs });
  const groupId = id('grp');
  const entries = d.entries.map((e) => appendLedger(db, { ...refs, userId: toId, type: inType, pool: poolOf(e), groupId, amountCents: -Number(e.amountCents), note: inNote || note, ...(poolOf(e) !== 'promo' ? { fundingRef: 'transfer:' + e.id } : {}) }));
  const backedCents = backingOf(db, backedPart(d.pools));
  if (backedCents > 0) require('./journal').post(db, { kind: 'token_transfer', refs: { fromId, toId, groupId: d.groupId }, lines: [{ account: 'player:' + fromId + ':token_backing', currency: 'USD', amount: backedCents }, { account: 'player:' + toId + ':token_backing', currency: 'USD', amount: -backedCents }] });
  return { out: d, entries, backedCents, pools: d.pools };
}

// Adds backed Tokens whose USD backing comes out of `fromAccount` (a business reserve, a
// tournament prize reserve, a gift card). One ledger entry and one journal entry.
function creditBacked(db, { userId, amountCents, type, fromAccount, fundingRef, idemKey = null, note = '', actorUserId = null, refs = {}, ledgerRefs = {} }) {
  const amount = checkAmount(amountCents);
  if (!fromAccount || !fundingRef) throw new Error('Backed Tokens need a funding account and reference.');
  const tx = appendLedger(db, { ...ledgerRefs, userId, amountCents: amount, type, pool: 'funded', fundingRef, note, actorUserId, ...(idemKey ? { idemKey } : {}) });
  require('./journal').post(db, { kind: 'backed_credit', idemKey: idemKey ? idemKey + ':backing' : null, refs: { userId, fundingRef, transactionId: tx.id, ...refs }, lines: [{ account: fromAccount, currency: 'USD', amount: backingOf(db, amount) }, { account: 'player:' + userId + ':token_backing', currency: 'USD', amount: -backingOf(db, amount) }] });
  return tx;
}

// Adds Tokens. Only promo can be created freely; funded pools need a funding reference
// (payments, phase F4) or must be the return of the player's own locked Tokens (match code).
function credit(db, { userId, amountCents, type, pool = 'promo', fundingRef = null, returnOf = null, ...refs }) {
  const amount = checkAmount(amountCents);
  if (!POOLS.includes(pool)) throw new Error('Finance refused an unknown pool: ' + pool);
  if (pool !== 'promo' && !fundingRef && !returnOf) throw new Error('Finance refused to create ' + pool + ' Tokens without a verified funding reference.');
  // New legacy (unbacked) Tokens can only be the return of legacy Tokens a player already had.
  if (pool === 'promo' && !returnOf && !refs.legacyReturn) throw new Error('Finance refused to create unbacked Tokens: every new Token needs real financial backing.');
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
// matches without a breakdown were all legacy. Never more than the player still has in that
// pool: whatever was already spent is returned as `shortfall` (recorded as money owed).
function reversePayout(db, { matchId, userId, amountCents, pools = null, note = '', actorUserId = null }) {
  const parts = pools && typeof pools === 'object' ? Object.entries(pools).filter(([p, c]) => POOLS.includes(p) && Number(c) > 0) : [['promo', Number(amountCents || 0)]];
  const groupId = id('grp');
  const have = poolBalances(db, userId);
  const entries = [];
  let shortfall = 0;
  for (const [pool, cents] of parts) {
    const take = Math.min(Number(cents), Math.max(0, have[pool]));
    shortfall += Number(cents) - take;
    if (take > 0) entries.push(appendLedger(db, { userId, matchId, type: 'decision_reversal', pool, groupId, amountCents: -take, note, actorUserId }));
  }
  entries.shortfall = shortfall;
  return entries;
}

// Reverses one recorded movement (all entries of its group) in the same pools. A reversal that
// takes Tokens back is refused when the player no longer has them (no negative balances).
function reverseGroup(db, firstEntry, { type = 'admin_adjustment', note = '', actorUserId = null }) {
  const group = firstEntry.groupId ? (db.ledger || []).filter((e) => e.groupId === firstEntry.groupId) : [firstEntry];
  const need = new Map();
  for (const e of group) if (Number(e.amountCents) > 0) { const k = e.userId + '|' + poolOf(e); need.set(k, (need.get(k) || 0) + Number(e.amountCents)); }
  for (const [k, cents] of need) { const [uid, pool] = k.split('|'); if (poolBalances(db, uid)[pool] < cents) return { error: 'The player no longer has those Tokens, so this cannot be undone.' }; }
  const groupId = id('grp');
  return group.map((e) => {
    const back = -Number(e.amountCents || 0);
    return appendLedger(db, { userId: e.userId, type: back > 0 && poolOf(e) === 'promo' ? 'legacy_restore' : type, pool: poolOf(e), groupId, amountCents: back, note, actorUserId, ...(poolOf(e) !== 'promo' && back > 0 ? { returnOf: 'txn:' + e.id } : {}) });
  });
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

module.exports = { POOLS, BACKED, LEGACY_ONLY, SPEND_ORDER, RETURN_ORDER, POOL_LABELS, poolOf, poolBalances, legacyUsable, spendable, tokenRate, backingOf, backedPart, spendPlan, debit, spend, unspend, transfer, creditBacked, credit, heldByPool, refundHeld, payPrize, reversePayout, reverseGroup, walletBreakdown, poolIssues };
