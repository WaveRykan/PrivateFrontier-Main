'use strict';
// Security fixes (October 2026), in memory (routes are called in-process with a fake request; no
// server, no network, nothing touches data/db.json):
//   S1 staff/owner gift-card codes are stored as a keyed hash + encrypted copy (new cards, and old
//      cards through the verified sealPlainCodes tick job); redemption, uniqueness, the ledger note
//      and the admin page keep working; without a permanent key nothing changes.
//   S2 setting up two-step codes needs a Discord sign-in within the last 15 minutes; the staff
//      member is told; the audit row keeps the sign-in time.
//   S3 owner-window re-enable of a gift card, raising the referral reward and the owner lowering a
//      gift-store price need a fresh code; staff-funded tournament prizes follow the staff limits.
//   S4 money steps clicked twice run once (regression checks, no code change).
//   S5 audit rows: giveaway late payments, reasons (defund, gift card enable/disable, reasons kept
//      inside "after" shown and searched), staff actor on match results, recovery codes, player
//      withdrawal cancels.
//
//   node scripts/fx-security-smoke.js
const assert = require('node:assert/strict');

// No permanent key yet: the S1 "no key" part runs first, then the key is set for everything else.
const LEDGER_KEY = 'fx-security-ledger-key-0123456789abcdef';
delete process.env.LEDGER_SECRET;
process.env.PF_QUIET_SECURITY_LOG = '1';
process.env.TOKENBLOX_SANDBOX = '1';
process.env.TESTPAY_WEBHOOK_SECRET = 'fx-security-testpay-0123456789';
for (const k of ['NODE_ENV', 'ETH_RPC_URL_2']) delete process.env[k];
const PAYOUT_WALLET = '0x' + 'ab'.repeat(20);
Object.assign(process.env, { PAYOUTS_MANUAL_USDT: '1', ETH_RPC_URL: 'http://127.0.0.1:9/eth', PAYOUT_FROM_ADDRESS: PAYOUT_WALLET });

const store = require('../lib/store');
const journal = require('../lib/journal');
const economy = require('../lib/economy');
const cash = require('../lib/cash');
const terms = require('../lib/terms');
const fa = require('../lib/financeAdmin');
const mfa = require('../lib/mfa');
const roles = require('../lib/roles');
const v9 = require('../lib/v9');
const disputes = require('../lib/disputes');
const giftcards = require('../lib/giftcards');
const giveaways = require('../lib/giveaways');
const security = require('../lib/security');
const T = require('../lib/tournaments');
const financeRoutes = require('../lib/financeRoutes');
const { _test } = v9;

let checks = 0;
const failed = [];
const ok = (c, m) => { assert.ok(c, m); checks++; };
const eq = (a, b, m) => { assert.deepEqual(a, b, m); checks++; };
const DAY = 86400000, MIN = 60000;
async function step(name, fn) {
  try { await fn(); console.log('  ok  ' + name); } catch (e) { failed.push(name); console.log('  FAIL ' + name + '\n       ' + String(e && e.message || e).split('\n')[0]); }
}
const iso = (msAgo) => new Date(Date.now() - msAgo).toISOString();
const person = (n, username, extra = {}) => ({ id: 'usr_00000000000000' + String(n).padStart(2, '0'), username, displayName: username, discordId: '96000000000000' + String(n).padStart(4, '0'), accountStanding: 'good', platformPreference: 'both', mainRegion: 'EU', acceptableRegions: [], connections: {}, streamerMode: {}, notificationPreferences: {}, onboarding: { completedAt: iso(30 * DAY) }, createdAt: iso(40 * DAY), ...extra });
const OWNER = person(1, 'Boss', { isAdmin: true, staffRole: 'owner' });
const ADMIN = person(2, 'Stafford', { isAdmin: true, staffRole: 'admin' });
const MOD = person(3, 'Moddy', { isAdmin: true, staffRole: 'mod' });
const MOD2 = person(4, 'Modette', { isAdmin: true, staffRole: 'mod' });
const PLAYERS = ['Alpha', 'Bravo', 'Charlie', 'Delta'].map((n, i) => person(11 + i, n));
const ADDR = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed';

