// Gift card store (lib/giftshop.js): stocked codes, purchases paid only with backed, cleared
// Tokens, one purchase per request key, refunds and the owner tools. In memory only.
process.env.LEDGER_SECRET = process.env.LEDGER_SECRET || 'giftshop-smoke-test-key-0123456789abc';
const assert = require('node:assert/strict');
const { defaultDb, normalizeDb, appendLedger } = require('../lib/store');
const finance = require('../lib/finance');
const economy = require('../lib/economy');
const journal = require('../lib/journal');
const security = require('../lib/security');
const gs = require('../lib/giftshop');

function user(id, username, extra = {}) {
  return { id, username, displayName: username, discordId: '5000000000000000' + id.slice(-2), platformPreference: 'both', mainRegion: 'EU', acceptableRegions: [], accountStanding: 'good', connections: {}, streamerMode: {}, notificationPreferences: {}, ...extra };
}
function world() {
  const db = defaultDb();
  db.users = [user('usr_01', 'Alpha'), user('usr_02', 'Bravo'), user('usr_09', 'Boss', { isAdmin: true, staffRole: 'owner' })];
  normalizeDb(db);
  return db;
}
const U = (db, uid) => db.users.find((u) => u.id === uid);
const cleared = (db, uid, cents) => finance.creditBacked(db, { userId: uid, amountCents: cents, type: 'payment_credit', fromAccount: 'provider:testpay:settled', fundingRef: 'test_' + uid + '_' + db.ledger.length });
// A purchase still clearing: Tokens in funded_pending with their backing booked from clearing money.
function clearing(db, uid, cents) {
  const tx = finance.credit(db, { userId: uid, amountCents: cents, type: 'payment_credit', pool: 'funded_pending', fundingRef: 'test_pending_' + uid + '_' + db.ledger.length });
  journal.post(db, { kind: 'test_clearing', lines: [{ account: 'provider:testpay:clearing', currency: 'USD', amount: cents }, { account: 'player:' + uid + ':token_backing', currency: 'USD', amount: -cents }] });
  return tx;
}
const legacy = (db, uid, cents) => appendLedger(db, { legacySeed: true, userId: uid, amountCents: cents, type: 'test_credit' });
const balance = (db, uid) => db.ledger.filter((e) => e.userId === uid).reduce((s, e) => s + e.amountCents, 0);
const card = (db, name) => gs.state(db).cards.find((c) => c.name === name);

// The starter catalog is added once, with no stock, in every category.
{
  const db = world();
  const s = gs.state(db);
  assert.ok(s.cards.length >= 30, 'starter catalog');
  for (const c of gs.CATEGORIES) assert.ok(gs.inCategory(db, c.key).length >= 2, 'cards in ' + c.key);
  assert.ok(s.cards.every((c) => gs.stockOf(c) === 0), 'starter cards have no codes');
  const ids = s.cards.map((c) => c.id).join();
  normalizeDb(db);
  assert.equal(gs.state(db).cards.map((c) => c.id).join(), ids, 'never seeded twice');
  // Newest four: a card added later always comes first and pushes the oldest of the four out.
  const before = gs.newest(db).map((c) => c.id);
  const added = gs.addCard(db, U(db, 'usr_09'), { brand: 'Test', name: 'Brand new card', category: 'gaming', region: 'Global', color: '#123456', priceTokens: '5' });
  assert.ok(added.ok);
  assert.deepEqual(gs.newest(db).map((c) => c.id), [added.card.id, ...before.slice(0, 3)]);
  // Search matches every word across name, brand, description, region and category.
  assert.ok(gs.search(db, 'steam').every((c) => c.brand === 'Steam') && gs.search(db, 'steam').length === 2);
  assert.ok(gs.search(db, 'bitcoin').length >= 3, 'search by description');
  assert.ok(gs.search(db, 'social nitro').length === 2, 'search by category name');
  assert.equal(gs.search(db, '').length, 0);
}

