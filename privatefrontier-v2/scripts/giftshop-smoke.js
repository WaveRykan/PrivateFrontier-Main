// Gift card store (lib/giftshop.js): stocked codes, purchases paid only with backed, cleared
// Tokens, one purchase per request key, refunds and the owner tools. In memory only.
process.env.LEDGER_SECRET = process.env.LEDGER_SECRET || 'giftshop-smoke-test-key-0123456789abc';
process.env.CF_EDGE_SECRET = 'giftshop-smoke-edge-secret-0123456789';
const assert = require('node:assert/strict');
const { defaultDb, normalizeDb, appendLedger } = require('../lib/store');
const finance = require('../lib/finance');
const economy = require('../lib/economy');
const journal = require('../lib/journal');
const security = require('../lib/security');
const gs = require('../lib/giftshop');
const location = require('../lib/location');
// A request that came through our Cloudflare from country `cc` (or a forged one without the edge secret).
const from = (cc, edge = true) => ({ headers: { 'cf-ipcountry': cc, ...(edge ? { 'x-tokenblox-edge': process.env.CF_EDGE_SECRET } : {}) } });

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
  const added = gs.addCard(db, U(db, 'usr_09'), { brand: 'Test', name: 'Brand new card', category: 'gaming', where: 'Global', color: '#123456', priceTokens: '5', confirmRegion: '1' });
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
  // Starter cards claim no region nobody checked: not for sale, no codes, until staff confirm.
  assert.deepEqual(steam.where, ['US']); assert.ok(!steam.regionConfirmedAt);
  assert.equal(gs.buy(db, alpha, steam.id, { requestKey: 'k00' }).error, gs.NOT_CONFIRMED);
  assert.match(gs.addCodes(db, boss, steam.id, 'EARLY-0001').error, /Confirm where/);
  assert.match(gs.updateCard(db, boss, steam.id, { brand: 'Steam', name: steam.name, category: 'gaming', where: 'US', color: '#1b2838', priceTokens: '20' }).error, /Tick the box/);
  for (const c of ['Steam Wallet ($20)', 'Xbox Gift Card ($25)']) assert.ok(gs.confirmRegion(db, boss, card(db, c).id, 'GLOBAL').ok);
  assert.ok(db.auditLog.some((a) => a.action === 'gift_store_region_confirmed'));
  assert.match(gs.buy(db, alpha, steam.id, { requestKey: 'k0' }).error, /out of stock/);
  const add = gs.addCodes(db, boss, steam.id, 'AAAA-1111-BBBB\n\n  CCCC-2222-DDDD  \nAAAA-1111-BBBB\nab\n');
  assert.deepEqual([add.added, add.duplicates, add.invalid, add.inStock], [2, 1, 1, 2]);
  assert.equal(gs.addCodes(db, boss, card(db, 'Xbox Gift Card ($25)').id, 'CCCC-2222-DDDD').duplicates, 1, 'a code is never stocked on two cards');
  assert.ok(steam.codes.every((c) => !JSON.stringify(c).includes('1111') && c.enc && c.hash), 'codes are stored encrypted');

  // Clearing and legacy Tokens can never buy a gift card.
  clearing(db, alpha.id, 5000); legacy(db, alpha.id, 5000);
  db.settings.finance = { ...(db.settings.finance || {}), legacyTokensUsable: true };
  assert.equal(gs.unlockedBalance(db, alpha.id), 0);
  assert.match(gs.buy(db, alpha, steam.id, { requestKey: 'k1' }).error, /available Tokens/);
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
  assert.equal(mine[0].code, null, 'the code stays hidden until it is revealed');
  assert.ok(gs.reveal(db, alpha, mine[0].id).ok);
  assert.equal(gs.deliveriesFor(db, alpha.id)[0].code, 'AAAA-1111-BBBB', 'first code in, first code out');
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
  assert.ok(gs.confirmRegion(db, boss, nitro.id, 'GLOBAL').ok);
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
  assert.match(gs.addCard(db, boss, { brand: 'A', name: 'Ok name', category: 'nope', where: 'Global', color: '#000000', priceTokens: 5, confirmRegion: '1' }).error, /category/);
  assert.match(gs.addCard(db, boss, { brand: 'A', name: 'Ok name', category: 'gaming', where: 'Global', color: 'red', priceTokens: 5, confirmRegion: '1' }).error, /colour/);
  assert.match(gs.addCard(db, boss, { brand: 'A', name: 'Ok name', category: 'gaming', where: 'Global', color: '#000000', priceTokens: 0.5, confirmRegion: '1' }).error, /price/);
  assert.match(gs.addCard(db, boss, { brand: 'A', name: 'Ok name', category: 'gaming', where: 'Global', color: '#000000', priceTokens: 'abc', confirmRegion: '1' }).error, /price/);
}