function world() {
  const db = store.defaultDb();
  db.users = [OWNER, ADMIN, MOD, MOD2, ...PLAYERS].map((u) => structuredClone(u));
  store.normalizeDb(db);
  db.settings.finance = { ...(db.settings.finance || {}), legacyTokensUsable: true };
  economy.ensureLegacyBaseline(db);
  // $5,000 of settled business money, and $100 of released winnings for every player.
  journal.post(db, { kind: 'test_setup', idemKey: 'test:capital', refs: {}, lines: [{ account: 'provider:testpay:settled', currency: 'USD', amount: 500000 }, { account: 'equity:owner_capital', currency: 'USD', amount: -500000 }] });
  journal.post(db, { kind: 'test_setup', idemKey: 'test:winnings', refs: {}, lines: [{ account: 'provider:testpay:settled', currency: 'USD', amount: 40000 }, ...PLAYERS.map((p) => ({ account: 'player:' + p.id + ':cash:available', currency: 'USD', amount: -10000 }))] });
  for (const p of PLAYERS) terms.accept(db, db.users.find((u) => u.id === p.id), 'withdrawals', null);
  return db;
}
const U = (db, p) => db.users.find((u) => u.id === p.id);
// A staff member with two-step codes on and a session that entered one now.
function withCode(db, p) {
  const u = U(db, p), setup = mfa.beginSetup(u);
  assert.ok(!mfa.confirmSetup(u, mfa.codeAt(setup.secret, mfa.stepAt())).error);
  return { user: u, session: { id: 'ses_' + u.id.slice(-6), userId: u.id, mfaAt: new Date().toISOString(), createdAt: iso(MIN) } };
}
async function call(mod, db, auth, method, pathname, body = {}, { extra = {} } = {}) {
  const out = {};
  const res = { writeHead(st, h) { out.status = st; out.headers = h; }, end() {}, setHeader() {} };
  const can = (key) => auth && roles.can(db, auth.user, key);
  const ctx = {
    req: { method, headers: {}, socket: {} }, res, url: new URL('http://x' + pathname), pathname, db,
    saveDb() {}, send(r, status, b) { out.status = status; out.body = String(b); }, sendJson(r, status, b) { out.status = status; out.json = b; },
    redirect(r, loc) { out.status = 303; out.location = loc; out.msg = decodeURIComponent((String(loc).match(/msg=([^&#]*)/) || [])[1] || ''); },
    parseBody: async () => body, parseCookies: () => ({}),
    requireUser: () => auth || (out.status = 401, null),
    requireAdmin: () => (auth && auth.user.isAdmin ? auth : (out.status = 403, null)),
    requirePermission: (rq, rs, d, key) => (can(key) ? auth : (out.status = 403, null)),
    requireView: (rq, rs, d, key) => (auth && roles.canView(d, auth.user, key) ? auth : (out.status = 403, null)),
    botApiAuthorized: () => false, audit: store.audit, logEvent: security.logEvent,
    ...extra
  };
  const handled = await mod.handle(ctx);
  assert.ok(handled, 'route handled: ' + method + ' ' + pathname);
  return out;
}
const legacyCard = (db, id, code, by, amountCents = 500, extra = {}) => {
  const card = { id, code, amountCents, maxRedemptions: 2, redemptions: [], label: null, batchId: null, expiresAt: null, disabledAt: null, disabledByUserId: null, disabledReason: null, createdByUserId: by.id, createdAt: iso(DAY), fundedFrom: 'business', ...extra };
  db.giftCards = [...(db.giftCards || []), card];
  assert.ok(economy.reserve(db, { key: 'giftcard:' + id, amountCents: amountCents * 2, from: 'business', reason: 'legacy card' }).ok);
  return card;
};
const tourney = (id, cents, by) => {
  const t = { id, title: 'Cup ' + id.slice(-2), format: 'single_elimination', mode: '1v1', region: 'EU', maxEntrants: 8, prizeType: 'tokens', prizeCents: cents, prizeSplit: T.presetSplit('winner', cents), status: 'open', entrants: [], playerIds: [], teamIds: [], bracketStages: [], matchIds: [], prizeTransactionIds: [], createdAt: new Date().toISOString(), createdByUserId: by.id };
  T.ensureTournament(t); return t;
};

(async () => {
  console.log('TokenBlox security fix checks');

  await step('S1.0 without a permanent key: cards keep their code, nothing is sealed, redemption works', async () => {
    ok(!security.hasPermanentKey(), 'no key in this part');
    const db = world();
    const made = giftcards.createGiftCards(db, U(db, OWNER), { amountTokens: 2, reason: 'No key yet' });
    ok(made.cards && made.cards[0].code === made.codes[0] && !made.cards[0].codeHash, 'the code is stored as before');
    eq(giftcards.sealPlainCodes(db), 0, 'nothing is sealed without a key');
    ok(made.cards[0].code && giftcards.redeemGiftCard(db, U(db, PLAYERS[0]), made.codes[0]).transaction, 'the card redeems');
  });

  process.env.LEDGER_SECRET = LEDGER_KEY;

  await step('S1.1 new staff/owner cards store only a hash, an encrypted copy and the last 4', async () => {
    ok(security.hasPermanentKey(), 'the key is set');
    const db = world(), owner = U(db, OWNER);
    const made = giftcards.createGiftCards(db, owner, { amountTokens: 5, quantity: 2, maxRedemptions: 2, reason: 'Two cards' });
    const custom = giftcards.createGiftCards(db, owner, { amountTokens: 3, customCode: 'launch-2026', reason: 'Custom code' });
    ok(made.codes.length === 2 && custom.codes[0] === 'LAUNCH-2026', 'create returns the plain codes once');
    const json = JSON.stringify(db.giftCards);
    ok([...made.codes, 'LAUNCH-2026', 'LAUNCH2026'].every((c) => !json.includes(c)), 'no code appears in the stored records');
    ok(db.giftCards.every((c) => !('code' in c) && c.codeHash && c.codeEnc && c.last4), 'every card has codeHash, codeEnc and last4');
    eq(db.giftCards.map((c) => giftcards.codeOf(c)), [...made.codes, 'LAUNCH-2026'], 'codeOf reads the encrypted copy back');
    eq(db.giftCards[2].last4, '2026', 'last 4 as shown today');
    ok(giftcards.redeemGiftCard(db, U(db, PLAYERS[0]), made.codes[0].toLowerCase().replaceAll('-', ' ')).transaction, 'redeems with the same normalisation');
    ok(giftcards.redeemGiftCard(db, U(db, PLAYERS[0]), 'Launch 2026').transaction, 'the custom code redeems');
    ok(/already exists/.test(giftcards.createGiftCards(db, owner, { amountTokens: 1, customCode: 'LAUNCH2026', reason: 'Duplicate' }).error || ''), 'custom codes stay unique');
  });

  await step('S1.2 old plain cards are sealed (verified) and keep working', async () => {
    const db = world(), owner = U(db, OWNER), alpha = U(db, PLAYERS[0]);
    const card = legacyCard(db, 'gft_00000000000000c1', 'TB-AAAA-BBBB-CCCC', owner);
    legacyCard(db, 'gft_00000000000000c2', 'LAUNCH2026', owner);
    db.giftCards.push({ id: 'gft_00000000000000c3', paid: true, orderId: 'ord_x', codeHash: 'h', codeEnc: 'e', last4: 'PAID', amountCents: 100, maxRedemptions: 1, redemptions: [], createdAt: iso(DAY) });
    eq(giftcards.sealPlainCodes(db), 2, 'two plain cards sealed (a paid card is left alone)');
    ok(!('code' in card) && card.codeHash && card.codeEnc && card.last4 === 'CCCC', 'the plain code is gone');
    ok(!JSON.stringify(db.giftCards).includes('AAAA-BBBB'), 'not in the stored records any more');
    const before = economy.reservedLeft(db, 'giftcard:' + card.id);
    const r = giftcards.redeemGiftCard(db, alpha, 'tb aaaa bbbb cccc');
    ok(r.transaction && r.transaction.amountCents === 500 && economy.reservedLeft(db, 'giftcard:' + card.id) === before - 500, 'redeems for its value');
    eq(r.transaction.note, 'Gift card ••••CCCC redeemed', 'the ledger note keeps the last 4');
    ok(/already redeemed/.test(giftcards.redeemGiftCard(db, alpha, 'TB-AAAA-BBBB-CCCC').error || ''), 'once per player');
    ok(/already exists/.test(giftcards.createGiftCards(db, owner, { amountTokens: 1, customCode: 'LAUNCH-2026', reason: 'Duplicate' }).error || ''), 'a sealed custom code still blocks a duplicate');
    eq(giftcards.sealPlainCodes(db), 0, 'a second run seals nothing');
  });

  await step('S1.3 a card whose encrypted copy does not read back keeps its plain code', async () => {
    const db = world(), owner = U(db, OWNER);
    const card = legacyCard(db, 'gft_00000000000000d1', 'TB-DDDD-EEEE-FFFF', owner);
    const real = security.derivedKey, crypto = require('crypto');
    security.derivedKey = (purpose) => purpose === 'giftcard-enc-v1' ? crypto.randomBytes(32) : real(purpose); // every call a different key
    let n; try { n = giftcards.sealPlainCodes(db); } finally { security.derivedKey = real; }
    ok(n === 0 && card.code === 'TB-DDDD-EEEE-FFFF' && !card.codeEnc && !card.codeHash, 'nothing removed, nothing half-written');
    ok(giftcards.redeemGiftCard(db, U(db, PLAYERS[1]), 'TB-DDDD-EEEE-FFFF').transaction, 'the card still redeems');
  });

  await step('S1.4 admin page: owner and creator see sealed codes, others see the last 4, paid cards stay hidden', async () => {
    const db = world(), html = require('../lib/v9html');
    const own = legacyCard(db, 'gft_00000000000000e1', 'TB-OWNR-AAAA-1111', U(db, OWNER));
    legacyCard(db, 'gft_00000000000000e2', 'TB-MODC-BBBB-2222', U(db, MOD));
    db.giftCards.push({ id: 'gft_00000000000000e3', paid: true, orderId: 'ord_y', codeHash: giftcards.hashCode('TB-PAID-CCCC-3333'), codeEnc: giftcards.encryptCode('TB-PAID-CCCC-3333'), last4: '3333', amountCents: 100, maxRedemptions: 1, redemptions: [], createdByUserId: U(db, OWNER).id, createdAt: iso(DAY) });
    eq(giftcards.sealPlainCodes(db), 2, 'sealed');
    const page = (p, f = {}) => String(html.adminGiftCardsPage(db, U(db, p), '', f)).replace(/name="q" value="[^"]*"/g, '');
    const asOwner = page(OWNER), asMod = page(MOD), asMod2 = page(MOD2);
    ok(asOwner.includes('TB-OWNR-AAAA-1111') && asOwner.includes('TB-MODC-BBBB-2222') && asOwner.includes('data-copy="TB-OWNR-AAAA-1111"'), 'the owner sees and copies every staff code');
    ok(asMod.includes('TB-MODC-BBBB-2222') && !asMod.includes('TB-OWNR-AAAA-1111') && asMod.includes('••••1111'), 'the creator sees their own code only');
    ok(!asMod2.includes('TB-MODC-BBBB-2222') && asMod2.includes('••••2222</code>') && /Disable the code ending 2222/.test(asMod2), 'another Moderator sees the last 4, not labelled paid');
    ok(!asOwner.includes('TB-PAID-CCCC-3333') && asOwner.includes('••••3333 · paid'), 'a paid card shows "paid" and is never decrypted');
    ok(page(OWNER, { q: 'OWNR-AAAA' }).includes('TB-OWNR-AAAA-1111') && page(OWNER, { created: own.id }).includes('JUST CREATED'), 'search and the "just created" list read the sealed code');
  });

  await step('S2.1 an old session cannot set up two-step codes', async () => {
    const db = world(), mod = U(db, MOD);
    const auth = { user: mod, session: { id: 'ses_old', userId: mod.id, createdAt: iso(3 * DAY) } };
    const start = await call(financeRoutes, db, auth, 'POST', '/admin/finance/mfa/start', {});
    ok(/sign in with Discord again/.test(start.msg || '') && /\/auth\/discord\?next=\/admin\/finance\/two-step/.test(start.msg), 'start asks for a new Discord sign-in: ' + start.msg);
    ok(!mod.mfa || !mod.mfa.pending, 'no pending secret was made');
    const setup = mfa.beginSetup(mod);
    const conf = await call(financeRoutes, db, auth, 'POST', '/admin/finance/mfa/confirm', { code: mfa.codeAt(setup.secret, mfa.stepAt()) });
    ok(/sign in with Discord again/.test(conf.msg || '') && !mfa.enabled(mod), 'confirm is refused too, even with a pending secret');
    const none = { user: mod, session: { id: 'ses_none', userId: mod.id } };
    ok(/sign in with Discord again/.test((await call(financeRoutes, db, none, 'POST', '/admin/finance/mfa/start', {})).msg || ''), 'a session without a sign-in time is refused');
  });

  await step('S2.2 a fresh sign-in sets codes up; the staff member and the owner are told', async () => {
    const db = world(), mod = U(db, MOD);
    const auth = { user: mod, session: { id: 'ses_new', userId: mod.id, createdAt: iso(2 * MIN) } };
    const start = await call(financeRoutes, db, auth, 'POST', '/admin/finance/mfa/start', {});
    ok(start.status === 200 && /mfa\/confirm/.test(start.body || ''), 'the setup page opens');
    const conf = await call(financeRoutes, db, auth, 'POST', '/admin/finance/mfa/confirm', { code: mfa.codeAt(mfa.pendingSecret(mod), mfa.stepAt()) });
    ok(conf.status === 200 && mfa.enabled(mod), 'codes are on');
    const row = db.auditLog.filter((e) => e.action === 'mfa_enabled').pop();
    ok(row && row.meta && row.meta.signedInAt === auth.session.createdAt && row.meta.sessionId === 'ses_new', 'the audit row keeps the sign-in time and session');
    eq(db.notifications.filter((n) => n.userId === mod.id && n.type === 'security_alert').length, 1, 'the staff member gets one security alert');
    ok(db.notifications.some((n) => n.userId === OWNER.id && n.type === 'security_alert'), 'the owner is alerted');
    eq((db.securityEvents || []).filter((e) => e.type === 'mfa_enabled').map((e) => e.severity), ['high'], 'one high event (the duplicate medium one is gone)');
  });

  await step('S2.3 the 15 minutes count from the sign-in, not the start of set-up; /mfa/verify is unchanged', async () => {
    const db = world(), mod = U(db, MOD);
    const session = { id: 'ses_mid', userId: mod.id, createdAt: iso(10 * MIN) };
    ok((await call(financeRoutes, db, { user: mod, session }, 'POST', '/admin/finance/mfa/start', {})).status === 200, 'start at 10 minutes works');
    session.createdAt = iso(16 * MIN);
    const conf = await call(financeRoutes, db, { user: mod, session }, 'POST', '/admin/finance/mfa/confirm', { code: mfa.codeAt(mfa.pendingSecret(mod), mfa.stepAt()) });
    ok(/sign in with Discord again/.test(conf.msg || '') && !mfa.enabled(mod), 'confirm at 16 minutes is refused');
    const admin = U(db, ADMIN), setup = mfa.beginSetup(admin);
    ok(!mfa.confirmSetup(admin, mfa.codeAt(setup.secret, mfa.stepAt())).error, 'codes on (set up directly)');
    const old = { id: 'ses_old2', userId: admin.id, createdAt: iso(3 * DAY) };
    const v = await call(financeRoutes, db, { user: admin, session: old }, 'POST', '/admin/finance/mfa/verify', { code: mfa.codeAt(setup.secret, mfa.stepAt() + 1) });
    ok(/Code confirmed/.test(v.msg || '') && old.mfaAt, 'an old session still confirms a code: ' + v.msg);
    ok(String(require('../lib/financehtml').twoStepPage(db, mod, session, '')).includes('href="/auth/discord?next=/admin/finance/two-step"'), 'the two-step panel links to a new sign-in');
  });

  await step('S3.G1 owner-window re-enable of a disabled gift card needs a fresh code', async () => {
    const db = world(), owner = U(db, OWNER);
    const card = giftcards.createGiftCards(db, owner, { amountTokens: 50, reason: 'Event card' }).cards[0];
    giftcards.setGiftCardDisabled(db, owner, card.id, true, 'Leaked');
    const ev = db.auditLog.filter((e) => e.action === 'gift_card_disabled').pop();
    const no = await call(v9, db, { user: owner, session: {} }, 'POST', '/admin/activity/' + ev.id + '/reverse', { reason: 'Turn it back on' });
    ok(/two-step/i.test(no.msg || '') && card.disabledAt && economy.reservedLeft(db, 'giftcard:' + card.id) === 0, 'without a code nothing changes: ' + no.msg);
    const yes = await call(v9, db, withCode(db, OWNER), 'POST', '/admin/activity/' + ev.id + '/reverse', { reason: 'Turn it back on' });
    ok(!card.disabledAt && economy.reservedLeft(db, 'giftcard:' + card.id) === 5000, 'with a code it is enabled and funded again: ' + yes.msg);
    ok(!v9.MONEY_REVERSALS.has('gift_card_enabled'), 'undoing an enable (it disables) needs no code');
  });

  await step('S3.G2 raising the referral reward needs a fresh code; lowering it does not', async () => {
    const db = world();
    const body = (r) => ({ minimumEntryTokens: '0.5', maximumEntryTokens: '1000', referralRewardTokens: r });
    const no = await call(v9, db, { user: U(db, OWNER), session: {} }, 'POST', '/admin/platform/economy', body('100'));
    ok(/two-step/i.test(no.msg || '') && Number(db.settings.referralRewardCents || 0) === 0, 'without a code the reward stays 0: ' + no.msg);
    await call(v9, db, withCode(db, OWNER), 'POST', '/admin/platform/economy', body('100'));
    eq(db.settings.referralRewardCents, 10000, 'with a code it is 100 Tokens');
    const down = await call(v9, db, { user: U(db, OWNER), session: {} }, 'POST', '/admin/platform/economy', body('0'));
    ok(db.settings.referralRewardCents === 0 && /updated/.test(down.msg || ''), 'lowering it needs no code');
    const limits = await call(v9, db, { user: U(db, OWNER), session: {} }, 'POST', '/admin/platform/economy', { ...body('0'), maximumEntryTokens: '900' });
    ok(db.settings.maximumEntryCents === 90000 && /updated/.test(limits.msg || ''), 'other limits need no code');
  });

  await step('S3.G3 a staff-funded tournament prize follows the staff limits and counts toward them', async () => {
    const db = world(), mod = U(db, MOD), owner = U(db, OWNER);
    ok(economy.reserve(db, { key: 'staff:' + mod.id, amountCents: 100000, from: 'business', reason: 'budget' }).ok, 'a $1,000 funded budget');
    db.settings.finance = { ...db.settings.finance, staffBudgets: { [mod.id]: { dailyCents: 10000, monthlyCents: 0 } } };
    const big = tourney('trn_000000000000000a', 50000, mod); db.tournaments.push(big);
    const r1 = T.fundPrize(db, big, mod);
    ok(/promotional budget/.test(r1.error || '') && economy.reservedLeft(db, 'tournament:' + big.id) === 0, 'a 500-Token prize is refused: ' + (r1.error || 'ok'));
    big.status = 'cancelled';
    const t80 = tourney('trn_000000000000000b', 8000, mod); db.tournaments.push(t80);
    ok(T.fundPrize(db, t80, mod).ok && economy.reservedLeft(db, 'tournament:' + t80.id) === 8000, 'an 80-Token prize is funded');
    eq(security.staffMintedCents(db, mod.id), 8000, 'and counted in the staff total');
    ok(/promotional budget/.test(giveaways.create(db, mod, { title: 'Drop', prizeTokens: 30, winners: 1, minutes: 60, reason: 'Weekend drop' }).error || ''), 'a 30-Token giveaway the same day is refused');
    t80.status = 'cancelled';
    const g = giveaways.create(db, mod, { title: 'Drop', prizeTokens: 30, winners: 1, minutes: 60, reason: 'Weekend drop' });
    ok(g.giveaway || g.ok, 'after the tournament is cancelled the giveaway fits: ' + (g.error || 'ok'));
    const ot = tourney('trn_000000000000000c', 50000, owner); db.tournaments.push(ot);
    ok(T.fundPrize(db, ot, owner).ok && economy.reservedLeft(db, 'tournament:' + ot.id) === 50000, 'the owner funds a 500-Token prize');
  });

  await step('S3.G4 the owner lowering a stocked gift-store price needs a fresh code', async () => {
    const db = world(), gs = require('../lib/giftshop'), routes = require('../lib/giftshopRoutes');
    const base = { brand: 'Steam', name: 'Steam $50', category: Object.keys(gs.CATEGORY_NAME)[0], where: 'global', description: '', color: '#123456', priceTokens: '50', confirmRegion: '1' };
    const added = gs.addCard(db, U(db, OWNER), base); ok(added.ok, JSON.stringify(added.error));
    const post = (auth, price) => call(routes, db, auth, 'POST', '/admin/gift-store/cards/' + added.card.id, {}, { extra: { parseMultipart: async () => Object.entries({ ...base, priceTokens: price }).map(([name, data]) => ({ name, data })), attachmentContentLooksSafe: () => false } });
    const no = await post({ user: U(db, OWNER), session: {} }, '1');
    ok(/two-step/i.test(no.msg || '') && gs.cardById(db, added.card.id).priceCents === 5000, 'without a code the price stays: ' + no.msg);
    ok((await post({ user: U(db, OWNER), session: {} }, '55')) && gs.cardById(db, added.card.id).priceCents === 5500, 'raising needs no code');
    ok(/Only the owner can lower/.test(gs.updateCard(db, U(db, ADMIN), added.card.id, { ...base, priceTokens: '1' }).error || '') && gs.cardById(db, added.card.id).priceCents === 5500, 'staff still cannot lower it (no change)');
    await post(withCode(db, OWNER), '1');
    eq(gs.cardById(db, added.card.id).priceCents, 100, 'with a code the owner lowers it');
  });

  const kinds = (db, k) => (db.finance.journal || []).filter((e) => e.kind === k).length;
  await step('S4 money steps clicked twice run once (regression)', async () => {
    { const db = world(), p = U(db, PLAYERS[0]), owner = U(db, OWNER);
      cash.setPayoutDestination(db, p, { provider: 'manual_usdt', label: 'USDT', account: ADDR });
      const w = cash.requestWithdrawal(db, p, 4000, { requestKey: 'k1' }).withdrawal;
      ok(cash.requestWithdrawal(db, p, 4000, { requestKey: 'k1' }).duplicate === true, 'the same request key returns the same withdrawal');
      ok(cash.review(db, owner, w.id, 'reject', 'Wrong address').ok && /already/.test(cash.review(db, owner, w.id, 'reject', 'Wrong address').error || '') && /already/.test(cash.review(db, owner, w.id, 'approve', 'Oops, approve').error || ''), 'reject twice / approve after reject refused');
      ok(kinds(db, 'withdrawal_released') === 1 && cash.cashBalances(db, p.id).available === 10000, 'released once');
      const w2 = cash.requestWithdrawal(db, p, 3000, { requestKey: 'k2' }).withdrawal;
      ok(cash.cancelWithdrawal(db, p, w2.id).ok && /no longer/.test(cash.cancelWithdrawal(db, p, w2.id).error || '') && kinds(db, 'withdrawal_released') === 2, 'cancel twice: released once');
      const w3 = cash.requestWithdrawal(db, p, 3000, { requestKey: 'k3' }).withdrawal;
      ok(cash.startManualPayout(db, owner, w3.id).ok && /processing, not approved/.test(cash.startManualPayout(db, owner, w3.id).error || '') && kinds(db, 'payout_sent') === 1, 'payout start twice: sent once');
      ok(cash.failManualPayout(db, owner, w3.id, 'Nothing was sent at all').ok && cash.failManualPayout(db, owner, w3.id, 'Nothing was sent at all').ok && w3.status === 'processing' && kinds(db, 'payout_failed') === 0, '"not sent" twice moves no money');
      const a1 = cash.applyPayoutResult(db, w3, 'failed', 'manual'), a2 = cash.applyPayoutResult(db, w3, 'failed', 'manual'), a3 = cash.applyPayoutResult(db, w3, 'paid', 'manual');
      ok(a1.ok && a2.noop && a3.noop && kinds(db, 'payout_failed') === 1 && kinds(db, 'payout_completed') === 0, 'a payout result applied twice is a no-op'); }
    { const db = world(), p = U(db, PLAYERS[0]), owner = U(db, OWNER);
      cash.setPayoutDestination(db, p, { provider: 'manual_usdt', label: 'USDT', account: ADDR });
      db.settings.finance = { ...db.settings.finance, realMoneyEnabled: true };
      Object.assign(p, { bannedAt: iso(DAY), bannedByUserId: MOD.id, banReason: 'Abuse' });
      const f1 = cash.ownerFinalSettlement(db, owner, p, 3000, 'Final payment of winnings', { legalConfirm: true }), f2 = cash.ownerFinalSettlement(db, owner, p, 3000, 'Final payment of winnings', { legalConfirm: true });
      ok(f1.ok && /in progress|24 hours/.test(f2.error || '') && db.finance.withdrawals.length === 1, 'final settlement twice: one withdrawal'); }
    { const db = world(), p = U(db, PLAYERS[0]), owner = U(db, OWNER);
      const bought = require('../lib/shop').buyVip(db, p, Date.now(), { payWith: 'cash', requestKey: 'vip1' });
      const sale = economy.sales(db).slice(-1)[0];
      ok(!bought.error && economy.refundSale(db, owner, sale.id, 'Refund for test').ok && /Only delivered/.test(economy.refundSale(db, owner, sale.id, 'Refund for test').error || '') && cash.cashBalances(db, p.id).available === 10000, 'sale refund twice: refunded once'); }
    { const db = world(), owner = U(db, OWNER);
      const g = giveaways.create(db, owner, { title: 'Probe drop', prizeTokens: 5, winners: 1, minutes: 60, reason: 'Probe' }).giveaway || db.giveaways[0];
      g.entrantIds = [U(db, PLAYERS[0]).id]; g.vipOnly = false; U(db, PLAYERS[0]).connections = { roblox: { connected: true, userId: '901' } };
      const paid = (uid, type) => (db.ledger || []).filter((e) => e.userId === uid && e.type === type).reduce((s, e) => s + e.amountCents, 0);
      ok(giveaways.draw(db, g, owner).ok && /already finished/.test(giveaways.draw(db, g, owner).error || '') && paid(U(db, PLAYERS[0]).id, 'giveaway_prize') === 500, 'giveaway draw twice: paid once');
      const t = { id: 'trn_00000000000000cc', title: 'Old cup', prizeType: 'tokens', prizeCents: 0, prizeSplit: [], status: 'completed', entrants: [], prizeTransactionIds: [], unpaidPrizes: [{ userId: U(db, PLAYERS[2]).id, amountCents: 700, label: '1st', reason: 'not funded', at: iso(DAY) }] };
      db.tournaments.push(t);
      ok(T.payUnpaidPrizes(db, t, owner).ok && /No unpaid/.test(T.payUnpaidPrizes(db, t, owner).error || '') && paid(U(db, PLAYERS[2]).id, 'tournament_prize') === 700, 'tournament pay-unpaid twice: paid once'); }
    { const db = world(), owner = U(db, OWNER), mod = U(db, MOD);
      const card = giftcards.createGiftCards(db, owner, { amountTokens: 5, reason: 'Reversal test' }).cards[0];
      giftcards.setGiftCardDisabled(db, mod, card.id, true, 'leak');
      const ev = db.auditLog.filter((e) => e.action === 'gift_card_disabled').pop();
      const r1 = v9.reverseStaffAction(db, owner, ev, 'undo it'); ev.reversedAt = new Date().toISOString();
      ok(r1.ok && /already changed/.test(v9.reverseStaffAction(db, owner, ev, 'undo it').error || ''), 'owner reversal twice: second refused'); }
    { const db = world(), owner = U(db, OWNER), p = U(db, PLAYERS[3]), adj = require('../lib/adjustments');
      const a = adj.create(db, owner, { requestKey: 'rk-a', userId: p.id, balanceType: 'bonus', direction: 'credit', amount: '5', reasonCode: 'incorrect_prize', reasonText: 'Missed prize for the cup', confirm: 'I confirm this balance adjustment is correct' });
      const id = a.adjustment && a.adjustment.id;
      ok(a.ok && adj.reverse(db, owner, id, 'Credited by mistake', 'rk-r1').ok && /Already reversed/.test(adj.reverse(db, owner, id, 'Credited by mistake', 'rk-r2').error || '') && adj.reverse(db, owner, id, 'Credited by mistake', 'rk-r1').duplicate, 'adjustment reversal twice: refused, same key same answer'); }
    { const db = world();
      const m = _test.createMatch(db, U(db, PLAYERS[0]), { mode: '1v1', region: 'EU', ruleset: 'Standard', firstTo: 5, prizeType: 'cash', cashEntryDollars: '10' }, { testCash: true }).match;
      m.joinerId = U(db, PLAYERS[1]).id; m.joinerPlayerIds = [m.joinerId]; m.status = 'active'; m.startedAt = iso(30 * MIN); m.readyUserIds = [m.creatorId, m.joinerId];
      cash.lockStake(db, m, U(db, PLAYERS[1]), m.entryCents, { testOverride: true });
      m.status = 'confirming'; m.reports = [{ reporterId: m.creatorId, winnerId: m.creatorId, result: 'victory' }]; m.reportAnswerBy = iso(MIN);
      const first = v9.applyDeadlines(db, m), second = v9.applyDeadlines(db, m);
      ok(first === true && second === false && m.status === 'settled' && -journal.balance(db, 'player:' + m.creatorId + ':cash:hold') === 1800 && kinds(db, 'cash_settled') <= 1, 'an expired result applied twice settles once'); }
  });

  await step('S5.1 giveaway late payment writes one audit row', async () => {
    const db = world(), owner = U(db, OWNER);
    const g = { id: 'gvw_00000000000000bb', title: 'Old drop', prizeType: 'tokens', prizeCents: 300, winnerCount: 1, status: 'ended', entrantIds: [], winnerIds: [U(db, PLAYERS[1]).id], unpaidWinnerIds: [U(db, PLAYERS[1]).id], createdByUserId: owner.id, createdAt: iso(DAY) };
    db.giveaways.push(g);
    ok(giveaways.payUnpaid(db, g, owner).ok, 'paid');
    giveaways.payUnpaid(db, g, owner);
    const rows = db.auditLog.filter((e) => e.action === 'giveaway_unpaid_paid');
    ok(rows.length === 1 && rows[0].actorUserId === owner.id && rows[0].targetId === g.id && rows[0].after.totalCents === 300 && rows[0].after.paidUserIds[0] === PLAYERS[1].id, 'one row, actor owner, 300 cents; a second run adds none');
  });

  await step('S5.2-4 reasons: staff budget returned, gift card enable/disable, reasons inside "after" shown and searched', async () => {
    const db = world(), owner = U(db, OWNER), mod = U(db, MOD);
    economy.reserve(db, { key: 'staff:' + mod.id, amountCents: 5000, from: 'business', reason: 'budget' });
    fa.defundStaffBudget(db, owner, mod, 'Moderator left the team');
    eq(db.auditLog.filter((e) => e.action === 'finance_staff_budget_returned').pop().reason, 'Moderator left the team', 'the defund row keeps the reason');
    const card = giftcards.createGiftCards(db, owner, { amountTokens: 5, reason: 'Event card' }).cards[0];
    giftcards.setGiftCardDisabled(db, owner, card.id, true, 'Leaked in chat');
    const dis = db.auditLog.filter((e) => e.action === 'gift_card_disabled').pop();
    ok(dis.reason === 'Leaked in chat' && dis.after.reservedCents === 0, 'disable: reason on the row, nothing set aside');
    giftcards.setGiftCardDisabled(db, owner, card.id, false, 'Event again');
    const en = db.auditLog.filter((e) => e.action === 'gift_card_enabled').pop();
    ok(en.reason === 'Event again' && en.after.reservedCents === 500, 'enable: reason and the 5 Tokens set aside again');
    store.audit(db, { actorUserId: mod.id, action: 'admin_user_ban', targetType: 'user', targetId: PLAYERS[0].id, before: { bannedAt: null }, after: { bannedAt: new Date().toISOString(), reason: 'Chargeback fraud ring' } });
    const page = String(require('../lib/staffhtml').activityPage(db, owner, { q: 'chargeback fraud' }, ''));
    ok(page.includes('Reason: Chargeback fraud ring'), 'the Owner window finds and shows a reason kept inside "after"');
  });

  await step('S5.5 a staff decision names the staff member on match_settled / match_refund', async () => {
    const db = world(), mod = U(db, MOD);
    const live = () => { const r = _test.createMatch(db, U(db, PLAYERS[1]), { mode: '1v1', region: 'EU', ruleset: 'Standard', firstTo: 5, entryPreset: 'free', prizeType: 'free' }, {}); const m = r.match; m.joinerId = U(db, PLAYERS[2]).id; m.joinerPlayerIds = [m.joinerId]; m.status = 'active'; m.startedAt = iso(10 * MIN); m.readyUserIds = [m.creatorId, m.joinerId]; disputes.openCase(db, m, 'staff_call'); return m; };
    const m1 = live();
    ok(disputes.resolve(db, mod, m1, 'award_creator', 'Clip shows the creator won').ok, 'resolved');
    ok(db.auditLog.filter((e) => e.action === 'match_settled' && e.targetId === m1.id).pop().actorUserId === mod.id, 'match_settled actor is the Moderator');
    const m2 = live();
    ok(disputes.resolve(db, mod, m2, 'no_contest', 'Server crashed for both teams').ok, 'no contest');
    ok(db.auditLog.filter((e) => e.action === 'match_refund' && e.targetId === m2.id).pop().actorUserId === mod.id, 'match_refund actor is the Moderator');
    const m3 = _test.createMatch(db, U(db, PLAYERS[3]), { mode: '1v1', region: 'EU', ruleset: 'Standard', firstTo: 5, entryPreset: 'free', prizeType: 'free' }, {}).match;
    ok(_test.refund(db, m3, 'Nobody joined in time'), 'refunded');
    ok(db.auditLog.filter((e) => e.action === 'match_refund' && e.targetId === m3.id).pop().actorUserId === null, 'an automatic refund stays "System"');
  });

  await step('S5.6 a two-step recovery code leaves a high security event', async () => {
    const db = world(), mod = U(db, MOD);
    const setup = mfa.beginSetup(mod), conf = mfa.confirmSetup(mod, mfa.codeAt(setup.secret, mfa.stepAt()));
    const v = await call(financeRoutes, db, { user: mod, session: { id: 'ses_r', userId: mod.id, createdAt: iso(3 * DAY) } }, 'POST', '/admin/finance/mfa/verify', { code: conf.recovery[0] });
    ok(/Recovery code used/.test(v.msg || ''), v.msg);
    const ev = (db.securityEvents || []).filter((e) => e.type === 'mfa_recovery_used');
    ok(ev.length === 1 && ev[0].severity === 'high' && /7 left/.test(ev[0].detail), 'one high event with the codes left');
    ok(db.notifications.some((n) => n.userId === OWNER.id && n.type === 'security_alert' && /mfa recovery used/.test(n.title)), 'the owner is alerted');
  });

  await step('S5.7 a player cancelling a withdrawal writes an audit row', async () => {
    const db = world(), p = U(db, PLAYERS[0]);
    cash.setPayoutDestination(db, p, { provider: 'manual_usdt', label: 'USDT', account: ADDR });
    const w = cash.requestWithdrawal(db, p, 3000, { requestKey: 'kk' }).withdrawal;
    ok(cash.cancelWithdrawal(db, p, w.id).ok, 'cancelled');
    const row = db.auditLog.filter((e) => e.action === 'withdrawal_canceled' && e.targetId === w.id);
    ok(row.length === 1 && row[0].actorUserId === p.id && row[0].after.amountCents === 3000 && row[0].after.status === w.status, 'one row with the amount and status');
  });

  if (failed.length) { console.error('\n' + failed.length + ' part(s) failed: ' + failed.join(' | ')); process.exit(1); }
  console.log('\nTokenBlox security fix checks passed (' + checks + ' checks)');
})().catch((e) => { console.error(e); process.exit(1); });
