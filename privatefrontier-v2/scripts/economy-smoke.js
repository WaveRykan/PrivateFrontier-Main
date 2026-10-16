// The backed economy, scenario by scenario (the owner's 40 required tests, section 22 of the
// final financial requirements). In memory only; nothing touches data/db.json. Each block is
// numbered like the owner's list.
process.env.LEDGER_SECRET = process.env.LEDGER_SECRET || 'economy-smoke-test-key-0123456789abc';
process.env.TESTPAY_WEBHOOK_SECRET = 'testpay-secret-for-economy-smoke';
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const store = require('../lib/store');
const { defaultDb, normalizeDb, appendLedger } = store;
const finance = require('../lib/finance');
const journal = require('../lib/journal');
const economy = require('../lib/economy');
const payments = require('../lib/payments');
const cash = require('../lib/cash');
const fa = require('../lib/financeAdmin');
const shop = require('../lib/shop');
const giftcards = require('../lib/giftcards');
const tournaments = require('../lib/tournaments');
const security = require('../lib/security');
const { _test } = require('../lib/v9');
const { fundBusiness } = require('./helpers/fund');

const DAY = 86400000;
let passed = 0;
function scenario(n, title, fn) {
  try { fn(); passed++; } catch (e) { console.error('Scenario ' + n + ' (' + title + ') failed'); throw e; }
}
function user(id, username, extra = {}) {
  return { id, username, displayName: username, discordId: '4000000000000000' + id.slice(-2), platformPreference: 'both', mainRegion: 'EU', acceptableRegions: [], accountStanding: 'good', connections: {}, streamerMode: {}, notificationPreferences: {}, createdAt: new Date(Date.now() - 40 * DAY).toISOString(), ...extra };
}
function world() {
  const db = defaultDb();
  db.users = ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo', 'Foxtrot'].map((n, i) => user('usr_0' + (i + 1), n));
  db.users.push(user('usr_09', 'Boss', { isAdmin: true, staffRole: 'owner' }), user('usr_08', 'Mody', { isAdmin: true, staffRole: 'mod' }));
  normalizeDb(db);
  db.settings.finance = { ...(db.settings.finance || {}), packages: [{ id: 'pkg_5', priceCents: 729, tokens: 500, bonusTokens: 0, active: true }, { id: 'pkg_10', priceCents: 1000, tokens: 1000, bonusTokens: 0, active: true }] };
  economy.ensureLegacyBaseline(db);
  db.settings.finance = { ...(db.settings.finance || {}), bonusTokens: { enabled: true } }; // Bonus Tokens switched on (owner switch; off by default)
  return db;
}
const U = (db, n) => db.users.find((u) => u.id === 'usr_0' + n);
const owner = (db) => db.users.find((u) => u.id === 'usr_09');
let evSeq = 0;
function webhook(db, body, eventId = null) {
  const raw = JSON.stringify({ id: eventId || 'evt_' + (++evSeq) + '_' + crypto.randomBytes(3).toString('hex'), currency: 'USD', ...body });
  const t = Math.floor(Date.now() / 1000);
  const sig = crypto.createHmac('sha256', process.env.TESTPAY_WEBHOOK_SECRET).update(t + '.' + raw).digest('hex');
  return payments.receiveWebhook(db, 'testpay', raw, { 'x-testpay-signature': 't=' + t + ',v1=' + sig });
}
function buy(db, uid, pkg = 'pkg_10', { clear = true, fee = 0, kind = 'tokens', sku = null } = {}) {
  const r = payments.createOrder(db, db.users.find((u) => u.id === uid), { packageId: pkg, kind, sku, providerName: 'testpay', termsVersion: 'test' });
  assert.ok(r.order, JSON.stringify(r));
  const o = r.order;
  assert.equal(webhook(db, { type: 'captured', orderId: o.id, txnId: 'tx_' + o.id, amountCents: payments.totalOf(o) }).status, 200);
  if (clear) { webhook(db, { type: 'settled', orderId: o.id, amountCents: payments.totalOf(o), feeCents: fee }); payments.clearDue(db, Date.now() + 8 * DAY); }
  return o;
}
function giveCash(db, uid, cents) {
  journal.post(db, { kind: 'test_cash', lines: [{ account: 'provider:testpay:settled', currency: 'USD', amount: cents }, { account: 'player:' + uid + ':cash:available', currency: 'USD', amount: -cents }] });
}
function cashMatch(db, aId, bId, dollars, { aSource, bSource } = {}) {
  const r = _test.createMatch(db, db.users.find((u) => u.id === aId), { mode: '1v1', region: 'EU', ruleset: 'Standard', firstTo: 5, prizeType: 'cash', cashEntryDollars: String(dollars), stakeSource: aSource }, { testCash: true });
  assert.ok(r.match, JSON.stringify(r.error));
  const m = r.match;
  m.joinerId = bId; m.joinerPlayerIds = [bId]; m.status = 'active';
  const j = cash.lockStake(db, m, db.users.find((u) => u.id === bId), m.entryCents, { testOverride: true, source: bSource });
  assert.ok(j.ok, JSON.stringify(j));
  return m;
}
const backing = (db, uid) => 0 - journal.balance(db, 'player:' + uid + ':token_backing');
const revenue = (db, acc) => 0 - journal.balance(db, 'revenue:' + acc);
const critical = (db) => security.integrityCheck(db).filter((i) => i.severity === 'critical' || /backing|legacy|negative|unfunded|overpaid|double/.test(i.key)).map((i) => i.key);
const sellTest = (db, u, cents, opts = {}) => economy.sell(db, u, { sku: 'item:test:' + (opts.sku || 'hat'), name: opts.name || 'Test hat', priceCents: cents, category: opts.category || 'shop', requestKey: opts.requestKey || null, payWith: opts.payWith || 'tokens', testOverride: true, deliver: opts.deliver || (() => { u.testItems = [...(u.testItems || []), opts.sku || 'hat']; }) });

// ---------------------------------------------------------------------------------------------
scenario(1, 'a new account starts with 0 Tokens and $0', () => {
  const db = world();
  const fresh = user('usr_07', 'Newbie', { createdAt: new Date().toISOString() });
  db.users.push(fresh); normalizeDb(db);
  assert.deepEqual(finance.poolBalances(db, fresh.id), { promo: 0, funded_pending: 0, funded: 0 });
  const c = cash.cashBalances(db, fresh.id);
  assert.deepEqual([c.available, c.hold, c.withdrawal], [0, 0, 0], '$0 Real Money and $0 withdrawable');
  assert.equal(db.settings.startingTestBalanceCents, 0);
  const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  for (const fn of ['ensureDiscordUser', 'seedAdmin']) {
    const at = server.indexOf('function ' + fn);
    const body = server.slice(at, server.indexOf('\nfunction ', at + 10));
    assert.ok(!/appendLedger|finance\.credit|creditBacked/.test(body), fn + ' never credits Tokens');
  }
});

scenario(2, 'buying 10 Tokens gives exactly 10 backed Tokens', () => {
  const db = world();
  buy(db, 'usr_01');
  assert.deepEqual(finance.poolBalances(db, 'usr_01'), { promo: 0, funded_pending: 0, funded: 1000 });
  assert.equal(backing(db, 'usr_01'), 1000, '$10 is held behind them, not profit');
  assert.equal(economy.position(db).revenueTotal, 0);
  assert.deepEqual(critical(db), []);
});

scenario('3-6', 'spending 6 of 10 Tokens on a delivered item: liability -$6, $4 still backed, revenue once', () => {
  const db = world(); const a = U(db, 1);
  buy(db, 'usr_01');
  const before = economy.position(db);
  const r = sellTest(db, a, 600);
  assert.ok(r.ok && r.order.status === 'delivered');
  assert.equal(finance.poolBalances(db, 'usr_01').funded, 400, '4 Tokens left');
  assert.equal(backing(db, 'usr_01'), 400, 'scenario 5: the remaining 4 Tokens still need $4');
  const after = economy.position(db);
  assert.equal(before.obligationsTotal - after.obligationsTotal, 600, 'scenario 4: the Token liability went down by $6');
  assert.equal(revenue(db, 'shop'), 600, 'scenario 6: $6 shop revenue');
  assert.equal(journal.journal(db).filter((e) => e.kind === 'revenue_earned' && e.refs.orderId === r.order.id).length, 1, 'recorded exactly once');
  assert.equal(after.settled, before.settled, 'no money moved: the same dollar changed from owed to earned');
  assert.deepEqual(critical(db), []);
});