// Regions, where cards work, where players may buy, and the player's location.
{
  const db = world(), alpha = U(db, 'usr_01'), boss = U(db, 'usr_09');
  alpha.connections = { roblox: { connected: true, userId: '111', username: 'AlphaRBX' } };
  cleared(db, alpha.id, 100000);
  const card = (name, where, category = 'gaming') => { const r = gs.addCard(db, boss, { brand: 'Test', name, category, where, color: '#123456', priceTokens: '1', confirmRegion: '1' }); assert.ok(r.ok, JSON.stringify(r)); gs.addCodes(db, boss, r.card.id, Array.from({ length: 6 }, (_, i) => name.replace(/\W/g, '') + '-CODE-' + i).join('\n')); return r.card; };
  // Places: codes or names, Global alone, unknown places refused.
  assert.deepEqual(gs.parsePlaces(db, 'US, R:sea, Canada, R:eu, SEA (Southeast Asia)', { global: true }).places, ['US', 'R:sea', 'CA', 'R:eu']);
  assert.match(gs.parsePlaces(db, 'GLOBAL, US', { global: true }).error, /Global/);
  assert.match(gs.parsePlaces(db, 'GLOBAL').error, /Unknown/, 'rules cannot use Global');
  assert.match(gs.parsePlaces(db, 'Atlantis').error, /Unknown country or region: Atlantis/);
  // Old free-text regions are read once; one we cannot read works nowhere.
  const old = gs.state(db).cards.find((c) => c.name === 'Amazon.de (€25)');
  assert.deepEqual(old.where, ['DE']);
  assert.deepEqual(gs.state(db).cards.find((c) => c.name === 'Crypto Voucher (BTC €25)').where, ['R:eu']);
  assert.deepEqual(gs.state(db).cards.find((c) => c.name === 'Binance USDT ($25)').where, [], 'unsure starter regions stay unset');
  assert.ok(gs.state(db).cards.filter((c) => !/^Product|^Multi|^Crypto test/.test(c.name)).every((c) => !c.regionConfirmedAt && !(c.where || []).includes('GLOBAL')), 'no starter card claims Global');

  const A = card('Product A', 'Global'), B = card('Product B', 'R:sea'), C = card('Product C', 'United States'), M = card('Multi', 'US, CA');
  const D = card('Product D', 'GLOBAL', 'social');
  assert.ok(gs.saveRules(db, boss, { social_block: 'RU, R:mena' }).ok);
  assert.equal(gs.whereLabel(db, A), 'Global');
  assert.equal(gs.whereLabel(db, B), 'SEA (Southeast Asia)');
  assert.equal(gs.whereLabel(db, C), 'United States');
  assert.equal(gs.whereLabel(db, M), 'US, CA');
  assert.ok(!gs.restricted(db, A) && gs.restricted(db, B) && gs.restricted(db, C) && gs.restricted(db, D));
  let k = 0;
  const tryBuy = (c, req) => gs.buy(db, alpha, c.id, { requestKey: 'r' + (++k), req });
  const reset = (cc) => { alpha.location = null; delete alpha.residency; location.observe(alpha, from(cc)); };

  // Unknown location: only cards for every country.
  reset('SG');
  assert.ok(tryBuy(A, null).ok, 'Product A sells without a confirmed country');
  for (const c of [B, C, D]) assert.equal(tryBuy(c, null).error, gs.NEEDS_COUNTRY);
  // A country header without our edge secret, Tor and unknown are not a country.
  for (const req of [from('SG', false), from('T1'), from('XX')]) { assert.equal(location.check(alpha, req).status, 'unverified'); assert.equal(tryBuy(B, req).error, gs.NEEDS_COUNTRY); }
  // Verified SEA: Product B yes, C no; D yes.
  assert.equal(location.check(alpha, from('SG')).status, 'verified');
  assert.ok(tryBuy(B, from('SG')).ok);
  assert.equal(tryBuy(C, from('SG')).error, gs.NOT_AVAILABLE);
  assert.equal(tryBuy(M, from('SG')).error, gs.NOT_AVAILABLE);
  assert.ok(tryBuy(D, from('SG')).ok);
  // Verified United States: C and Multi yes, B no.
  reset('US');
  assert.ok(tryBuy(C, from('US')).ok && tryBuy(M, from('US')).ok);
  assert.equal(tryBuy(B, from('US')).error, gs.NOT_AVAILABLE);
  // Canada: Multi yes, C no.
  reset('CA');
  assert.ok(tryBuy(M, from('CA')).ok);
  assert.equal(tryBuy(C, from('CA')).error, gs.NOT_AVAILABLE);
  // Product D: everywhere except Russia and MENA.
  for (const cc of ['RU', 'AE', 'EG']) { reset(cc); assert.equal(tryBuy(D, from(cc)).error, gs.NOT_AVAILABLE, cc); }
  reset('DE'); assert.ok(tryBuy(D, from('DE')).ok);
  // Rules for all cards and per product type: allowed regions plus blocked countries.
  assert.ok(gs.saveRules(db, boss, { all_block: 'KP', finance_allow: 'R:eu', finance_block: 'FR' }).ok);
  const F = card('Crypto test', 'GLOBAL', 'finance');
  reset('DE'); assert.ok(tryBuy(F, from('DE')).ok);
  reset('FR'); assert.equal(tryBuy(F, from('FR')).error, gs.NOT_AVAILABLE, 'blocked inside an allowed region');
  reset('US'); assert.equal(tryBuy(F, from('US')).error, gs.NOT_AVAILABLE, 'outside the allowed region');
  reset('KP'); assert.equal(tryBuy(A, from('KP')).error, gs.NOT_AVAILABLE, 'a rule for all cards makes Global cards restricted too');
  assert.equal(tryBuy(A, null).error, gs.NEEDS_COUNTRY);
  assert.ok(gs.saveRules(db, boss, {}).ok);
  assert.ok(!gs.restricted(db, A), 'empty rules: Product A is open to everyone again');

  // Inconsistent location: a country change keeps it unverified for 7 days.
  reset('SG');
  location.observe(alpha, from('US'));
  const changed = location.check(alpha, from('US'));
  assert.equal(changed.status, 'unverified'); assert.equal(changed.reason, 'changed'); assert.ok(changed.until);
  assert.equal(tryBuy(C, from('US')).error, gs.NEEDS_COUNTRY, 'a VPN switch does not unlock a country');
  assert.equal(location.check(alpha, from('US'), Date.now() + location.CHANGE_HOLD_MS + 1000).status, 'verified');
  // A declared country that differs from the detected one is a conflict; a matching one is fine.
  reset('SG'); alpha.residency = { code: 'US', setAt: new Date().toISOString() };
  assert.equal(location.check(alpha, from('SG')).reason, 'mismatch');
  assert.equal(tryBuy(B, from('SG')).error, gs.NEEDS_COUNTRY);
  alpha.residency = { code: 'SG', setAt: new Date().toISOString() };
  assert.equal(location.check(alpha, from('SG')).status, 'verified');
  // The declared country alone never verifies anything.
  assert.equal(location.check(alpha, null).status, 'unverified');
  assert.equal(location.check(alpha, null).country, 'SG');
  // The record follows the linked Roblox account.
  alpha.connections.roblox.userId = '222';
  location.observe(alpha, from('SG'));
  assert.equal(alpha.location.robloxUserId, '222');
  assert.ok(!JSON.stringify(alpha.location).match(/\d+\.\d+\.\d+\.\d+/), 'no addresses are stored');

  // Staff override: verifies a country (with a reason, audited) for the linked Roblox account only.
  reset('SG'); location.observe(alpha, from('US'));
  assert.equal(location.check(alpha, from('US')).status, 'unverified');
  assert.match(location.setOverride(db, boss, alpha, 'US', 'no').error, /reason/);
  assert.match(location.setOverride(db, boss, alpha, 'ZZ', 'Checked ID card').error, /Choose a country/);
  assert.ok(location.setOverride(db, boss, alpha, 'US', 'Checked ID card in ticket 7').ok);
  const ov = location.check(alpha, null);
  assert.equal(ov.status, 'verified'); assert.equal(ov.country, 'US'); assert.equal(ov.reason, 'override');
  assert.ok(tryBuy(C, null).ok, 'the override unlocks the United States card');
  assert.ok(db.auditLog.some((a) => a.action === 'country_override_set' && a.targetId === alpha.id && a.reason === 'Checked ID card in ticket 7'));
  alpha.connections.roblox.userId = '333';
  assert.equal(location.check(alpha, null).status, 'unverified', 'a different Roblox account ends the override');
  alpha.connections.roblox.userId = '222';
  assert.ok(location.setOverride(db, boss, alpha, '', 'Player moved').removed);
  assert.ok(db.auditLog.some((a) => a.action === 'country_override_removed'));
  assert.match(location.setOverride(db, boss, alpha, '', 'again').error, /no country override/);
  assert.match(location.setOverride(db, boss, U(db, 'usr_02'), 'US', 'Checked ID card').error, /Roblox/);

  // Reveal: hidden until the buyer confirms, recorded, only for the buyer.
  delete alpha.residency; reset('SG');
  const bought = tryBuy(B, from('SG'));
  assert.ok(bought.ok);
  let mine = gs.deliveriesFor(db, alpha.id).find((d) => d.id === bought.delivery.id);
  assert.equal(mine.code, null); assert.equal(mine.revealed, false);
  assert.equal(gs.reveal(db, U(db, 'usr_02'), bought.delivery.id, { req: from('SG') }).error, 'Gift card not found.', 'another player cannot reveal it');
  assert.equal(gs.reveal(db, alpha, 'gcp_0000000000000000', { req: from('SG') }).error, 'Gift card not found.');
  const rv = gs.reveal(db, alpha, bought.delivery.id, { req: from('SG') });
  assert.ok(rv.ok && !rv.already);
  mine = gs.deliveriesFor(db, alpha.id).find((d) => d.id === bought.delivery.id);
  assert.ok(mine.code && mine.code.startsWith('ProductB-CODE-') && mine.revealedBy === alpha.id && mine.revealedAt);
  assert.ok(db.auditLog.some((a) => a.action === 'gift_store_code_revealed' && a.targetId === bought.delivery.id && a.actorUserId === alpha.id));
  assert.ok(gs.reveal(db, alpha, bought.delivery.id, { req: from('SG') }).already, 'revealing again changes nothing');
  // A revealed code can still be refunded by the owner (for example an invalid code).
  const sale = economy.sales(db).find((o) => o.id === bought.delivery.orderId);
  assert.ok(economy.refundSale(db, boss, sale.id, 'Code was invalid').ok);
  assert.equal(gs.deliveriesFor(db, alpha.id).find((d) => d.id === bought.delivery.id).code, null);
  // A card that does not work in the buyer's verified country is not revealed (support/refund instead).
  const other = tryBuy(B, from('SG'));
  reset('US');
  assert.match(gs.reveal(db, alpha, other.delivery.id, { req: from('US') }).error, /not available in your region\. Contact support/);
  assert.ok(!gs.state(db).deliveries.find((d) => d.id === other.delivery.id).revealedAt);
  // ...but an unconfirmed location never traps a buyer.
  assert.ok(gs.reveal(db, alpha, other.delivery.id, { req: null }).ok);

  // Regions: edit, add, and a region in use cannot be removed.
  const rows = gs.state(db).regions.map((r) => ({ key: r.key, name: r.name, countries: r.countries.join(', ') }));
  rows.push({ key: '', name: 'Nordics', countries: 'Norway, SE, Denmark, FI, IS' });
  assert.ok(gs.saveRegions(db, boss, rows).ok);
  assert.deepEqual(gs.state(db).regions.find((r) => r.name === 'Nordics').countries, ['NO', 'SE', 'DK', 'FI', 'IS']);
  const removeSea = gs.state(db).regions.map((r) => ({ key: r.key, name: r.name, countries: r.countries.join(', '), remove: r.key === 'sea' }));
  assert.match(gs.saveRegions(db, boss, removeSea).error, /still used/);
  assert.match(gs.saveRegions(db, boss, removeSea.filter((r) => r.key !== 'sea')).error, /still used/, 'a region left out of the form is not silently dropped');
  assert.ok(gs.state(db).regions.some((r) => r.key === 'sea'));
  assert.match(gs.saveRegions(db, boss, [{ key: '', name: 'Bad', countries: 'Narnia' }]).error, /Unknown country/);
  assert.match(gs.saveRegions(db, boss, [{ key: '', name: 'X', countries: 'US' }]).error, /name/);
  // Duplicate codes are refused on every card, whoever adds them.
  assert.equal(gs.addCodes(db, boss, C.id, 'ProductB-CODE-5').duplicates, 1);
}

console.log('giftshop smoke test passed');
