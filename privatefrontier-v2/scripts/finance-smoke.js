// Finance core (phase F2): funding classes, seal v2, idempotency and the integrity rules.
// Runs in memory only. A fixed test key is used so nothing is written to data/.
process.env.LEDGER_SECRET = process.env.LEDGER_SECRET || 'finance-smoke-test-key-0123456789';
process.env.TESTPAY_WEBHOOK_SECRET = 'testpay-secret-for-finance-smoke';
const assert = require('node:assert/strict');
const { defaultDb, normalizeDb, appendLedger, userBalance } = require('../lib/store');
const finance = require('../lib/finance');
const security = require('../lib/security');
const { _test } = require('../lib/v9');

function user(id, username) {
  return { id, username, displayName: username, discordId: '2000000000000000' + id.slice(-2), platformPreference: 'both', mainRegion: 'EU', acceptableRegions: [], accountStanding: 'good', connections: {}, streamerMode: {}, notificationPreferences: {} };
}
function seed() {
  const db = defaultDb();
  db.users = [user('usr_01', 'Alpha'), user('usr_02', 'Bravo'), user('usr_03', 'Charlie')];
  return normalizeDb(db);
}
// A cleared purchase. Real payments arrive in phase F4; this stands in for one in tests.
function fund(db, userId, cents) {
  return finance.credit(db, { userId, amountCents: cents, type: 'payment_credit', pool: 'funded', fundingRef: 'test_payment_' + userId + '_' + db.ledger.length, note: 'Test purchase' });
}
function match(db, id, entry = 1000) {
  const m = { id, mode: '1v1', status: 'active', entryCents: entry, creatorId: 'usr_01', joinerId: 'usr_02', creatorPlayerIds: ['usr_01'], joinerPlayerIds: ['usr_02'], reports: [], events: [], chat: [], createdAt: new Date().toISOString() };
  db.matches.push(m);
  for (const uid of ['usr_01', 'usr_02']) finance.debit(db, { userId: uid, amountCents: entry, type: 'match_lock', matchId: id, note: 'Entry locked' });
  return m;
}
function verifySeals(db) {
  let prev = '';
  for (const e of db.ledger) { if (e.seal !== security.entrySeal(prev, e)) return e.id; prev = e.seal; }
  return null;
}
const issueKeys = (db) => security.integrityCheck(db).map((i) => i.key);

(function oldEntriesArePromo() {
  const db = seed();
  // An entry written before funding classes existed (no pool, seal v1).
  db.ledger.push({ id: 'txn_old', userId: 'usr_01', amountCents: 10000, type: 'test_credit', createdAt: new Date().toISOString() });
  db.ledger[0].seal = security.entrySeal('', db.ledger[0]);
  assert.deepEqual(finance.poolBalances(db, 'usr_01'), { promo: 10000, funded_pending: 0, funded: 0 }, 'old Tokens count as promotional');
  appendLedger(db, { userId: 'usr_01', amountCents: 500, type: 'test_credit' });
  assert.equal(db.ledger[1].sealV, 2, 'new entries use seal v2');
  assert.equal(verifySeals(db), null, 'old (v1) and new (v2) seals both verify');
})();

(function fundedNeedsFunding() {
  const db = seed();
  assert.throws(() => appendLedger(db, { userId: 'usr_01', amountCents: 100, type: 'admin_adjustment', pool: 'funded' }), /without a funding reference/, 'the ledger refuses funded Tokens without a source');
  assert.throws(() => finance.credit(db, { userId: 'usr_01', amountCents: 100, type: 'admin_adjustment', pool: 'funded' }), /verified funding reference/);
  assert.throws(() => appendLedger(db, { userId: 'usr_01', amountCents: 100, type: 'x', pool: 'cash' }), /unknown funding class/);
  assert.throws(() => finance.credit(db, { userId: 'usr_01', amountCents: 0, type: 'x' }), /non-positive/);
  assert.throws(() => finance.debit(db, { userId: 'usr_01', amountCents: 1.5, type: 'x' }), /non-positive|invalid/);
  assert.equal(userBalance(db, 'usr_01'), 0);
})();

(function spendingOrderKeepsPaidTokens() {
  const db = seed();
  appendLedger(db, { userId: 'usr_01', amountCents: 500, type: 'test_credit' });
  fund(db, 'usr_01', 2000);
  finance.debit(db, { userId: 'usr_01', amountCents: 700, type: 'shop_purchase' });
  assert.deepEqual(finance.poolBalances(db, 'usr_01'), { promo: 0, funded_pending: 0, funded: 1800 }, 'promo is spent first, then paid Tokens');
  const parts = db.ledger.filter((e) => e.type === 'shop_purchase');
  assert.equal(parts.length, 2);
  assert.equal(new Set(parts.map((e) => e.groupId)).size, 1, 'one movement split over two pools shares a group');
})();

(function exampleBMixedTokens() {
  // 500 free + 20 purchased: only the 20 purchased can ever back a cash stake.
  const db = seed();
  appendLedger(db, { userId: 'usr_01', amountCents: 50000, type: 'test_credit' });
  fund(db, 'usr_01', 2000);
  const w = finance.walletBreakdown(db, 'usr_01');
  assert.equal(w.total, 52000);
  assert.equal(w.cashStakeable, 2000, 'cash-stake capacity is the purchased part only');
})();

(function refundReturnsTheSamePools() {
  const db = seed();
  appendLedger(db, { userId: 'usr_01', amountCents: 400, type: 'test_credit' });
  fund(db, 'usr_01', 1000);
  appendLedger(db, { userId: 'usr_02', amountCents: 2000, type: 'test_credit' });
  const m = match(db, 'mat_refund', 1000);
  assert.deepEqual(finance.heldByPool(db, m.id, 'usr_01'), { promo: 400, funded_pending: 0, funded: 600 });
  _test.refund(db, m, 'Test cancel');
  assert.deepEqual(finance.poolBalances(db, 'usr_01'), { promo: 400, funded_pending: 0, funded: 1000 }, 'a refund never turns promo into paid or the other way');
  assert.equal(_test.refund(db, m, 'again'), false, 'a second refund does nothing');
  assert.deepEqual(issueKeys(db), []);
})();

(function prizeCannotLaunderFreeTokens() {
  // Alpha stakes paid Tokens, Bravo stakes free Tokens. Whoever wins, no free Token becomes paid.
  const db = seed();
  fund(db, 'usr_01', 1000);
  appendLedger(db, { userId: 'usr_02', amountCents: 1000, type: 'test_credit' });
  const m = match(db, 'mat_prize', 1000);
  _test.settle(db, m, 'usr_02', 'players', 'test');
  const bravo = finance.poolBalances(db, 'usr_02');
  assert.equal(bravo.funded, 0, 'the winner of paid Tokens receives them as promotional');
  assert.equal(bravo.promo, 1800, '2 × 10 Tokens minus the 10 % fee');
  assert.deepEqual(finance.poolBalances(db, 'usr_01'), { promo: 0, funded_pending: 0, funded: 0 }, 'the loser’s paid Tokens are spent');
  assert.equal(_test.settle(db, m, 'usr_02', 'players', 'again'), false, 'settles once');

  const db2 = seed();
  fund(db2, 'usr_01', 1000);
  appendLedger(db2, { userId: 'usr_02', amountCents: 1000, type: 'test_credit' });
  const m2 = match(db2, 'mat_prize2', 1000);
  _test.settle(db2, m2, 'usr_01', 'players', 'test');
  assert.deepEqual(finance.poolBalances(db2, 'usr_01'), { promo: 800, funded_pending: 0, funded: 1000 }, 'a winner gets their own paid stake back as paid, the winnings as promo');
  assert.deepEqual(m2.winnerPayouts[0].pools, { funded: 1000, promo: 800 });
  assert.deepEqual(issueKeys(db2), [], 'a split prize is not reported as paid twice');
})();

(function decisionChangeReversesTheSamePools() {
  const db = seed();
  const owner = { id: 'usr_03' };
  fund(db, 'usr_01', 1000);
  fund(db, 'usr_02', 1000);
  const m = match(db, 'mat_change', 1000);
  _test.settle(db, m, 'usr_01', 'players', 'test');
  const r = _test.changeMatchDecision(db, owner, m, 'award_joiner', 'Wrong report');
  assert.ok(r.ok, JSON.stringify(r));
  assert.deepEqual(finance.poolBalances(db, 'usr_01'), { promo: 0, funded_pending: 0, funded: 0 }, 'the first winner’s prize is taken back pool by pool');
  assert.deepEqual(finance.poolBalances(db, 'usr_02'), { promo: 800, funded_pending: 0, funded: 1000 });
  assert.deepEqual(issueKeys(db), []);
  const r2 = _test.changeMatchDecision(db, owner, m, 'no_contest', 'Void');
  assert.ok(r2.ok, JSON.stringify(r2));
  assert.deepEqual(finance.poolBalances(db, 'usr_01'), { promo: 0, funded_pending: 0, funded: 1000 }, 'no contest returns each stake in its own pool');
  assert.deepEqual(finance.poolBalances(db, 'usr_02'), { promo: 0, funded_pending: 0, funded: 1000 });
  assert.deepEqual(issueKeys(db), []);
})();