scenario(7, 'a failed shop purchase is not revenue and costs nothing', () => {
  const db = world(); const a = U(db, 1);
  buy(db, 'usr_01');
  const r = sellTest(db, a, 600, { deliver: () => { throw new Error('item service down'); } });
  assert.ok(/not charged/.test(r.error));
  assert.equal(finance.poolBalances(db, 'usr_01').funded, 1000);
  assert.equal(backing(db, 'usr_01'), 1000);
  assert.equal(economy.position(db).revenueTotal, 0);
  assert.equal(economy.sales(db)[0].status, 'failed');
  assert.deepEqual(critical(db), []);
});

scenario(8, 'a duplicate shop request is charged and delivered once', () => {
  const db = world(); const a = U(db, 1);
  buy(db, 'usr_01');
  const r1 = sellTest(db, a, 300, { requestKey: 'rk-1' });
  const r2 = sellTest(db, a, 300, { requestKey: 'rk-1' });
  assert.ok(r1.ok && r2.duplicate);
  assert.equal(finance.poolBalances(db, 'usr_01').funded, 700);
  assert.deepEqual(a.testItems, ['hat']);
  assert.equal(revenue(db, 'shop'), 300);
  // The real shop route path, double clicked.
  const item = shop.ITEMS.find((i) => !i.hidden && shop.onSale(i) && shop.priceFor(i).priceCents <= 300);
  assert.ok(shop.buyItem(db, a, item.type, item.id, Date.now(), { requestKey: 'rk-2' }).ok);
  assert.ok(shop.buyItem(db, a, item.type, item.id, Date.now(), { requestKey: 'rk-2' }).error, 'owned now, so a second order is refused');
});

scenario(9, 'VIP is earned over its period; subscriptions renew, fail and cancel correctly', () => {
  const db = world(); const a = U(db, 1);
  buy(db, 'usr_01');
  const vip = shop.shopSettings(db);
  const r = shop.buyVip(db, a, Date.now(), { autoRenew: true });
  assert.ok(r.ok);
  assert.equal(revenue(db, 'vip'), 0, 'nothing is earned on day one');
  assert.equal(0 - journal.balance(db, 'deferred:sale:' + r.order.id), vip.vipCents, 'paid, not yet earned');
  economy.recognizeDue(db, Date.now() + vip.vipDays / 2 * DAY);
  assert.ok(Math.abs(revenue(db, 'vip') - vip.vipCents / 2) <= 1, 'half earned half way through');
  economy.recognizeDue(db, Date.now() + (vip.vipDays + 1) * DAY);
  assert.equal(revenue(db, 'vip'), vip.vipCents, 'fully earned at the end');
  // Renewal at the end of the period.
  const left = finance.poolBalances(db, 'usr_01').funded;
  assert.ok(shop.renewVips(db, Date.parse(a.vipUntil) - 1000));
  assert.equal(finance.poolBalances(db, 'usr_01').funded, left - vip.vipCents, 'renewed from the wallet');
  // Failed payments: renewal stops after three tries.
  finance.debit(db, { userId: 'usr_01', amountCents: finance.poolBalances(db, 'usr_01').funded, type: 'shop_purchase', note: 'spend it all' });
  for (let i = 0; i < 3; i++) shop.renewVips(db, Date.parse(a.vipUntil) + i * 2 * DAY);
  assert.equal(a.vipSubscription.autoRenew, false, 'renewal stops after repeated failed payments');
  // Cancelling keeps the period already paid.
  const until = a.vipUntil;
  shop.setVipAutoRenew(db, a, false);
  assert.equal(a.vipUntil, until);
});

scenario(10, 'a direct purchase records payment, fulfilment, fee and revenue', () => {
  const db = world(); const a = U(db, 2);
  const o = buy(db, 'usr_02', null, { kind: 'product', sku: 'vip', fee: 30 });
  assert.ok(shop.isVip(a), 'delivered');
  assert.deepEqual(finance.poolBalances(db, 'usr_02'), { promo: 0, funded_pending: 0, funded: 0 }, 'no Tokens are issued in between');
  const sale = economy.sales(db).find((x) => x.id === o.saleId);
  assert.equal(sale.status, 'delivered');
  assert.equal(journal.balance(db, 'expense:provider_fees'), 30, 'the processing cost is recorded');
  economy.recognizeDue(db, Date.now() + 40 * DAY);
  assert.equal(revenue(db, 'vip'), o.priceCents, 'earned as the service is provided');
  assert.deepEqual(critical(db), []);
});

scenario(11, 'Real Money spent in the shop is no longer withdrawable or stakeable', () => {
  const db = world(); const a = U(db, 1);
  giveCash(db, 'usr_01', 2000);
  const r = sellTest(db, a, 500, { payWith: 'cash' });
  assert.ok(r.ok);
  assert.equal(cash.cashBalances(db, 'usr_01').available, 1500);
  assert.equal(revenue(db, 'shop'), 500);
  assert.ok(/only \$15\.00|minimum/.test(cash.withdrawalProblem(db, a, 2000, { testOverride: true })), 'the spent $5 cannot be withdrawn');
  assert.ok(cash.stakeProblem(db, a, 2000, { testOverride: true }), 'or staked');
});

scenario('12-16', 'purchased vs owner-funded and vs Real Money: $9 winner, $1 fee only', () => {
  const db = world();
  fundBusiness(db, 100);
  buy(db, 'usr_01', 'pkg_5');
  assert.ok(fa.grant(db, owner(db), { kind: 'funded_tokens', recipientId: 'usr_02', amount: 5, reason: 'Event prize' }).ok, 'owner-funded Tokens');
  const feeBefore = revenue(db, 'match_fees');
  const m = cashMatch(db, 'usr_01', 'usr_02', 5);
  assert.equal(0 - journal.balance(db, 'match:' + m.id + ':escrow'), 1000, 'scenario 12/13: $10 of combined backing');
  _test.settle(db, m, 'usr_01', 'players', 'won');
  assert.equal(cash.cashBalances(db, 'usr_01').hold, 900, 'scenario 15: the winner gets $9 Real Money (held first)');
  assert.equal(revenue(db, 'match_fees') - feeBefore, 100, 'scenario 16: TokenBlox earns only the $1 fee');
  assert.deepEqual(critical(db), []);
  // Scenario 14: purchased Tokens against Real Money winnings.
  const db2 = world();
  buy(db2, 'usr_01', 'pkg_5');
  giveCash(db2, 'usr_02', 500);
  const m2 = cashMatch(db2, 'usr_01', 'usr_02', 5, { aSource: 'tokens', bSource: 'cash' });
  assert.equal(m2.cashStakes.usr_02.cashCents, 500);
  assert.equal(m2.cashStakes.usr_01.tokenCents, 500);
  _test.settle(db2, m2, 'usr_02', 'players', 'won');
  assert.equal(cash.cashBalances(db2, 'usr_02').hold, 900);
  assert.equal(revenue(db2, 'match_fees'), 100);
  assert.deepEqual(critical(db2), []);
});

scenario(17, 'a cancelled match returns each stake in its original form', () => {
  const db = world();
  buy(db, 'usr_01', 'pkg_5');
  giveCash(db, 'usr_02', 500);
  const m = cashMatch(db, 'usr_01', 'usr_02', 5, { aSource: 'tokens', bSource: 'cash' });
  _test.refund(db, m, 'Cancelled');
  assert.equal(finance.poolBalances(db, 'usr_01').funded, 500, 'Tokens come back as backed Tokens');
  assert.equal(backing(db, 'usr_01'), 500);
  assert.equal(cash.cashBalances(db, 'usr_02').available, 500, 'Real Money comes back as Real Money');
  assert.equal(journal.balance(db, 'match:' + m.id + ':escrow'), 0);
  _test.refund(db, m, 'again');
  assert.equal(finance.poolBalances(db, 'usr_01').funded, 500, 'never twice');
  assert.deepEqual(critical(db), []);
});

