'use strict';
// Bonus Tokens and owner adjustments (docs/discord/PROGRESS.md, owner decisions 11 and 13):
// the separate promotional ledger, the global and per-player spending switches, what Bonus
// Tokens can buy (never VIP, gifts or gift cards, never mixed), Bonus prizes for giveaways and
// tournaments (owner only, monthly cap, paid once), reason-based adjustments (Bonus, backed
// Tokens with "rest owed", Real Money locked), reversal, appeals, and the owner-only pages with
// their two-step code over HTTP. In memory and in a throw-away folder: no real data.
process.env.LEDGER_SECRET = process.env.LEDGER_SECRET || 'promo-smoke-ledger-key-0123456789abcd';
delete process.env.NODE_ENV;
const fs = require('fs');
const path = require('path');
const assert = require('node:assert/strict');
const store = require('../lib/store');
const promo = require('../lib/promo');
const adj = require('../lib/adjustments');
const economy = require('../lib/economy');
const finance = require('../lib/finance');
const fa = require('../lib/financeAdmin');
const shop = require('../lib/shop');
const G = require('../lib/giveaways');
const T = require('../lib/tournaments');
const security = require('../lib/security');
const journal = require('../lib/journal');
const { fundBusiness } = require('./helpers/fund');

let checks = 0;
const ok = (cond, msg) => { assert.ok(cond, msg); checks++; };
const iso = () => new Date().toISOString();
const user = (n, extra = {}) => ({ id: 'usr_' + String(n).padStart(4, '0') + 'aa', username: 'Player' + n, displayName: 'Player' + n, discordId: '94000000000' + String(n).padStart(5, '0'), createdAt: iso(), accountStanding: 'good', notificationPreferences: {}, connections: { roblox: { connected: true, userId: String(7100 + n), username: 'Rbx' + n } }, ...extra });
function world() {
  const db = store.defaultDb();
  db.users = [user(1), user(2), user(3), user(9, { username: 'Boss', isAdmin: true, staffRole: 'owner' }), user(8, { username: 'Moddy', isAdmin: true, staffRole: 'mod' })];
  store.normalizeDb(db);
  fundBusiness(db, 5000);
  db.settings.finance = { ...(db.settings.finance || {}), bonusTokens: { enabled: true } }; // Bonus Tokens switched on (owner switch; off by default)
  return db;
}
const U = (db, n) => db.users.find((u) => u.id === 'usr_' + String(n).padStart(4, '0') + 'aa');
const RULES = { reason: 'Promo launch test', spendingEnabled: '1', cat_cosmetics: '1', cat_stickers: '1', cat_tools: '1', monthlyCapTokens: '0' };
const sell = (db, u, sku, cents, extra = {}) => economy.sell(db, u, { sku, name: sku, priceCents: cents, category: extra.category || 'shop', payWith: 'bonus', requestKey: extra.requestKey || null, deliver: extra.deliver || (() => {}) });
const tokenTotals = (db) => JSON.stringify(db.users.map((u) => finance.poolBalances(db, u.id)));

// ---- 1. The ledger: separate, sealed, never negative, idempotent ----
{
  const db = world();
  const p = U(db, 1);
  const before = tokenTotals(db);
  ok(promo.credit(db, { userId: p.id, amountCents: 500, type: 'giveaway_prize', idemKey: 'k1' }).ok, 'credit works');
  ok(promo.credit(db, { userId: p.id, amountCents: 500, type: 'giveaway_prize', idemKey: 'k1' }).duplicate, 'a repeated key is never paid twice');
  ok(promo.balance(db, p.id) === 500 && db.promoLedger.length === 1, 'one entry, balance 5');
  ok(tokenTotals(db) === before && db.ledger.length === 0, 'Bonus Tokens never touch the Token ledger or its pools');
  ok(promo.debit(db, { userId: p.id, amountCents: 600, type: 'shop_purchase' }).code === 'INSUFFICIENT', 'never below zero');
  ok(promo.credit(db, { userId: 'usr_nobody', amountCents: 100, type: 'x' }).error, 'unknown player refused');
  ok(promo.credit(db, { userId: p.id, amountCents: 0, type: 'x' }).error && promo.debit(db, { userId: p.id, amountCents: 1e12, type: 'x' }).error, 'zero and absurd amounts refused');
  ok(db.promoLedger.every((e) => e.seal && e.sealV === 1), 'every entry is sealed');
  ok(promo.integrityIssues(db).length === 0, 'seal chain checks out');
  ok(!security.integrityCheck(db).some((i) => /^promo_/.test(i.key)), 'the site integrity check includes the Bonus ledger and finds nothing');
  const saved = db.promoLedger[0].amountCents;
  db.promoLedger[0].amountCents = 99999;
  ok(promo.integrityIssues(db).some((i) => i.key === 'promo_seal'), 'a changed entry breaks the seal');
  ok(security.integrityCheck(db).some((i) => i.key === 'promo_seal' && i.severity === 'critical'), 'and shows on the site integrity check');
  db.promoLedger[0].amountCents = saved;
  ok(promo.integrityIssues(db).length === 0, 'restored entry checks out again');
}