(function tipsArriveAsPromo() {
  const db = seed();
  fund(db, 'usr_01', 1000);
  finance.debit(db, { userId: 'usr_01', amountCents: 300, type: 'tip_sent', tipId: 'tip_1' });
  appendLedger(db, { userId: 'usr_02', amountCents: 300, type: 'tip_received', pool: 'promo', tipId: 'tip_1' });
  assert.deepEqual(finance.poolBalances(db, 'usr_02'), { promo: 300, funded_pending: 0, funded: 0 }, 'paid value can never be passed to another account');
})();

(function sealCoversTheFundingClass() {
  const db = seed();
  appendLedger(db, { userId: 'usr_01', amountCents: 1000, type: 'test_credit' });
  finance.debit(db, { userId: 'usr_01', amountCents: 100, type: 'shop_purchase', note: 'Hat' });
  assert.equal(verifySeals(db), null);
  const copy = JSON.parse(JSON.stringify(db));
  copy.ledger[0].pool = 'funded';
  assert.equal(verifySeals(copy), copy.ledger[0].id, 'changing the funding class breaks the seal');
  const copy2 = JSON.parse(JSON.stringify(db));
  copy2.ledger[1].note = 'edited';
  assert.equal(verifySeals(copy2), copy2.ledger[1].id, 'changing a note breaks the seal');
  const copy3 = JSON.parse(JSON.stringify(db));
  copy3.ledger[0].fundingRef = 'fake';
  assert.equal(verifySeals(copy3), copy3.ledger[0].id, 'adding a field breaks the seal');
})();

(function forgedFundedCreditIsReported() {
  // Someone with the key (or a bug) writes paid Tokens without a source: the checker says so.
  const db = seed();
  db.ledger.push({ id: 'txn_forged', userId: 'usr_01', amountCents: 100000, type: 'admin_adjustment', pool: 'funded', createdAt: new Date().toISOString(), sealV: 2 });
  assert.ok(issueKeys(db).includes('unfunded_credit:txn_forged'), 'funded Tokens without a funding reference are flagged');
  db.ledger.push({ id: 'txn_forged2', userId: 'usr_01', amountCents: 5000, type: 'match_refund', matchId: 'mat_none', pool: 'funded', returnOf: 'match:mat_none', createdAt: new Date().toISOString(), sealV: 2 });
  assert.ok(issueKeys(db).includes('unfunded_credit:txn_forged2'), 'a "return" with nothing locked is flagged');
})();

(function idempotencyKeys() {
  const db = seed();
  appendLedger(db, { userId: 'usr_01', amountCents: 100, type: 'gift_card_redeem', idemKey: 'giftcard:gft_1:usr_01' });
  assert.throws(() => appendLedger(db, { userId: 'usr_01', amountCents: 100, type: 'gift_card_redeem', idemKey: 'giftcard:gft_1:usr_01' }), (e) => e.code === 'DUPLICATE');
  assert.equal(userBalance(db, 'usr_01'), 100, 'a retried operation moves Tokens once');
})();

(function resealIsRefusedOncePaidTokensExist() {
  const db = seed();
  appendLedger(db, { userId: 'usr_01', amountCents: 100, type: 'test_credit' });
  assert.equal(security.resealAllowed(db), true, 'play money only: the owner can still accept the ledger');
  fund(db, 'usr_01', 100);
  assert.equal(security.resealAllowed(db), false);
  assert.throws(() => security.resealLedger(db), /cannot be accepted/);
})();

(function adjustmentReversalUsesTheSamePools() {
  const db = seed();
  appendLedger(db, { userId: 'usr_01', amountCents: 300, type: 'test_credit' });
  fund(db, 'usr_01', 1000);
  const take = finance.debit(db, { userId: 'usr_01', amountCents: 800, type: 'admin_adjustment', note: 'Taken' });
  finance.reverseGroup(db, take.entries[0], { note: 'Undo' });
  assert.deepEqual(finance.poolBalances(db, 'usr_01'), { promo: 300, funded_pending: 0, funded: 1000 }, 'undoing a removal gives back the same pools');
  assert.deepEqual(issueKeys(db), []);
})();


// ---------------- F3: two-step codes, owner finance, grants ----------------
const mfa = require('../lib/mfa');
const fa = require('../lib/financeAdmin');
function ownerSeed() {
  const db = seed();
  db.users.push({ ...user('usr_09', 'Boss'), isAdmin: true, staffRole: 'owner' });
  db.users.push({ ...user('usr_08', 'Mody'), isAdmin: true, staffRole: 'mod' });
  return db;
}
const owner = (db) => db.users.find((u) => u.id === 'usr_09');

(function totpMatchesTheStandard() {
  // RFC 6238 appendix B (SHA-1), last 6 digits.
  const secret = mfa.base32Encode(Buffer.from('12345678901234567890'));
  assert.equal(mfa.codeAt(secret, Math.floor(59 / 30)), '287082');
  assert.equal(mfa.codeAt(secret, Math.floor(1111111109 / 30)), '081804');
  assert.equal(mfa.codeAt(secret, Math.floor(1234567890 / 30)), '005924');
  assert.equal(mfa.base32Decode(secret).toString(), '12345678901234567890');
})();

(function mfaSetupVerifyReplayLockout() {
  const u = { id: 'usr_x', username: 'x' };
  const t0 = Date.now();
  const { secret } = mfa.beginSetup(u);
  assert.ok(!JSON.stringify(u).includes(secret), 'the secret is stored encrypted, never in plain text');
  const first = mfa.confirmSetup(u, mfa.codeAt(secret, mfa.stepAt(t0)), t0);
  assert.ok(first.ok && first.recovery.length === 8);
  assert.ok(!JSON.stringify(u).includes(first.recovery[0]), 'recovery codes are stored hashed');
  const session = {};
  assert.ok(mfa.verify(u, session, mfa.codeAt(secret, mfa.stepAt(t0)), t0).error, 'the setup code cannot be used again (replay)');
  assert.ok(mfa.verify(u, session, mfa.codeAt(secret, mfa.stepAt(t0) + 1), t0).ok);
  assert.ok(mfa.fresh(session, 10), 'a correct code confirms the session');
  assert.ok(!mfa.fresh(session, 10, Date.now() + 11 * 60000), 'and only for the window');
  assert.ok(mfa.verify(u, {}, first.recovery[0], t0).ok, 'a recovery code works once');
  assert.ok(mfa.verify(u, {}, first.recovery[0], t0).error, '…and only once');
  for (let i = 0; i < 5; i++) mfa.verify(u, {}, '000000', t0);
  assert.ok(/Too many/.test(mfa.verify(u, {}, mfa.codeAt(secret, mfa.stepAt(t0) + 2), t0 + 60000).error), 'five wrong codes lock it for 15 minutes');
})();

(function testGStaffCannotCreateRealMoney() {
  const db = ownerSeed();
  const mod = db.users.find((u) => u.id === 'usr_08');
  assert.ok(/Only the owner/.test(fa.grant(db, mod, { kind: 'cash', recipientId: 'usr_01', amount: 100000, reason: 'Pay me' }).error), 'staff cannot grant Real Money');
  assert.ok(/Only the owner/.test(fa.grant(db, mod, { kind: 'funded_tokens', recipientId: 'usr_01', amount: 100000, reason: 'Pay me' }).error));
  assert.ok(/switched off/.test(fa.grant(db, owner(db), { kind: 'cash', recipientId: 'usr_01', amount: 100000, reason: 'Big prize' }).error), 'not even the owner while real money is off');
  assert.equal(fa.settings(db).tokensPerUsd, 1, 'owner decision: 1 Token = $1 by default');
  assert.ok(/No verified funding source/.test(fa.grant(db, owner(db), { kind: 'funded_tokens', recipientId: 'usr_01', amount: 1000, reason: 'Promo' }).error), 'even with the price set, paid Tokens need verified money');
  db.settings.finance = { tokensPerUsd: 10 };
  assert.ok(/No verified funding source/.test(fa.grant(db, owner(db), { kind: 'funded_tokens', recipientId: 'usr_01', amount: 1000, reason: 'Promo' }).error), 'paid Tokens need verified business money');
  assert.ok(/No verified funding source/.test(fa.grant(db, owner(db), { kind: 'funded_tokens', recipientId: 'usr_01', amount: 1000, reason: 'Promo', fundingSourceId: 'made_up' }).error), 'a made-up funding source is refused');
  assert.equal(finance.poolBalances(db, 'usr_01').funded, 0);
  assert.equal(db.ledger.length, 0, 'nothing was written');
})();

