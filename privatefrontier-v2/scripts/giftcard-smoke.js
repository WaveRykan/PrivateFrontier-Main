const assert = require('node:assert/strict');
const { defaultDb, normalizeDb, appendLedger, userBalance } = require('../lib/store');
const giftCards = require('../lib/giftcards');
const v9html = require('../lib/v9html');

function user(id, username, extra = {}) {
  return {
    id, username, displayName: username, discordId: '20000000000000' + id.replace(/\D/g,'').padStart(4,'0'),
    accountStanding: 'good', platformPreference: 'both', mainRegion: 'EU', acceptableRegions: [],
    connections: {}, streamerMode: {}, notificationPreferences: {}, ...extra
  };
}

function seed() {
  const db = defaultDb();
  db.users = [user('usr_1','Alpha'), user('usr_2','Bravo'), user('usr_9','Owner',{ isAdmin: true })];
  db.users[2].staffRole = 'owner';
  for (const u of db.users) appendLedger(db, { legacySeed: true, userId: u.id, amountCents: 1000, type: 'test_credit', note: 'Seed' });
  normalizeDb(db);
  require('./helpers/fund').fundBusiness(db, 10000); // staff cards are paid for in advance
  return db;
}

(function testCodesAreNormalizedAndReadable() {
  assert.equal(giftCards.normalizeCode(' pf-abcd-efgh '), 'PFABCDEFGH');
  const code = giftCards.generateCode();
  assert.match(code, /^TB-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/, 'generated codes avoid 0/O/1/I');
  assert.equal(giftCards.maskCode('PF-AAAA-BBBB-CCCC'), '••••CCCC');
})();

(function testCreateValidation() {
  const db = seed(), admin = db.users[2];
  assert.match(giftCards.createGiftCards(db, admin, { amountTokens: 0 }).error, /between/i);
  assert.match(giftCards.createGiftCards(db, admin, { amountTokens: 5, quantity: 51 }).error, /between 1 and 50/i);
  assert.match(giftCards.createGiftCards(db, admin, { amountTokens: 5, quantity: 2, customCode: 'PROMO1' }).error, /one gift card/i);
  assert.match(giftCards.createGiftCards(db, admin, { amountTokens: 5, customCode: 'no spaces!' }).error, /letters, numbers/i);
  assert.match(giftCards.createGiftCards(db, admin, { amountTokens: 5, expiresAt: '2000-01-01T00:00:00Z' }).error, /future/i);

  const batch = giftCards.createGiftCards(db, admin, { amountTokens: 2.5, quantity: 5, label: 'Giveaway' });
  assert.equal(batch.cards.length, 5);
  assert.equal(new Set(batch.cards.map((c) => c.code)).size, 5, 'batch codes are unique');
  assert.ok(batch.cards.every((c) => c.amountCents === 250 && c.batchId && c.label === 'Giveaway'));
  assert.ok(db.auditLog.some((a) => a.action === 'gift_cards_created' && a.after.quantity === 5));

  assert.ok(giftCards.createGiftCards(db, admin, { amountTokens: 1, customCode: 'launch-2026' }).cards);
  assert.match(giftCards.createGiftCards(db, admin, { amountTokens: 1, customCode: 'LAUNCH2026' }).error, /already exists/i, 'codes compare without dashes or case');
})();

(function testRedeemAddsTokensOncePerPlayer() {
  const db = seed(), admin = db.users[2], alpha = db.users[0], bravo = db.users[1];
  const [card] = giftCards.createGiftCards(db, admin, { amountTokens: 10, maxRedemptions: 2 }).cards;
  const before = userBalance(db, alpha.id);

  const ok = giftCards.redeemGiftCard(db, alpha, card.code.toLowerCase().replaceAll('-', ' '));
  assert.ok(ok.transaction, 'lowercase code with spaces still redeems');
  assert.equal(userBalance(db, alpha.id), before + 1000);
  assert.equal(ok.transaction.type, 'gift_card_redeem');
  assert.ok(!ok.transaction.note.includes(card.code), 'the full code is not written into the ledger note');
  assert.ok(db.notifications.some((n) => n.userId === alpha.id && n.title === 'Gift card redeemed'));

  assert.match(giftCards.redeemGiftCard(db, alpha, card.code).error, /already redeemed/i);
  assert.equal(userBalance(db, alpha.id), before + 1000, 'no double credit');

  assert.ok(giftCards.redeemGiftCard(db, bravo, card.code).transaction, 'a shared code works for a second player');
  const third = user('usr_3', 'Charlie');
  db.users.push(third);
  assert.match(giftCards.redeemGiftCard(db, third, card.code).error, /already been used/i, 'uses are capped');
  assert.equal(giftCards.giftCardStatus(card), 'used_up');
})();

