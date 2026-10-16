// Finance core (phase F2): funding classes, seal v2, idempotency and the integrity rules.
// Runs in memory only. A fixed test key is used so nothing is written to data/.
process.env.LEDGER_SECRET = process.env.LEDGER_SECRET || 'finance-smoke-test-key-0123456789';
process.env.TESTPAY_WEBHOOK_SECRET = 'testpay-secret-for-finance-smoke';
const assert = require('node:assert/strict');
const { defaultDb, normalizeDb, appendLedger, userBalance } = require('../lib/store');
const finance = require('../lib/finance');
const security = require('../lib/security');
const { _test } = require('../lib/v9');
const journalLib = require('../lib/journal');
const { fundBusiness, fundStaff } = require('./helpers/fund');

function user(id, username) {
  return { id, username, displayName: username, discordId: '2000000000000000' + id.slice(-2), platformPreference: 'both', mainRegion: 'EU', acceptableRegions: [], accountStanding: 'good', connections: {}, streamerMode: {}, notificationPreferences: {} };
}
// These unit tests cover legacy behaviour too, so they unfreeze legacy Tokens explicitly
// (frozenByDefault below checks the real default).
function seed() {
  const db = defaultDb();
  db.users = [user('usr_01', 'Alpha'), user('usr_02', 'Bravo'), user('usr_03', 'Charlie')];
  normalizeDb(db);
  db.settings.finance = { ...(db.settings.finance || {}), legacyTokensUsable: true };
  return db;
}
// A cleared purchase (money received and its $1-per-Token backing booked), standing in for a
// verified provider payment in these unit tests.
function fund(db, userId, cents) {
  return finance.creditBacked(db, { userId, amountCents: cents, type: 'payment_credit', fromAccount: 'provider:testpay:settled', fundingRef: 'test_payment_' + userId + '_' + db.ledger.length, note: 'Test purchase' });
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
  appendLedger(db, { legacySeed: true, userId: 'usr_01', amountCents: 500, type: 'test_credit' });
  assert.equal(db.ledger[1].sealV, 2, 'new entries use seal v2');
  assert.equal(verifySeals(db), null, 'old (v1) and new (v2) seals both verify');
})();

(function fundedNeedsFunding() {
  const db = seed();
  assert.throws(() => appendLedger(db, { legacySeed: true, userId: 'usr_01', amountCents: 100, type: 'admin_adjustment', pool: 'funded' }), /without a funding reference/, 'the ledger refuses funded Tokens without a source');
  assert.throws(() => finance.credit(db, { userId: 'usr_01', amountCents: 100, type: 'admin_adjustment', pool: 'funded' }), /verified funding reference/);
  assert.throws(() => appendLedger(db, { legacySeed: true, userId: 'usr_01', amountCents: 100, type: 'x', pool: 'cash' }), /unknown funding class/);
  assert.throws(() => finance.credit(db, { userId: 'usr_01', amountCents: 0, type: 'x' }), /non-positive/);
  assert.throws(() => finance.debit(db, { userId: 'usr_01', amountCents: 1.5, type: 'x' }), /non-positive|invalid/);
  assert.equal(userBalance(db, 'usr_01'), 0);
})();

(function frozenByDefault() {
  const db = normalizeDb(defaultDb());
  assert.equal(finance.legacyUsable(db), false, 'owner decision: legacy Tokens are frozen unless unfrozen');
  assert.equal(require('../lib/financeAdmin').settings(db).clearingDays, 0, 'owner decision: no purchase waiting period');
})();

(function spendingOrderKeepsPaidTokens() {
  const db = seed();
  appendLedger(db, { legacySeed: true, userId: 'usr_01', amountCents: 500, type: 'test_credit' });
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
  appendLedger(db, { legacySeed: true, userId: 'usr_01', amountCents: 50000, type: 'test_credit' });
  fund(db, 'usr_01', 2000);
  const w = finance.walletBreakdown(db, 'usr_01');
  assert.equal(w.total, 52000);
  assert.equal(w.cashStakeable, 2000, 'cash-stake capacity is the purchased part only');
})();

(function tokenMatchesAreLegacyOnly() {
  // Backed Tokens never enter a Token match (they play for Real Money in cash matches), so a
  // Token match can never turn backed value into free value or the other way round.
  const db = seed();
  appendLedger(db, { legacySeed: true, userId: 'usr_01', amountCents: 1000, type: 'test_credit' });
  fund(db, 'usr_01', 1000);
  appendLedger(db, { legacySeed: true, userId: 'usr_02', amountCents: 2000, type: 'test_credit' });
  const m = match(db, 'mat_refund', 1000);
  assert.deepEqual(finance.heldByPool(db, m.id, 'usr_01'), { promo: 1000, funded_pending: 0, funded: 0 }, 'only legacy Tokens are locked');
  _test.refund(db, m, 'Test cancel');
  assert.deepEqual(finance.poolBalances(db, 'usr_01'), { promo: 1000, funded_pending: 0, funded: 1000 }, 'a refund returns the same pools');
  assert.equal(_test.refund(db, m, 'again'), false, 'a second refund does nothing');
  assert.deepEqual(issueKeys(db), []);
  // A player with only backed Tokens cannot enter a Token match.
  const db2 = seed();
  fund(db2, 'usr_01', 1000);
  appendLedger(db2, { legacySeed: true, userId: 'usr_02', amountCents: 1000, type: 'test_credit' });
  assert.throws(() => match(db2, 'mat_x', 1000), (e) => e.code === 'INSUFFICIENT', 'backed Tokens are not used for Token matches');
})();

(function legacyPrizeStaysLegacy() {
  const db = seed();
  appendLedger(db, { legacySeed: true, userId: 'usr_01', amountCents: 1000, type: 'test_credit' });
  appendLedger(db, { legacySeed: true, userId: 'usr_02', amountCents: 1000, type: 'test_credit' });
  const m = match(db, 'mat_prize', 1000);
  _test.settle(db, m, 'usr_02', 'players', 'test');
  assert.deepEqual(finance.poolBalances(db, 'usr_02'), { promo: 1800, funded_pending: 0, funded: 0 }, 'legacy in, legacy out (minus the fee)');
  assert.equal(_test.settle(db, m, 'usr_02', 'players', 'again'), false, 'settles once');
  assert.deepEqual(issueKeys(db), []);
})();

(function decisionChangeNeverGoesNegative() {
  const db = seed();
  const owner = { id: 'usr_03' };
  appendLedger(db, { legacySeed: true, userId: 'usr_01', amountCents: 1000, type: 'test_credit' });
  appendLedger(db, { legacySeed: true, userId: 'usr_02', amountCents: 1000, type: 'test_credit' });
  const m = match(db, 'mat_change', 1000);
  _test.settle(db, m, 'usr_01', 'players', 'test');
  finance.debit(db, { userId: 'usr_01', amountCents: 1500, type: 'shop_purchase', note: 'spent most of the prize' });
  const r = _test.changeMatchDecision(db, owner, m, 'award_joiner', 'Wrong report');
  assert.ok(r.ok, JSON.stringify(r));
  assert.equal(finance.poolBalances(db, 'usr_01').promo, 0, 'what is left is taken back, never below zero');
  assert.equal(db.finance.receivables.find((x) => x.userId === 'usr_01').amountCents, 1500, 'the spent part is recorded as owed');
  assert.deepEqual(finance.poolBalances(db, 'usr_02'), { promo: 1800, funded_pending: 0, funded: 0 });
  assert.deepEqual(issueKeys(db).filter((k) => !k.startsWith('negative')), []);
})();

(function tipsKeepTheirClass() {
  const db = seed();
  appendLedger(db, { legacySeed: true, userId: 'usr_01', amountCents: 100, type: 'test_credit' });
  fund(db, 'usr_01', 1000);
  finance.transfer(db, { fromId: 'usr_01', toId: 'usr_02', amountCents: 300, outType: 'tip_sent', inType: 'tip_received', tipId: 'tip_1' });
  assert.deepEqual(finance.poolBalances(db, 'usr_02'), { promo: 100, funded_pending: 0, funded: 200 }, 'legacy arrives as legacy, backed as backed');
  assert.equal(journalLib.balance(db, 'player:usr_02:token_backing'), -200, 'the backing moved with the backed Tokens');
  assert.equal(journalLib.balance(db, 'player:usr_01:token_backing'), -800);
  assert.deepEqual(issueKeys(db), []);
})();

(function sealCoversTheFundingClass() {
  const db = seed();
  appendLedger(db, { legacySeed: true, userId: 'usr_01', amountCents: 1000, type: 'test_credit' });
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
  appendLedger(db, { legacySeed: true, userId: 'usr_01', amountCents: 100, type: 'gift_card_redeem', idemKey: 'giftcard:gft_1:usr_01' });
  assert.throws(() => appendLedger(db, { legacySeed: true, userId: 'usr_01', amountCents: 100, type: 'gift_card_redeem', idemKey: 'giftcard:gft_1:usr_01' }), (e) => e.code === 'DUPLICATE');
  assert.equal(userBalance(db, 'usr_01'), 100, 'a retried operation moves Tokens once');
})();

(function resealIsRefusedOncePaidTokensExist() {
  const db = seed();
  appendLedger(db, { legacySeed: true, userId: 'usr_01', amountCents: 100, type: 'test_credit' });
  assert.equal(security.resealAllowed(db), true, 'play money only: the owner can still accept the ledger');
  fund(db, 'usr_01', 100);
  assert.equal(security.resealAllowed(db), false);
  assert.throws(() => security.resealLedger(db), /cannot be accepted/);
})();

(function legacyRemovalCanBeUndone() {
  const db = seed();
  appendLedger(db, { legacySeed: true, userId: 'usr_01', amountCents: 300, type: 'test_credit' });
  fund(db, 'usr_01', 1000);
  const take = finance.debit(db, { userId: 'usr_01', amountCents: 300, type: 'admin_adjustment', order: ['promo'], note: 'Taken' });
  finance.reverseGroup(db, take.entries[0], { note: 'Undo' });
  assert.deepEqual(finance.poolBalances(db, 'usr_01'), { promo: 300, funded_pending: 0, funded: 1000 }, 'undoing a removal gives back the same pools');
  assert.equal(db.ledger.at(-1).type, 'legacy_restore');
  assert.deepEqual(issueKeys(db), []);
})();