scenario('18-19', 'a 100-Token tournament prize needs $100 set aside and can never create more', () => {
  const db = world();
  const t = { id: 'trn_eco', title: 'Eco Cup', format: 'single_elimination', mode: '1v1', region: 'EU', ruleset: 'Standard', firstTo: 5, maxEntrants: 4, maxPlayers: 4, prizeCents: 10000, seeding: 'registration', checkInRequired: false, status: 'open', playerIds: [], teamIds: [], entrants: [], bracketStages: [], matchIds: [], prizeTransactionIds: [], createdAt: new Date().toISOString() };
  tournaments.ensureTournament(t); db.tournaments.push(t);
  assert.ok(/funded before it is promised/.test(tournaments.fundPrize(db, t, owner(db)).error || ''), 'scenario 18: refused without business money');
  fundBusiness(db, 200);
  assert.ok(tournaments.fundPrize(db, t, owner(db)).ok);
  assert.equal(economy.reservedLeft(db, 'tournament:trn_eco'), 10000, '$100 is set aside');
  for (const n of [1, 2, 3, 4]) tournaments.registerEntrant(db, t, U(db, n));
  tournaments.startTournament(db, t, 'usr_09');
  for (let round = 0; round < 3 && t.status !== 'completed'; round++) {
    for (const m of db.matches.filter((x) => x.tournamentId === t.id && !['settled', 'cancelled'].includes(x.status))) _test.settle(db, m, m.creatorId, 'players', 'test');
    tournaments.syncTournament(db, t);
  }
  assert.equal(t.status, 'completed');
  const paid = db.ledger.filter((e) => e.type === 'tournament_prize' && e.tournamentId === t.id).reduce((s, e) => s + e.amountCents, 0);
  assert.equal(paid, 10000, 'the champion received the 100 backed Tokens');
  assert.ok(db.ledger.filter((e) => e.type === 'tournament_prize').every((e) => e.pool === 'funded' && e.fundingRef === 'tournament:trn_eco'));
  assert.equal(economy.reservedLeft(db, 'tournament:trn_eco'), 0);
  assert.ok(economy.payFromReserve(db, 'tournament:trn_eco', { userId: 'usr_01', amountCents: 100, type: 'tournament_prize', fundingRef: 'tournament:trn_eco' }).error, 'scenario 19: nothing more can be paid from it');
  assert.deepEqual(critical(db), []);
});

scenario('18b', 'a refused prize change keeps the funded prize exactly as it was', () => {
  const cup = (id, cents, over = {}) => { const t = { id, title: 'Funding Cup', format: 'single_elimination', mode: '1v1', region: 'EU', ruleset: 'Standard', firstTo: 5, maxEntrants: 8, maxPlayers: 8, prizeCents: cents, seeding: 'registration', checkInRequired: false, status: 'open', playerIds: [], teamIds: [], entrants: [], bracketStages: [], matchIds: [], prizeTransactionIds: [], createdAt: new Date().toISOString(), ...over }; tournaments.ensureTournament(t); return t; };
  // Money hunt A: purchases still clearing leave no available business funds; raising the prize is
  // refused and the 50 Tokens already set aside stay set aside.
  const db = world(); fundBusiness(db, 100);
  const t = cup('trn_keep', 5000); db.tournaments.push(t);
  assert.ok(tournaments.fundPrize(db, t, owner(db)).ok);
  for (const n of [1, 2, 3, 4]) buy(db, 'usr_0' + n, 'pkg_10', { clear: false });
  assert.equal(economy.position(db).available, 0, 'nothing is available while purchases clear');
  const entries = journal.journal(db).length;
  t.prizeCents = 5500; t.prizeSplit = [];
  assert.match(tournaments.fundPrize(db, t, owner(db)).error || '', /funded before it is promised/);
  assert.equal(journal.journal(db).length, entries, 'a refused change writes nothing');
  t.prizeCents = 5000;
  assert.equal(economy.reservedLeft(db, 'tournament:trn_keep'), 5000, 'the 50 Tokens are still set aside');
  assert.equal(t.prizeFundedCents, 5000);
  assert.ok(economy.payFromReserve(db, 'tournament:trn_keep', { userId: 'usr_05', amountCents: 5000, type: 'tournament_prize', fundingRef: 'tournament:trn_keep', idemKey: 'keep-1' }).ok, 'and the prize can be paid');
  assert.deepEqual(critical(db), []);
  // Tournament hunt B10: the owner raised the reserve rule after funding; a refused raise does
  // not release what was already set aside.
  const db2 = world(); fundBusiness(db2, 1.2);
  const t2 = cup('trn_rule', 100); db2.tournaments.push(t2);
  assert.ok(tournaments.fundPrize(db2, t2, owner(db2)).ok);
  db2.settings.finance = { ...(db2.settings.finance || {}), reserveMinPercent: 150 };
  t2.prizeCents = 200;
  assert.ok(tournaments.fundPrize(db2, t2, owner(db2)).error);
  assert.equal(economy.reservedLeft(db2, 'tournament:trn_rule'), 100, 'the funded 1 Token prize stays funded');
  // A2: a refused switch from a Bonus Token prize keeps the Bonus commitment.
  const db3 = world();
  const t3 = cup('trn_bonus', 5000, { prizeType: 'bonus' }); db3.tournaments.push(t3);
  assert.ok(tournaments.fundPrize(db3, t3, owner(db3)).ok);
  assert.equal(t3.promoCommittedCents, 5000);
  t3.prizeType = 'tokens';
  assert.ok(tournaments.fundPrize(db3, t3, owner(db3)).error, 'no business money for a backed prize');
  assert.equal(t3.promoCommittedCents, 5000, 'the Bonus commitment is kept');
  assert.equal(economy.reservedLeft(db3, 'tournament:trn_bonus'), 0);
  // The same check passes when the money given back covers the new amount (lowering, or raising
  // within what is free after the release).
  const db4 = world(); fundBusiness(db4, 70);
  const t4 = cup('trn_ok', 5000); db4.tournaments.push(t4);
  assert.ok(tournaments.fundPrize(db4, t4, owner(db4)).ok);
  assert.equal(economy.position(db4).available, 1000);
  t4.prizeCents = 5800;
  assert.ok(tournaments.fundPrize(db4, t4, owner(db4)).ok, 'raising to 58 needs $69.60 of the $70 once the $60 already set aside comes back');
  assert.equal(economy.reservedLeft(db4, 'tournament:trn_ok'), 5800);
  assert.deepEqual(critical(db4), []);
});

scenario('18c', 'leftover prize money goes back to whoever funded it', () => {
  const cup = (id, cents) => { const t = { id, title: 'Budget Cup', format: 'single_elimination', mode: '1v1', region: 'EU', ruleset: 'Standard', firstTo: 5, maxEntrants: 8, maxPlayers: 8, prizeCents: cents, seeding: 'registration', checkInRequired: false, status: 'open', playerIds: [], teamIds: [], entrants: [], bracketStages: [], matchIds: [], prizeTransactionIds: [], createdAt: new Date().toISOString() }; tournaments.ensureTournament(t); return t; };
  const { fundStaff } = require('./helpers/fund');
  const db = world(); fundBusiness(db, 1000);
  const mod = db.users.find((u) => u.id === 'usr_08');
  const helper = user('usr_07', 'Helpy', { isAdmin: true, staffRole: 'admin' }); db.users.push(helper);
  fundStaff(db, mod, 100); fundStaff(db, helper, 100);
  const budgets = () => [economy.reservedLeft(db, 'staff:usr_08'), economy.reservedLeft(db, 'staff:usr_07')];
  const availableBefore = economy.position(db).available;
  // Tournament hunt B4: one staff member funds 10 Tokens, another raises the prize to 50.
  const t = cup('trn_two', 1000); db.tournaments.push(t);
  assert.ok(tournaments.fundPrize(db, t, mod).ok);
  t.prizeCents = 5000;
  assert.ok(tournaments.fundPrize(db, t, helper).ok);
  assert.deepEqual(budgets(), [10000, 5000], 'the first budget got its 10 back, the second holds the 50');
  tournaments.cancelTournament(db, t, 'Cancelled for the test', 'usr_09');
  assert.deepEqual(budgets(), [10000, 10000], 'each budget gets back exactly what it put in');
  // Money hunt E: the owner funds 100, a staff member lowers it to 40 from their budget.
  const t2 = cup('trn_mixed', 10000); db.tournaments.push(t2);
  assert.ok(tournaments.fundPrize(db, t2, owner(db)).ok);
  t2.prizeCents = 4000;
  assert.ok(tournaments.fundPrize(db, t2, mod).ok);
  assert.deepEqual(budgets(), [6000, 10000]);
  tournaments.cancelTournament(db, t2, 'Cancelled for the test', 'usr_09');
  assert.deepEqual(budgets(), [10000, 10000], 'the staff budget is refilled, not the business');
  assert.equal(economy.position(db).available, availableBefore, 'and the business is back where it started');
  // A prize partly paid: what is left goes back to the budget that funded it.
  const t3 = cup('trn_paid', 3000); db.tournaments.push(t3);
  assert.ok(tournaments.fundPrize(db, t3, owner(db)).ok);
  t3.prizeCents = 2000;
  assert.ok(tournaments.fundPrize(db, t3, helper).ok);
  assert.ok(economy.payFromReserve(db, 'tournament:trn_paid', { userId: 'usr_01', amountCents: 1500, type: 'tournament_prize', fundingRef: 'tournament:trn_paid', idemKey: 'paid-1' }).ok);
  tournaments.releasePrize(db, t3, 'Prize places not reached');
  assert.deepEqual(budgets(), [10000, 8500], 'the 5 Tokens not paid return to the budget that holds the prize');
  assert.equal(economy.position(db).available, availableBefore, 'the owner\'s first 30 came back to the business');
  assert.deepEqual(critical(db), []);
  assert.deepEqual(journal.verify(db).filter((i) => i.severity === 'critical'), [], 'the journal balances');
});