(function promoGrantsArePromotional() {
  const db = ownerSeed();
  const r = fa.grant(db, owner(db), { kind: 'promo_tokens', recipientId: 'usr_01', amount: 1000, reason: 'Event winner' });
  assert.ok(r.ok, JSON.stringify(r));
  assert.deepEqual(finance.poolBalances(db, 'usr_01'), { promo: 100000, funded_pending: 0, funded: 0 }, 'example A: 1,000 free Tokens are promo only');
  assert.equal(finance.walletBreakdown(db, 'usr_01').cashStakeable, 0);
  assert.ok(/at most/.test(fa.grant(db, owner(db), { kind: 'promo_tokens', recipientId: 'usr_01', amount: 1000000, reason: 'Too much' }).error), 'one promo grant has a ceiling');
  assert.ok(/own account/.test(fa.grant(db, owner(db), { kind: 'promo_tokens', recipientId: 'usr_09', amount: 10, reason: 'Me me' }).error));
})();

(function exampleCFundedPromotionNeedsVerifiedMoney() {
  const db = ownerSeed();
  db.settings.finance = { tokensPerUsd: 10, delayThresholdCents: 10000, delayHours: 24 };
  fa.ensure(db).fundingSources.push({ id: 'fsrc_test', label: 'Promotion reserve (test)', amountCents: 5000, verifiedAt: new Date().toISOString() });
  // 200 Tokens at 10 per $1 = $20 of verified money.
  const small = fa.grant(db, owner(db), { kind: 'funded_tokens', recipientId: 'usr_01', amount: 200, reason: 'Funded promo', fundingSourceId: 'fsrc_test' });
  assert.ok(small.ok, JSON.stringify(small));
  assert.equal(finance.poolBalances(db, 'usr_01').funded, 20000);
  assert.equal(fa.fundingLeft(db, fa.fundingSources(db)[0]), 3000, '$20 of the $50 source is used');
  assert.ok(/only \$30.00 left/.test(fa.grant(db, owner(db), { kind: 'funded_tokens', recipientId: 'usr_02', amount: 400, reason: 'Too big', fundingSourceId: 'fsrc_test' }).error), 'cannot grant more than the verified money left');
  assert.deepEqual(issueKeys(db), [], 'funded grants carry their funding reference');
  // A big one waits and can be cancelled.
  fa.ensure(db).fundingSources.push({ id: 'fsrc_big', amountCents: 100000, verifiedAt: new Date().toISOString() });
  const big = fa.grant(db, owner(db), { kind: 'funded_tokens', recipientId: 'usr_02', amount: 2000, reason: 'Season prize', fundingSourceId: 'fsrc_big' });
  assert.equal(big.grant.status, 'waiting');
  assert.equal(finance.poolBalances(db, 'usr_02').funded, 0, 'nothing is paid while it waits');
  assert.equal(fa.runDueActions(db), false, 'not before its time');
  assert.equal(fa.runDueActions(db, Date.now() + 25 * 3600000), true);
  assert.equal(finance.poolBalances(db, 'usr_02').funded, 200000, 'paid after the delay');
  const again = fa.grant(db, owner(db), { kind: 'funded_tokens', recipientId: 'usr_03', amount: 2000, reason: 'Second prize', fundingSourceId: 'fsrc_big' });
  const action = fa.ensure(db).pendingActions.find((a) => a.grantId === again.grant.id);
  assert.ok(fa.cancelPending(db, owner(db), action.id, 'Changed my mind').ok);
  fa.runDueActions(db, Date.now() + 25 * 3600000);
  assert.equal(finance.poolBalances(db, 'usr_03').funded, 0, 'a cancelled grant never runs');
  assert.deepEqual(issueKeys(db), ['fast_gain:usr_02'], 'only the (correct) sudden-gain alert for the big grant');
})();

(function settingsAndLaunchSwitch() {
  const db = ownerSeed();
  assert.ok(/cannot be above/.test(fa.saveSettings(db, owner(db), { withdrawMinCents: '200', withdrawMaxCents: '100' }).error));
  assert.ok(/between/.test(fa.saveSettings(db, owner(db), { withdrawMinCents: '-5' }).error));
  assert.ok(fa.saveSettings(db, owner(db), { withdrawMinCents: '20', withdrawMaxCents: '100', tokensPerUsd: '10' }).ok);
  assert.equal(fa.settings(db).withdrawMinCents, 2000);
  assert.ok(/cannot be switched on/.test(fa.saveSettings(db, owner(db), { realMoneyEnabled: '1' }).error), 'real money stays off until every launch condition is met');
  assert.equal(fa.realMoneyActive(db), false);
  fund(db, 'usr_01', 100);
  fa.saveSettings(db, owner(db), {});
  assert.ok(fa.settings(db).rateLockedAt, 'the Token price locks once paid Tokens exist');
  assert.ok(/locked/.test(fa.saveSettings(db, owner(db), { tokensPerUsd: '20' }).error));
})();

(function staffBudgetsLimitPromoTokens() {
  const db = ownerSeed();
  const mod = db.users.find((u) => u.id === 'usr_08');
  assert.ok(fa.setStaffBudget(db, owner(db), mod, 50, 100).ok);
  assert.equal(security.staffMintCheck(db, mod, 4000, 'test'), '');
  appendLedger(db, { userId: 'usr_01', amountCents: 4000, type: 'admin_adjustment', actorUserId: 'usr_08' });
  assert.ok(/promotional budget/.test(security.staffMintCheck(db, mod, 2000, 'test')), 'a personal daily budget is enforced');
})();


// ---------------- F4: payments, paid gift cards, refunds and chargebacks ----------------
const crypto = require('crypto');
const payments = require('../lib/payments');
const giftcards = require('../lib/giftcards');
const journalLib = require('../lib/journal');
function shopDb() {
  const db = ownerSeed();
  db.settings.finance = { tokensPerUsd: 10, clearingDays: 7 };
  // $5 = 50 Tokens (5000 units); $10 = 100 Tokens + 10 bonus.
  db.settings.finance.packages = [{ id: 'pkg_5', priceCents: 500, tokens: 5000, bonusTokens: 0, active: true }, { id: 'pkg_10', priceCents: 1000, tokens: 10000, bonusTokens: 1000, active: true }];
  return db;
}
let evSeq = 0;
function webhook(db, body, { secret = process.env.TESTPAY_WEBHOOK_SECRET, t = Math.floor(Date.now() / 1000) } = {}) {
  const raw = JSON.stringify({ id: 'evt_' + (++evSeq) + '_' + Date.now(), currency: 'USD', ...body });
  const sig = crypto.createHmac('sha256', secret).update(t + '.' + raw).digest('hex');
  return payments.receiveWebhook(db, 'testpay', raw, { 'x-testpay-signature': 't=' + t + ',v1=' + sig });
}
function order(db, userId, packageId = 'pkg_5', kind = 'tokens') {
  const r = payments.createOrder(db, db.users.find((u) => u.id === userId), { packageId, kind, providerName: 'testpay', termsVersion: 'test' });
  assert.ok(r.order, JSON.stringify(r));
  return r.order;
}
const ok200 = (r) => assert.equal(r.status, 200, JSON.stringify(r));
const finIssues = (db) => issueKeys(db).filter((k) => !k.startsWith('fast_gain'));

(function packagesMustMatchThePrice() {
  const db = shopDb();
  assert.ok(/exactly 10 Tokens per \$1/.test(payments.setPackages(db, owner(db), [{ price: '5', tokens: '60' }]).error), 'a package cannot hide extra Tokens as purchased');
  assert.ok(payments.setPackages(db, owner(db), [{ price: '5', tokens: '50', bonus: '5' }]).ok);
  assert.ok(/not on sale/.test(payments.createOrder(db, db.users[0], { packageId: 'pkg_nope', providerName: 'testpay', termsVersion: 't' }).error));
  assert.ok(/terms/.test(payments.createOrder(db, db.users[0], { packageId: payments.packages(db)[0].id, providerName: 'testpay' }).error));
  assert.ok(/not available/.test(payments.createOrder(db, db.users[0], { packageId: payments.packages(db)[0].id, providerName: 'paypal', termsVersion: 't' }).error), 'an unknown provider is refused');
})();

