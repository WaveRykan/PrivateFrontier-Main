// Finance core (phase F2): funding classes, seal v2, idempotency and the integrity rules.
// Runs in memory only. A fixed test key is used so nothing is written to data/.
process.env.LEDGER_SECRET = process.env.LEDGER_SECRET || 'finance-smoke-test-key-0123456789';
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
  assert.ok(/Token price/.test(fa.grant(db, owner(db), { kind: 'funded_tokens', recipientId: 'usr_01', amount: 1000, reason: 'Promo' }).error));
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

console.log('TokenBlox finance core tests passed');