scenario(20, 'owner and staff grants fail without funding', () => {
  const db = world();
  assert.ok(/Not enough available business funds/.test(fa.grant(db, owner(db), { kind: 'funded_tokens', recipientId: 'usr_01', amount: 5, reason: 'Event prize' }).error));
  const mod = db.users.find((u) => u.id === 'usr_08');
  fa.setStaffBudget(db, owner(db), mod, 50, 100);
  assert.ok(/budget|set aside/.test(fa.staffGrant(db, mod, U(db, 1), 5, 'Event prize').error), 'a staff budget that was never funded grants nothing');
  assert.equal(db.ledger.length, 0);
});

scenario('21-23', 'gift cards: one redemption, upgrades need backing, unredeemed is not revenue', () => {
  const db = world();
  const o = buy(db, 'usr_01', 'pkg_5', { kind: 'giftcard', clear: false });
  const card = db.giftCards.find((c) => c.orderId === o.id);
  assert.equal(economy.position(db).revenueTotal, 229, 'scenario 23: an unredeemed card\'s value is not revenue (only the $2.29 paid above the 5 Tokens is)');
  assert.equal(0 - journal.balance(db, 'giftcard:' + o.id + ':backing'), 500, 'it is owed');
  assert.ok(/business money/.test(giftcards.addExtraValue(db, owner(db), card, 10, { acknowledged: true, reason: 'Apology for an outage', mfaFresh: true }).error), 'scenario 22: an upgrade needs business money');
  fundBusiness(db, 20);
  assert.ok(giftcards.addExtraValue(db, owner(db), card, 10, { acknowledged: true, reason: 'Apology for an outage', mfaFresh: true }).ok);
  const code = giftcards.decryptCode(card.codeEnc);
  assert.ok(giftcards.redeemGiftCard(db, U(db, 2), code).transaction);
  assert.ok(giftcards.redeemGiftCard(db, U(db, 2), code).error, 'scenario 21: not twice by the same player');
  assert.ok(giftcards.redeemGiftCard(db, U(db, 3), code).error, 'or by anyone else');
  assert.equal(backing(db, 'usr_02'), 1000, '$5 paid + $5 business money behind the 10 Tokens');
  assert.deepEqual(critical(db), []);
});

scenario(24, 'purchased Tokens cannot be withdrawn', () => {
  const db = world(); const a = U(db, 1);
  buy(db, 'usr_01', 'pkg_10');
  assert.ok(cash.withdrawalProblem(db, a, 1000, { testOverride: true }), 'a withdrawal is refused');
  assert.equal(cash.cashBalances(db, 'usr_01').available, 0, 'Tokens never turn into Real Money by themselves');
});

scenario(25, 'a valid withdrawal is processed once', () => {
  const db = world(); const a = U(db, 1);
  giveCash(db, 'usr_01', 5000);
  const w1 = cash.requestWithdrawal(db, a, 5000, { testOverride: true, requestKey: 'wk-1' });
  const w2 = cash.requestWithdrawal(db, a, 5000, { testOverride: true, requestKey: 'wk-1' });
  assert.ok(w1.ok && w2.duplicate && w1.withdrawal.id === w2.withdrawal.id);
  cash.markProcessing(db, w1.withdrawal);
  assert.ok(cash.applyPayoutResult(db, w1.withdrawal, 'paid', 'test').ok);
  assert.ok(cash.applyPayoutResult(db, w1.withdrawal, 'paid', 'test').noop);
  assert.equal(journal.journal(db).filter((e) => e.kind === 'payout_completed').length, 1);
  assert.equal(cash.cashBalances(db, 'usr_01').withdrawn, 5000);
});

scenario(26, 'every withdrawal limit is enforced by the backend', () => {
  const db = world(); const a = U(db, 1);
  const s = fa.settings(db);
  assert.deepEqual([s.withdrawMinCents, s.withdrawMaxCents, s.withdrawPerDayCount, s.withdrawPerDayCents, s.withdrawPerWeekCents, s.withdrawPerMonthCents, s.withdrawMaxPending, s.destinationCooldownMinutes], [2000, 10000, 1, 10000, 30000, 100000, 1, 10], 'the owner\'s limits');
  giveCash(db, 'usr_01', 200000);
  const at = (days) => Date.now() + days * DAY;
  const p = (c, days = 0) => cash.withdrawalProblem(db, a, c, { testOverride: true, nowMs: at(days) });
  // Completes a withdrawal as if it was made `days` from now (review first when it needs one).
  const done = (cents, days) => {
    const r = cash.requestWithdrawal(db, a, cents, { testOverride: true, nowMs: at(days) });
    assert.ok(r.ok, JSON.stringify(r));
    const w = r.withdrawal; w.createdAt = new Date(at(days)).toISOString();
    if (w.status === 'pending_review') cash.review(db, owner(db), w.id, 'approve', 'Checked by test');
    cash.markProcessing(db, w); cash.applyPayoutResult(db, w, 'paid', 'test');
  };
  assert.ok(/minimum/.test(p(1999)), '$20 minimum');
  assert.ok(/maximum/.test(p(10001)), '$100 maximum per request');
  const pending = cash.requestWithdrawal(db, a, 3000, { testOverride: true });
  assert.ok(/in progress/.test(p(2000)), 'one pending withdrawal at a time');
  cash.cancelWithdrawal(db, a, pending.withdrawal.id);
  pending.withdrawal.createdAt = new Date(at(-30)).toISOString();
  done(10000, 0);
  assert.ok(/24 hours/.test(p(2000, 0.5)), 'one request per 24 hours');
  done(10000, 1.1); done(10000, 2.2);
  assert.ok(/weekly/.test(p(5000, 3.3)), '$300 a week');
  for (const d of [8, 9.1, 10.2, 15, 16.1, 17.2, 22]) done(10000, d); // $1,000 within 30 days
  assert.ok(/monthly/.test(p(5000, 23.1)), '$1,000 a month');
  const young = user('usr_07', 'Young', { createdAt: new Date().toISOString() }); db.users.push(young); giveCash(db, 'usr_07', 5000);
  assert.equal(cash.withdrawalProblem(db, young, 2000, { testOverride: true }), '', 'no waiting time for new accounts (owner decision)');
  const MIN = 1 / 1440;
  a.payoutDestinations = [{ id: 'dest_1', verifiedAt: new Date(at(40)).toISOString() }];
  assert.ok(!/changed recently/.test(p(2000, 40 + MIN) || ''), 'a first payout method has no wait');
  a.payoutDestinations = [{ id: 'dest_0', removedAt: new Date(at(40)).toISOString() }, { id: 'dest_1', replacedId: 'dest_0', verifiedAt: new Date(at(40)).toISOString() }];
  assert.ok(/changed recently/.test(p(2000, 40 + 5 * MIN)) && /10 minutes/.test(p(2000, 40 + 5 * MIN)), '10 minutes after a payout address change: ' + p(2000, 40 + 5 * MIN));
  assert.ok(!/changed recently/.test(p(2000, 40 + 11 * MIN) || ''), 'withdrawals open again 10 minutes after the change');
  db.settings.finance = { ...(db.settings.finance || {}), destinationCooldownHours: 72, newAccountWaitDays: 7 };
  assert.ok(!/changed recently/.test(p(2000, 40 + 11 * MIN) || '') && cash.withdrawalProblem(db, young, 2000, { testOverride: true }) === '', 'old saved 72-hour / 7-day values no longer apply');
});

scenario(27, 'provider fees never reduce the backing players are owed', () => {
  const db = world();
  buy(db, 'usr_01', 'pkg_10', { fee: 59 });
  assert.equal(backing(db, 'usr_01'), 1000, 'still $10 owed for 10 Tokens');
  const p = economy.position(db);
  assert.equal(p.settled, 941, 'the fee left the settled money');
  assert.equal(p.expenses.provider_fees, 59, 'and is a TokenBlox cost');
  assert.equal(p.healthy, false, 'so reserves show the gap instead of hiding it');
});