(function forgedAndReplayedWebhooksDoNothing() {
  const db = shopDb();
  const o = order(db, 'usr_01');
  assert.equal(webhook(db, { type: 'captured', orderId: o.id, txnId: 'tx_1', amountCents: 500 }, { secret: 'wrong-secret-0000000000' }).status, 401, 'a forged signature is refused');
  assert.equal(webhook(db, { type: 'captured', orderId: o.id, txnId: 'tx_1', amountCents: 500 }, { t: Math.floor(Date.now() / 1000) - 3600 }).status, 401, 'an old (replayed) signature is refused');
  assert.equal(userBalance(db, 'usr_01'), 0);
  const raw = JSON.stringify({ id: 'evt_fixed_1', type: 'captured', orderId: o.id, txnId: 'tx_1', amountCents: 500, currency: 'USD' });
  const t = Math.floor(Date.now() / 1000), sig = crypto.createHmac('sha256', process.env.TESTPAY_WEBHOOK_SECRET).update(t + '.' + raw).digest('hex');
  const h = { 'x-testpay-signature': 't=' + t + ',v1=' + sig };
  ok200(payments.receiveWebhook(db, 'testpay', raw, h));
  assert.equal(payments.receiveWebhook(db, 'testpay', raw, h).message, 'Already processed.', 'the same event twice is processed once');
  ok200(webhook(db, { type: 'captured', orderId: o.id, txnId: 'tx_1', amountCents: 500 }));
  assert.deepEqual(finance.poolBalances(db, 'usr_01'), { promo: 0, funded_pending: 5000, funded: 0 }, 'credited exactly once, as clearing');
  assert.deepEqual(finIssues(db), []);
})();

(function tamperedAmountsAndReusedTransactions() {
  const db = shopDb();
  const o = order(db, 'usr_01');
  webhook(db, { type: 'captured', orderId: o.id, txnId: 'tx_9', amountCents: 1 });
  assert.equal(o.status, 'created', 'a payment of the wrong amount does not complete the order');
  webhook(db, { type: 'captured', orderId: o.id, txnId: 'tx_9', amountCents: 500, currency: 'EUR' });
  assert.equal(o.status, 'created', 'a payment in another currency does not complete the order');
  webhook(db, { type: 'captured', orderId: o.id, txnId: 'tx_9', amountCents: 500 });
  const o2 = order(db, 'usr_02');
  webhook(db, { type: 'captured', orderId: o2.id, txnId: 'tx_9', amountCents: 500 });
  assert.equal(o2.status, 'created', 'one provider transaction can pay for one order only');
  webhook(db, { type: 'refunded', orderId: 'ord_0000000000000000', amountCents: 500 });
  assert.equal(userBalance(db, 'usr_02'), 0);
})();

(function clearingMakesPurchasedTokensFunded() {
  const db = shopDb();
  const o = order(db, 'usr_01', 'pkg_10');
  webhook(db, { type: 'captured', orderId: o.id, txnId: 'tx_c1', amountCents: 1000 });
  assert.deepEqual(finance.poolBalances(db, 'usr_01'), { promo: 1000, funded_pending: 10000, funded: 0 }, 'the bonus is promotional');
  webhook(db, { type: 'settled', orderId: o.id, amountCents: 1000, feeCents: 59 });
  assert.equal(payments.clearDue(db), false, 'not before the clearing window');
  assert.equal(payments.clearDue(db, Date.now() + 8 * 86400000), true);
  assert.deepEqual(finance.poolBalances(db, 'usr_01'), { promo: 1000, funded_pending: 0, funded: 10000 });
  assert.equal(o.status, 'cleared');
  assert.equal(journalLib.balance(db, 'expense:provider_fees'), 59);
  assert.equal(journalLib.balance(db, 'player:usr_01:token_backing'), -1000, 'the $10 is a liability, not profit');
  assert.deepEqual(finIssues(db), []);
})();

(function testCPurchasedTokensAreNotCash() {
  const db = shopDb();
  const o = order(db, 'usr_01');
  webhook(db, { type: 'captured', orderId: o.id, txnId: 'tx_tc', amountCents: 500 });
  const w = finance.walletBreakdown(db, 'usr_01');
  assert.equal(w.cashStakeable, 0, 'clearing Tokens cannot back a cash stake');
  assert.equal(journalLib.balancePrefix(db, 'player:usr_01:cash:'), 0, 'buying Tokens creates no Real Money');
})();

(function refundBeforeSpending() {
  const db = shopDb();
  const o = order(db, 'usr_01', 'pkg_10');
  webhook(db, { type: 'captured', orderId: o.id, txnId: 'tx_r', amountCents: 1000 });
  webhook(db, { type: 'refunded', orderId: o.id, amountCents: 1000 });
  assert.equal(o.status, 'refunded');
  assert.deepEqual(finance.poolBalances(db, 'usr_01'), { promo: 0, funded_pending: 0, funded: 0 }, 'refunded Tokens and the bonus are taken back');
  assert.equal(journalLib.balance(db, 'player:usr_01:token_backing'), 0);
  assert.deepEqual(finIssues(db), []);
  webhook(db, { type: 'refunded', orderId: o.id, amountCents: 1000 });
  assert.equal(journalLib.journal(db).filter((e) => e.kind === 'payment_refunded').length, 1, 'refunds once');
})();

(function testIChargebackAfterPlaying() {
  const db = shopDb();
  const o = order(db, 'usr_01');
  webhook(db, { type: 'captured', orderId: o.id, txnId: 'tx_cb', amountCents: 500 });
  webhook(db, { type: 'settled', orderId: o.id, amountCents: 500, feeCents: 30 });
  payments.clearDue(db, Date.now() + 8 * 86400000);
  appendLedger(db, { userId: 'usr_02', amountCents: 5000, type: 'test_credit' });
  const m = match(db, 'mat_cb', 5000);
  _test.settle(db, m, 'usr_02', 'players', 'Alpha lost on purpose');
  webhook(db, { type: 'dispute_opened', orderId: o.id, amountCents: 500 });
  assert.ok(payments.onHold(db, 'usr_01'), 'a dispute puts the account on hold');
  webhook(db, { type: 'chargeback', orderId: o.id, amountCents: 500, feeCents: 1500 });
  assert.equal(o.status, 'charged_back');
  assert.deepEqual(finance.poolBalances(db, 'usr_01'), { promo: 0, funded_pending: 0, funded: 0 }, 'no negative balance is created');
  const exp = db.finance.exposures.find((x) => x.orderId === o.id);
  assert.ok(exp && exp.tokens === 5000, 'what was already spent is recorded as exposure');
  assert.equal(finance.poolBalances(db, 'usr_02').funded, 0, 'the winner never received paid Tokens (no cash path)');
  assert.ok(db.finance.riskFlags.some((f) => f.userId === 'usr_01' && f.type === 'chargeback'));
  assert.equal(journalLib.balance(db, 'expense:chargebacks'), 1500);
  assert.deepEqual(finIssues(db), [], 'the ledger and journal stay consistent');
})();

(function testFAndHPaidGiftCards() {
  const db = shopDb();
  const o = order(db, 'usr_01', 'pkg_5', 'giftcard');
  webhook(db, { type: 'captured', orderId: o.id, txnId: 'tx_gc', amountCents: 500 });
  const card = db.giftCards.find((c) => c.orderId === o.id);
  assert.ok(card && !card.code && card.codeHash && card.codeEnc, 'a paid card stores only a hash and an encrypted copy');
  const code = giftcards.decryptCode(card.codeEnc);
  assert.ok(/^TB(-[A-Z2-9]{4}){6}$/.test(code));
  assert.equal(userBalance(db, 'usr_01'), 0, 'buying a card does not credit the buyer');
  // Test H: $5 card, someone tries to issue $100 of value.
  const mod = db.users.find((u) => u.id === 'usr_08');
  assert.ok(/Only the owner/.test(giftcards.addExtraValue(db, mod, card, 1000).error), 'staff cannot exceed the paid value');
  assert.ok(/Warning/.test(giftcards.addExtraValue(db, owner(db), card, 1000).error), 'the owner gets a warning first');
  assert.ok(/reason/.test(giftcards.addExtraValue(db, owner(db), card, 1000, { acknowledged: true, reason: 'x' }).error));
  assert.ok(/two-step/.test(giftcards.addExtraValue(db, owner(db), card, 1000, { acknowledged: true, reason: 'Apology for an outage' }).error));
  assert.ok(giftcards.addExtraValue(db, owner(db), card, 1000, { acknowledged: true, reason: 'Apology for an outage', mfaFresh: true }).ok);
  assert.equal(card.promoExtraCents, 95000);
  assert.equal(card.overrides[0].paidCents, 500, 'the override records the original value');
  // Test F: one redemption only.
  assert.ok(giftcards.redeemGiftCard(db, db.users[1], code).transaction);
  assert.ok(giftcards.redeemGiftCard(db, db.users[1], code).error, 'the same player cannot redeem twice');
  assert.ok(giftcards.redeemGiftCard(db, db.users[2], code).error, 'nobody else can redeem it again');
  assert.deepEqual(finance.poolBalances(db, 'usr_02'), { promo: 95000, funded_pending: 5000, funded: 0 }, 'paid part follows the payment; the extra is promotional');
  webhook(db, { type: 'settled', orderId: o.id, amountCents: 500 });
  payments.clearDue(db, Date.now() + 8 * 86400000);
  assert.deepEqual(finance.poolBalances(db, 'usr_02'), { promo: 95000, funded_pending: 0, funded: 5000 }, 'the redeemer’s Tokens clear with the order');
  assert.deepEqual(finIssues(db), []);
})();