// Buying: only cleared, backed Tokens pay; the next code is handed out at once.
{
  const db = world(), alpha = U(db, 'usr_01'), boss = U(db, 'usr_09');
  const steam = card(db, 'Steam Wallet ($20)');
  assert.match(gs.buy(db, alpha, steam.id, { requestKey: 'k0' }).error, /out of stock/);
  const add = gs.addCodes(db, boss, steam.id, 'AAAA-1111-BBBB\n\n  CCCC-2222-DDDD  \nAAAA-1111-BBBB\nab\n');
  assert.deepEqual([add.added, add.duplicates, add.invalid, add.inStock], [2, 1, 1, 2]);
  assert.equal(gs.addCodes(db, boss, card(db, 'Xbox Gift Card ($25)').id, 'CCCC-2222-DDDD').duplicates, 1, 'a code is never stocked on two cards');
  assert.ok(steam.codes.every((c) => !JSON.stringify(c).includes('1111') && c.enc && c.hash), 'codes are stored encrypted');

  // Clearing and legacy Tokens can never buy a gift card.
  clearing(db, alpha.id, 5000); legacy(db, alpha.id, 5000);
  db.settings.finance = { ...(db.settings.finance || {}), legacyTokensUsable: true };
  assert.equal(gs.unlockedBalance(db, alpha.id), 0);
  assert.match(gs.buy(db, alpha, steam.id, { requestKey: 'k1' }).error, /unlocked/);
  assert.equal(gs.stockOf(steam), 2);

  cleared(db, alpha.id, 2500);
  assert.equal(gs.unlockedBalance(db, alpha.id), 2500);
  const before = balance(db, alpha.id);
  assert.match(gs.buy(db, alpha, steam.id, {}).error, /Reload/, 'a request key is required');
  const r = gs.buy(db, alpha, steam.id, { requestKey: 'k2' });
  assert.ok(r.ok, JSON.stringify(r));
  assert.equal(balance(db, alpha.id), before - 2000);
  assert.equal(gs.unlockedBalance(db, alpha.id), 500);
  assert.equal(finance.poolBalances(db, alpha.id).funded_pending, 5000, 'clearing Tokens untouched');
  assert.equal(finance.poolBalances(db, alpha.id).promo, 5000, 'legacy Tokens untouched');
  assert.equal(gs.stockOf(steam), 1);
  assert.equal(steam.soldCount, 1);
  const mine = gs.deliveriesFor(db, alpha.id);
  assert.equal(mine.length, 1);
  assert.equal(mine[0].code, 'AAAA-1111-BBBB', 'first code in, first code out');
  assert.equal(gs.deliveriesFor(db, 'usr_02').length, 0, 'codes are only shown to the buyer');
  const order = economy.sales(db).find((o) => o.id === r.delivery.orderId);
  assert.equal(order.status, 'delivered');
  assert.equal(order.paidBackedCents, 2000);
  assert.equal(order.paidLegacyCents, 0);
  assert.equal(journal.balance(db, 'revenue:other'), -2000, 'the price became revenue');
  assert.ok(db.ledger.some((e) => e.type === 'gift_card_purchase' && e.amountCents === -2000 && e.pool === 'funded'));

  // A repeated request returns the same purchase and charges nothing.
  const again = gs.buy(db, alpha, steam.id, { requestKey: 'k2' });
  assert.ok(again.duplicate && again.delivery.id === r.delivery.id);
  assert.equal(balance(db, alpha.id), before - 2000);
  assert.equal(gs.stockOf(steam), 1);
  // Not enough left.
  assert.match(gs.buy(db, alpha, steam.id, { requestKey: 'k3' }).error, /You need/);
  assert.equal(gs.stockOf(steam), 1);
  // Most purchased lists only cards that sold.
  assert.deepEqual(gs.mostPurchased(db).map((c) => c.id), [steam.id]);

  // Owner refund: Tokens back to the backed pool, the code is no longer shown.
  const ref = economy.refundSale(db, boss, order.id, 'Code did not work');
  assert.ok(ref.ok, JSON.stringify(ref));
  assert.equal(balance(db, alpha.id), before);
  assert.equal(gs.unlockedBalance(db, alpha.id), 2500);
  const after = gs.deliveriesFor(db, alpha.id)[0];
  assert.ok(after.refunded && after.code === null);
  assert.equal(gs.stockOf(steam), 1, 'a refunded code is never sold again');

  // No backing or integrity problems after all of it.
  const problems = security.integrityCheck(db).filter((i) => i.severity === 'critical' || /backing|negative|unfunded|double/.test(i.key));
  assert.deepEqual(problems.map((i) => i.key), []);
}

// Hidden cards, the maintenance switch, payment holds and an unreadable code.
{
  const db = world(), alpha = U(db, 'usr_01'), boss = U(db, 'usr_09');
  const nitro = card(db, 'Discord Nitro (1 month)');
  gs.addCodes(db, boss, nitro.id, 'NITRO-0001\nNITRO-0002');
  cleared(db, alpha.id, 5000);
  gs.setHidden(db, boss, nitro.id, true);
  assert.match(gs.buy(db, alpha, nitro.id, { requestKey: 'h1' }).error, /not available/);
  assert.ok(!gs.visible(db).includes(nitro) && !gs.search(db, 'nitro').includes(nitro));
  gs.setHidden(db, boss, nitro.id, false);
  db.settings.maintenance = { ...(db.settings.maintenance || {}), giftStore: true };
  assert.match(gs.buy(db, alpha, nitro.id, { requestKey: 'h2' }).error, /paused/);
  db.settings.maintenance.giftStore = false;
  // A code that cannot be read is never charged for.
  nitro.codes[0].enc = 'broken';
  const bal = balance(db, alpha.id);
  assert.match(gs.buy(db, alpha, nitro.id, { requestKey: 'h3' }).error, /not charged/);
  assert.equal(balance(db, alpha.id), bal);
  assert.equal(nitro.soldCount, 0);
  // A sold card can only be hidden; an unsold code can be removed, a sold one cannot.
  nitro.codes[0].enc = gs.encryptCode('NITRO-0001');
  assert.ok(gs.buy(db, alpha, nitro.id, { requestKey: 'h4' }).ok);
  assert.match(gs.deleteCard(db, boss, nitro.id).error, /only be hidden/);
  assert.match(gs.removeCode(db, boss, nitro.id, nitro.codes[0].id).error, /sold code/);
  assert.ok(gs.removeCode(db, boss, nitro.id, nitro.codes[1].id).ok);
  assert.equal(gs.stockOf(nitro), 0);
  assert.ok(gs.deleteCard(db, boss, card(db, 'X Premium (1 month)').id).ok);
  // Field checks.
  assert.match(gs.addCard(db, boss, { brand: 'A', name: 'Ok name', category: 'nope', region: 'Global', color: '#000000', priceTokens: 5 }).error, /category/);
  assert.match(gs.addCard(db, boss, { brand: 'A', name: 'Ok name', category: 'gaming', region: 'Global', color: 'red', priceTokens: 5 }).error, /colour/);
  assert.match(gs.addCard(db, boss, { brand: 'A', name: 'Ok name', category: 'gaming', region: 'Global', color: '#000000', priceTokens: 0.5 }).error, /price/);
  assert.match(gs.addCard(db, boss, { brand: 'A', name: 'Ok name', category: 'gaming', region: 'Global', color: '#000000', priceTokens: 'abc' }).error, /price/);
}

console.log('giftshop smoke test passed');