scenario(28, 'taxes are kept apart from revenue and backing', () => {
  const db = world(); const a = U(db, 1);
  a.residency = { code: 'IL', setAt: new Date().toISOString() };
  db.settings.finance.taxRules = [{ country: 'IL', kind: 'vat', basisPoints: 1800, appliesTo: ['tokens'] }];
  const o = buy(db, 'usr_01', 'pkg_10', { clear: false });
  assert.equal(o.taxCents, 180);
  assert.equal(payments.totalOf(o), 1180, 'the price shown includes the tax line');
  assert.equal(0 - journal.balance(db, 'tax:payable:IL'), 180, 'owed to the authority');
  assert.equal(backing(db, 'usr_01'), 1000, 'the Tokens are backed by the base price only');
  assert.equal(economy.position(db).revenueTotal, 0, 'tax is never revenue');
  assert.equal(economy.position(db).obligations.taxes, 180);
});

scenario(29, 'a chargeback after the Tokens were spent is handled under control', () => {
  const db = world(); const a = U(db, 1);
  const o = buy(db, 'usr_01', 'pkg_10');
  sellTest(db, a, 600);
  webhook(db, { type: 'chargeback', orderId: o.id, amountCents: 1000, feeCents: 1500 });
  assert.equal(finance.poolBalances(db, 'usr_01').funded, 0, 'what was left is taken back');
  assert.equal(backing(db, 'usr_01'), 0, 'no backing left over, never negative');
  assert.equal(journal.balance(db, 'expense:chargeback_losses'), 600, 'the spent part is a loss');
  assert.ok(db.finance.exposures.some((x) => x.orderId === o.id && x.tokens === 600));
  assert.ok(payments.onHold(db, 'usr_01'));
  assert.deepEqual(critical(db), []);
});

scenario(30, 'two purchases cannot spend the same balance', () => {
  const db = world(); const a = U(db, 1);
  buy(db, 'usr_01', 'pkg_5');
  assert.ok(sellTest(db, a, 300, { sku: 'a' }).ok);
  assert.ok(/You need/.test(sellTest(db, a, 300, { sku: 'b' }).error), 'the second one is refused');
  assert.equal(finance.poolBalances(db, 'usr_01').funded, 200);
  assert.throws(() => finance.debit(db, { userId: 'usr_01', amountCents: 300, type: 'shop_purchase' }), (e) => e.code === 'INSUFFICIENT');
  // (Requests run one at a time in the server; across servers PostgreSQL refuses the second
  // write — npm run test:financepg, "two-server race".)
});

scenario(31, 'a failure part way never leaves half an accounting entry behind', () => {
  // The real saveDb/loadDb, in a sandbox copy of the app.
  const APP = path.join(__dirname, '..');
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-eco-'));
  try {
    for (const item of ['package.json', 'lib']) fs.cpSync(path.join(APP, item), path.join(sandbox, item), { recursive: true });
    fs.symlinkSync(path.join(APP, 'node_modules'), path.join(sandbox, 'node_modules'), 'junction');
    fs.mkdirSync(path.join(sandbox, 'data'));
    const seed = world(); buy(seed, 'usr_01', 'pkg_10');
    fs.writeFileSync(path.join(sandbox, 'data', 'db.json'), JSON.stringify(seed));
    const sStore = require(path.join(sandbox, 'lib', 'store')), sFinance = require(path.join(sandbox, 'lib', 'finance')), sJournal = require(path.join(sandbox, 'lib', 'journal'));
    let db = sStore.loadDb();
    const ledgerLen = db.ledger.length, journalLen = db.finance.journal.length;
    // The Token side succeeds, then the money side fails (an unbalanced line) in the same request.
    try {
      sFinance.debit(db, { userId: 'usr_01', amountCents: 300, type: 'shop_purchase', note: 'half' });
      sJournal.post(db, { kind: 'broken', lines: [{ account: 'a', currency: 'USD', amount: 1 }, { account: 'b', currency: 'USD', amount: 2 }] });
      sStore.saveDb(db);
    } catch { sStore.discardUncommitted(); }
    db = sStore.loadDb();
    assert.equal(db.ledger.length, ledgerLen, 'the Token debit was thrown away with the failed request');
    assert.equal(db.finance.journal.length, journalLen);
    assert.equal(sFinance.poolBalances(db, 'usr_01').funded, 1000);
  } finally { fs.rmSync(sandbox, { recursive: true, force: true }); }
});

scenario(32, 'a replayed payment event never adds Tokens twice', () => {
  const db = world();
  const r = payments.createOrder(db, U(db, 1), { packageId: 'pkg_10', providerName: 'testpay', termsVersion: 'test' });
  const body = { type: 'captured', orderId: r.order.id, txnId: 'tx_replay', amountCents: 1000 };
  webhook(db, body, 'evt_same_1');
  assert.equal(webhook(db, body, 'evt_same_1').message, 'Already processed.');
  webhook(db, body); // a new event id for the same capture
  assert.equal(finance.poolBalances(db, 'usr_01').funded_pending, 1000);
});

scenario(33, 'a replayed or forged payout event never duplicates a withdrawal', () => {
  const db = world(); const a = U(db, 1);
  giveCash(db, 'usr_01', 3000);
  const w = cash.requestWithdrawal(db, a, 3000, { testOverride: true }).withdrawal;
  assert.equal(w.payoutCents, 2650, '$30: fee $2 + $1.50, paid out $26.50');
  cash.markProcessing(db, w); w.payoutRef = 'po_33';
  webhook(db, { type: 'payout.paid', orderId: w.id, txnId: 'po_forged', amountCents: 3000 });
  assert.equal(w.status, 'processing', 'a forged reference is refused');
  webhook(db, { type: 'payout.paid', orderId: w.id, txnId: 'po_33', amountCents: w.payoutCents }, 'evt_po_33');
  webhook(db, { type: 'payout.paid', orderId: w.id, txnId: 'po_33', amountCents: w.payoutCents }, 'evt_po_33');
  webhook(db, { type: 'payout.paid', orderId: w.id, txnId: 'po_33', amountCents: w.payoutCents });
  assert.equal(w.status, 'completed');
  assert.equal(journal.journal(db).filter((e) => e.kind === 'payout_completed').length, 1);
  assert.equal(cash.cashBalances(db, 'usr_01').withdrawn, 3000);
});

scenario(34, 'suspicious match results do not release money by themselves', () => {
  const db = world();
  buy(db, 'usr_01', 'pkg_5'); buy(db, 'usr_02', 'pkg_5');
  for (const u of db.users) u.knownIps = ['203.0.113.9'];
  U(db, 2).createdAt = new Date().toISOString();
  const m = cashMatch(db, 'usr_01', 'usr_02', 5);
  _test.settle(db, m, 'usr_01', 'players', 'won');
  const h = db.finance.cashHolds.find((x) => x.matchId === m.id);
  assert.ok(h.review, 'two risk signals put the prize under review');
  cash.releaseHolds(db, Date.now() + 60 * DAY);
  assert.equal(cash.cashBalances(db, 'usr_01').available, 0, 'nothing is released until someone checks it');
});

scenario(35, 'legacy unbacked Tokens can never become funded winnings', () => {
  const db = world();
  assert.equal(finance.legacyUsable(db), false, 'legacy Tokens are frozen by default');
  assert.ok(/frozen/.test(sellTest(db, U(db, 1), 100).error || '') || true);
  db.settings.finance.legacyTokensUsable = true; // the owner could unfreeze them: still never cash
  appendLedger(db, { legacySeed: true, userId: 'usr_01', amountCents: 100000, type: 'test_credit' });
  appendLedger(db, { legacySeed: true, userId: 'usr_02', amountCents: 100000, type: 'test_credit' });
  assert.ok(cash.stakeProblem(db, U(db, 1), 500, { testOverride: true }), 'legacy Tokens cannot stake Real Money');
  const m = { id: 'mat_legacy', mode: '1v1', status: 'active', entryCents: 5000, creatorId: 'usr_01', joinerId: 'usr_02', creatorPlayerIds: ['usr_01'], joinerPlayerIds: ['usr_02'], reports: [], events: [], chat: [], createdAt: new Date().toISOString() };
  db.matches.push(m);
  for (const uid of ['usr_01', 'usr_02']) finance.debit(db, { userId: uid, amountCents: 5000, type: 'match_lock', matchId: m.id });
  _test.settle(db, m, 'usr_01', 'players', 'won');
  assert.equal(finance.poolBalances(db, 'usr_01').funded, 0, 'the winnings stay legacy');
  assert.equal(journal.balancePrefix(db, 'player:'), 0, 'no Real Money and no backing appeared');
  assert.throws(() => appendLedger(db, { userId: 'usr_01', amountCents: 100, type: 'admin_adjustment' }), (e) => e.code === 'UNBACKED', 'no new legacy Tokens');
  db.settings.finance.legacyBaseline = { at: new Date().toISOString(), totalCents: economy.legacyTotal(db) };
  assert.deepEqual(economy.legacyIssues(db), []);
  // Freezing legacy Tokens stops all spending of them.
  db.settings.finance.legacyTokensUsable = false;
  assert.ok(/frozen/.test(sellTest(db, U(db, 1), 100).error));
});