(function forgedPurchaseCreditAndJournalTamperingAreFound() {
  const db = shopDb();
  finance.credit(db, { userId: 'usr_01', amountCents: 999900, type: 'payment_credit', pool: 'funded', fundingRef: 'order:ord_doesnotexist0000' });
  assert.ok(issueKeys(db).some((k) => k.startsWith('credit_without_payment:')), 'paid Tokens without a captured payment are flagged');
  const db2 = shopDb();
  const o = order(db2, 'usr_01');
  webhook(db2, { type: 'captured', orderId: o.id, txnId: 'tx_j', amountCents: 500 });
  db2.finance.journal[0].lines[0].amount = 50000;
  assert.ok(issueKeys(db2).some((k) => k.startsWith('journal_tampered:') || k.startsWith('journal_unbalanced:')), 'an edited journal entry is found');
  assert.throws(() => journalLib.post(db2, { kind: 'x', lines: [{ account: 'a', currency: 'USD', amount: 100 }, { account: 'b', currency: 'USD', amount: -99 }] }), /unbalanced/, 'money cannot appear from nowhere');
})();


// ---------------- F5: cash matches, Real Money, withdrawals, payouts, reserves ----------------
const cash = require('../lib/cash');
const { createMatch } = _test;
function cashDb() {
  const db = shopDb();
  for (const u of db.users) u.createdAt = new Date(Date.now() - 30 * 86400000).toISOString();
  return db;
}
// Real verified money arriving for a player (stands in for a cleared purchase through a provider).
function buyFunded(db, uid, dollars) {
  const o = order(db, uid, dollars === 10 ? 'pkg_10' : 'pkg_5');
  webhook(db, { type: 'captured', orderId: o.id, txnId: 'tx_' + uid + '_' + o.id, amountCents: o.priceCents });
  webhook(db, { type: 'settled', orderId: o.id, amountCents: o.priceCents });
  payments.clearDue(db, Date.now() + 8 * 86400000);
  return o;
}
function cashMatch(db, creatorId, joinerId, dollars = 5) {
  const creator = db.users.find((u) => u.id === creatorId), joiner = db.users.find((u) => u.id === joinerId);
  const r = createMatch(db, creator, { mode: '1v1', region: 'EU', ruleset: 'Standard', firstTo: 5, prizeType: 'cash', cashEntryDollars: String(dollars) }, { testCash: true });
  assert.ok(r.match, JSON.stringify(r.error));
  const m = r.match;
  m.joinerId = joinerId; m.joinerPlayerIds = [joinerId]; m.status = 'active';
  const j = cash.lockStake(db, m, joiner, m.entryCents, { testOverride: true });
  assert.ok(j.ok, JSON.stringify(j));
  return m;
}
const cashIssues = (db) => issueKeys(db).filter((k) => !k.startsWith('fast_gain'));

(function exampleAFreeTokensCannotStakeCash() {
  const db = cashDb();
  appendLedger(db, { userId: 'usr_01', amountCents: 100000, type: 'test_credit' });
  const r = createMatch(db, db.users[0], { mode: '1v1', region: 'EU', ruleset: 'Standard', firstTo: 5, prizeType: 'cash', cashEntryDollars: '5' }, { testCash: true });
  assert.ok(/Promotional Tokens can’t be used/.test(r.error || ''), 'test A: 1,000 free Tokens cannot enter a cash match');
  const fromRequest = createMatch(db, db.users[0], { mode: '1v1', region: 'EU', ruleset: 'Standard', firstTo: 5, prizeType: 'cash', cashEntryDollars: '5', _testCash: '1', testCash: '1' });
  assert.ok(/not available/.test(fromRequest.error || ''), 'the test switch can never come from a request');
  assert.equal(db.matches.length, 0);
})();

(function clearingTokensCannotStakeCash() {
  const db = cashDb();
  const o = order(db, 'usr_01');
  webhook(db, { type: 'captured', orderId: o.id, txnId: 'tx_pend', amountCents: 500 });
  assert.ok(/Promotional Tokens/.test(cash.stakeProblem(db, db.users[0], 500, { testOverride: true })), 'Tokens still clearing cannot back a cash stake');
})();

(function testDOneFundedSettlement() {
  const db = cashDb();
  buyFunded(db, 'usr_01', 5); buyFunded(db, 'usr_02', 5);
  const m = cashMatch(db, 'usr_01', 'usr_02', 5);
  assert.equal(journalLib.balance(db, 'match:' + m.id + ':escrow'), -1000, '$10 in escrow');
  assert.equal(finance.poolBalances(db, 'usr_01').funded, 0, 'the purchased Tokens are in the stake');
  assert.ok(_test.settle(db, m, 'usr_01', 'players', 'test'));
  assert.equal(_test.settle(db, m, 'usr_01', 'players', 'again'), false);
  assert.ok(cash.settleCash(db, m, ['usr_01']).noop, 'settles exactly once');
  assert.equal(journalLib.balance(db, 'match:' + m.id + ':escrow'), 0);
  assert.equal(journalLib.balance(db, 'revenue:match_fees'), -100, '$1 fee');
  const c = cash.cashBalances(db, 'usr_01');
  assert.equal(c.hold, 900, '$9 prize, on hold first');
  assert.equal(c.available, 0);
  cash.releaseHolds(db, Date.now() + 4 * 86400000);
  assert.equal(cash.cashBalances(db, 'usr_01').available, 900, 'then available');
  assert.equal(cash.cashBalances(db, 'usr_02').available, 0);
  assert.ok(/more to go/.test(cash.withdrawalProblem(db, db.users[0], 900, { testOverride: true })), '$9 is under the $20 minimum');
  assert.ok(/cannot be changed here/.test(_test.changeMatchDecision(db, owner(db), m, 'award_joiner', 'x').error), 'a finished cash match is not changed by the owner tool');
  assert.deepEqual(cashIssues(db), []);
  const r = cash.reserves(db);
  assert.ok(r.assets >= r.liabilities, 'TokenBlox holds at least what it owes');
})();

(function refundKeepsTheSameForm() {
  const db = cashDb();
  buyFunded(db, 'usr_01', 5); buyFunded(db, 'usr_02', 5);
  const m = cashMatch(db, 'usr_01', 'usr_02', 5);
  _test.refund(db, m, 'Cancelled');
  assert.equal(finance.poolBalances(db, 'usr_01').funded, 5000, 'purchased Tokens come back as purchased Tokens');
  assert.equal(cash.cashBalances(db, 'usr_01').available, 0, 'and never as Real Money');
  cash.refundCash(db, m);
  assert.equal(finance.poolBalances(db, 'usr_01').funded, 5000, 'refunds once');
  assert.deepEqual(cashIssues(db), []);
})();

function giveCash(db, uid, cents) {
  // Verified money paid in and owed to the player (as if they won it), balanced in the journal.
  journalLib.post(db, { kind: 'test_cash', lines: [{ account: 'provider:testpay:settled', currency: 'USD', amount: cents }, { account: 'player:' + uid + ':cash:available', currency: 'USD', amount: -cents }] });
}

(function reusingWinningsCannotDoubleCount() {
  const db = cashDb();
  giveCash(db, 'usr_01', 900); buyFunded(db, 'usr_02', 5);
  const m = cashMatch(db, 'usr_01', 'usr_02', 5);
  const c = cash.cashBalances(db, 'usr_01');
  assert.equal(c.available, 400, 'the staked $5 left the withdrawable balance');
  assert.equal(c.locked, 500);
  assert.ok(m.cashStakes.usr_01.cashCents === 500 && m.cashStakes.usr_01.tokenCents === 0, 'Real Money is used first');
})();