(function testExpiredAndDisabledCards() {
  const db = seed(), admin = db.users[2], alpha = db.users[0];
  const nowMs = Date.parse('2026-10-08T12:00:00Z');
  const [expiring] = giftCards.createGiftCards(db, admin, { amountTokens: 1, expiresAt: '2026-10-09T12:00:00Z' }, nowMs).cards;
  assert.match(giftCards.redeemGiftCard(db, alpha, expiring.code, Date.parse('2026-10-10T00:00:00Z')).error, /expired/i);

  const [card] = giftCards.createGiftCards(db, admin, { amountTokens: 1 }).cards;
  assert.ok(giftCards.setGiftCardDisabled(db, admin, card.id, true, 'Leaked').card);
  assert.match(giftCards.redeemGiftCard(db, alpha, card.code).error, /disabled/i);
  assert.match(giftCards.setGiftCardDisabled(db, admin, card.id, true).error, /already disabled/i);
  assert.ok(giftCards.setGiftCardDisabled(db, admin, card.id, false).card);
  assert.ok(giftCards.redeemGiftCard(db, alpha, card.code).transaction, 'enabled again works');
})();

(function testWrongCodesAreRateLimited() {
  const db = seed(), admin = db.users[2], alpha = db.users[0];
  const [card] = giftCards.createGiftCards(db, admin, { amountTokens: 1 }).cards;
  const t0 = Date.parse('2026-10-08T12:00:00Z');
  for (let i = 0; i < giftCards.FAILED_ATTEMPT_LIMIT; i++) {
    const result = giftCards.redeemGiftCard(db, alpha, 'PF-WRNG-CODE-000' + i, t0 + i * 1000);
    assert.ok(result.counted, 'unknown codes count as failed attempts');
  }
  const locked = giftCards.redeemGiftCard(db, alpha, card.code, t0 + 10000);
  assert.ok(locked.locked, 'even a correct code waits during the lock');
  assert.match(locked.error, /try again in 15 minutes/i);
  const later = giftCards.redeemGiftCard(db, alpha, card.code, t0 + 16 * 60 * 1000);
  assert.ok(later.transaction, 'the lock expires after the window');
  assert.deepEqual(alpha.giftCardFailedAttempts, [], 'a success clears the failed attempts');
})();

(function testTotalsAndPagesRender() {
  const db = seed(), admin = db.users[2], alpha = db.users[0];
  const [a] = giftCards.createGiftCards(db, admin, { amountTokens: 5, maxRedemptions: 3 }).cards;
  giftCards.createGiftCards(db, admin, { amountTokens: 2 });
  giftCards.redeemGiftCard(db, alpha, a.code);
  const totals = giftCards.giftCardTotals(db);
  assert.equal(totals.count, 2);
  assert.equal(totals.redemptions, 1);
  assert.equal(totals.redeemedCents, 500);
  assert.equal(totals.outstandingCents, 1000 + 200);

  const wallet = v9html.walletPage(db, alpha, '', 'giftcards');
  // Redeeming lives in the Wallet pop-up (top bar balance), on every signed-in page.
  const pop = v9html.tokenPopup(db, alpha);
  assert.ok(pop.includes('data-tab-panel="redeem"'), 'the Wallet pop-up has the Redeem tab');
  assert.ok(pop.includes('action="/wallet/redeem"'));
  assert.ok(!wallet.includes('name="referralCode"') && !pop.includes('name="referralCode"'), 'the old referral-code box is gone');
  assert.ok(wallet.includes('Gift card'), 'gift card transactions are labelled');

  db.settings.maintenance.giftCards = true;
  assert.ok(v9html.tokenPopup(db, alpha).includes('paused for maintenance'), 'maintenance pauses the redeem form');

  const page = v9html.adminGiftCardsPage(db, admin, '', { status: 'active', created: a.id });
  assert.ok(page.includes('class="admin-nav admin-nav-grid"'), 'admin pages share the admin tab bar');
  assert.ok(page.includes(a.code), 'admins can see and copy codes');
  assert.ok(page.includes('JUST CREATED'));
})();

(function testBatchIsMadeInFullOrNotAtAll() {
  // Money bug B: each card is set aside on its own and rounds its own 120% reserve up, so 5 cards
  // of 1.01 Tokens need $6.07 available for the last one, not ceil($5.05 x 120%) = $6.06. With
  // $6.06 the batch is refused before anything is made (it used to make 4 funded cards and then
  // fail); with $6.07 all 5 are made.
  const { fundBusiness } = require('./helpers/fund');
  const economy = require('../lib/economy');
  for (const [dollars, made] of [[6.06, 0], [6.07, 5]]) {
    const db = defaultDb();
    db.users = [user('usr_9', 'Owner', { isAdmin: true, staffRole: 'owner' })];
    normalizeDb(db);
    fundBusiness(db, dollars);
    const r = giftCards.createGiftCards(db, db.users[0], { amountTokens: '1.01', quantity: '5', label: 'Rounding' });
    assert.equal((db.giftCards || []).length, made, dollars + ': ' + (r.error || 'made'));
    assert.equal(Boolean(r.error), made === 0);
    if (r.error) assert.match(r.error, /needs \$6\.07 .* \$6\.06 is available/, 'the error names the real amount needed');
    const reserved = (db.giftCards || []).reduce((sum, c) => sum + economy.reservedLeft(db, 'giftcard:' + c.id), 0);
    assert.equal(reserved, made * 101, 'every card that exists is fully funded');
    assert.equal(economy.position(db).obligations.reserved, made * 101, 'and nothing else is set aside');
  }
})();

console.log('TokenBlox gift card smoke tests passed');