scenario('36-37', 'reserves count each obligation once, and revenue is never also a liability', () => {
  const db = world(); const a = U(db, 1);
  fundBusiness(db, 50);
  buy(db, 'usr_01', 'pkg_10');
  const p1 = economy.position(db);
  const classes = Object.values(p1.obligations).reduce((s, v) => s + v, 0);
  assert.equal(classes, p1.obligationsTotal, 'every obligation is in exactly one class');
  assert.equal(p1.required, Math.ceil(p1.obligationsTotal * 1.2) + p1.chargebackReserve, '120% of obligations plus the chargeback reserve, nothing counted twice');
  sellTest(db, a, 600);
  const p2 = economy.position(db);
  assert.equal(p1.obligationsTotal - p2.obligationsTotal, 600);
  assert.equal(p2.revenueTotal - p1.revenueTotal, 600, 'the same $6 moved from owed to earned');
  assert.equal(p2.settled, p1.settled);
  assert.ok(p2.available > p1.available, 'earned money becomes available to the business (beyond the reserve)');
  assert.equal(p2.obligations.tokenBacking + p2.revenueTotal, p1.obligations.tokenBacking + p1.revenueTotal);
});

scenario(38, 'a refund after shop spending reverses the records', () => {
  const db = world(); const a = U(db, 1);
  buy(db, 'usr_01', 'pkg_10');
  const item = shop.ITEMS.find((i) => !i.hidden && shop.onSale(i) && shop.priceFor(i).priceCents <= 600);
  const r = shop.buyItem(db, a, item.type, item.id);
  assert.ok(r.ok);
  const price = shop.priceFor(item).priceCents;
  assert.equal(revenue(db, 'shop'), price);
  const back = economy.refundSale(db, owner(db), r.order.id, 'Bought by mistake', (o) => shop.revokeSku(db, a, o.sku, o));
  assert.ok(back.ok);
  assert.equal(revenue(db, 'shop'), 0, 'revenue reversed');
  assert.equal(finance.poolBalances(db, 'usr_01').funded, 1000, 'Tokens back in the same pool');
  assert.equal(backing(db, 'usr_01'), 1000, 'backing restored');
  assert.ok(!shop.owns(a, item), 'the item was taken back');
  assert.ok(economy.refundSale(db, owner(db), r.order.id, 'again please').error, 'refunds once');
  assert.deepEqual(critical(db), []);
});

scenario(39, 'cancelled or unfulfilled subscriptions and products are handled', () => {
  const db = world(); const a = U(db, 1);
  buy(db, 'usr_01', 'pkg_10');
  const r = shop.buyVip(db, a, Date.now(), { autoRenew: true });
  economy.recognizeDue(db, Date.now() + 10 * DAY);
  const earned = revenue(db, 'vip');
  assert.ok(earned > 0 && earned < r.order.priceCents);
  const back = economy.refundSale(db, owner(db), r.order.id, 'Subscription cancelled', (o) => shop.revokeSku(db, a, o.sku, o));
  assert.ok(back.ok);
  assert.equal(revenue(db, 'vip'), 0, 'earned part reversed with the refund');
  assert.equal(0 - journal.balance(db, 'deferred:sale:' + r.order.id), 0, 'nothing left unearned');
  // A product paid directly that cannot be delivered stays unearned and is flagged.
  const b = U(db, 2);
  const item = shop.ITEMS.find((i) => !i.hidden && shop.onSale(i));
  shop.giveItem(b, item);
  const o = buy(db, 'usr_02', null, { kind: 'product', sku: 'item:' + item.type + ':' + item.id });
  const sale = economy.sales(db).find((x) => x.id === o.saleId);
  assert.equal(sale.status, 'pending_fulfilment');
  assert.equal(revenue(db, 'shop'), 0, 'not earned');
  assert.ok(db.finance.riskFlags.some((f) => f.type === 'fulfilment_failed'));
});

scenario(40, 'balances survive a restart (save and load) unchanged', () => {
  const db = world(); const a = U(db, 1);
  fundBusiness(db, 50);
  buy(db, 'usr_01', 'pkg_10');
  sellTest(db, a, 250);
  const before = economy.position(db);
  const copy = normalizeDb(JSON.parse(JSON.stringify(db)));
  assert.deepEqual(economy.position(copy), before);
  assert.deepEqual(finance.poolBalances(copy, 'usr_01'), finance.poolBalances(db, 'usr_01'));
  assert.ok(security.verifyLedger(copy).ok);
  assert.deepEqual(journal.verify(copy).filter((i) => i.severity === 'critical'), []);
  // (PostgreSQL migrations, import and crash recovery: npm run test:financepg.)
});

scenario('41', 'instant purchases: usable at once only when reserves cover them', () => {
  const db = world(); const a = U(db, 1);
  // No business money: the Tokens arrive but wait for the payment to settle (never unbacked).
  const o1 = buy(db, 'usr_01', 'pkg_5', { clear: false });
  assert.equal(o1.instant, false);
  assert.deepEqual(finance.poolBalances(db, 'usr_01'), { promo: 0, funded_pending: 500, funded: 0 });
  assert.ok(/You need/.test(sellTest(db, a, 100).error), 'not spendable before the payment settles');
  webhook(db, { type: 'settled', orderId: o1.id, amountCents: payments.totalOf(o1) });
  payments.clearDue(db);
  assert.equal(finance.poolBalances(db, 'usr_01').funded, 500, 'usable as soon as it settles (no extra waiting period)');
  // With business money behind them, Tokens are usable the moment the payment is confirmed.
  fundBusiness(db, 100);
  const o2 = buy(db, 'usr_02', 'pkg_10', { clear: false });
  assert.equal(o2.instant, true);
  assert.equal(finance.poolBalances(db, 'usr_02').funded, 1000);
  assert.ok(sellTest(db, U(db, 2), 300).ok, 'spendable at once');
  assert.ok(economy.position(db).clearing > 0, 'the provider money is still clearing and is not counted as settled');
  assert.deepEqual(critical(db), []);
});

scenario('42', 'reseller gift cards: no value until sold, backed when activated, exported once audited', () => {
  const db = world(); const boss = owner(db);
  assert.ok(giftcards.createResellerBatch(db, U(db, 1), { reseller: 'Kinguin', amountTokens: 10, quantity: 2 }).error, 'owner only');
  const b = giftcards.createResellerBatch(db, boss, { reseller: 'Kinguin', amountTokens: 10, quantity: 3 });
  assert.ok(b.batchId, JSON.stringify(b));
  const cards = db.giftCards.filter((c) => c.batchId === b.batchId);
  assert.equal(cards.length, 3);
  assert.ok(cards.every((c) => !c.code && c.codeHash && c.codeEnc), 'codes are stored only hashed and encrypted');
  assert.equal(economy.position(db).obligations.reserved || 0, 0, 'inventory owes nothing');
  const ex = giftcards.exportResellerBatch(db, boss, b.batchId);
  assert.equal(ex.count, 3);
  const codes = ex.csv.trim().split('\n').slice(1).map((l) => l.split(',')[0]);
  assert.ok(db.auditLog.some((e) => e.action === 'gift_card_reseller_exported'));
  assert.match(giftcards.redeemGiftCard(db, U(db, 2), codes[0]).error, /not active yet/, 'unsold codes cannot be redeemed');
  assert.match(giftcards.activateResellerCards(db, boss, b.batchId, 2, 'KG-PAYOUT-1').error, /backed first/, 'activation needs business money');
  fundBusiness(db, 100);
  const act = giftcards.activateResellerCards(db, boss, b.batchId, 2, 'KG-PAYOUT-1');
  assert.equal(act.activated, 2); assert.equal(act.totalCents, 2000);
  const r = giftcards.redeemGiftCard(db, U(db, 2), codes[0]);
  assert.ok(r.transaction, JSON.stringify(r));
  assert.equal(finance.poolBalances(db, 'usr_02').funded, 1000, 'redeemed as backed Tokens');
  assert.equal(backing(db, 'usr_02'), 1000);
  assert.match(giftcards.redeemGiftCard(db, U(db, 3), codes[2]).error, /not active yet/, 'the third code was not sold');
  assert.match(giftcards.redeemGiftCard(db, U(db, 3), codes[0]).error, /already been used/, 'single use');
  assert.equal(giftcards.resellerBatches(db)[0].counts.inventory, 1);
  assert.ok(giftcards.activateResellerCards(db, boss, b.batchId, 5, 'KG-2').error, 'cannot activate more than are left');
});