// ---- 2. Switches: global (default off), categories, per player, owner only, logged ----
{
  const db = world();
  const p = U(db, 1), owner = U(db, 9), mod = U(db, 8);
  promo.credit(db, { userId: p.id, amountCents: 1000, type: 'adjustment', idemKey: 'seed' });
  ok(promo.settings(db).spendingEnabled === false, 'Bonus spending is off by default');
  ok(/can't be spent right now/.test(promo.spendBlock(db, p, 'cosmetics')), 'off: nothing can be bought');
  ok(promo.saveSettings(db, mod, RULES).error, 'a Mod cannot change the rules');
  ok(promo.saveSettings(db, owner, { ...RULES, reason: 'no' }).error, 'a reason is required');
  ok(promo.saveSettings(db, owner, { ...RULES, monthlyCapTokens: '-5' }).error, 'a negative cap is refused');
  ok(promo.saveSettings(db, owner, { ...RULES, cat_tools: '' }).ok, 'owner switches spending on (no tools)');
  ok(!promo.spendBlock(db, p, 'cosmetics') && !promo.spendBlock(db, p, 'stickers'), 'cosmetics and stickers allowed');
  ok(/profile tools/i.test(promo.spendBlock(db, p, 'tools')), 'a category switched off is refused with its name');
  ok(promo.spendBlock(db, p, null), 'anything outside the categories is never allowed');
  ok(promo.setPlayerMode(db, mod, p, 'disabled', 'Abuse check').error, 'a Mod cannot switch a player');
  ok(promo.setPlayerMode(db, owner, p, 'sideways', 'Abuse check').error, 'unknown mode refused');
  ok(promo.setPlayerMode(db, owner, p, 'disabled', 'Abuse check').ok && /switched off on your account/.test(promo.spendBlock(db, p, 'cosmetics')), 'per-player disable works');
  ok(!promo.spendBlock(db, U(db, 2), 'cosmetics'), 'other players are not affected');
  promo.setPlayerMode(db, owner, p, 'enabled', 'Checked, fine');
  promo.saveSettings(db, owner, { ...RULES, spendingEnabled: '' });
  ok(/can't be spent right now/.test(promo.spendBlock(db, p, 'cosmetics')), 'the global switch off overrides a player set to enabled');
  const log = promo.log(db);
  ok(log.length === 4 && log.every((x) => x.byUserId === owner.id && x.reason && x.before && x.after), 'every change is logged with before, after, who and why');
  ok(db.auditLog.filter((a) => /^promo_/.test(a.action)).length === 4, 'and audited');
  const view = promo.walletView(db, p);
  ok(view.balanceCents === 1000 && view.spendableCents === 0 && view.restrictedCents === 1000, 'wallet shows spendable vs restricted');
}

// ---- 3. Spending: allowed categories only, never mixed, VIP/gifts/gift cards blocked, refunds ----
{
  const db = world();
  const p = U(db, 1), owner = U(db, 9);
  promo.saveSettings(db, owner, RULES);
  promo.credit(db, { userId: p.id, amountCents: 700, type: 'adjustment', idemKey: 'seed' });
  const revenueBefore = economy.position(db).revenueTotal;
  let delivered = 0;
  const a = sell(db, p, 'item:avatar:test_av', 300, { requestKey: 'rk-a', deliver: () => { delivered++; } });
  ok(a.ok && a.order.paidBonusCents === 300 && a.order.paidBackedCents === 0 && delivered === 1, 'a cosmetic is paid in full with Bonus Tokens');
  ok(sell(db, p, 'item:avatar:test_av', 300, { requestKey: 'rk-a' }).duplicate && promo.balance(db, p.id) === 400, 'the same request runs once (double click, retry)');
  ok(sell(db, p, 'item:sticker:test_st', 100).ok && sell(db, p, 'tool:streak_shield', 100).ok, 'stickers and profile tools too');
  ok(economy.position(db).revenueTotal === revenueBefore, 'Bonus purchases are never counted as revenue');
  ok(!journal.journal(db).some((e) => (e.refs || {}).orderId === a.order.id), 'and write nothing to the money journal');
  // Never mixed: 200 left, a 500 item is refused, nothing else is taken.
  finance.credit(db, { userId: p.id, amountCents: 1000, type: 'funded_grant', pool: 'funded', fundingRef: 'test:grant' });
  const pools = JSON.stringify(finance.poolBalances(db, p.id));
  const big = sell(db, p, 'item:border:test_bd', 500);
  ok(big.error && /Insufficient spendable Tokens/.test(big.error) && /Bonus Tokens/.test(big.error), 'not enough Bonus Tokens: clear message');
  ok(promo.balance(db, p.id) === 200 && JSON.stringify(finance.poolBalances(db, p.id)) === pools, 'nothing taken from either balance (no mixing)');
  // Blocked purchases.
  ok(/can't be used/.test(sell(db, p, 'giftcard:gcd_x', 100, { category: 'giftcards' }).error), 'gift cards are never paid with Bonus Tokens');
  ok(/can't be used/.test(sell(db, p, 'item:avatar:x2', 100, { category: 'gifts' }).error), 'gifts for other players are never paid with Bonus Tokens');
  const vip = shop.buyVip(db, p, Date.now(), { payWith: 'bonus' });
  ok(vip.error && !p.vipUntil, 'VIP can never be bought with Bonus Tokens: ' + vip.error);
  // Paying with Tokens while holding Bonus Tokens that could pay: the message points to them.
  const poor = U(db, 2);
  promo.credit(db, { userId: poor.id, amountCents: 900, type: 'adjustment', idemKey: 'seed2' });
  const tok = economy.sell(db, poor, { sku: 'item:title:t1', name: 't1', priceCents: 300, category: 'shop', payWith: 'tokens', deliver: () => {} });
  ok(/Insufficient spendable Tokens/.test(tok.error) && /Pay with Bonus Tokens/.test(tok.error), 'never "no balance" when Bonus Tokens could pay instead');
  const vipTok = economy.sell(db, poor, { sku: 'vip', name: 'VIP', priceCents: 300, category: 'vip', payWith: 'tokens', deliver: () => {} });
  ok(/can't be used for this purchase/.test(vipTok.error), 'and says when they cannot');
  // Two quick purchases that together are more than the balance: the second is refused.
  const r1 = sell(db, poor, 'item:title:t2', 600, { requestKey: 'c1' }), r2 = sell(db, poor, 'item:title:t3', 600, { requestKey: 'c2' });
  ok(r1.ok && r2.error && promo.balance(db, poor.id) === 300, 'concurrent spends never overdraw');
  // Delivery failure gives the Bonus Tokens back.
  const fail = sell(db, poor, 'item:title:t4', 100, { deliver: () => { throw new Error('boom'); } });
  ok(fail.error && promo.balance(db, poor.id) === 300, 'failed delivery: Bonus Tokens returned');
  // Owner refund returns Bonus Tokens, not Tokens or money.
  const tokensBefore = JSON.stringify(finance.poolBalances(db, poor.id));
  ok(economy.refundSale(db, owner, r1.order.id, 'Refund test').ok && promo.balance(db, poor.id) === 900, 'refund returns the Bonus Tokens');
  ok(JSON.stringify(finance.poolBalances(db, poor.id)) === tokensBefore, 'refund never turns Bonus Tokens into Tokens');
  // Switched off again: purchases stop at once; past purchases stay.
  promo.saveSettings(db, owner, { ...RULES, spendingEnabled: '' });
  ok(/can't be spent right now/.test(sell(db, p, 'item:avatar:x3', 100).error) && a.order.status === 'delivered', 'switching off stops new purchases, keeps old ones');
  ok(promo.integrityIssues(db).length === 0, 'ledger still checks out');
}

// ---- 4. Bonus giveaways: owner only, switch, cap, paid once, website-only flow ----
{
  const db = world();
  const owner = U(db, 9), mod = U(db, 8);
  ok(/switched off/.test(G.create(db, owner, { title: 'Bonus drop', prizeType: 'bonus', prizeTokens: 5, winners: 2, vipOnly: false, minutes: 30 }).error), 'Bonus giveaways are off by default');
  ok(G.setPrizeTypes(db, owner, { tokens: '1', bonus: '1' }).ok && G.prizeTypes(db).bonus, 'the owner switches them on');
  ok(/Only the owner/.test(G.create(db, mod, { title: 'Mod bonus', prizeType: 'bonus', prizeTokens: 5, winners: 1, minutes: 30 }).error), 'staff cannot create Bonus giveaways');
  promo.saveSettings(db, owner, { ...RULES, monthlyCapTokens: '12' });
  const r = G.create(db, owner, { title: 'Bonus drop', prizeType: 'bonus', prizeTokens: 5, winners: 2, vipOnly: false, minutes: 30 });
  ok(r.giveaway && r.giveaway.promoCommittedCents === 1000, 'created; 10 Bonus Tokens promised');
  ok(economy.reservedLeft(db, 'giveaway:' + r.giveaway.id) === 0, 'no business money is set aside for Bonus prizes');
  ok(/monthly Bonus Token cap/.test(G.create(db, owner, { title: 'Too much', prizeType: 'bonus', prizeTokens: 5, winners: 1, vipOnly: false, minutes: 30 }).error), 'open promises count toward the monthly cap');
  const g = r.giveaway;
  G.enter(db, U(db, 1), g); G.enter(db, U(db, 2), g);
  const ledgerBefore = db.ledger.length;
  G.draw(db, g, null);
  ok(g.winnerIds.length === 2 && g.winnerIds.every((uid) => promo.balance(db, uid) === 500), 'both winners get 5 Bonus Tokens');
  ok(db.ledger.length === ledgerBefore, 'nothing in the Token ledger');
  ok(G.payUnpaid ? (G.payUnpaid(db, g, owner), db.promoLedger.length === 2) : true, 'paying again never pays twice');
  ok(db.notifications.some((n) => n.type === 'giveaway_won' && /Bonus Tokens/.test(n.message)), 'the winner notice names Bonus Tokens');
  ok(promo.issuedLast30(db) === 1000 && promo.committedOpen(db) === 0, 'the cap now counts the paid prizes, not the promise');
}

// ---- 5. Bonus tournament prizes: owner only, cap, paid once ----
{
  const db = world();
  const owner = U(db, 9), mod = U(db, 8);
  const t = { id: 'trn_00b0b0000001', title: 'Bonus Cup', format: 'single_elimination', mode: '1v1', region: db.settings.regions[0], ruleset: 'Standard', firstTo: 3, maxEntrants: 2, prizeCents: 800, prizeType: 'bonus', seeding: 'registration', checkInRequired: false, status: 'open', entrants: [], bracketStages: [], matchIds: [], playerIds: [], teamIds: [], createdAt: iso() };
  T.ensureTournament(t);
  db.tournaments.push(t);
  ok(/Only the owner/.test(T.fundPrize(db, t, mod).error || ''), 'staff cannot create Bonus prize pools');
  promo.saveSettings(db, owner, { ...RULES, monthlyCapTokens: '5' });
  ok(/monthly Bonus Token cap/.test(T.fundPrize(db, t, owner).error || ''), 'the monthly cap is checked');
  promo.saveSettings(db, owner, { ...RULES, monthlyCapTokens: '0' });
  ok(T.fundPrize(db, t, owner).ok && t.promoCommittedCents === 800 && t.prizeFundedFrom === 'promotional', 'owner Bonus prize pool, nothing reserved from business money');
  ok(economy.reservedLeft(db, 'tournament:' + t.id) === 0, 'no reservation');
  T.registerEntrant(db, t, U(db, 1)); T.registerEntrant(db, t, U(db, 2));
  ok(t.entrants.length === 2, 'two entrants');
  t.status = 'active';
  t.entrants[0].placement = 1; t.entrants[1].placement = 2;
  T.completeTournament(db, t, t.entrants[0].id);
  ok(promo.balance(db, U(db, 1).id) === 800 && promo.balance(db, U(db, 2).id) === 0 && t.prizeAwardedAt, 'the champion gets the prize in Bonus Tokens');
  ok(!db.ledger.some((e) => e.type === 'tournament_prize'), 'never in the Token ledger');
  const n = db.promoLedger.length;
  T.payUnpaidPrizes && T.payUnpaidPrizes(db, t, owner);
  ok(db.promoLedger.length === n, 'never paid twice');
  ok(db.notifications.some((x) => x.title === 'Bonus Tokens won'), 'the player is told');
}

// ---- 6. Adjustments: reasons, Bonus, backed (rest owed), Real Money locked, reversal, appeal ----
{
  const db = world();
  const owner = U(db, 9), mod = U(db, 8), p = U(db, 1), q = U(db, 2);
  let n = 0;
  const base = (extra) => ({ requestKey: 'rk' + (++n), userId: p.id, balanceType: 'bonus', direction: 'credit', amount: '5', reasonCode: 'incorrect_prize', reasonText: 'Prize was given to the wrong player', evidence: 'trn_123', confirm: adj.CONFIRM, ...extra });
  ok(/Only the owner/.test(adj.create(db, mod, base()).error), 'staff cannot adjust');
  ok(/confirmation sentence/.test(adj.create(db, owner, base({ confirm: 'yes' })).error), 'the confirmation sentence is required');
  ok(/Explain/.test(adj.create(db, owner, base({ reasonText: 'short' })).error), 'an explanation is required');
  ok(/evidence/.test(adj.create(db, owner, base({ reasonCode: 'fraud_credit', evidence: '' })).error), 'evidence required for fraud and payment reasons');
  ok(/own balance/.test(adj.create(db, owner, base({ userId: owner.id })).error), 'never your own balance');
  ok(/reason/.test(adj.create(db, owner, base({ reasonCode: 'because' })).error), 'only listed reasons');
  // Bonus credit and debit.
  const c = adj.create(db, owner, base());
  ok(c.ok && promo.balance(db, p.id) === 500 && c.adjustment.beforeCents === 0 && c.adjustment.afterCents === 500, 'Bonus credit with before and after');
  ok(adj.create(db, owner, { ...base(), requestKey: c.adjustment.requestKey }).duplicate && promo.balance(db, p.id) === 500, 'a resent form runs once');
  ok(/never go below zero/.test(adj.create(db, owner, base({ direction: 'debit', amount: '9' })).error), 'a Bonus debit over the balance is refused');
  ok(db.notifications.some((x) => x.userId === p.id && /Balance correction/.test(x.title) && x.href === '/wallet/adjustments/' + c.adjustment.id), 'the player is told, with a link');
  ok(db.auditLog.some((a) => a.action === 'balance_adjusted' && a.after.adjustmentId === c.adjustment.id), 'audited');
  // Backed Tokens: credit through an owner grant (business funds), debit takes what is there.
  const bc = adj.create(db, owner, base({ balanceType: 'backed', amount: '10' }));
  ok(bc.ok && bc.adjustment.refs.grantId && finance.poolBalances(db, p.id).funded === 1000, 'backed credit is a funded grant from business money');
  const sp = economy.sell(db, p, { sku: 'item:title:z', name: 'z', priceCents: 600, category: 'shop', payWith: 'tokens', deliver: () => {} });
  ok(sp.ok && finance.spendable(db, p.id, ['funded', 'funded_pending']) === 400, 'the player spent 6 of them');
  const revBefore = economy.position(db).revenueTotal;
  const bd = adj.create(db, owner, base({ balanceType: 'backed', direction: 'debit', amount: '10', reasonCode: 'duplicate_credit', evidence: 'grt_dup' }));
  ok(bd.ok && bd.adjustment.appliedCents === 400 && bd.adjustment.owedCents === 600, 'debit takes the 4 that are left, 6 recorded as owed');
  ok(finance.poolBalances(db, p.id).funded === 0 && Object.values(finance.poolBalances(db, p.id)).every((v) => v >= 0), 'never a negative balance');
  ok(db.finance.receivables.some((r) => r.adjustmentId === bd.adjustment.id && r.amountCents === 600 && !r.settledAt), 'the rest is a receivable');
  ok(economy.position(db).revenueTotal === revBefore + 400, 'the backing taken back is booked (revenue:corrections)');
  ok(economy.backingIssues(db).length === 0, 'backing still matches the Tokens');
  // Reversal of the debit gives back exactly what was taken and cancels what was owed.
  const rv = adj.reverse(db, owner, bd.adjustment.id, 'Taken by mistake', 'rv1');
  ok(rv.ok && finance.poolBalances(db, p.id).funded === 400 && bd.adjustment.status === 'reversed', 'reversal returns the 4 Tokens');
  ok(db.finance.receivables.find((r) => r.adjustmentId === bd.adjustment.id).settledAt, 'and cancels the receivable');
  ok(/Already reversed/.test(adj.reverse(db, owner, bd.adjustment.id, 'Taken by mistake', 'rv2').error), 'never reversed twice');
  ok(economy.backingIssues(db).length === 0, 'backing still matches after the reversal');
  // Reversing a backed credit the player already spent is refused (no debt from a reversal).
  ok(/no longer has|Cannot reverse/.test(adj.reverse(db, owner, bc.adjustment.id, 'Grant was a mistake', 'rv3').error || ''), 'a spent credit cannot be reversed');
  // Bonus reversal.
  ok(adj.reverse(db, owner, c.adjustment.id, 'Credit was a mistake', 'rv4').ok && promo.balance(db, p.id) === 0, 'Bonus credit reversed');
  // Real Money: debits locked; credits need real money on.
  ok(/not enabled/.test(adj.create(db, owner, base({ balanceType: 'cash', direction: 'debit', amount: '1' })).error), 'Real-Money deductions are locked');
  ok(/switched off/.test(adj.create(db, owner, base({ balanceType: 'cash', amount: '1' })).error), 'Real-Money credits need real money on');
  // Appeals: a support ticket that names the adjustment, 30 days.
  ok(adj.appealOpen(c.adjustment) && !adj.appealOpen({ createdAt: new Date(Date.now() - 31 * 86400000).toISOString() }), '30-day appeal window');
  db.supportRequests = db.supportRequests || [];
  db.supportRequests.push({ id: 'sup_appeal01', userId: q.id, details: 'Appeal of balance correction ' + c.adjustment.id + ': not mine' });
  ok(!adj.appealTicket(db, c.adjustment), 'another player\'s ticket is not an appeal');
  db.supportRequests.push({ id: 'sup_appeal02', userId: p.id, details: 'Appeal of balance correction ' + c.adjustment.id + ': I won it fairly' });
  ok(adj.appealTicket(db, c.adjustment)?.id === 'sup_appeal02', 'the player\'s ticket is found');
  ok(security.integrityCheck(db).filter((i) => i.severity === 'critical').length === 0, 'no critical integrity issue after all adjustments');
}

// ---- 6b. Reversal safety (independent review): validate first, change nothing on refusal ----
{
  const db = world();
  const owner = U(db, 9), p = U(db, 1);
  const state = () => JSON.stringify({ ledger: db.ledger, promo: db.promoLedger || [], fin: db.finance, audit: (db.auditLog || []).length, notes: (db.notifications || []).length, pools: finance.poolBalances(db, p.id) });
  let n = 0;
  const form = (extra) => ({ requestKey: 'k' + (++n), userId: p.id, balanceType: 'backed', direction: 'credit', amount: '10', reasonCode: 'incorrect_prize', reasonText: 'Missing prize from the Friday cup', evidence: 'trn_fri', confirm: adj.CONFIRM, ...extra });
  // Insufficient balance: the credit was spent, so the reversal is refused before any change.
  const c1 = adj.create(db, owner, form()).adjustment;
  economy.sell(db, p, { sku: 'item:title:x', name: 'x', priceCents: 600, category: 'shop', payWith: 'tokens', deliver: () => {} });
  let before = state();
  const refused = adj.reverse(db, owner, c1.id, 'Grant was a mistake', 'rv-a');
  ok(/has only 4 backed Tokens of the 10 backed Tokens/.test(refused.error || '') && /Nothing was changed/.test(refused.error), 'insufficient balance: refused with the amounts: ' + refused.error);
  ok(state() === before, 'refused reversal: ledger, journal, receivables, grants, audit and notifications unchanged');
  ok(!db.finance.receivables || !db.finance.receivables.some((r) => r.adjustmentId && r.adjustmentId !== c1.id && /Reversal/.test(r.reason)), 'no receivable from a refused reversal');
  ok(c1.status === 'done' && !c1.reversedById, 'the original adjustment is untouched');
  // Partial failure: the finance journal throws half way; everything written is put back.
  const c2 = adj.create(db, owner, form()).adjustment;
  const journalMod = require('../lib/journal'), realPost = journalMod.post;
  journalMod.post = (dbx, e) => { if (e.kind === 'token_spend') throw new Error('simulated journal failure'); return realPost(dbx, e); };
  before = state();
  let r;
  try { r = adj.reverse(db, owner, c2.id, 'Grant was a mistake', 'rv-b'); } finally { journalMod.post = realPost; }
  ok(/nothing was changed/.test(r.error || '') && state() === before, 'a failure half way leaves no partial change: ' + r.error);
  ok(c2.status === 'done' && !c2.reversedById && finance.poolBalances(db, p.id).funded === 1400, 'balances exactly as before (4 + 10)');
  // Duplicate request (same form sent twice) and a second, concurrent reversal.
  r = adj.reverse(db, owner, c2.id, 'Grant was a mistake', 'rv-c');
  ok(r.ok && c2.status === 'reversed' && finance.poolBalances(db, p.id).funded === 400, 'the reversal applies once the failure is gone');
  const dup = adj.reverse(db, owner, c2.id, 'Grant was a mistake', 'rv-c');
  ok(dup.ok && dup.duplicate && dup.reversal.id === r.reversal.id && finance.poolBalances(db, p.id).funded === 400, 'duplicate request: same answer, applied once');
  ok(/Already reversed/.test(adj.reverse(db, owner, c2.id, 'Another staff click', 'rv-d').error || ''), 'a second, different reversal is refused');
  ok(adj.list(db).filter((x) => x.reversesId === c2.id).length === 1, 'exactly one reversal record');
  ok(/Only the owner/.test(adj.reverse(db, U(db, 8), c1.id, 'Grant was a mistake', 'rv-e').error || ''), 'only the owner can reverse');
  ok(economy.backingIssues(db).length === 0 && security.integrityCheck(db).filter((i) => i.severity === 'critical').length === 0, 'backing and integrity still check out');
  // A debit where everything was owed: the reversal cancels the receivable.
  const q = U(db, 2);
  const d = adj.create(db, owner, { ...form({ userId: q.id, direction: 'debit', amount: '3', reasonCode: 'duplicate_credit', evidence: 'grt_x' }) }).adjustment;
  ok(d.appliedCents === 0 && d.owedCents === 300, 'nothing to take: all recorded as owed');
  ok(adj.reverse(db, owner, d.id, 'Debit was a mistake', 'rv-f').ok && db.finance.receivables.find((x) => x.adjustmentId === d.id).settledAt, 'reversing it cancels what was owed');
  ok(Object.values(finance.poolBalances(db, q.id)).every((v) => v === 0), 'and creates no Tokens');
}

// ---- 6c. Grant notifications: the player is only told "added" once the credit is recorded ----
{
  const db = world();
  const owner = U(db, 9), mod = U(db, 8), p = U(db, 1);
  db.settings.finance = { ...(db.settings.finance || {}), delayThresholdCents: 500, delayHours: 24 };
  const notesOf = () => db.notifications.filter((x) => x.userId === p.id).map((x) => x.title);
  let n = 0;
  const form = (extra) => ({ requestKey: 'g' + (++n), userId: p.id, balanceType: 'backed', direction: 'credit', amount: '10', reasonCode: 'incorrect_prize', reasonText: 'Missing prize from the Friday cup', evidence: 'trn_fri', confirm: adj.CONFIRM, ...extra });
  // Requested + waiting (no approver chosen).
  const a1 = adj.create(db, owner, form()).adjustment;
  ok(a1.status === 'waiting' && a1.appliedCents === 0 && finance.poolBalances(db, p.id).funded === 0, 'big credit waits; nothing added');
  ok(notesOf().join() === 'Credit pending' && !notesOf().some((t) => /received|credit$/i.test(t)), 'player told "pending", never "added"');
  // Completed and credited (the waiting time passes).
  fa.runDueActions(db, Date.now() + 25 * 3600000);
  ok(a1.status === 'done' && a1.appliedCents === 1000 && finance.poolBalances(db, p.id).funded === 1000, 'credit recorded; adjustment completed');
  ok(notesOf().slice(-1)[0] === 'You received Tokens' && db.notifications.slice(-1)[0].href === '/wallet/adjustments/' + a1.id, '"added" only after the credit is recorded, linking to the correction');
  // Cancelled by the owner.
  const a2 = adj.create(db, owner, form()).adjustment;
  const pact2 = db.finance.pendingActions.find((x) => x.grantId === a2.refs.grantId);
  ok(fa.cancelPending(db, owner, pact2.id, 'Entered by mistake').ok && a2.status === 'cancelled' && notesOf().slice(-1)[0] === 'Credit cancelled', 'cancelled: adjustment cancelled and the player told');
  ok(economy.reservedLeft(db, 'grant:' + a2.refs.grantId) === 0 && finance.poolBalances(db, p.id).funded === 1000, 'reservation released, nothing added');
  ok(/waiting|completed/.test(adj.reverse(db, owner, a2.id, 'Should not work here', 'x').error || ''), 'a cancelled credit cannot be reversed');
  // Independent approver: waiting for approval → approved but pending → completed; or rejected.
  db.settings.finance.secondApproverIds = [mod.id];
  const a3 = adj.create(db, owner, form()).adjustment;
  ok(notesOf().slice(-1)[0] === 'Credit pending' && !/approv/i.test(JSON.stringify((db.notifications || []).slice(-1))), 'player told it is pending (the internal approval step is not named)');
  const pact3 = db.finance.pendingActions.find((x) => x.grantId === a3.refs.grantId);
  fa.runDueActions(db, Date.now() + 25 * 3600000);
  ok(a3.status === 'waiting' && finance.poolBalances(db, p.id).funded === 1000, 'without approval nothing runs, even after the wait');
  ok(fa.decidePending(db, mod, pact3.id, true, 'Checked the evidence').ok && notesOf().slice(-1)[0] === 'Credit approved' && a3.status === 'waiting', 'approved but still pending: player told, nothing added');
  fa.runDueActions(db, Date.now() + 25 * 3600000);
  ok(a3.status === 'done' && finance.poolBalances(db, p.id).funded === 2000 && notesOf().slice(-1)[0] === 'You received Tokens', 'then completed and credited');
  const a4 = adj.create(db, owner, form()).adjustment;
  const pact4 = db.finance.pendingActions.find((x) => x.grantId === a4.refs.grantId);
  ok(fa.decidePending(db, mod, pact4.id, false, 'Evidence does not match').ok && a4.status === 'cancelled' && notesOf().slice(-1)[0] === 'Credit cancelled' && /not approved/.test(db.notifications.slice(-1)[0].message), 'rejected: adjustment cancelled and the player told');
  ok(finance.poolBalances(db, p.id).funded === 2000, 'nothing added for the rejected credit');
  // Credits to the same player within 24 hours count together (security review, October 2026), so
  // after the credits above even a small one waits: splitting never skips the waiting period.
  const split = adj.create(db, owner, form({ amount: '2' })).adjustment;
  ok(split.status === 'waiting' && finance.poolBalances(db, p.id).funded === 2000, 'a small credit right after big ones to the same player waits');
  // Small credits are immediate: one "received" notice, no extra "added" notice from the adjustment.
  const q = U(db, 2), notesQ = () => db.notifications.filter((x) => x.userId === q.id).map((x) => x.title);
  const before = db.notifications.length;
  const a5 = adj.create(db, owner, form({ amount: '2', userId: q.id })).adjustment;
  ok(a5.status === 'done' && db.notifications.length === before + 1 && notesQ().slice(-1)[0] === 'You received Tokens', 'immediate credit: exactly one notice, after the credit');
}

// ---- 6d. Bonus Tokens never become withdrawable money or backed Tokens (owner rule) ----
{
  const db = world();
  const owner = U(db, 9), p = U(db, 1), cash = require('../lib/cash');
  promo.saveSettings(db, owner, RULES); // spending switched ON
  promo.setPlayerMode(db, owner, p, 'enabled', 'Trusted player');
  promo.credit(db, { userId: p.id, amountCents: 5000, type: 'giveaway_prize', idemKey: 'big' });
  ok(cash.cashBalances(db, p.id).available === 0 && cash.cashBalances(db, p.id).hold === 0, 'Bonus Tokens are not Real Money');
  ok(/You have \$0\.00 available/.test(cash.withdrawalProblem(db, p, 2000, { testOverride: true }) || ''), 'a withdrawal is refused even with spending on ($0.00 withdrawable)');
  ok(/You need .*promotional Tokens can’t be used/.test(cash.stakeProblem(db, p, 100, { testOverride: true })), 'a cash-match stake cannot use Bonus Tokens (refused for the balance)');
  ok(Object.values(finance.poolBalances(db, p.id)).every((v) => v === 0) && finance.spendable(db, p.id) === 0, 'never counted as Tokens or backed Tokens');
  ok(!journal.journal(db).some((e) => JSON.stringify(e).includes(p.id)), 'nothing in the money journal for this player');
  ok(/can't be used/.test(sell(db, p, 'service:unlink:roblox', 100, { category: 'services' }).error || ''), 'paid services outside the allowed categories are refused');
}

// ---- 7. HTTP: owner-only pages, the two-step code, the player's view ----
(async () => {
  const harness = require('./perf/harness');
  const auth = require('../lib/auth');
  const mfa = require('../lib/mfa');
  const port = harness.randomPort();
  const box = harness.sandbox('pf-promo-');
  let server;
  try {
    const db = world();
    const owner = U(db, 9), mod = U(db, 8), p = U(db, 1), q = U(db, 2);
    const s = { owner: auth.createSession(db, owner.id, { ip: '127.0.0.1' }), mod: auth.createSession(db, mod.id, { ip: '127.0.0.1' }), p: auth.createSession(db, p.id, { ip: '127.0.0.1' }), q: auth.createSession(db, q.id, { ip: '127.0.0.1' }) };
    fs.writeFileSync(box.dbFile, JSON.stringify(db));
    server = await harness.startServer(box.dir, port, { PF_TEST_NO_COOLDOWNS: '1' });
    const req = harness.client(port);
    const msg = (r) => decodeURIComponent((r.location.split('msg=')[1] || '').split('#')[0]);
    ok((await req('GET', '/admin/finance/players', s.owner)).status === 200, 'owner opens Player finance');
    ok((await req('GET', '/admin/finance/players', s.mod)).status === 403, 'a Mod cannot');
    ok((await req('GET', '/admin/finance/players', s.p)).status === 403, 'a player cannot');
    const page = await req('GET', '/admin/finance/players/' + p.id, s.owner);
    ok(page.status === 200 && /Bonus Tokens \(promotional\)/.test(page.body) && /Backed Tokens/.test(page.body) && /Real Money \(USD\)/.test(page.body), 'every balance type shown separately');
    ok(/disabled/.test(page.body.slice(page.body.indexOf('action="/admin/finance/adjustments"'), page.body.indexOf('Apply adjustment'))), 'forms are locked until a fresh code');
    const early = await req('POST', '/admin/finance/promo', s.owner, RULES);
    ok(/two-step/.test(msg(early)), 'changes need a two-step code: ' + msg(early));
    // Two-step code for the owner.
    const start = await req('POST', '/admin/finance/mfa/start', s.owner, {});
    const secret = ((start.body.match(/fin-secret"><code>([A-Z2-7 ]+)<\/code>/) || [])[1] || '').replace(/\s+/g, '');
    ok(secret && (await req('POST', '/admin/finance/mfa/confirm', s.owner, { code: mfa.codeAt(secret, mfa.stepAt()) })).status === 200, 'owner sets up a code');
    ok(/saved/.test(msg(await req('POST', '/admin/finance/promo', s.owner, RULES))), 'rules saved');
    ok(/saved/.test(msg(await req('POST', '/admin/finance/players/' + p.id + '/promo-mode', s.owner, { mode: 'disabled', reason: 'Checking an account' }))), 'player switch saved');
    const form = { requestKey: 'http-rk-1', userId: p.id, balanceType: 'bonus', direction: 'credit', amount: '7', reasonCode: 'incorrect_prize', reasonText: 'Missing prize from the cup', evidence: 'trn_1', confirm: adj.CONFIRM };
    const applied = await req('POST', '/admin/finance/adjustments', s.owner, form);
    ok(/Adjustment applied/.test(msg(applied)) && applied.location.startsWith('/admin/finance/players/' + p.id), 'adjustment applied, back on the player page');
    ok(/already applied/.test(msg(await req('POST', '/admin/finance/adjustments', s.owner, form))), 'resent form runs once');
    ok(/disagree|confirmation/.test(msg(await req('POST', '/admin/finance/adjustments', s.owner, { ...form, requestKey: 'http-rk-2', confirm: 'ok' }))), 'confirmation checked over HTTP');
    const live = JSON.parse(fs.readFileSync(box.dbFile, 'utf8'));
    const a = live.finance.adjustments.find((x) => x.requestKey === 'http-rk-1');
    ok(a && live.promoLedger.filter((e) => e.userId === p.id).length === 1, 'one Bonus entry written');
    ok(live.users.find((u) => u.id === p.id).promoSpending.mode === 'disabled', 'player switch stored');
    const mine = await req('GET', '/wallet/adjustments/' + a.id, s.p);
    ok(mine.status === 200 && /Balance correction/.test(mine.body) && /Appeal of balance correction/.test(mine.body), 'the player sees the correction and can appeal');
    ok((await req('GET', '/wallet/adjustments/' + a.id, s.q)).status === 404, 'another player cannot see it');
    const wallet = await req('GET', '/wallet', s.p);
    ok(/BONUS TOKENS/.test(wallet.body) && /switched off on your account/.test(wallet.body), 'the wallet shows Bonus Tokens and why they cannot be spent');
    const rev = await req('POST', '/admin/finance/adjustments/' + a.id + '/reverse', s.owner, { reason: 'Prize was not missing', requestKey: 'rv-http' });
    ok(/reversed/.test(msg(rev)), 'reversed over HTTP');
    // Two reversals of the same adjustment at the same moment (two tabs): exactly one applies.
    await req('POST', '/admin/finance/adjustments', s.owner, { ...form, requestKey: 'http-rk-3', amount: '3' });
    const a3 = JSON.parse(fs.readFileSync(box.dbFile, 'utf8')).finance.adjustments.find((x) => x.requestKey === 'http-rk-3');
    const both = await Promise.all(['rv-x', 'rv-y'].map((k) => req('POST', '/admin/finance/adjustments/' + a3.id + '/reverse', s.owner, { reason: 'Clicked in two tabs', requestKey: k })));
    const after = JSON.parse(fs.readFileSync(box.dbFile, 'utf8'));
    ok(after.finance.adjustments.filter((x) => x.reversesId === a3.id).length === 1 && both.filter((x) => /reversed/.test(msg(x)) && !/Already/.test(msg(x))).length === 1, 'concurrent reversals: exactly one applies, the other is refused');
    ok(after.promoLedger.filter((e) => e.userId === p.id).reduce((t, e) => t + e.amountCents, 0) === 0, 'Bonus balance back to zero, never negative');
    // Staff two-step page (staff grant, legacy removal and decision changes need it).
    ok((await req('GET', '/admin/finance/two-step', s.mod)).status === 200, 'a Mod reaches the two-step page');
    ok((await req('GET', '/admin/finance/two-step', s.p)).status === 403, 'a player does not');
    const grant = await req('POST', '/admin/users/' + p.id + '/grant', s.mod, { amountTokens: '1', reason: 'Event prize', returnTo: '/admin/players' });
    ok(/two-step/.test(msg(grant)), 'a staff grant needs a code');
    const removal = await req('POST', '/admin/users/' + p.id + '/tokens', s.owner, { amountTokens: '-1', reason: 'Legacy cleanup', returnTo: '/admin/players' });
    ok(!/two-step/.test(msg(removal)), 'the owner with a fresh code is not asked again: ' + msg(removal));
    console.log('promo smoke passed (' + checks + ' checks)');
  } finally {
    await harness.stopServer(server).catch(() => {});
    box.cleanup();
  }
})().catch((err) => { console.error(err); process.exit(1); });