(function testEWithdrawalsReserveOnce() {
  const db = cashDb();
  giveCash(db, 'usr_01', 6000);
  const u = db.users[0];
  assert.ok(/maximum/.test(cash.withdrawalProblem(db, u, 10100, { testOverride: true })), 'over $100 is refused');
  assert.ok(/minimum/.test(cash.withdrawalProblem(db, u, 1999, { testOverride: true })), 'under $20 is refused');
  const a = cash.requestWithdrawal(db, u, 2500, { requestKey: 'form_1', testOverride: true });
  const b = cash.requestWithdrawal(db, u, 2500, { requestKey: 'form_1', testOverride: true });
  const c = cash.requestWithdrawal(db, u, 2500, { requestKey: 'form_2', testOverride: true });
  assert.ok(a.ok && b.duplicate, 'the same request twice is one withdrawal');
  assert.ok(c.error, 'a second withdrawal cannot spend reserved money');
  assert.equal(db.finance.withdrawals.length, 1);
  assert.deepEqual([cash.cashBalances(db, 'usr_01').available, cash.cashBalances(db, 'usr_01').withdrawal], [3500, 2500]);
  assert.ok(cash.stakeProblem(db, u, 4000, { testOverride: true }), 'reserved money cannot be staked');
  assert.equal(cash.stakeProblem(db, u, 3500, { testOverride: true }), '', 'only the unreserved part can');
  assert.ok(/cannot review/.test(cash.review(db, db.users.find((x) => x.id === 'usr_08'), a.withdrawal.id, 'approve', 'looks ok').error || ''), 'staff without the permission cannot review');
  assert.ok(cash.cancelWithdrawal(db, u, a.withdrawal.id).ok);
  assert.ok(cash.cancelWithdrawal(db, u, a.withdrawal.id).error, 'cancel releases once');
  assert.equal(cash.cashBalances(db, 'usr_01').available, 6000);
  db.settings.finance.withdrawPerDayCount = 1;
  assert.ok(cash.requestWithdrawal(db, u, 2000, { testOverride: true }).ok);
  assert.ok(/24 hours|in progress/.test(cash.requestWithdrawal(db, u, 2000, { testOverride: true }).error), 'velocity limits apply');
  assert.deepEqual(cashIssues(db), []);
})();

(function testJCrashDuringPayoutNeverPaysTwice() {
  const db = cashDb();
  giveCash(db, 'usr_01', 5000);
  const w = cash.requestWithdrawal(db, db.users[0], 5000, { testOverride: true }).withdrawal;
  assert.equal(w.status, 'approved');
  cash.markProcessing(db, w);
  // "Crash": the provider got it but we never heard back.
  assert.ok(cash.markStale(db, Date.now() + 31 * 60000));
  assert.equal(w.status, 'unknown');
  assert.ok(cash.applyPayoutResult(db, w, 'paid', 'test').ok);
  assert.ok(cash.applyPayoutResult(db, w, 'paid', 'test').noop, 'a second confirmation does nothing');
  assert.ok(cash.applyPayoutResult(db, w, 'failed', 'late').noop, 'a late "failed" cannot give the money back after it was paid');
  assert.equal(w.status, 'completed');
  assert.equal(journalLib.journal(db).filter((e) => e.kind === 'payout_completed').length, 1);
  const c = cash.cashBalances(db, 'usr_01');
  assert.deepEqual([c.available, c.withdrawal, c.withdrawn], [0, 0, 5000]);
  assert.equal(journalLib.balance(db, 'payout:in_flight'), 0);
  assert.deepEqual(cashIssues(db), []);
})();

(function failedPayoutReturnsMoneyOnce() {
  const db = cashDb();
  giveCash(db, 'usr_01', 2500);
  const w = cash.requestWithdrawal(db, db.users[0], 2500, { testOverride: true }).withdrawal;
  cash.markProcessing(db, w);
  const raw = JSON.stringify({ id: 'evt_po_1', type: 'payout.failed', orderId: w.id, amountCents: 2500, currency: 'USD' });
  const t = Math.floor(Date.now() / 1000), sig = crypto.createHmac('sha256', process.env.TESTPAY_WEBHOOK_SECRET).update(t + '.' + raw).digest('hex');
  ok200(payments.receiveWebhook(db, 'testpay', raw, { 'x-testpay-signature': 't=' + t + ',v1=' + sig }));
  assert.equal(w.status, 'failed');
  assert.equal(cash.cashBalances(db, 'usr_01').available, 2500, 'the money is back, once');
  assert.deepEqual(cashIssues(db), []);
})();

(function testBMillionFreeTokensThroughAlts() {
  const db = cashDb();
  for (const uid of ['usr_01', 'usr_02', 'usr_03']) appendLedger(db, { userId: uid, amountCents: 100000000, type: 'admin_adjustment', note: 'free' });
  for (const u of db.users) u.knownIps = ['203.0.113.7'];
  for (const u of db.users.slice(0, 3)) assert.ok(cash.stakeProblem(db, u, 500, { testOverride: true }), 'promo cannot stake cash');
  const m = { id: 'mat_alts', mode: '1v1', status: 'active', entryCents: 100000, creatorId: 'usr_01', joinerId: 'usr_02', creatorPlayerIds: ['usr_01'], joinerPlayerIds: ['usr_02'], reports: [], events: [], chat: [], createdAt: new Date().toISOString() };
  db.matches.push(m);
  finance.debit(db, { userId: 'usr_01', amountCents: 100000, type: 'match_lock', matchId: m.id });
  finance.debit(db, { userId: 'usr_02', amountCents: 100000, type: 'match_lock', matchId: m.id });
  _test.settle(db, m, 'usr_02', 'players', 'alt farming');
  assert.equal(finance.poolBalances(db, 'usr_02').funded, 0, 'Token-match winnings stay promotional');
  assert.equal(journalLib.balancePrefix(db, 'player:'), 0, 'no Real Money and no backing liability was created');
  // Funded alts sharing a connection: the prize is held for review.
  const db2 = cashDb();
  buyFunded(db2, 'usr_01', 5); buyFunded(db2, 'usr_02', 5);
  for (const u of db2.users) u.knownIps = ['203.0.113.7'];
  db2.users[1].createdAt = new Date().toISOString();
  db2.settings.finance.winnerHoldDays = 0;
  const m2 = cashMatch(db2, 'usr_01', 'usr_02', 5);
  _test.settle(db2, m2, 'usr_02', 'players', 'x');
  assert.equal(cash.cashBalances(db2, 'usr_02').available, 0, 'suspicious winnings are not withdrawable');
  assert.equal(cash.cashBalances(db2, 'usr_02').hold, 900);
  assert.ok(db2.finance.cashHolds.some((h) => h.review), 'and wait for a review');
  cash.releaseHolds(db2, Date.now() + 365 * 86400000);
  assert.equal(cash.cashBalances(db2, 'usr_02').available, 0, 'a review hold never releases by itself');
  assert.ok(db2.finance.riskFlags.some((f) => f.type === 'cash_match_review'));
  // A shared connection alone (family, school, a café) is never treated as proof.
  const db3 = cashDb();
  buyFunded(db3, 'usr_01', 5); buyFunded(db3, 'usr_02', 5);
  for (const u of db3.users) u.knownIps = ['203.0.113.7'];
  db3.settings.finance.winnerHoldDays = 0;
  const m3 = cashMatch(db3, 'usr_01', 'usr_02', 5);
  _test.settle(db3, m3, 'usr_02', 'players', 'x');
  assert.equal(fa.settings(db3).winnerHoldDays, 3, 'the owner minimum of 3 days applies even if 0 was saved');
  assert.ok(!db3.finance.cashHolds.some((h) => h.review), 'a shared connection alone does not put winnings under review');
  cash.releaseHolds(db3, Date.now() + 4 * 86400000);
  assert.equal(cash.cashBalances(db3, 'usr_02').available, 900, 'only the normal 3-day hold, then available');
})();

(function cashIsClosedWhileRealMoneyIsOff() {
  const db = cashDb();
  buyFunded(db, 'usr_01', 5);
  assert.ok(/not available/.test(cash.stakeProblem(db, db.users[0], 500)), 'no cash match without real money on');
  assert.ok(/not available/.test(cash.withdrawalProblem(db, db.users[0], 2000)));
})();