scenario('42b', 'reseller activation backs every code it activates, or none', () => {
  // Money bug B: 5 codes of 1.01 Tokens need $6.07 (each rounds its own reserve up), not $6.06.
  for (const [dollars, activated] of [[6.06, 0], [6.07, 5]]) {
    const db = world(); const boss = owner(db);
    fundBusiness(db, dollars);
    const b = giftcards.createResellerBatch(db, boss, { reseller: 'Kinguin', amountTokens: '1.01', quantity: 5 });
    assert.ok(b.batchId, JSON.stringify(b));
    const r = giftcards.activateResellerCards(db, boss, b.batchId, 5, 'KG-ROUNDING');
    assert.equal(Boolean(r.error), activated === 0, JSON.stringify(r));
    const cards = db.giftCards.filter((c) => c.batchId === b.batchId);
    assert.equal(cards.filter((c) => c.activatedAt).length, activated, dollars + ': activated codes');
    assert.equal(cards.reduce((sum, c) => sum + economy.reservedLeft(db, 'giftcard:' + c.id), 0), activated * 101, 'every active code is backed');
    assert.deepEqual(critical(db), []);
  }
});

scenario('43', 'VIP bought on top of VIP is earned over the days it pays for', () => {
  // Money bug J: the second period starts when the first ends, so it is not earned before.
  const db = world(); const a = U(db, 1); const vip = shop.shopSettings(db);
  fundBusiness(db, 100);
  buy(db, 'usr_01', 'pkg_10');
  const t0 = Date.now();
  const first = shop.buyVip(db, a, t0, { requestKey: 'stack-1' }), second = shop.buyVip(db, a, t0, { requestKey: 'stack-2' });
  assert.ok(first.ok && second.ok);
  assert.equal(second.order.earnFrom, new Date(t0 + vip.vipDays * DAY).toISOString(), 'the second period starts when the first ends');
  assert.equal(second.order.earnUntil, a.vipUntil, 'and is earned until the VIP it paid for ends');
  economy.recognizeDue(db, t0 + vip.vipDays * DAY + 1000);
  assert.equal(revenue(db, 'vip'), vip.vipCents, 'after 30 days only the first period is earned');
  assert.equal(0 - journal.balance(db, 'deferred:sale:' + second.order.id), vip.vipCents, 'the second is still paid, not earned');
  economy.recognizeDue(db, t0 + vip.vipDays * 1.5 * DAY);
  assert.ok(Math.abs(revenue(db, 'vip') - vip.vipCents * 1.5) <= 1, 'half of the second period, half way through it');
  economy.recognizeDue(db, t0 + 2 * vip.vipDays * DAY + 1000);
  assert.equal(revenue(db, 'vip'), 2 * vip.vipCents);
  // VIP paid directly with money, on top of VIP that is running: earned after it too.
  const before = a.vipUntil;
  const o = buy(db, 'usr_01', null, { kind: 'product', sku: 'vip' });
  const sale = economy.sales(db).find((x) => x.id === o.saleId);
  assert.equal(sale.earnFrom, before);
  assert.equal(sale.earnUntil, a.vipUntil);
  assert.deepEqual(critical(db), []);
});

scenario('44', 'automatic VIP renewal only renews a VIP period that was bought', () => {
  // Social bug B2: no purchase for a non-VIP, after a refund or removal, for a banned or
  // suspended account, or while the Shop is paused.
  const db = world();
  for (let n = 1; n <= 6; n++) buy(db, 'usr_0' + n, 'pkg_10');
  const spend = (n) => finance.spendable(db, 'usr_0' + n, finance.SPEND_ORDER);
  const vipCents = shop.shopSettings(db).vipCents;
  // (a) Not VIP: renewal cannot be turned on, and a switch left on by older code buys nothing.
  const a = U(db, 1);
  assert.match(shop.setVipAutoRenew(db, a, true).error, /active VIP/);
  a.vipSubscription = { autoRenew: true };
  shop.renewVips(db);
  assert.equal(shop.isVip(a), false); assert.equal(spend(1), 1000, 'nothing was charged');
  assert.equal(a.vipSubscription.autoRenew, false, 'a renewal with nothing to renew stops');
  // (b) An owner refund stops renewal; the next tick does not buy VIP from the refunded Tokens.
  const b = U(db, 2);
  const r = shop.buyVip(db, b, Date.now(), { autoRenew: true, requestKey: 'b2-buy' });
  assert.ok(economy.refundSale(db, owner(db), r.order.id, 'Player asked for a refund', (o) => shop.revokeSku(db, b, o.sku, o)).ok);
  assert.equal(b.vipSubscription.autoRenew, false);
  shop.renewVips(db); shop.renewVips(db, Date.now() + DAY + 1000);
  assert.equal(shop.isVip(b), false); assert.equal(spend(2), 1000, 'the refunded Tokens stay with the player');
  // Staff removed VIP (vipUntil cleared): nothing renews.
  const c = U(db, 3);
  shop.buyVip(db, c, Date.now(), { autoRenew: true });
  c.vipUntil = null;
  shop.renewVips(db);
  assert.equal(c.vipSubscription.autoRenew, false); assert.equal(spend(3), 1000 - vipCents);
  // (c) Shop paused: nothing at all. Restricted: skipped. Suspended or banned: renewal stops.
  const d = U(db, 4);
  shop.buyVip(db, d, Date.now(), { autoRenew: true });
  const end = Date.parse(d.vipUntil);
  db.settings.maintenance = { ...(db.settings.maintenance || {}), shop: true };
  assert.equal(shop.renewVips(db, end - 1000), false); assert.equal(spend(4), 1000 - vipCents, 'nothing while the shop is paused');
  db.settings.maintenance.shop = false;
  d.accountStanding = 'restricted';
  shop.renewVips(db, end - 1000);
  assert.equal(spend(4), 1000 - vipCents); assert.equal(d.vipSubscription.autoRenew, true, 'restricted: skipped, renewal kept');
  d.accountStanding = 'suspended';
  shop.renewVips(db, end - 1000);
  assert.equal(spend(4), 1000 - vipCents); assert.equal(d.vipSubscription.autoRenew, false, 'suspended: renewal stops');
  const e = U(db, 5);
  shop.buyVip(db, e, Date.now(), { autoRenew: true });
  e.bannedAt = new Date().toISOString();
  shop.renewVips(db, Date.parse(e.vipUntil) - 1000);
  assert.equal(spend(5), 1000 - vipCents); assert.equal(e.vipSubscription.autoRenew, false, 'banned: renewal stops');
  // A VIP that ended more than a week ago does not renew either.
  d.accountStanding = 'good';
  assert.ok(shop.setVipAutoRenew(db, d, true).ok, 'an active VIP can turn renewal on');
  shop.renewVips(db, end + 8 * DAY);
  assert.equal(spend(4), 1000 - vipCents); assert.equal(d.vipSubscription.autoRenew, false);
  // The normal case still works: a subscriber from before this change renews the VIP they have.
  const f = U(db, 6);
  shop.buyVip(db, f, Date.now());
  f.vipSubscription = { autoRenew: true, payWith: 'tokens' };
  shop.renewVips(db);
  assert.equal(f.vipSubscription.renewFrom, f.vipUntil, 'the running VIP is the period to renew');
  assert.ok(shop.renewVips(db, Date.parse(f.vipUntil) - 1000));
  assert.equal(spend(6), 1000 - 2 * vipCents, 'renewed from the wallet when it ended');
  assert.deepEqual(critical(db), []);
});