(function noNewUnbackedTokens() {
  const db = seed();
  for (const type of ['admin_adjustment', 'promo_grant', 'giveaway_prize', 'tournament_prize', 'referral_reward', 'test_purchase_credit', 'gift_card_redeem'])
    assert.throws(() => appendLedger(db, { userId: 'usr_01', amountCents: 100, type }), (e) => e.code === 'UNBACKED', type + ' cannot create unbacked Tokens');
  assert.throws(() => finance.credit(db, { userId: 'usr_01', amountCents: 100, type: 'promo_grant' }), /unbacked/);
  assert.throws(() => finance.debit(db, { userId: 'usr_01', amountCents: 100, type: 'shop_purchase' }), (e) => e.code === 'INSUFFICIENT', 'a debit never goes below zero');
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

(function recoveryCodesWorkWhenTheSecretCannotBeRead() {
  // A restored backup without the old ledger key cannot decrypt the secret; the hashed
  // recovery codes need no secret and are the way back in.
  const u = { id: 'usr_y', username: 'y' };
  const t0 = Date.now();
  const { secret } = mfa.beginSetup(u);
  const first = mfa.confirmSetup(u, mfa.codeAt(secret, mfa.stepAt(t0)), t0);
  u.mfa.secret = 'AAAAAAAAAAAAAAAA.AAAAAAAAAAAAAAAAAAAAAA==.AAAA'; // sealed under another key
  const session = {};
  const r = mfa.verify(u, session, first.recovery[0], t0);
  assert.ok(r.ok, 'a recovery code still works: ' + JSON.stringify(r));
  assert.equal(r.how, 'recovery'); assert.equal(r.recoveryLeft, 7);
  assert.ok(mfa.fresh(session, 10, t0), 'and confirms the session');
  const totp = mfa.verify(u, {}, mfa.codeAt(secret, mfa.stepAt(t0) + 1), t0);
  assert.match(totp.error, /cannot be read.*recovery codes/, 'a phone code cannot be checked, and the owner is told to use a recovery code');
  assert.match(mfa.verify(u, {}, first.recovery[0], t0).error, /cannot be read/, 'once only');
  for (let i = 0; i < 5; i++) mfa.verify(u, {}, 'WRONG00000', t0);
  assert.match(mfa.verify(u, {}, first.recovery[1], t0).error, /Too many/, 'wrong codes are still limited, so recovery codes cannot be guessed');
  assert.ok(mfa.verify(u, {}, first.recovery[1], t0 + 16 * 60000).ok, 'and work again after the wait');
})();

(function testGStaffCannotCreateRealMoney() {
  const db = ownerSeed();
  const mod = db.users.find((u) => u.id === 'usr_08');
  assert.ok(/Only the owner/.test(fa.grant(db, mod, { kind: 'cash', recipientId: 'usr_01', amount: 100000, reason: 'Pay me' }).error), 'staff cannot grant Real Money');
  assert.ok(/Only the owner/.test(fa.grant(db, mod, { kind: 'funded_tokens', recipientId: 'usr_01', amount: 100000, reason: 'Pay me' }).error));
  assert.ok(/switched off/.test(fa.grant(db, owner(db), { kind: 'cash', recipientId: 'usr_01', amount: 100000, reason: 'Big prize' }).error), 'not even the owner while real money is off');
  assert.equal(fa.settings(db).tokensPerUsd, 1, 'owner decision: 1 Token = $1');
  assert.ok(/Not enough available business funds/.test(fa.grant(db, owner(db), { kind: 'funded_tokens', recipientId: 'usr_01', amount: 10, reason: 'Promo' }).error), 'test 20: a grant without business money is refused');
  assert.ok(/Unbacked Tokens no longer exist/.test(fa.grant(db, owner(db), { kind: 'promo_tokens', recipientId: 'usr_01', amount: 10, reason: 'Promo' }).error), 'there are no promotional grants');
  assert.equal(finance.poolBalances(db, 'usr_01').funded, 0);
  assert.equal(db.ledger.length, 0, 'nothing was written');
  assert.ok(/no grant budget/.test(fa.staffGrant(db, mod, db.users[0], 5, 'Event prize').error), 'staff without a funded budget cannot grant');
})();

(function grantsComeFromBusinessFunds() {
  const db = ownerSeed();
  db.settings.finance = { delayThresholdCents: 10000, delayHours: 24 };
  fundBusiness(db, 50);
  // $50 settled, nothing owed: up to $41.66 can be granted ($41.66 x 120% reserve <= $50).
  const small = fa.grant(db, owner(db), { kind: 'funded_tokens', recipientId: 'usr_01', amount: 20, reason: 'Funded promo' });
  assert.ok(small.ok, JSON.stringify(small));
  assert.equal(finance.poolBalances(db, 'usr_01').funded, 2000);
  assert.equal(journalLib.balance(db, 'player:usr_01:token_backing'), -2000, '$20 of business money now backs the 20 Tokens');
  assert.ok(/Not enough available business funds/.test(fa.grant(db, owner(db), { kind: 'funded_tokens', recipientId: 'usr_02', amount: 40, reason: 'Too big' }).error), 'cannot grant more than the business can back');
  assert.deepEqual(issueKeys(db), [], 'funded grants carry their funding reference and backing');
  // A big one ($100 or more) waits 24 hours, its money is set aside at once, and it can be cancelled.
  fundBusiness(db, 1000);
  const big = fa.grant(db, owner(db), { kind: 'funded_tokens', recipientId: 'usr_02', amount: 200, reason: 'Season prize' });
  assert.equal(big.grant.status, 'waiting');
  assert.equal(finance.poolBalances(db, 'usr_02').funded, 0, 'nothing is paid while it waits');
  assert.equal(require('../lib/economy').reservedLeft(db, 'grant:' + big.grant.id), 20000, 'the money is set aside while it waits');
  assert.equal(fa.runDueActions(db), false, 'not before its time');
  assert.equal(fa.runDueActions(db, Date.now() + 25 * 3600000), true);
  assert.equal(finance.poolBalances(db, 'usr_02').funded, 20000, 'paid after the delay');
  const again = fa.grant(db, owner(db), { kind: 'funded_tokens', recipientId: 'usr_03', amount: 200, reason: 'Second prize' });
  const action = fa.ensure(db).pendingActions.find((a) => a.grantId === again.grant.id);
  assert.ok(fa.cancelPending(db, owner(db), action.id, 'Changed my mind').ok);
  assert.equal(require('../lib/economy').reservedLeft(db, 'grant:' + again.grant.id), 0, 'cancelling returns the money');
  fa.runDueActions(db, Date.now() + 25 * 3600000);
  assert.equal(finance.poolBalances(db, 'usr_03').funded, 0, 'a cancelled grant never runs');
  assert.deepEqual(issueKeys(db).filter((k) => !k.startsWith('fast_gain')), []);
})();

(function settingsAndLaunchSwitch() {
  const db = ownerSeed();
  assert.ok(/cannot be above/.test(fa.saveSettings(db, owner(db), { withdrawMinCents: '200', withdrawMaxCents: '100' }).error));
  assert.ok(/between/.test(fa.saveSettings(db, owner(db), { withdrawMinCents: '-5' }).error));
  assert.ok(/fixed: 1 Token = \$1/.test(fa.saveSettings(db, owner(db), { tokensPerUsd: '10' }).error), 'the Token price cannot change');
  assert.ok(fa.saveSettings(db, owner(db), { withdrawMinCents: '20', withdrawMaxCents: '100' }).ok);
  assert.equal(fa.settings(db).withdrawMinCents, 2000);
  assert.ok(/cannot be switched on/.test(fa.saveSettings(db, owner(db), { realMoneyEnabled: '1' }).error), 'real money stays off until every launch condition is met');
  assert.equal(fa.realMoneyActive(db), false);
  assert.ok(fa.saveSettings(db, owner(db), { purchaseFeeMode: 'absorb', providerFeeName: 'testpay', providerFeePercent: '3', providerFeeFixed: '0.30' }).ok);
  assert.deepEqual(fa.settings(db).providerFees.testpay, { percentBps: 300, fixedCents: 30 });
  // Purchase costs beyond the provider fee (for the margin estimates), stored as exact integers.
  assert.ok(fa.saveSettings(db, owner(db), { providerFeeName: 'nowpayments', providerFeePercent: '5', providerFeeFixed: '0', providerMethodPercent: '2.5', providerFxPercent: '1', providerSettlementFixed: '0.10', refundLossPercent: '1.5', businessTaxPercent: '23' }).ok);
  assert.deepEqual(fa.settings(db).providerFees.nowpayments, { percentBps: 500, fixedCents: 0, methodBps: 250, fxBps: 100, settlementCents: 10 });
  assert.equal(fa.settings(db).refundLossBps, 150); assert.equal(fa.settings(db).businessTaxBps, 2300);
  assert.ok(/Business tax/.test(fa.saveSettings(db, owner(db), { businessTaxPercent: '80' }).error));
  // Withdrawal minimum floor: $20 (owner decision).
  assert.ok(/between|below|at least/i.test(fa.saveSettings(db, owner(db), { withdrawMinCents: '10' }).error || ''), 'the $20 withdrawal minimum cannot be lowered');
  assert.ok(db.auditLog.filter((a) => a.action === 'finance_settings_updated').length >= 2, 'every settings change is in the audit history');
})();

// Token sales open on their own (before cash play), but only with a LIVE provider (no manual
// approval tick since October 2026: the provider's own live credentials are the gate), PostgreSQL, Cloudflare countries, an allowed country and the owner's two-step codes.
(function tokenSalesNeedEveryCondition() {
  const db = ownerSeed();
  const keys = ['NOWPAYMENTS_API_KEY', 'NOWPAYMENTS_IPN_SECRET', 'NOWPAYMENTS_BTC_ADDRESS', 'NOWPAYMENTS_USDT_ADDRESS', 'PUBLIC_URL', 'NOWPAYMENTS_PUBLIC', 'NOWPAYMENTS_OWNER_TEST', 'TESTPAY_WEBHOOK_SECRET', 'TRUST_PROXY', 'CF_EDGE_SECRET'];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  const fstore = require('../lib/financeStore'), realStatus = fstore.status;
  const open = () => fa.tokenSalesChecklist(db).filter((c) => !c.ok).map((c) => c.key);
  try {
    assert.equal(fa.tokenSalesActive(db), false, 'off by default');
    assert.deepEqual(open(), ['provider', 'countries', 'edge', 'storage', 'mfa']);
    assert.equal(typeof fa.recordProviderApproval, 'undefined', 'the written-approval button is gone');
    assert.ok(/cannot be switched on/.test(fa.saveSettings(db, owner(db), { tokenSalesEnabled: '1' }).error), 'the switch is refused while conditions are open');
    // A test provider never counts as live.
    Object.assign(process.env, { TESTPAY_WEBHOOK_SECRET: 't'.repeat(24) });
    assert.ok(open().includes('provider'), 'the test provider is not a live provider');
    delete process.env.TESTPAY_WEBHOOK_SECRET;
    // NOWPayments (the only payment provider) in public mode is live; its payout wallets are then a condition.
    Object.assign(process.env, { NOWPAYMENTS_API_KEY: 'k'.repeat(24), NOWPAYMENTS_IPN_SECRET: 's'.repeat(24), PUBLIC_URL: 'https://tokenblox.example', NOWPAYMENTS_PUBLIC: '1' });
    assert.ok(!open().includes('provider'), 'a provider with live credentials counts (NOWPayments, public mode)');
    assert.ok(open().includes('nowpayments_wallets'), 'with NOWPayments live, its payout wallets must be set');
    Object.assign(process.env, { NOWPAYMENTS_BTC_ADDRESS: '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa', NOWPAYMENTS_USDT_ADDRESS: '0xdAC17F958D2ee523a2206206994597C13D831ec7' });
    assert.ok(!open().includes('nowpayments_wallets'), 'valid payout wallets satisfy it');
    db.settings.countries = { byCountry: { IL: { token_purchase: true } } };
    Object.assign(process.env, { TRUST_PROXY: 'cloudflare', CF_EDGE_SECRET: 'e'.repeat(32) });
    owner(db).mfa = { enabledAt: new Date().toISOString(), secret: 'x' };
    assert.deepEqual(open(), ['storage'], 'only PostgreSQL is left');
    fstore.status = () => ({ enabled: true, ok: true });
    assert.deepEqual(open(), []);
    assert.equal(fa.tokenSalesActive(db), false, 'still off until the owner switches it on');
    assert.ok(fa.saveSettings(db, owner(db), { tokenSalesEnabled: '1' }).ok);
    assert.equal(fa.tokenSalesActive(db), true, 'Token sales are on');
    assert.equal(fa.realMoneyActive(db), false, 'cash-prize matches and withdrawals stay off');
    db.settings.finance.emergencyPause = true;
    assert.equal(fa.tokenSalesActive(db), false, 'the emergency pause stops sales');
    db.settings.finance.emergencyPause = false;
    fstore.status = () => ({ enabled: true, ok: false });
    assert.equal(fa.tokenSalesActive(db), false, 'a finance database that is down stops sales');
  } finally {
    fstore.status = realStatus;
    for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  }
})();

(function staffGrantsUsePrefundedBudgets() {
  const db = ownerSeed();
  const mod = db.users.find((u) => u.id === 'usr_08');
  assert.ok(fa.setStaffBudget(db, owner(db), mod, 50, 100).ok);
  assert.ok(/Not enough available business funds/.test(fa.fundStaffBudget(db, owner(db), mod, 30, 'Event budget').error), 'a staff budget needs business money');
  fundBusiness(db, 100);
  assert.ok(fa.fundStaffBudget(db, owner(db), mod, 30, 'Event budget').ok);
  assert.ok(fa.staffGrant(db, mod, db.users[0], 20, 'Event prize').ok);
  assert.equal(finance.poolBalances(db, 'usr_01').funded, 2000, 'backed Tokens from the funded budget');
  assert.ok(/Only \$10.00 is set aside/.test(fa.staffGrant(db, mod, db.users[1], 15, 'Too much').error), 'never more than the budget holds');
  assert.ok(/daily grant limit/.test(fa.staffGrant(db, mod, db.users[1], 40, 'Over the cap').error) || /at most/.test(fa.staffGrant(db, mod, db.users[1], 40, 'Over the cap').error));
  assert.ok(fa.defundStaffBudget(db, owner(db), mod, 'Event over').ok);
  assert.ok(/Only \$0.00 is set aside/.test(fa.staffGrant(db, mod, db.users[1], 5, 'After').error), 'a returned budget is empty');
  assert.deepEqual(issueKeys(db), []);
})();


// ---------------- F4: payments, paid gift cards, refunds and chargebacks ----------------
const crypto = require('crypto');
const payments = require('../lib/payments');
const giftcards = require('../lib/giftcards');

function shopDb() {
  const db = ownerSeed();
  db.settings.finance = { ...db.settings.finance, clearingDays: 7 }; // an owner-chosen extra wait, to test the clearing path
  // 1 Token = $1: $5 = 5 Tokens (500 units); $10 = 10 Tokens + a 1 Token bonus (backed by TokenBlox when it can).
  db.settings.finance.packages = [{ id: 'pkg_5', priceCents: 729, tokens: 500, bonusTokens: 0, active: true }, { id: 'pkg_10', priceCents: 1000, tokens: 1000, bonusTokens: 100, active: true }];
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
  // Owner pricing (October 2026): 1 Token = $1 of value, at least 5 Tokens, any price at or above the Tokens' value.
  assert.ok(/cannot cost less/.test(payments.setPackages(db, owner(db), [{ price: '10', tokens: '11' }]).error), 'a package cannot hide unbacked Tokens as purchased');
  assert.ok(/smallest package is 5 Tokens/.test(payments.setPackages(db, owner(db), [{ price: '4', tokens: '4' }]).error), 'fewer than 5 Tokens is refused');
  assert.ok(/cannot cost less/.test(payments.setPackages(db, owner(db), [{ price: '4.99', tokens: '5' }]).error), '5 Tokens cannot cost less than $5');
  assert.ok(payments.setPackages(db, owner(db), [{ price: '5.99', tokens: '5' }]).ok, 'the owner sets the price of 5 Tokens (no fixed price)');
  assert.ok(payments.setPackages(db, owner(db), [{ price: '7.29', tokens: '5', bonus: '1' }, { price: '10', tokens: '10' }]).ok);
  assert.equal(payments.packageFeeCents(db, payments.packages(db)[0]), 229, 'the $2.29 above the Tokens value is shown as the fee');
  // An old package that breaks the rules stays listed for the owner but is never sold.
  db.settings.finance.packages.push({ id: 'pkg_old1', priceCents: 100, tokens: 100, bonusTokens: 0, active: true });
  assert.ok(!payments.forSale(db).some((p) => p.id === 'pkg_old1'));
  assert.ok(/not available/.test(payments.createOrder(db, db.users[0], { packageId: 'pkg_old1', providerName: 'testpay', termsVersion: 't' }).error), 'an old 1-Token package cannot be bought');
  db.settings.finance.packages.pop();
  assert.ok(/not on sale/.test(payments.createOrder(db, db.users[0], { packageId: 'pkg_nope', providerName: 'testpay', termsVersion: 't' }).error));
  assert.ok(/terms/.test(payments.createOrder(db, db.users[0], { packageId: payments.packages(db)[0].id, providerName: 'testpay' }).error));
  assert.ok(/not available/.test(payments.createOrder(db, db.users[0], { packageId: payments.packages(db)[0].id, providerName: 'paypal', termsVersion: 't' }).error), 'an unknown provider is refused');
})();

// The owner's five packages (October 2026): each saves, reloads, sells for its own price, backs
// exactly $1 per Token, books the rest as markup, and refunds and chargebacks reverse both.
const OWNER_PACKAGES = [[5, '5.99'], [10, '12.99'], [20, '23.99'], [50, '56.99'], [100, '110.99']];
(function ownerFivePackages() {
  const db = shopDb();
  const r = payments.setPackages(db, owner(db), OWNER_PACKAGES.map(([tokens, price]) => ({ id: 'pkg_' + tokens, price, tokens: String(tokens), bonus: '0', active: true })));
  assert.ok(r.ok, 'all five packages save: ' + r.error);
  const saved = JSON.parse(JSON.stringify(db.settings.finance.packages)); // as stored in db.json
  assert.deepEqual(saved.map((p) => [p.tokens, p.priceCents, p.active]), [[500, 599, true], [1000, 1299, true], [2000, 2399, true], [5000, 5699, true], [10000, 11099, true]], 'saved exactly');
  // Saving the same rows again (what the Admin form sends after a reload) changes nothing.
  assert.ok(payments.setPackages(db, owner(db), saved.map((p) => ({ id: p.id, price: String(p.priceCents / 100), tokens: String(p.tokens / 100), bonus: '0', active: true }))).ok);
  assert.deepEqual(db.settings.finance.packages, saved, 'a reload and save keeps every value');
  assert.equal(payments.forSale(db).length, 5, 'all five are on sale');
  const buyers = ['usr_01', 'usr_02', 'usr_03', 'usr_08', 'usr_01'];
  const orders = OWNER_PACKAGES.map(([tokens, price], i) => {
    const before = finance.poolBalances(db, buyers[i]);
    const o = order(db, buyers[i], 'pkg_' + tokens);
    assert.equal(o.priceCents, Math.round(Number(price) * 100), tokens + ' Tokens cost $' + price);
    assert.equal(o.tokens, tokens * 100);
    ok200(webhook(db, { type: 'captured', orderId: o.id, txnId: 'tx_pkg_' + tokens, amountCents: o.totalCents }));
    const after = finance.poolBalances(db, buyers[i]);
    assert.equal(after.funded + after.funded_pending - before.funded - before.funded_pending, tokens * 100, tokens + ' Tokens credited, once');
    const stored = db.finance.orders.find((x) => x.id === o.id);
    assert.equal(stored.backingCents, tokens * 100, '$1 per Token backs the ' + tokens + ' Tokens');
    assert.equal(stored.markupCents, o.priceCents - tokens * 100, 'the rest of the ' + tokens + '-Token price is markup');
    ok200(webhook(db, { type: 'captured', orderId: o.id, txnId: 'tx_pkg_' + tokens, amountCents: o.totalCents })); // retry
    return stored;
  });
  assert.equal(journalLib.balance(db, 'revenue:token_markup'), -(99 + 299 + 399 + 699 + 1099), 'markup: $0.99 + $2.99 + $3.99 + $6.99 + $10.99');
  assert.equal(orders.reduce((t, o) => t + o.backingCents, 0), 18500, '185 Tokens, $185 of backing');
  const before20 = finance.poolBalances(db, 'usr_03').funded + finance.poolBalances(db, 'usr_03').funded_pending;
  webhook(db, { type: 'captured', orderId: orders[2].id, txnId: 'tx_pkg_20_other', amountCents: 2000 }); // a different payment at the bare Token value
  assert.equal(finance.poolBalances(db, 'usr_03').funded + finance.poolBalances(db, 'usr_03').funded_pending, before20, 'a second or wrong payment never credits again');
  // Refund the 10-Token order and charge back the 50-Token order: Tokens, backing and markup go back.
  ok200(webhook(db, { type: 'refunded', orderId: orders[1].id, amountCents: orders[1].totalCents }));
  ok200(webhook(db, { type: 'chargeback', orderId: orders[3].id, amountCents: orders[3].totalCents, feeCents: 1500 }));
  ok200(webhook(db, { type: 'refunded', orderId: orders[1].id, amountCents: orders[1].totalCents })); // retry
  assert.equal(db.finance.orders.find((x) => x.id === orders[1].id).status, 'refunded');
  assert.equal(db.finance.orders.find((x) => x.id === orders[3].id).status, 'charged_back');
  assert.equal(journalLib.balance(db, 'revenue:token_markup'), -(99 + 399 + 1099), 'the refunded and charged-back markup is reversed');
  assert.equal(finance.poolBalances(db, 'usr_02').funded + finance.poolBalances(db, 'usr_02').funded_pending, 0, 'refunded Tokens are taken back');
  assert.equal(finance.poolBalances(db, 'usr_08').funded + finance.poolBalances(db, 'usr_08').funded_pending, 0, 'charged-back Tokens are taken back');
  assert.equal(journalLib.balance(db, 'expense:chargebacks'), 1500, 'the chargeback fee is TokenBlox\'s cost');
  assert.deepEqual(require('../lib/economy').backingIssues(db), [], 'every remaining Token is backed');
  assert.deepEqual(journalLib.verify(db), []);
  assert.deepEqual(finIssues(db), []);
})();

(function forgedAndReplayedWebhooksDoNothing() {
  const db = shopDb();
  const o = order(db, 'usr_01');
  assert.equal(webhook(db, { type: 'captured', orderId: o.id, txnId: 'tx_1', amountCents: 729 }, { secret: 'wrong-secret-0000000000' }).status, 401, 'a forged signature is refused');
  assert.equal(webhook(db, { type: 'captured', orderId: o.id, txnId: 'tx_1', amountCents: 729 }, { t: Math.floor(Date.now() / 1000) - 3600 }).status, 401, 'an old (replayed) signature is refused');
  assert.equal(userBalance(db, 'usr_01'), 0);
  const raw = JSON.stringify({ id: 'evt_fixed_1', type: 'captured', orderId: o.id, txnId: 'tx_1', amountCents: 729, currency: 'USD' });
  const t = Math.floor(Date.now() / 1000), sig = crypto.createHmac('sha256', process.env.TESTPAY_WEBHOOK_SECRET).update(t + '.' + raw).digest('hex');
  const h = { 'x-testpay-signature': 't=' + t + ',v1=' + sig };
  ok200(payments.receiveWebhook(db, 'testpay', raw, h));
  assert.equal(payments.receiveWebhook(db, 'testpay', raw, h).message, 'Already processed.', 'the same event twice is processed once');
  ok200(webhook(db, { type: 'captured', orderId: o.id, txnId: 'tx_1', amountCents: 729 }));
  assert.deepEqual(finance.poolBalances(db, 'usr_01'), { promo: 0, funded_pending: 500, funded: 0 }, 'credited exactly once, as clearing');
  assert.deepEqual(finIssues(db), []);
})();

(function tamperedAmountsAndReusedTransactions() {
  const db = shopDb();
  const o = order(db, 'usr_01');
  webhook(db, { type: 'captured', orderId: o.id, txnId: 'tx_9', amountCents: 1 });
  assert.equal(o.status, 'created', 'a payment of the wrong amount does not complete the order');
  webhook(db, { type: 'captured', orderId: o.id, txnId: 'tx_9', amountCents: 729, currency: 'EUR' });
  assert.equal(o.status, 'created', 'a payment in another currency does not complete the order');
  webhook(db, { type: 'captured', orderId: o.id, txnId: 'tx_9', amountCents: 729 });
  const o2 = order(db, 'usr_02');
  webhook(db, { type: 'captured', orderId: o2.id, txnId: 'tx_9', amountCents: 729 });
  assert.equal(o2.status, 'created', 'one provider transaction can pay for one order only');
  webhook(db, { type: 'refunded', orderId: 'ord_0000000000000000', amountCents: 729 });
  assert.equal(userBalance(db, 'usr_02'), 0);
})();

(function clearingMakesPurchasedTokensFunded() {
  const db = shopDb();
  const o = order(db, 'usr_01', 'pkg_10');
  webhook(db, { type: 'captured', orderId: o.id, txnId: 'tx_c1', amountCents: 1000 });
  assert.deepEqual(finance.poolBalances(db, 'usr_01'), { promo: 0, funded_pending: 1000, funded: 0 }, 'no bonus without business money to back it');
  assert.ok(o.bonusSkipped, 'the order records why the bonus was skipped');
  webhook(db, { type: 'settled', orderId: o.id, amountCents: 1000, feeCents: 59 });
  assert.equal(payments.clearDue(db), false, 'not before the clearing window');
  assert.equal(payments.clearDue(db, Date.now() + 8 * 86400000), true);
  assert.deepEqual(finance.poolBalances(db, 'usr_01'), { promo: 0, funded_pending: 0, funded: 1000 });
  assert.equal(o.status, 'cleared');
  assert.equal(journalLib.balance(db, 'expense:provider_fees'), 59);
  assert.equal(journalLib.balance(db, 'player:usr_01:token_backing'), -1000, 'the $10 is a liability, not profit');
  assert.deepEqual(finIssues(db), []);
})();

(function fundedBonus() {
  const db = shopDb();
  // The $10 purchase itself is still clearing, so it adds $12 + $1 to what must be held before
  // TokenBlox can back a bonus: the business needs its own settled money.
  fundBusiness(db, 20);
  const o = order(db, 'usr_01', 'pkg_10');
  webhook(db, { type: 'captured', orderId: o.id, txnId: 'tx_b1', amountCents: 1000 });
  assert.deepEqual(finance.poolBalances(db, 'usr_01'), { promo: 0, funded_pending: 0, funded: 1100 }, 'business money covers the purchase, so the Tokens are usable at once, and the bonus is backed by TokenBlox');
  assert.equal(journalLib.balance(db, 'player:usr_01:token_backing'), -1100);
  assert.equal(journalLib.balance(db, 'expense:purchase_bonus'), 100);
  assert.deepEqual(finIssues(db), []);
})();

(function testCPurchasedTokensAreNotCash() {
  const db = shopDb();
  const o = order(db, 'usr_01');
  webhook(db, { type: 'captured', orderId: o.id, txnId: 'tx_tc', amountCents: 729 });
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
  webhook(db, { type: 'captured', orderId: o.id, txnId: 'tx_cb', amountCents: 729 });
  webhook(db, { type: 'settled', orderId: o.id, amountCents: 729, feeCents: 30 });
  payments.clearDue(db, Date.now() + 8 * 86400000);
  // Alpha spends the 5 Tokens in the shop: TokenBlox earned $5.
  const shopLib = require('../lib/shop');
  const item = shopLib.ITEMS.find((i) => !i.hidden && shopLib.onSale(i) && shopLib.priceFor(i).priceCents <= 500);
  const bought = shopLib.buyItem(db, db.users[0], item.type, item.id);
  assert.ok(bought.ok, JSON.stringify(bought));
  webhook(db, { type: 'dispute_opened', orderId: o.id, amountCents: 729 });
  assert.ok(payments.onHold(db, 'usr_01'), 'a dispute puts the account on hold');
  webhook(db, { type: 'chargeback', orderId: o.id, amountCents: 729, feeCents: 1500 });
  assert.equal(o.status, 'charged_back');
  assert.deepEqual(finance.poolBalances(db, 'usr_01'), { promo: 0, funded_pending: 0, funded: 0 }, 'no negative balance is created');
  const exp = db.finance.exposures.find((x) => x.orderId === o.id);
  assert.ok(exp && exp.tokens > 0, 'what was already spent is recorded as exposure');
  assert.ok(journalLib.balance(db, 'expense:chargeback_losses') > 0, 'test 29: the spent part becomes a chargeback loss');
  assert.ok(journalLib.balance(db, 'player:usr_01:token_backing') <= 0, 'the backing never flips');
  assert.ok(db.finance.riskFlags.some((f) => f.userId === 'usr_01' && f.type === 'chargeback'));
  assert.equal(journalLib.balance(db, 'expense:chargebacks'), 1500);
  assert.deepEqual(finIssues(db), [], 'the ledger and journal stay consistent');
})();

(function testFAndHPaidGiftCards() {
  const db = shopDb();
  const o = order(db, 'usr_01', 'pkg_5', 'giftcard');
  webhook(db, { type: 'captured', orderId: o.id, txnId: 'tx_gc', amountCents: 729 });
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
  assert.ok(/business money/.test(giftcards.addExtraValue(db, owner(db), card, 10, { acknowledged: true, reason: 'Apology for an outage', mfaFresh: true }).error), 'test 22: extra value needs business money');
  fundBusiness(db, 20); // the unredeemed $5 card and the extra $5 both need the reserve behind them
  assert.ok(giftcards.addExtraValue(db, owner(db), card, 10, { acknowledged: true, reason: 'Apology for an outage', mfaFresh: true }).ok);
  assert.equal(card.extraCents, 500, '$5 card raised to 10 Tokens: 5 extra, backed by $5 of business money');
  assert.equal(card.overrides[0].paidCents, 729, 'the override records what was paid (5 Tokens for $7.29)');
  // Test F: one redemption only.
  assert.ok(giftcards.redeemGiftCard(db, db.users[1], code).transaction);
  assert.ok(giftcards.redeemGiftCard(db, db.users[1], code).error, 'the same player cannot redeem twice');
  assert.ok(giftcards.redeemGiftCard(db, db.users[2], code).error, 'nobody else can redeem it again');
  assert.deepEqual(finance.poolBalances(db, 'usr_02'), { promo: 0, funded_pending: 500, funded: 500 }, 'paid part follows the payment; the extra is backed by TokenBlox');
  webhook(db, { type: 'settled', orderId: o.id, amountCents: 729 });
  payments.clearDue(db, Date.now() + 8 * 86400000);
  assert.deepEqual(finance.poolBalances(db, 'usr_02'), { promo: 0, funded_pending: 0, funded: 1000 }, 'the redeemer’s Tokens clear with the order');
  assert.deepEqual(finIssues(db), []);
})();

(function forgedPurchaseCreditAndJournalTamperingAreFound() {
  const db = shopDb();
  finance.credit(db, { userId: 'usr_01', amountCents: 999900, type: 'payment_credit', pool: 'funded', fundingRef: 'order:ord_doesnotexist0000' });
  assert.ok(issueKeys(db).some((k) => k.startsWith('credit_without_payment:')), 'paid Tokens without a captured payment are flagged');
  const db2 = shopDb();
  const o = order(db2, 'usr_01');
  webhook(db2, { type: 'captured', orderId: o.id, txnId: 'tx_j', amountCents: 729 });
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
  appendLedger(db, { legacySeed: true, userId: 'usr_01', amountCents: 100000, type: 'test_credit' });
  const r = createMatch(db, db.users[0], { mode: '1v1', region: 'EU', ruleset: 'Standard', firstTo: 5, prizeType: 'cash', cashEntryDollars: '5' }, { testCash: true });
  assert.ok(/promotional Tokens can’t be used/.test(r.error || ''), 'test A: 1,000 free Tokens cannot enter a cash match');
  const fromRequest = createMatch(db, db.users[0], { mode: '1v1', region: 'EU', ruleset: 'Standard', firstTo: 5, prizeType: 'cash', cashEntryDollars: '5', _testCash: '1', testCash: '1' });
  assert.ok(/not available/.test(fromRequest.error || ''), 'the test switch can never come from a request');
  assert.equal(db.matches.length, 0);
})();

(function clearingTokensCannotStakeCash() {
  const db = cashDb();
  const o = order(db, 'usr_01');
  webhook(db, { type: 'captured', orderId: o.id, txnId: 'tx_pend', amountCents: 729 });
  assert.ok(/Pending, legacy and promotional Tokens/.test(cash.stakeProblem(db, db.users[0], 500, { testOverride: true })), 'Tokens still clearing cannot back a cash stake');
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
  assert.equal(finance.poolBalances(db, 'usr_01').funded, 500, 'purchased Tokens come back as purchased Tokens');
  assert.equal(cash.cashBalances(db, 'usr_01').available, 0, 'and never as Real Money');
  cash.refundCash(db, m);
  assert.equal(finance.poolBalances(db, 'usr_01').funded, 500, 'refunds once');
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

(function payoutConfirmationsMustMatchExactly() {
  const db = cashDb();
  giveCash(db, 'usr_01', 2500);
  const w = cash.requestWithdrawal(db, db.users[0], 2500, { testOverride: true }).withdrawal;
  assert.deepEqual([w.tokenbloxFeeCents, w.payoutCents], [325, 2175], '$25: fee $2 + 5% = $3.25, paid out $21.75');
  cash.markProcessing(db, w);
  w.payoutRef = 'po_ref_1'; // what the payout provider answered when we sent it
  const send = (body, id) => { const raw = JSON.stringify({ id, currency: 'USD', ...body }); const t = Math.floor(Date.now() / 1000), sig = crypto.createHmac('sha256', process.env.TESTPAY_WEBHOOK_SECRET).update(t + '.' + raw).digest('hex'); return payments.receiveWebhook(db, 'testpay', raw, { 'x-testpay-signature': 't=' + t + ',v1=' + sig }); };
  send({ type: 'payout.paid', orderId: w.id, txnId: 'po_other', amountCents: w.payoutCents }, 'evt_po_a');
  send({ type: 'payout.paid', orderId: w.id, txnId: 'po_ref_1', amountCents: 9999 }, 'evt_po_b');
  send({ type: 'payout.paid', orderId: w.id, txnId: 'po_ref_1', amountCents: w.payoutCents, currency: 'EUR' }, 'evt_po_c');
  send({ type: 'payout.paid', orderId: w.id, txnId: 'po_ref_1', amountCents: w.payoutCents, destinationId: 'dest_attacker' }, 'evt_po_d');
  assert.equal(w.status, 'processing', 'a confirmation with a wrong reference, amount, currency or destination does nothing');
  ok200(send({ type: 'payout.failed', orderId: w.id, txnId: 'po_ref_1', amountCents: w.payoutCents }, 'evt_po_1'));
  assert.equal(w.status, 'failed');
  assert.equal(cash.cashBalances(db, 'usr_01').available, 2500, 'the money is back, once');
  assert.equal(send({ type: 'payout.failed', orderId: w.id, txnId: 'po_ref_1', amountCents: w.payoutCents }, 'evt_po_1').message, 'Already processed.', 'test 33: a replayed payout event does nothing');
  assert.equal(cash.cashBalances(db, 'usr_01').available, 2500);
  assert.deepEqual(cashIssues(db), []);
})();

(function testBMillionFreeTokensThroughAlts() {
  const db = cashDb();
  for (const uid of ['usr_01', 'usr_02', 'usr_03']) appendLedger(db, { legacySeed: true, userId: uid, amountCents: 100000000, type: 'admin_adjustment', note: 'free' });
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
  // The balance correction page (with its appeal, sent to /support) and Kinguin's webhook stay open too.
  for (const path of ['/wallet', '/wallet/withdraw', '/wallet/withdrawals/wdr_0123456789abcdef/cancel', '/wallet/payout-method', '/wallet/adjustments/adj_0123456789abcdef', '/terms/money/withdrawals/accept', '/support', '/terms', '/login', '/api/kinguin/webhook']) assert.ok(countries.siteAllowedPath(path), path + ' stays reachable in a blocked country');
  assert.ok(!countries.siteAllowedPath('/matches'));
  // Only the wallet page and the withdrawal steps: tips, gift card redeem and buying stay closed.
  for (const path of ['/wallet/tip', '/wallet/redeem', '/wallet/buy', '/wallet/token-request', '/wallet/verify', '/wallet/orders/ord_0123456789abcdef', '/wallet/orders/ord_0123456789abcdef/pay', '/walletXYZ', '/wallet/withdrawX', '/wallet/',
    '/wallet/adjustments/adj_0123', '/wallet/adjustments/adj_0123456789ABCDEF', '/wallet/adjustments/adj_0123456789abcdef/x', '/wallet/adjustments/', '/api/kinguin/webhookX', '/api/kinguin/other']) assert.ok(!countries.siteAllowedPath(path), path + ' is closed in a blocked country');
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
  assert.equal(o.grossPaymentsCents, 1729, 'gross payments = verified orders ($10 + 5 Tokens for $7.29)');
  assert.equal(o.tokensPurchased, 1500);
  assert.equal(o.cashWinningsCents, 900);
  assert.equal(o.cashMatchFeesCents, 100);
  // Owed: Alpha's $9 prize (on hold) + the $5 of purchased Tokens Alpha did not stake.
  assert.equal(o.liabilitiesCents, 1400);
  assert.equal(o.assetsCents, 1729);
  assert.equal(o.estimatedProfitCents, 329, 'profit = the $2.29 above the Tokens value + the $1 match fee; the backing never is');
  assert.ok(o.estimatedProfitCents <= o.assetsCents - o.liabilitiesCents, 'customer money is never counted as profit');
  assert.equal(o.criticalIssues, 0);
  const p = A.playerFinance(db, db.users[0]);
  assert.equal(p.purchasesCents, 1000);
  assert.equal(p.winningsCents, 900);
  const credit = db.ledger.find((e) => e.userId === 'usr_01' && e.type === 'payment_credit');
  assert.ok(/^Payment ord_/.test(A.originOf(db, credit)), 'every credit shows its origin');
  const s = A.series(db, A.range({ range: '7d' }));
  assert.equal(Object.values(s.purchases).reduce((x, y) => x + y, 0), 1729);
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


// ---------------- Two-step code window: 30 minutes ----------------
(function mfaWindowThirtyMinutes() {
  const fa = require('../lib/financeAdmin');
  assert.equal(fa.settings(normalizeDb(defaultDb())).mfaWindowMinutes, 30, 'a new site keeps finance changes open 30 minutes after a code');
  const old = defaultDb();
  delete old.settings.mfaWindow30;
  old.settings.finance = { ...(old.settings.finance || {}), mfaWindowMinutes: 10 };
  normalizeDb(old);
  assert.equal(fa.settings(old).mfaWindowMinutes, 30, 'a window still on the old 10-minute default moves to 30');
  old.settings.finance.mfaWindowMinutes = 15;
  normalizeDb(old);
  assert.equal(fa.settings(old).mfaWindowMinutes, 15, 'a window the owner chose later is kept');
  const mine = defaultDb();
  delete mine.settings.mfaWindow30;
  mine.settings.finance = { ...(mine.settings.finance || {}), mfaWindowMinutes: 5 };
  assert.equal(fa.settings(normalizeDb(mine)).mfaWindowMinutes, 5, 'an owner-chosen window other than the old default is never changed');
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
  db.settings.finance = { packages: [{ id: 'pkg_5', priceCents: 599, tokens: 500, bonusTokens: 0, active: true }] };
  const s = fa.settings(db);
  assert.deepEqual([s.tokensPerUsd, s.withdrawMinCents, s.withdrawMaxCents, s.withdrawPerDayCount, s.withdrawPerDayCents, s.withdrawPerWeekCents, s.withdrawPerMonthCents, s.withdrawMaxPending, s.destinationCooldownMinutes, s.clearingDays, s.winnerHoldDays, s.cashFeePercent, s.withdrawFeeFixedCents, s.withdrawFeePercent, s.reserveMinPercent, s.chargebackReservePercent, s.delayThresholdCents, s.delayHours],
    [1, 2000, 10000, 1, 10000, 30000, 100000, 1, 10, 0, 3, 10, 200, 5, 120, 10, 10000, 24], 'every setting matches the owner decisions');
  // Player A and B each buy 5 Tokens for $5.99: $5 backs the Tokens, $0.99 is TokenBlox's.

  for (const uid of ['usr_01', 'usr_02']) {
    const o = payments.createOrder(db, db.users.find((u) => u.id === uid), { packageId: 'pkg_5', providerName: 'testpay', termsVersion: 't' }).order;
    webhook(db, { type: 'captured', orderId: o.id, txnId: 'tx_one_' + uid, amountCents: 599 });
    webhook(db, { type: 'settled', orderId: o.id, amountCents: 599 });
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
  assert.equal(r.assets, 1198, 'exactly the 2 × $5.99 that was paid in');
  assert.equal(r.liabilities, 900, 'and $9 owed: no money was made up');
  assert.equal(journalLib.balance(db, 'revenue:token_markup'), -198, 'the $0.99 per purchase above the Tokens value is revenue');
  assert.ok(db.finance.orders.every((o) => o.backingCents === 500 && o.markupCents === 99 && o.margin && o.margin.marginCents === 99), 'each order records its backing, markup and margin');
  assert.deepEqual(issueKeys(db).filter((k) => !k.startsWith('fast_gain')), []);
})();

(function optionalIndependentApproval() {
  const db = ownerSeed();
  const mod = db.users.find((u) => u.id === 'usr_08');
  fundBusiness(db, 1000);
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

// ---------------- Owner pricing (October 2026): withdrawal fee, no KYC, margins ----------------
(function withdrawalFeeIsTwoDollarsPlusFivePercent() {
  const econ = require('../lib/economy');
  const db = cashDb();
  const u = db.users[0];
  const q = econ.withdrawalQuote(db, u, 2000);
  assert.deepEqual([q.requestedCents, q.tokenbloxFeeCents, q.payoutCents, q.walletDeductionCents], [2000, 300, 1700, 2000], 'withdraw $20: fee $3, the player gets $17');
  assert.deepEqual([econ.withdrawalQuote(db, u, 10000).tokenbloxFeeCents, econ.withdrawalQuote(db, u, 2010).tokenbloxFeeCents], [700, 301], '$100 → $7; 5% of $20.10 is 100.5¢, rounded half up to 101¢');
  // The payout provider's real cost is TokenBlox's, booked against the fee (never the player's).
  db.settings.finance.payoutFees = { default: { percentBps: 100, fixedCents: 25 } };
  giveCash(db, 'usr_01', 2000);
  const w = cash.requestWithdrawal(db, u, 2000, { testOverride: true }).withdrawal;
  assert.deepEqual([w.feeModel, w.tokenbloxFeeCents, w.providerFeeCents, w.providerCostCents, w.payoutCents], ['platform_v1', 300, 0, 45, 1700]);
  cash.markProcessing(db, w);
  assert.ok(cash.applyPayoutResult(db, w, 'paid', 'test', { actualFeeCents: 60 }).ok);
  assert.equal(journalLib.balance(db, 'revenue:withdrawal_fees'), -300, '$3 fee is revenue');
  assert.equal(journalLib.balance(db, 'expense:provider_fees'), 60, 'the provider\'s real 60¢ is an expense');
  assert.equal(journalLib.balance(db, 'provider:payouts:settled'), -1760, '$17 to the player + 60¢ to the provider left the payout account');
  assert.deepEqual([w.actualFeeCents, w.netFeeCents], [60, 240]);
  assert.deepEqual(cash.cashBalances(db, 'usr_01').withdrawn, 2000);
  assert.deepEqual(econ.actualMargins(db).withdrawals, { count: 1, feesCents: 300, providerCostsCents: 60, netCents: 240 });
  // A payout that costs more than the fee is reported to the owner.
  giveCash(db, 'usr_01', 2000);
  db.settings.finance.withdrawPerDayCount = 5;
  const w2 = cash.requestWithdrawal(db, u, 2000, { testOverride: true }).withdrawal;
  cash.markProcessing(db, w2);
  cash.applyPayoutResult(db, w2, 'paid', 'test', { actualFeeCents: 500 });
  assert.ok((db.securityEvents || []).some((e) => e.type === 'finance_withdrawal_loss'), 'the owner is told about a loss-making payout');
  assert.deepEqual(cashIssues(db), []);
})();

(function launchChecklistHasNoManualApprovals() {
  // Removed (owner, October 2026): lawyer approval, written provider approval, identity/sanctions tick.
  // Kept: live payment provider, connected payout provider, reserves, countries, PostgreSQL, two-step codes.
  assert.deepEqual(fa.launchChecklist(ownerSeed()).map((c) => c.key), ['rate', 'reserves', 'payments', 'payouts', 'countries', 'storage', 'mfa']);
  assert.equal(typeof fa.recordLegalApproval, 'undefined');
  assert.equal(fa.realMoneyActive(ownerSeed()), false, 'real money still needs every remaining condition');
})();

(function withdrawalsNeedNoIdentityCheck() {
  // Owner decision: no KYC. Other protections (terms, countries, limits, payout method, risk review) stay.
  assert.equal(typeof cash.kycRequirement, 'undefined');
  const src = require('fs').readFileSync(require.resolve('../lib/cash'), 'utf8');
  const body = src.slice(src.indexOf('function withdrawalProblem'), src.indexOf('function setPayoutDestination'));
  assert.ok(!/kyc/i.test(body.replace(/\/\/.*$/gm, '')), 'withdrawalProblem never asks for an identity check');
  assert.ok(/terms'\)\.accepted/.test(body) && /blockers\(db, user, 'withdrawal'/.test(body) && /payout method/.test(body), 'terms, country blocks and the payout method are still required');
  assert.equal(fa.settings(ownerSeed()).kycRequiredCountries, undefined);
})();

(function marginsUseRealFeesAndNeverCountTheBacking() {
  const econ = require('../lib/economy');
  const db = shopDb();
  db.settings.finance.packages = [{ id: 'pkg_5', priceCents: 729, tokens: 500, bonusTokens: 0, active: true }, { id: 'pkg_10', priceCents: 1000, tokens: 1000, bonusTokens: 0, active: true }];
  let est = econ.marginEstimates(db);
  assert.ok(!est.missing.some((m) => /NOWPayments fees/.test(m)) && est.missing.some((m) => /without a tax rule/.test(m)), 'missing taxes are listed, never assumed; NOWPayments\' fees are not TokenBlox\'s (the buyer pays them)');
  const five = est.rows.find((r) => r.packageId === 'pkg_5');
  assert.deepEqual([five.taxCents, five.backingCents, five.marginCents], [0, 500, 229], 'no rule: no tax assumed; $5 backing is not profit');
  // VAT 27% included in the price (Hungary) and handled by the provider. A NOWPayments fee estimate
  // the owner saved changes nothing: buyers pay NOWPayments' fees and the network fees themselves.
  fa.saveSettings(db, owner(db), { providerFeeName: 'nowpayments', providerFeePercent: '5', providerFeeFixed: '0', providerMethodPercent: '2.5' });
  db.settings.finance.taxRules = [{ country: 'HU', kind: 'vat', basisPoints: 2700, appliesTo: ['tokens'], collection: 'provider_included' }];
  est = econ.marginEstimates(db);
  const hu = est.rows.find((r) => r.packageId === 'pkg_5' && r.countries.includes('HU'));
  assert.equal(hu.taxCents, 155, '27% VAT inside $7.29 is $1.55');
  assert.deepEqual([hu.providerFeeCents, hu.methodFeeCents, hu.settlementCents, hu.marginCents], [0, 0, 574, 74], '$7.29 − $1.55 VAT = $5.74 settled (no provider fee: the buyer pays it); − $5 backing = 74¢');
  const ten = est.rows.find((r) => r.packageId === 'pkg_10' && r.countries.includes('HU'));
  assert.ok(ten.loses && ten.marginCents < 0, '$10 for 10 Tokens loses money once VAT is taken');
  // No surcharge and no absorbed fee for NOWPayments (the buyer pays NOWPayments directly); other providers keep theirs.
  assert.deepEqual(econ.purchaseFee(db, { residence: { code: 'HU' } }, 'nowpayments', 1000), { estimateCents: 0, surchargeCents: 0, absorbedCents: 0 }, 'NOWPayments: TokenBlox never adds or absorbs a payment fee');
  // TokenBlox never adds VAT the provider collects: a provider-collected rule adds nothing at checkout.
  assert.equal(econ.taxFor(db, { residence: { code: 'HU' } }, 'tokens', 729).cents || 0, 0);
  // The owner is told once; prices are never changed.
  econ.checkPriceProfitability(db); econ.checkPriceProfitability(db);
  assert.equal((db.securityEvents || []).filter((e) => e.type === 'finance_unprofitable_price').length, 1, 'one alert per situation');
  assert.equal(payments.packages(db)[1].priceCents, 1000, 'the price is unchanged');
  // A settled order whose settlement is below its backing raises an alert.
  const o = { id: 'ord_test', kind: 'tokens', tokens: 1000, priceCents: 1000, userId: 'usr_01' };
  econ.recordOrderMargin(db, o, { settlementCents: 820, source: 'settled' });
  assert.deepEqual([o.margin.backingCents, o.margin.marginCents], [1000, -180]);
  assert.ok((db.securityEvents || []).some((e) => e.type === 'finance_negative_margin'));
})();
// ---------------- money bug-hunt regressions (C, D, H) ----------------
(function clearingOneOrderNeverUnlocksAnother() {
  // C: a paid gift card redeemed after its payment settled is credited as usable at once.
  // Clearing that order later must not move the redeemer's clearing Tokens, which belong to
  // their own purchase that has not settled.
  const db = shopDb(); // clearingDays 7 and no business money, so nothing is instant
  const g = order(db, 'usr_01', 'pkg_10', 'giftcard');
  webhook(db, { type: 'captured', orderId: g.id, txnId: 'tx_c_card', amountCents: payments.totalOf(g) });
  webhook(db, { type: 'settled', orderId: g.id, amountCents: payments.totalOf(g) });
  const own = order(db, 'usr_02', 'pkg_10');
  webhook(db, { type: 'captured', orderId: own.id, txnId: 'tx_c_own', amountCents: payments.totalOf(own) });
  assert.equal(own.instant, false);
  const card = db.giftCards.find((c) => c.orderId === g.id);
  assert.ok(giftcards.redeemGiftCard(db, db.users[1], giftcards.decryptCode(card.codeEnc)).transaction);
  assert.deepEqual(finance.poolBalances(db, 'usr_02'), { promo: 0, funded_pending: 1000, funded: 1000 }, 'the card arrives usable, the own purchase is clearing');
  payments.clearDue(db, Date.now() + 8 * 86400000);
  assert.equal(g.status, 'cleared');
  assert.equal(own.status, 'captured');
  assert.deepEqual(finance.poolBalances(db, 'usr_02'), { promo: 0, funded_pending: 1000, funded: 1000 }, 'clearing the card order leaves the unsettled purchase clearing');
  assert.equal(finance.spendable(db, 'usr_02', finance.SPEND_ORDER), 1000);
  // The own purchase still clears normally once it settles.
  webhook(db, { type: 'settled', orderId: own.id, amountCents: payments.totalOf(own) });
  payments.clearDue(db, Date.now() + 16 * 86400000);
  assert.deepEqual(finance.poolBalances(db, 'usr_02'), { promo: 0, funded_pending: 0, funded: 2000 });
  assert.deepEqual(finIssues(db), []);
})();

(function giftCardExtraValueIsSetAsideOnceAndReleased() {
  // D: the extra value on a paid card is set aside once (a new figure replaces the old one),
  // and it is given back when the card is refunded or disabled; redemption tells the truth.
  const economy = require('../lib/economy');
  const db = shopDb(); fundBusiness(db, 200);
  const boss = owner(db), ok = { acknowledged: true, reason: 'Apology for an outage', mfaFresh: true };
  const left = (c) => economy.reservedLeft(db, 'giftcard:' + c.id);
  const paidCard = (uid) => { const o = order(db, uid, 'pkg_10', 'giftcard'); webhook(db, { type: 'captured', orderId: o.id, txnId: 'tx_d_' + o.id, amountCents: payments.totalOf(o) }); return [o, db.giftCards.find((c) => c.orderId === o.id)]; };
  const [, c1] = paidCard('usr_01');
  assert.ok(giftcards.addExtraValue(db, boss, c1, 15, ok).ok);
  assert.ok(giftcards.addExtraValue(db, boss, c1, 20, ok).ok);
  assert.equal(left(c1), 1000, 'a second edit sets aside only the change (10 extra, not 5 + 10)');
  assert.ok(giftcards.addExtraValue(db, boss, c1, 12, ok).ok);
  assert.equal(left(c1), 200, 'lowering the extra gives the difference back');
  const r = giftcards.redeemGiftCard(db, db.users[1], giftcards.decryptCode(c1.codeEnc));
  assert.equal(r.creditedCents, 1200, 'the redeemer is told what arrived: 10 paid + 2 extra');
  assert.ok(db.notifications.some((n) => n.userId === 'usr_02' && n.title === 'Gift card redeemed' && /12 Tokens/.test(n.message || n.body || '')));
  assert.equal(finance.poolBalances(db, 'usr_02').funded + finance.poolBalances(db, 'usr_02').funded_pending, 1200);
  assert.equal(left(c1), 0, 'nothing stays set aside for a used card');
  // Refunded before anyone redeemed it: the extra goes back to the business.
  const [o2, c2] = paidCard('usr_01');
  assert.ok(giftcards.addExtraValue(db, boss, c2, 15, ok).ok);
  assert.equal(left(c2), 500);
  webhook(db, { type: 'refunded', orderId: o2.id, amountCents: payments.totalOf(o2) });
  assert.equal(giftcards.giftCardStatus(c2), 'refunded');
  assert.equal(left(c2), 0, 'a refunded card keeps nothing set aside');
  // Disabled by staff: released; enabled again: set aside again.
  const [, c3] = paidCard('usr_03');
  assert.ok(giftcards.addExtraValue(db, boss, c3, 15, ok).ok);
  assert.ok(giftcards.setGiftCardDisabled(db, boss, c3.id, true, 'Checking the order').card);
  assert.equal(left(c3), 0, 'a disabled paid card gives its extra value back');
  assert.ok(giftcards.setGiftCardDisabled(db, boss, c3.id, false).card);
  assert.equal(left(c3), 500, 'enabled again, the extra is backed again');
  assert.equal(economy.position(db).obligations.reserved, 500, 'only the live card\'s extra is still an obligation');
  giftcards.releaseExpired(db, Date.now() + 365 * 86400000);
  assert.equal(left(c1) + left(c2), 0);
  assert.deepEqual(finIssues(db), []);
})();

(function holdingAWithdrawalTwiceIsAnsweredNotThrown() {
  // H: Hold on a withdrawal that is already on hold returns an error instead of throwing (500).
  const db = cashDb();
  giveCash(db, 'usr_01', 6000);
  const w = cash.requestWithdrawal(db, db.users[0], 6000, { testOverride: true }).withdrawal;
  assert.equal(w.status, 'pending_review', 'more than half the maximum goes to review');
  assert.ok(cash.review(db, owner(db), w.id, 'hold', 'Checking the account').ok);
  const steps = w.history.length;
  let again;
  assert.doesNotThrow(() => { again = cash.review(db, owner(db), w.id, 'hold', 'Checking it again'); });
  assert.match(again.error, /already on hold/);
  assert.equal(w.status, 'on_hold'); assert.equal(w.history.length, steps, 'nothing changed');
  assert.ok(cash.review(db, owner(db), w.id, 'approve', 'Everything checked').ok, 'a held withdrawal can still be approved');
  assert.equal(w.status, 'approved');
  // An approved withdrawal whose payout was not started can still be held (a payment hold or a
  // risk signal that came later) and approved again; once the payout started it cannot.
  assert.match(cash.review(db, owner(db), w.id, 'approve', 'Twice').error, /already approved/);
  assert.ok(cash.review(db, owner(db), w.id, 'hold', 'A payment hold arrived after approval').ok, 'an approved, not started withdrawal can be held');
  assert.equal(w.status, 'on_hold');
  assert.ok(cash.review(db, owner(db), w.id, 'approve', 'Checked again').ok);
  cash.markProcessing(db, w);
  assert.match(cash.review(db, owner(db), w.id, 'hold', 'Too late').error, /already processing/);
  assert.match(cash.review(db, owner(db), w.id, 'reject', 'Too late').error, /already processing/);
  assert.deepEqual(cashIssues(db), []);
})();

(function clearingAnOrderWhoseTokensLeftNeverUnlocksALaterOne() {
  // An order whose own clearing Tokens already left the pool (here an owner correction; a
  // refund that took them works the same way) clears without making a later, unsettled
  // purchase's Tokens funded.
  const adj = require('../lib/adjustments');
  const db = shopDb(); // clearingDays 7 and no business money, so nothing is instant
  db.settings.finance.packages[1].bonusTokens = 0;
  const a = order(db, 'usr_01', 'pkg_10');
  webhook(db, { type: 'captured', orderId: a.id, txnId: 'tx_c2_a', amountCents: payments.totalOf(a) });
  const fix = adj.create(db, owner(db), { requestKey: 'c2-fix', userId: 'usr_01', balanceType: 'backed', direction: 'debit', amount: '10', reasonCode: 'accounting_mistake', reasonText: 'Credited twice by mistake', confirm: adj.CONFIRM });
  assert.ok(fix.ok, JSON.stringify(fix));
  assert.deepEqual(finance.poolBalances(db, 'usr_01'), { promo: 0, funded_pending: 0, funded: 0 }, 'A\'s 10 clearing Tokens were taken back');
  const b = order(db, 'usr_01', 'pkg_10');
  webhook(db, { type: 'captured', orderId: b.id, txnId: 'tx_c2_b', amountCents: payments.totalOf(b) });
  assert.equal(b.instant, false);
  webhook(db, { type: 'settled', orderId: a.id, amountCents: payments.totalOf(a) });
  payments.clearDue(db, Date.now() + 8 * 86400000);
  assert.equal(a.status, 'cleared'); assert.equal(b.status, 'captured');
  assert.deepEqual(finance.poolBalances(db, 'usr_01'), { promo: 0, funded_pending: 1000, funded: 0 }, 'B\'s Tokens stay clearing until B settles');
  assert.equal(finance.spendable(db, 'usr_01', ['funded']), 0, 'nothing funded-only can be bought with them');
  webhook(db, { type: 'settled', orderId: b.id, amountCents: payments.totalOf(b) });
  payments.clearDue(db, Date.now() + 16 * 86400000);
  assert.deepEqual(finance.poolBalances(db, 'usr_01'), { promo: 0, funded_pending: 0, funded: 1000 }, 'B clears normally once it settles');
  // Two orders clearing on the same tick each move their own Tokens.
  const c = order(db, 'usr_02', 'pkg_10'), d = order(db, 'usr_02', 'pkg_10');
  for (const o of [c, d]) { webhook(db, { type: 'captured', orderId: o.id, txnId: 'tx_c2_' + o.id, amountCents: payments.totalOf(o) }); webhook(db, { type: 'settled', orderId: o.id, amountCents: payments.totalOf(o) }); }
  payments.clearDue(db, Date.now() + 8 * 86400000);
  assert.deepEqual(finance.poolBalances(db, 'usr_02'), { promo: 0, funded_pending: 0, funded: 2000 });
  assert.deepEqual(finIssues(db), []);
})();

(function refundTakesTheOrdersOwnTokensFirst() {
  // Refunding a cleared order takes its own (funded) Tokens, never the clearing Tokens of
  // another purchase that has not settled.
  const db = shopDb();
  db.settings.finance.packages[1].bonusTokens = 0;
  const a = order(db, 'usr_01', 'pkg_10');
  webhook(db, { type: 'captured', orderId: a.id, txnId: 'tx_r1_a', amountCents: payments.totalOf(a) });
  webhook(db, { type: 'settled', orderId: a.id, amountCents: payments.totalOf(a) });
  payments.clearDue(db, Date.now() + 8 * 86400000);
  const b = order(db, 'usr_01', 'pkg_10');
  webhook(db, { type: 'captured', orderId: b.id, txnId: 'tx_r1_b', amountCents: payments.totalOf(b) });
  assert.deepEqual(finance.poolBalances(db, 'usr_01'), { promo: 0, funded_pending: 1000, funded: 1000 });
  webhook(db, { type: 'refunded', orderId: a.id, amountCents: payments.totalOf(a) });
  assert.deepEqual(finance.poolBalances(db, 'usr_01'), { promo: 0, funded_pending: 1000, funded: 0 }, 'B is still clearing');
  assert.deepEqual(db.ledger.filter((e) => e.type === 'payment_reversal').map((e) => [e.pool, e.amountCents]), [['funded', -1000]]);
  webhook(db, { type: 'settled', orderId: b.id, amountCents: payments.totalOf(b) });
  payments.clearDue(db, Date.now() + 16 * 86400000);
  assert.deepEqual(finance.poolBalances(db, 'usr_01'), { promo: 0, funded_pending: 0, funded: 1000 }, 'B clears its own Tokens later');
  // A refund of an order still clearing takes its clearing Tokens, not another order's funded ones.
  const c = order(db, 'usr_02', 'pkg_10');
  webhook(db, { type: 'captured', orderId: c.id, txnId: 'tx_r1_c', amountCents: payments.totalOf(c) });
  webhook(db, { type: 'settled', orderId: c.id, amountCents: payments.totalOf(c) });
  payments.clearDue(db, Date.now() + 8 * 86400000);
  const e = order(db, 'usr_02', 'pkg_10');
  webhook(db, { type: 'captured', orderId: e.id, txnId: 'tx_r1_e', amountCents: payments.totalOf(e) });
  webhook(db, { type: 'refunded', orderId: e.id, amountCents: payments.totalOf(e) });
  assert.deepEqual(finance.poolBalances(db, 'usr_02'), { promo: 0, funded_pending: 0, funded: 1000 });
  assert.deepEqual(finIssues(db), []);
})();

(function extraValueOnlyOnAnActiveCard() {
  // A refunded or disabled paid card never pays out: extra value is refused and nothing is set aside.
  const economy = require('../lib/economy');
  const db = shopDb(); fundBusiness(db, 200);
  const boss = owner(db), ok = { acknowledged: true, reason: 'Apology for an outage', mfaFresh: true };
  const paidCard = (uid) => { const o = order(db, uid, 'pkg_10', 'giftcard'); webhook(db, { type: 'captured', orderId: o.id, txnId: 'tx_e_' + o.id, amountCents: payments.totalOf(o) }); return [o, db.giftCards.find((c) => c.orderId === o.id)]; };
  const [o1, refunded] = paidCard('usr_01');
  webhook(db, { type: 'refunded', orderId: o1.id, amountCents: payments.totalOf(o1) });
  assert.match(giftcards.addExtraValue(db, boss, refunded, 30, ok).error || 'ACCEPTED', /refunded/, 'refused for a refunded card');
  const [, disabled] = paidCard('usr_02');
  assert.ok(giftcards.setGiftCardDisabled(db, db.users.find((u) => u.id === 'usr_08'), disabled.id, true, 'looks suspicious').card);
  assert.match(giftcards.addExtraValue(db, boss, disabled, 30, ok).error || 'ACCEPTED', /disabled/, 'refused for a disabled card');
  for (const c of [refunded, disabled]) { assert.equal(economy.reservedLeft(db, 'giftcard:' + c.id), 0); assert.equal(c.extraCents, undefined); }
  assert.equal(economy.position(db).obligations.reserved, 0, 'no business money is held for cards that can never pay');
  assert.ok(giftcards.addExtraValue(db, boss, paidCard('usr_03')[1], 15, ok).ok, 'an active card still takes extra value');
})();

(function delayedCashGrantWaitsWhileRealMoneyIsOff() {
  // A big Real Money grant that waited 24 hours is paid only while real money is on and not
  // paused; until then it keeps waiting (its money set aside) and can still be cancelled.
  const economy = require('../lib/economy');
  const saved = process.env.TOKENBLOX_SANDBOX;
  process.env.TOKENBLOX_SANDBOX = '1'; // test money only, so real money can be on here
  try {
    const db = ownerSeed();
    fundBusiness(db, 1000);
    assert.equal(fa.realMoneyActive(db), true);
    const g = fa.grant(db, owner(db), { kind: 'cash', recipientId: 'usr_01', amount: 150, reason: 'Tournament compensation' });
    const g2 = fa.grant(db, owner(db), { kind: 'cash', recipientId: 'usr_02', amount: 150, reason: 'Second compensation' });
    assert.equal(g.grant.status, 'waiting'); assert.equal(g2.grant.status, 'waiting');
    assert.ok(fa.setEmergencyPause(db, owner(db), true, 'Incident: pause real money').ok);
    assert.equal(fa.runDueActions(db, Date.now() + 25 * 3600000), false, 'nothing runs while paused');
    const act = (gr) => fa.ensure(db).pendingActions.find((a) => a.grantId === gr.grant.id);
    assert.equal(act(g).status, 'waiting'); assert.equal(g.grant.status, 'waiting');
    assert.deepEqual([cash.cashBalances(db, 'usr_01').hold, cash.cashBalances(db, 'usr_01').available], [0, 0], 'no Real Money reached the player');
    assert.equal(economy.reservedLeft(db, 'grant:' + g.grant.id), 15000, 'its money stays set aside');
    assert.ok(fa.cancelPending(db, owner(db), act(g2).id, 'Not during the incident').ok, 'still cancellable while it waits');
    assert.equal(economy.reservedLeft(db, 'grant:' + g2.grant.id), 0);
    assert.ok(fa.setEmergencyPause(db, owner(db), false, 'Incident over: resume').ok);
    assert.equal(fa.runDueActions(db, Date.now() + 26 * 3600000), true);
    assert.equal(g.grant.status, 'done'); assert.equal(act(g).status, 'done');
    assert.equal(cash.cashBalances(db, 'usr_01').hold, 15000, 'paid once real money is back on');
    assert.equal(cash.cashBalances(db, 'usr_02').hold, 0, 'the cancelled grant never runs');
    assert.deepEqual(journalLib.verify(db), []);
  } finally {
    if (saved === undefined) delete process.env.TOKENBLOX_SANDBOX; else process.env.TOKENBLOX_SANDBOX = saved;
  }
})();

// Owner decisions (October 2026): a payment hold set because of a refund or a dispute ends on its
// own once the player owes nothing for that order (no open exposure, no open dispute). A
// chargeback hold never ends on its own (a fraud signal), and anything still owed keeps a hold.
// Only the owner lifts a hold by hand, with a reason, audited. The tick job is
// payments.liftSettledHolds.
function holdWorld() {
  const db = cashDb();
  fundBusiness(db, 500);
  for (const u of db.users) {
    u.payoutDestinations = [{ id: 'dest_' + u.id, provider: 'testpayout', account: 'acct-' + u.id, verifiedAt: new Date(Date.now() - 10 * 86400000).toISOString(), createdAt: new Date(Date.now() - 10 * 86400000).toISOString() }];
    termsLib.accept(db, u, 'withdrawals');
  }
  return db;
}
const withSandbox = (fn) => { const saved = process.env.TOKENBLOX_SANDBOX; process.env.TOKENBLOX_SANDBOX = '1'; try { fn(); } finally { if (saved === undefined) delete process.env.TOKENBLOX_SANDBOX; else process.env.TOKENBLOX_SANDBOX = saved; } };
const HELD = /payment hold/;
const openHolds = (db, uid) => db.finance.holds.filter((h) => h.userId === uid && !h.releasedAt);

withSandbox(function chargebackHoldStaysUntilTheExposureIsRecovered() {
  const db = holdWorld();
  const alpha = db.users.find((u) => u.id === 'usr_01');
  const o = buyFunded(db, 'usr_01', 5); buyFunded(db, 'usr_02', 5);
  const m = cashMatch(db, 'usr_01', 'usr_02', 5); // Alpha's 5 purchased Tokens are staked
  giveCash(db, 'usr_01', 3000);
  const withdraw = () => cash.withdrawalProblem(db, alpha, 2000);
  assert.equal(withdraw(), '', 'withdrawals work before the chargeback');
  const lossesBefore = journalLib.balance(db, 'expense:chargeback_losses');
  webhook(db, { type: 'chargeback', orderId: o.id, amountCents: payments.totalOf(o) });
  const exp = db.finance.exposures.find((x) => x.orderId === o.id);
  assert.equal(exp.tokens, 500, 'the staked Tokens could not be taken back: 5 Tokens owed');
  assert.match(withdraw(), HELD);
  assert.equal(payments.liftSettledHolds(db, Date.now() + 365 * 86400000), false, 'a year of ticks: the hold protects what is owed');
  assert.match(withdraw(), HELD, 'still held while the exposure is open');
  assert.equal(payments.holdStatus(db, openHolds(db, 'usr_01')[0]).owedTokens, 500);
  // Recovery is the owner's, from Tokens the player holds now; never below zero.
  assert.match(payments.recoverExposure(db, owner(db), exp.id, 'Tokens spent before the chargeback').error, /no cleared backed Tokens/);
  _test.refund(db, m, 'Cancelled');
  assert.equal(finance.poolBalances(db, 'usr_01').funded, 500, 'the stake came back as purchased Tokens');
  assert.match(payments.recoverExposure(db, db.users.find((u) => u.id === 'usr_08'), exp.id, 'Tokens spent before the chargeback').error, /Only the owner/);
  assert.match(payments.recoverExposure(db, owner(db), exp.id, 'short').error, /at least 10/);
  const r = payments.recoverExposure(db, owner(db), exp.id, 'Stake returned by the cancelled match');
  assert.ok(r.ok, JSON.stringify(r));
  assert.equal(r.tokens, 500);
  assert.ok(exp.resolvedAt && exp.resolution === 'recovered', 'nothing more is owed');
  assert.equal(finance.poolBalances(db, 'usr_01').funded, 0);
  assert.equal(journalLib.balance(db, 'expense:chargeback_losses'), lossesBefore, 'the recovered Tokens undo the chargeback loss');
  assert.equal(payments.recoverExposure(db, owner(db), exp.id, 'Stake returned by the cancelled match').error, 'That exposure is not open.', 'recovered once');
  // Nothing is owed any more, but a chargeback hold never ends on its own: the owner lifts it.
  const h = db.finance.holds.find((x) => x.userId === 'usr_01' && x.orderId === o.id);
  assert.equal(payments.liftSettledHolds(db, Date.now() + 365 * 86400000), false, 'a chargeback hold stays after the debt is paid');
  assert.ok(!h.releasedAt);
  assert.match(withdraw(), HELD, 'still held until the owner lifts it');
  assert.ok(db.auditLog.some((e) => e.action === 'payment_exposure_recovered' && e.actorUserId === 'usr_09' && e.reason));
  assert.ok(payments.liftHold(db, owner(db), h.id, 'Chargeback repaid in full, checked the account').ok);
  assert.equal(h.releasedBy, 'usr_09');
  assert.equal(h.liftedWhileOwed, null, 'nothing was owed when it was lifted');
  assert.ok(db.notifications.some((n) => n.userId === 'usr_01' && n.title === 'Payment hold lifted' && /open again/.test(n.message)));
  assert.equal(withdraw(), '', 'withdrawals work once the owner lifted it');
  assert.deepEqual(cashIssues(db), []);
  assert.deepEqual(require('../lib/economy').backingIssues(db), []);
});

withSandbox(function refundWithNothingOwedLiftsTheHold() {
  const db = holdWorld();
  const bravo = db.users.find((u) => u.id === 'usr_02');
  giveCash(db, 'usr_02', 3000);
  const o = buyFunded(db, 'usr_02', 5);
  webhook(db, { type: 'refunded', orderId: o.id, amountCents: payments.totalOf(o) });
  assert.equal(db.finance.exposures.length, 0, 'every Token was still there');
  assert.match(cash.withdrawalProblem(db, bravo, 2000), HELD, 'held at the refund');
  assert.equal(payments.liftSettledHolds(db), true, 'the next tick lifts it');
  assert.deepEqual(openHolds(db, 'usr_02'), []);
  assert.equal(cash.withdrawalProblem(db, bravo, 2000), '');
  assert.equal(payments.liftSettledHolds(db), false, 'lifted once');
  assert.equal(db.auditLog.filter((e) => e.action === 'payment_hold_lifted' && e.targetId === 'usr_02').length, 1);
  // A hold written before holds had a kind is recognised by its reason.
  db.finance.holds.push({ id: 'hold_0000000000000001', userId: 'usr_02', reason: 'Refund on order ' + o.id, orderId: o.id, createdAt: new Date().toISOString(), releasedAt: null });
  assert.equal(payments.liftSettledHolds(db), true);
  assert.equal(cash.withdrawalProblem(db, bravo, 2000), '');
});

withSandbox(function openDisputeKeepsTheHold() {
  const db = holdWorld();
  const charlie = db.users.find((u) => u.id === 'usr_03');
  giveCash(db, 'usr_03', 3000);
  const o = buyFunded(db, 'usr_03', 5);
  webhook(db, { type: 'dispute_opened', orderId: o.id, amountCents: payments.totalOf(o) });
  assert.equal(payments.liftSettledHolds(db, Date.now() + 90 * 86400000), false, 'an open dispute keeps the hold');
  assert.match(cash.withdrawalProblem(db, charlie, 2000), HELD);
  webhook(db, { type: 'dispute_won', orderId: o.id, amountCents: payments.totalOf(o) });
  assert.ok(o.disputeWonAt, 'a won dispute is recorded on the order');
  assert.equal(cash.withdrawalProblem(db, charlie, 2000), '', 'a won dispute ends its hold');
  // Dispute, then a chargeback with every Token still there: nothing owed, so the dispute hold
  // ends, but the chargeback hold stays until the owner lifts it.
  const o2 = buyFunded(db, 'usr_03', 5);
  webhook(db, { type: 'dispute_opened', orderId: o2.id, amountCents: payments.totalOf(o2) });
  webhook(db, { type: 'chargeback', orderId: o2.id, amountCents: payments.totalOf(o2) });
  assert.equal(openHolds(db, 'usr_03').length, 2);
  assert.equal(payments.liftSettledHolds(db), true);
  assert.deepEqual(openHolds(db, 'usr_03').map((h) => h.kind), ['chargeback'], 'only the chargeback hold is left');
  assert.match(cash.withdrawalProblem(db, charlie, 2000), HELD);
  assert.ok(payments.liftHold(db, owner(db), openHolds(db, 'usr_03')[0].id, 'Chargeback checked, nothing owed').ok);
  assert.equal(cash.withdrawalProblem(db, charlie, 2000), '');
  // An old chargeback hold (no kind, recognised by its reason) does not end on its own either.
  db.finance.holds.push({ id: 'hold_0000000000000002', userId: 'usr_03', reason: 'Chargeback on order ' + o2.id, orderId: o2.id, createdAt: new Date().toISOString(), releasedAt: null });
  assert.equal(payments.liftSettledHolds(db), false);
  assert.match(cash.withdrawalProblem(db, charlie, 2000), HELD);
  payments.liftHold(db, owner(db), 'hold_0000000000000002', 'Old chargeback hold checked');
  // A payment the owner must check (review) never ends on its own.
  payments.hold(db, 'usr_03', 'The provider sent a partial refund; the order needs the owner review (' + o.id + ')', o.id, 'review');
  assert.equal(payments.liftSettledHolds(db, Date.now() + 365 * 86400000), false);
  assert.match(cash.withdrawalProblem(db, charlie, 2000), HELD);
});

withSandbox(function manualLiftIsOwnerOnlyWithReason() {
  const db = holdWorld();
  const mod = db.users.find((u) => u.id === 'usr_08');
  const o = buyFunded(db, 'usr_01', 5);
  finance.debit(db, { userId: 'usr_01', amountCents: 300, type: 'shop_purchase' }); // 3 Tokens spent
  webhook(db, { type: 'chargeback', orderId: o.id, amountCents: payments.totalOf(o) });
  const h = openHolds(db, 'usr_01')[0];
  assert.equal(payments.holdStatus(db, h).owedTokens, 300);
  assert.match(payments.liftHold(db, mod, h.id, 'Player paid back by bank transfer').error, /Only the owner/, 'a Mod cannot');
  mod.permissionOverrides = { grant: ['finance_risk'] };
  assert.match(payments.liftHold(db, mod, h.id, 'Player paid back by bank transfer').error, /Only the owner/, 'finance_risk is not enough (owner decision)');
  assert.match(payments.liftHold(db, owner(db), h.id, 'ok').error, /at least 10/, 'a reason is required');
  const own = payments.hold(db, 'usr_08', 'Refund on order ord_x', null, 'refund');
  const r = payments.liftHold(db, owner(db), h.id, 'Player paid back by bank transfer, ticket 42', { ip: '203.0.113.9' });
  assert.ok(r.ok, JSON.stringify(r));
  assert.equal(h.releasedBy, 'usr_09');
  assert.deepEqual(h.liftedWhileOwed, { owedTokens: 300, disputeOpen: false }, 'lifted while money was owed: recorded');
  assert.ok(db.auditLog.some((e) => e.action === 'payment_hold_lifted' && e.actorUserId === 'usr_09' && e.reason === 'Player paid back by bank transfer, ticket 42' && e.after.automatic === false && e.after.owedTokens === 300));
  assert.ok(db.securityEvents.some((e) => e.type === 'payment_hold_lifted' && e.severity === 'high' && e.userId === 'usr_01' && /still owed/.test(e.detail)));
  assert.ok(db.notifications.some((n) => n.userId === 'usr_01' && n.title === 'Payment hold lifted'));
  assert.equal(payments.liftHold(db, owner(db), h.id, 'Lifting it a second time').error, 'That payment hold is not active.');
  assert.ok(db.finance.exposures.some((x) => x.orderId === o.id && !x.resolvedAt), 'the exposure stays on record');
  assert.ok(payments.liftHold(db, owner(db), own.id, 'Owner lifts the staff member hold').ok, 'the owner can lift any hold');
});
console.log('TokenBlox finance core tests passed');