// ---------------- F7: countries and money terms ----------------
const countries = require('../lib/countries');
const termsLib = require('../lib/terms');
(function countryRules() {
  const db = ownerSeed();
  process.env.CF_EDGE_SECRET = 'edge-secret-for-finance-smoke-0001';
  const viaEdge = (cc) => ({ headers: { 'x-tokenblox-edge': 'edge-secret-for-finance-smoke-0001', 'cf-ipcountry': cc } });
  const spoofed = (cc) => ({ headers: { 'cf-ipcountry': cc } });
  assert.equal(countries.networkCountry(spoofed('IL')), null, 'a country header without the Cloudflare edge secret is ignored');
  assert.equal(countries.networkCountry(viaEdge('IL')), 'IL');
  assert.equal(countries.networkCountry(viaEdge('T1')), null, 'Tor is unknown');
  assert.equal(countries.networkCountry(viaEdge('XX')), null);
  const u = db.users[0];
  assert.equal(countries.blockMessage(db, viaEdge('IL'), u, 'site'), '', 'the website is open by default');
  assert.ok(/confirm your country/.test(countries.blockMessage(db, spoofed('IL'), u, 'cash_match')), 'money features fail closed when the country is unknown');
  assert.ok(/residence/.test(countries.blockMessage(db, viaEdge('IL'), u, 'cash_match')), 'money features need a declared residence');
  assert.ok(countries.setResidence(db, u, 'IL').ok);
  assert.ok(/30 days/.test(countries.setResidence(db, u, 'US').error), 'residence changes are limited');
  assert.ok(/not available in Israel/.test(countries.blockMessage(db, viaEdge('IL'), u, 'cash_match')), 'cash play is blocked everywhere by default');
  assert.ok(countries.setRules(db, owner(db), ['IL'], 'cash_match', true).ok);
  assert.equal(countries.blockMessage(db, viaEdge('IL'), u, 'cash_match'), '', 'allowed after the owner allows it');
  assert.ok(/country of residence/.test(countries.blockMessage(db, viaEdge('DE'), u, 'cash_match')), 'a VPN or trip to another country is refused');
  assert.ok(countries.anyCashCountry(db));
  assert.ok(/Choose at least one/.test(countries.setRules(db, owner(db), ['ZZ', '<script>'], 'site', false).error), 'unknown codes are ignored');
  assert.ok(countries.setRules(db, owner(db), ['IL'], 'site', false).ok);
  assert.ok(/Website access is not available/.test(countries.blockMessage(db, viaEdge('IL'), u, 'site')));
  for (const path of ['/wallet', '/wallet/withdraw', '/support', '/terms', '/login']) assert.ok(countries.siteAllowedPath(path), path + ' stays reachable in a blocked country');
  assert.ok(!countries.siteAllowedPath('/matches'));
  assert.equal(countries.COUNTRIES.length, 250);
  delete process.env.CF_EDGE_SECRET;
})();

(function moneyTermsAreVersioned() {
  const db = ownerSeed();
  const u = db.users[0];
  assert.equal(termsLib.accepted(db, u, 'cash'), false);
  termsLib.accept(db, u, 'cash');
  assert.ok(termsLib.accepted(db, u, 'cash'));
  const rec = db.finance.termsAcceptances[0];
  assert.ok(rec.version && rec.hash && rec.at, 'the version, content hash and time are kept');
  assert.ok(termsLib.lawyerItems().length >= 6, 'sections needing a lawyer are listed');
})();


// ---------------- F6: analytics ----------------
const A = require('../lib/analytics');
(function analyticsNumbersComeFromTheBooks() {
  const db = cashDb();
  buyFunded(db, 'usr_01', 10); buyFunded(db, 'usr_02', 5);
  const m = cashMatch(db, 'usr_01', 'usr_02', 5);
  _test.settle(db, m, 'usr_01', 'players', 'x');
  const r = A.range({ range: 'all' });
  const o = A.overview(db, r);
  assert.equal(o.grossPaymentsCents, 1500, 'gross payments = verified orders');
  assert.equal(o.tokensPurchased, 15000);
  assert.equal(o.cashWinningsCents, 900);
  assert.equal(o.cashMatchFeesCents, 100);
  // Owed: Alpha's $9 prize (on hold) + the $5 of purchased Tokens Alpha did not stake.
  assert.equal(o.liabilitiesCents, 1400);
  assert.equal(o.assetsCents, 1500);
  assert.ok(o.estimatedProfitCents <= o.assetsCents - o.liabilitiesCents, 'customer money is never counted as profit');
  assert.equal(o.criticalIssues, 0);
  const p = A.playerFinance(db, db.users[0]);
  assert.equal(p.purchasesCents, 1000);
  assert.equal(p.winningsCents, 900);
  const credit = db.ledger.find((e) => e.userId === 'usr_01' && e.type === 'payment_credit');
  assert.ok(/^Payment ord_/.test(A.originOf(db, credit)), 'every credit shows its origin');
  const s = A.series(db, A.range({ range: '7d' }));
  assert.equal(Object.values(s.purchases).reduce((x, y) => x + y, 0), 1500);
})();

(function analyticsAlerts() {
  const db = cashDb();
  assert.deepEqual(A.alerts(db).map((a) => a.title), []);
  journalLib.post(db, { kind: 'test_owed', lines: [{ account: 'expense:test', currency: 'USD', amount: 5000 }, { account: 'player:usr_02:cash:available', currency: 'USD', amount: -5000 }] });
  assert.ok(A.alerts(db).some((a) => a.title === 'Reserves are short'), 'owing more than the verified money raises an alert');
  const at = new Date().toISOString();
  (db.finance.orders = db.finance.orders || []).push({ id: 'ord_x1', userId: 'usr_03', status: 'charged_back', priceCents: 500, createdAt: at }, { id: 'ord_x2', userId: 'usr_03', status: 'charged_back', priceCents: 500, createdAt: at });
  assert.ok(A.alerts(db).some((a) => a.title === 'Repeated chargebacks'));
})();

(function csvExportIsSafe() {
  const out = A.csv([['name', 'note'], ['=HYPERLINK("http://evil")', 'a,"b"'], ['+1', '@x']]);
  assert.ok(out.includes("\"'=HYPERLINK(\"\"http://evil\"\")\""), 'formulas are neutralised');
  assert.ok(out.includes('"a,""b"""'), 'quotes and commas are escaped');
  assert.ok(out.includes("'+1") && out.includes("'@x"));
  const r = A.range({ range: 'custom', from: '2026-01-10', to: '2026-01-01' });
  assert.ok(r.from < r.to, 'a reversed custom range is put in order');
  assert.equal(A.range({ range: 'nonsense' }).preset, '30d');
})();


// ---------------- Owner decisions: no free Tokens at sign-up ----------------
(function newAccountsStartAtZero() {
  const old = defaultDb();
  old.settings.startingTestBalanceCents = 10000;
  assert.equal(normalizeDb(old).settings.startingTestBalanceCents, 0, 'an old 100-Token starting credit setting is switched off on load');
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'server.js'), 'utf8');
  const body = (name) => { const i = src.indexOf('function ' + name + '('); let depth = 0, j = src.indexOf('{', i); for (let k = j; k < src.length; k++) { if (src[k] === '{') depth++; else if (src[k] === '}' && --depth === 0) return src.slice(i, k); } return ''; };
  for (const fn of ['ensureDiscordUser', 'seedAdmin']) {
    const b = body(fn);
    assert.ok(b.length > 50, fn + ' found');
    assert.ok(!/appendLedger|finance\.credit|test_credit/.test(b), fn + ' must never credit Tokens (new accounts start with 0)');
  }
})();

// ---------------- Owner decisions: 1 Token = $1 and the agreed settings ----------------
(function ownerExampleAtOneTokenPerDollar() {
  const db = ownerSeed();
  for (const u of db.users) u.createdAt = new Date(Date.now() - 30 * 86400000).toISOString();
  db.settings.finance = { packages: [{ id: 'pkg_5', priceCents: 500, tokens: 500, bonusTokens: 0, active: true }] };
  const s = fa.settings(db);
  assert.deepEqual([s.tokensPerUsd, s.withdrawMinCents, s.withdrawMaxCents, s.withdrawPerDayCount, s.withdrawPerDayCents, s.withdrawPerWeekCents, s.withdrawPerMonthCents, s.withdrawMaxPending, s.newAccountWaitDays, s.destinationCooldownHours, s.clearingDays, s.winnerHoldDays, s.cashFeePercent, s.withdrawFeeCents, s.reserveMinPercent, s.chargebackReservePercent, s.delayThresholdCents, s.delayHours],
    [1, 2000, 10000, 1, 10000, 30000, 100000, 1, 7, 72, 7, 3, 10, 0, 120, 10, 10000, 24], 'every setting matches the owner decisions');
  assert.ok(/exactly 1 Tokens per \$1/.test(payments.setPackages(db, owner(db), [{ price: '5', tokens: '6' }]).error), '$5 buys exactly 5 Tokens');
  // Player A and B each buy 5 Tokens for $5.
  for (const uid of ['usr_01', 'usr_02']) {
    const o = payments.createOrder(db, db.users.find((u) => u.id === uid), { packageId: 'pkg_5', providerName: 'testpay', termsVersion: 't' }).order;
    webhook(db, { type: 'captured', orderId: o.id, txnId: 'tx_one_' + uid, amountCents: 500 });
    webhook(db, { type: 'settled', orderId: o.id, amountCents: 500 });
  }
  payments.clearDue(db, Date.now() + 8 * 86400000);
  assert.equal(finance.poolBalances(db, 'usr_01').funded, 500, '5 purchased Tokens');
  assert.equal(cash.tokenStakeCents(db, 'usr_01'), 500, '5 Tokens back a $5 stake');
  const m = cashMatch(db, 'usr_01', 'usr_02', 5);
  assert.equal(journalLib.balance(db, 'match:' + m.id + ':escrow'), -1000, '$10 funded prize pool');
  _test.settle(db, m, 'usr_01', 'players', 'x');
  assert.equal(cash.cashBalances(db, 'usr_01').hold, 900, 'winner: $9 Real Money, on hold first');
  assert.equal(journalLib.balance(db, 'revenue:match_fees'), -100, 'TokenBlox: $1 fee');
  const r = cash.reserves(db);
  assert.equal(r.assets, 1000, 'exactly the $10 that was paid in');
  assert.equal(r.liabilities, 900, 'and $9 owed: no money was made up');
  assert.deepEqual(issueKeys(db).filter((k) => !k.startsWith('fast_gain')), []);
})();