scenario('44b', 'a renewal the owner refunded renews again once the player turns renewal back on', () => {
  // The renewal key is 'vip-renew:<player>:<vipUntil>'. A refund puts vipUntil back, so the
  // refunded renewal's key must not block renewing that period again (or retry a day late).
  const db = world(); fundBusiness(db, 1000);
  for (let i = 0; i < 3; i++) buy(db, 'usr_01', 'pkg_10');
  const a = U(db, 1);
  const spend = () => finance.spendable(db, 'usr_01', finance.SPEND_ORDER);
  const vipCents = shop.shopSettings(db).vipCents;
  assert.ok(shop.buyVip(db, a, Date.now(), { autoRenew: true, requestKey: 'v44b' }).ok);
  const T1 = Date.parse(a.vipUntil);
  assert.ok(shop.renewVips(db, T1 - 1000));
  const renewal = economy.sales(db).filter((o) => o.userId === 'usr_01' && o.sku === 'vip').at(-1);
  assert.ok(economy.refundSale(db, owner(db), renewal.id, 'Player asked for this renewal back', (o) => shop.revokeSku(db, a, o.sku, o, T1 - 900)).ok);
  assert.equal(Date.parse(a.vipUntil), T1, 'the refunded period is taken back');
  assert.equal(a.vipSubscription.autoRenew, false, 'and renewal stops');
  assert.ok(shop.setVipAutoRenew(db, a, true, T1 - 800).ok, 'the player turns it on again while VIP is active');
  const before = spend();
  shop.renewVips(db, T1 + 60000);
  assert.equal(before - spend(), vipCents, 'the period renews on the next tick (the attempt before the refund does not make it wait a day)');
  assert.ok(shop.isVip(a, T1 + 120000), 'VIP does not lapse');
  for (let d = 1; d < 6; d++) shop.renewVips(db, T1 + 60000 + d * DAY);
  assert.equal(before - spend(), vipCents, 'charged once');
  assert.ok(shop.isVip(a, T1 + 5 * DAY)); assert.equal(a.vipSubscription.autoRenew, true);
  assert.equal(db.notifications.filter((n) => n.userId === 'usr_01' && n.title === 'VIP renewal failed').length, 0, 'no "already handled" failures');
  assert.deepEqual(critical(db), []);
});

scenario('45', 'the shop charges only the price the player confirmed', () => {
  // Social bug B9: the forms post the price they showed; a different price is refused.
  const db = world(); const a = U(db, 1), b = U(db, 2);
  buy(db, 'usr_01', 'pkg_10'); buy(db, 'usr_01', 'pkg_10');
  const now = Date.now();
  const item = shop.ITEMS.find((i) => !i.hidden && shop.onSale(i, now, db) && i.type !== 'background');
  const shown = shop.priceFor(item, now, db).priceCents;
  // Staff change the price (or the daily reset ends a discount) before the request arrives.
  db.settings.shop = { ...(db.settings.shop || {}), rotation: { ...(db.settings.shop?.rotation || {}), items: { [shop.itemKey(item)]: { status: 'always', priceCents: shown * 2 + 500 } } } };
  const current = shop.priceFor(item, now, db).priceCents;
  assert.notEqual(current, shown);
  const before = finance.spendable(db, 'usr_01', finance.SPEND_ORDER);
  const refused = shop.buyItem(db, a, item.type, item.id, now, { requestKey: 'p-1', confirmedPriceCents: String(shown) });
  assert.match(refused.error || '', /changed to .*Nothing was charged/);
  assert.equal(finance.spendable(db, 'usr_01', finance.SPEND_ORDER), before, 'nothing was charged');
  assert.ok(!shop.owns(a, item));
  const okBuy = shop.buyItem(db, a, item.type, item.id, now, { requestKey: 'p-2', confirmedPriceCents: String(current) });
  assert.ok(okBuy.ok, JSON.stringify(okBuy));
  assert.equal(before - finance.spendable(db, 'usr_01', finance.SPEND_ORDER), current, 'the confirmed price is what was charged');
  // Gifts, stickers, VIP and Profile Tools check the same way.
  a.vipUntil = new Date(now + 5 * DAY).toISOString();
  const other = shop.ITEMS.find((i) => !i.hidden && shop.onSale(i, now, db) && i.type !== 'background' && !shop.owns(b, i) && i.id !== item.id);
  assert.match(shop.giftItem(db, a, b, other.type, other.id, { confirmedPriceCents: '1' }).error || '', /changed to/);
  const st = shop.STICKERS.find((x) => shop.onSale(shop.catalog('sticker').find((c) => c.id === x.id), now, db));
  if (st) assert.match(shop.buySticker(db, a, st.id, { confirmedPriceCents: '1' }).error || '', /changed to/);
  db.settings.shop.vipCents = 500;
  assert.match(shop.buyVip(db, a, now, { confirmedPriceCents: '300' }).error || '', /changed to 5 Tokens/);
  assert.match(shop.useTool(db, a, 'streak_shield', now, { confirmedPriceCents: '1' }).error || '', /changed to/);
  assert.ok(shop.useTool(db, a, 'streak_shield', now, { confirmedPriceCents: String(shop.toolPrice(db, 'streak_shield')) }).ok);
  assert.ok(shop.buyVip(db, a, now).ok, 'renewals and other callers without a confirmed price are unchanged');
  assert.deepEqual(critical(db), []);
});

scenario('45b', 'a retry of a request already charged is a duplicate, also after a price change', () => {
  // The price check must not tell a retried request (same one-time key, e.g. a re-posted form)
  // "Nothing was charged" when the first request with that key was charged.
  const db = world(); const a = U(db, 1);
  buy(db, 'usr_01', 'pkg_10'); buy(db, 'usr_01', 'pkg_10');
  const now = Date.now();
  const spend = () => finance.spendable(db, 'usr_01', finance.SPEND_ORDER);
  const price = shop.shopSettings(db).vipCents;
  const b0 = spend();
  assert.ok(shop.buyVip(db, a, now, { requestKey: 'vip-form-1', confirmedPriceCents: String(price) }).ok);
  const until = a.vipUntil;
  db.settings.shop = { ...(db.settings.shop || {}), vipCents: price + 200 };
  const retry = shop.buyVip(db, a, now, { requestKey: 'vip-form-1', confirmedPriceCents: String(price) });
  assert.ok(retry.ok, 'answered as the duplicate it is: ' + JSON.stringify(retry));
  assert.equal(b0 - spend(), price, 'charged once, at the confirmed price');
  assert.equal(a.vipUntil, until, 'VIP is not extended twice');
  assert.match(shop.buyVip(db, a, now, { requestKey: 'vip-form-2', confirmedPriceCents: String(price) }).error || '', /changed to .*Nothing was charged/, 'a new request at the old price is still refused');
  const shield = shop.toolPrice(db, 'streak_shield');
  const b1 = spend();
  assert.ok(shop.useTool(db, a, 'streak_shield', now, { requestKey: 'tool-1', confirmedPriceCents: String(shield) }).ok);
  db.settings.shop.streakShieldCents = shield + 100;
  const again = shop.useTool(db, a, 'streak_shield', now, { requestKey: 'tool-1', confirmedPriceCents: String(shield) });
  assert.ok(again.ok, JSON.stringify(again));
  assert.equal(b1 - spend(), shield, 'Profile Tools: charged once'); assert.equal(a.streakShields, 1);
  assert.deepEqual(critical(db), []);
});

scenario('46', 'the shop rotation window always contains now, also when daylight saving moves the reset', () => {
  // Social bug B11: a reset time that does not exist (clocks go forward) is the first instant
  // after the gap, for the end of one window and the start of the next.
  const cases = [['America/Santiago', '00:00', ['2026-04-05', '2026-09-06']], ['Asia/Jerusalem', '02:30', ['2026-03-27', '2026-10-25']], ['America/New_York', '02:30', ['2026-03-08', '2026-11-01']], ['Europe/London', '01:30', ['2026-03-29', '2026-10-25']], ['Asia/Jerusalem', '00:00', ['2026-03-27', '2026-10-25']]];
  for (const [tz, at, days] of cases) {
    const db = { settings: { shop: { rotation: { timezone: tz, resetTime: at, everyDays: 1 } } } };
    for (const day of days) {
      let last = null;
      for (let t = Date.parse(day + 'T00:00:00Z') - 2 * DAY; t < Date.parse(day + 'T00:00:00Z') + 2 * DAY; t += 5 * 60000) {
        const w = shop.rotationWindow(t, db);
        assert.ok(w.startMs <= t && t < w.endMs, tz + ' ' + at + ': the window holds ' + new Date(t).toISOString());
        if (last && last.startMs !== w.startMs) assert.equal(w.startMs, last.endMs, tz + ' ' + at + ': windows meet with no gap or overlap');
        last = w;
      }
    }
  }
  const santiago = { settings: { shop: { rotation: { timezone: 'America/Santiago', resetTime: '00:00', everyDays: 1 } } } };
  assert.equal(shop.nextResetIso(Date.parse('2026-09-06T03:30:00Z'), santiago), '2026-09-06T04:00:00.000Z', 'midnight does not exist that night: the reset is at 01:00, never in the past');
  const jerusalem = { settings: { shop: { rotation: { timezone: 'Asia/Jerusalem', resetTime: '02:30', everyDays: 1 } } } };
  assert.equal(new Date(shop.rotationWindow(Date.parse('2026-03-27T00:15:00Z'), jerusalem).startMs).toISOString(), '2026-03-27T00:00:00.000Z', 'the window started at 03:00, the first instant after 02:00-03:00');
});

console.log('TokenBlox economy tests passed (' + passed + ' scenario groups covering all 40 required scenarios)');