(function optionalIndependentApproval() {
  const db = ownerSeed();
  const mod = db.users.find((u) => u.id === 'usr_08');
  fa.ensure(db).fundingSources.push({ id: 'fsrc_two', amountCents: 100000, verifiedAt: new Date().toISOString() });
  // Off by default: a big grant only waits 24 hours.
  const g0 = fa.grant(db, owner(db), { kind: 'funded_tokens', recipientId: 'usr_01', amount: 150, reason: 'Season prize', fundingSourceId: 'fsrc_two' });
  assert.equal(fa.ensure(db).pendingActions.find((a) => a.grantId === g0.grant.id).needsApproval, false);
  assert.ok(/Finance \(view\)/.test(fa.setSecondApprovers(db, owner(db), ['usr_08']).error), 'an approver needs the finance permission');
  mod.permissionOverrides = { grant: ['finance_view'] };
  assert.ok(/two-step/.test(fa.setSecondApprovers(db, owner(db), ['usr_08']).error), 'and two-step codes');
  mod.mfa = { enabledAt: new Date().toISOString(), secret: 'x' };
  assert.ok(fa.setSecondApprovers(db, owner(db), ['usr_08']).ok);
  const g = fa.grant(db, owner(db), { kind: 'funded_tokens', recipientId: 'usr_02', amount: 150, reason: 'Season prize 2', fundingSourceId: 'fsrc_two' });
  const act = fa.ensure(db).pendingActions.find((a) => a.grantId === g.grant.id);
  assert.ok(act.needsApproval);
  fa.runDueActions(db, Date.now() + 25 * 3600000);
  assert.equal(finance.poolBalances(db, 'usr_02').funded, 0, 'not paid without the independent approval, even after 24 hours');
  assert.ok(/own action/.test(fa.decidePending(db, owner(db), act.id, true, 'self approve').error || '') || /not an independent approver/.test(fa.decidePending(db, owner(db), act.id, true, 'self approve').error), 'the owner cannot approve their own grant');
  assert.ok(/not an independent approver/.test(fa.decidePending(db, db.users[0], act.id, true, 'random player').error));
  assert.ok(fa.decidePending(db, mod, act.id, true, 'Checked the prize list').ok);
  fa.runDueActions(db, Date.now() + 25 * 3600000);
  assert.equal(finance.poolBalances(db, 'usr_02').funded, 15000, 'paid once approved and the waiting time is over');
  const g2 = fa.grant(db, owner(db), { kind: 'funded_tokens', recipientId: 'usr_03', amount: 150, reason: 'Another prize', fundingSourceId: 'fsrc_two' });
  const act2 = fa.ensure(db).pendingActions.find((a) => a.grantId === g2.grant.id);
  assert.ok(fa.decidePending(db, mod, act2.id, false, 'Not on the list').ok);
  fa.runDueActions(db, Date.now() + 25 * 3600000);
  assert.equal(finance.poolBalances(db, 'usr_03').funded, 0, 'a rejected grant never runs');
})();
(function purchasedTokenBackingNeverFlips() {
  const db = cashDb();
  for (const [uid, name] of [['usr_04', 'Delta'], ['usr_05', 'Echo'], ['usr_06', 'Foxtrot']]) db.users.push({ ...user(uid, name), createdAt: db.users[0].createdAt });
  const backing = (uid) => journalLib.balance(db, 'player:' + uid + ':token_backing');
  const noPositiveBacking = () => { for (const [a, v] of Object.entries(journalLib.balances(db))) if (/token_backing$|:backing$/.test(a)) assert.ok(v <= 0, a + ' must never be above zero (' + v + ')'); };
  // A paid gift card: the money behind it moves to whoever redeems it.
  const o = order(db, 'usr_01', 'pkg_5', 'giftcard');
  webhook(db, { type: 'captured', orderId: o.id, txnId: 'tx_gcb', amountCents: 500 });
  assert.equal(journalLib.balance(db, 'giftcard:' + o.id + ':backing'), -500);
  const card = db.giftCards.find((c) => c.orderId === o.id);
  assert.ok(giftcards.redeemGiftCard(db, db.users[1], giftcards.decryptCode(card.codeEnc)).transaction);
  assert.equal(journalLib.balance(db, 'giftcard:' + o.id + ':backing'), 0, 'the card no longer carries the money');
  assert.equal(backing('usr_02'), -500, 'the redeemer’s purchased Tokens carry it');
  webhook(db, { type: 'settled', orderId: o.id, amountCents: 500 });
  payments.clearDue(db, Date.now() + 8 * 86400000);
  // The redeemer stakes those Tokens in a cash match: the backing moves into the escrow.
  buyFunded(db, 'usr_03', 5);
  cashMatch(db, 'usr_02', 'usr_03', 5);
  assert.equal(backing('usr_02'), 0);
  noPositiveBacking();
  // Then the card's buyer charges back: nothing is left to take, so it is a loss, not a flip.
  webhook(db, { type: 'chargeback', orderId: o.id, amountCents: 500 });
  assert.equal(backing('usr_02'), 0, 'the backing does not go above zero');
  assert.equal(journalLib.balance(db, 'expense:chargeback_losses'), 500, 'the spent part is a chargeback loss');
  noPositiveBacking();
  // Spending purchased Tokens earns the money behind them; giving them back reverses that.
  buyFunded(db, 'usr_04', 5);
  assert.equal(backing('usr_04'), -500);
  const spent = finance.debit(db, { userId: 'usr_04', amountCents: 2000, type: 'shop_purchase', note: 'test' });
  assert.ok(payments.syncTokenBacking(db));
  assert.equal(backing('usr_04'), -300, '$3 of purchased Tokens left');
  assert.equal(journalLib.balance(db, 'revenue:token_spend'), -200, '$2 earned');
  assert.equal(payments.syncTokenBacking(db), false, 'nothing more to do');
  finance.reverseGroup(db, spent.entries[0], { note: 'refund' });
  payments.syncTokenBacking(db);
  assert.equal(backing('usr_04'), -500);
  assert.equal(journalLib.balance(db, 'revenue:token_spend'), 0);
  // Tokens locked in an unfinished Token match still belong to the player.
  const m = { id: 'mtch_bk', mode: '1v1', status: 'active', entryCents: 3000, creatorId: 'usr_04', joinerId: 'usr_05', creatorPlayerIds: ['usr_04'], joinerPlayerIds: ['usr_05'], reports: [], events: [], chat: [], createdAt: new Date().toISOString() };
  db.matches.push(m);
  appendLedger(db, { userId: 'usr_05', amountCents: 3000, type: 'admin_adjustment', note: 'test' });
  for (const uid of ['usr_04', 'usr_05']) finance.debit(db, { userId: uid, amountCents: 3000, type: 'match_lock', matchId: m.id, note: 'lock' });
  payments.syncTokenBacking(db);
  assert.equal(backing('usr_04'), -500, 'locked Tokens keep their backing');
  // A funded grant books its verified money behind the recipient's Tokens.
  fa.ensure(db).fundingSources.push({ id: 'fsrc_bk', amountCents: 5000, verifiedAt: new Date().toISOString() });
  db.users.find((u) => u.id === 'usr_09').mfa = db.users.find((u) => u.id === 'usr_09').mfa || { enabledAt: new Date().toISOString(), secret: 'x' };
  const g = fa.grant(db, owner(db), { kind: 'funded_tokens', recipientId: 'usr_06', amount: 20, reason: 'Season prize', fundingSourceId: 'fsrc_bk' });
  assert.ok(g.ok, JSON.stringify(g));
  assert.equal(backing('usr_06'), -Math.ceil(2000 / 10));
  noPositiveBacking();
  assert.deepEqual(cashIssues(db), []);
})();
console.log('TokenBlox finance core tests passed');
