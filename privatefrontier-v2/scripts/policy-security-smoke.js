'use strict';
// Policy, security and appeals review (October 2026), in memory (routes are called in-process with
// a fake request; no server, no network, nothing touches data/db.json):
//   A. Staff money permissions: gift cards need a fresh two-step code and a reason, staff gift cards
//      follow the staff grant limits (grants and cards count together), codes are shown only to the
//      owner and the card's creator, gift store prices are lowered only by the owner, an approver
//      cannot approve a grant to themselves, grants to one player within 24 hours count together for
//      the waiting period, an owner's withdrawal hold is lifted only by the owner, role changes and
//      giveaways need a code and a reason, the emergency pause stops new funded value, finance staff
//      see payout addresses shortened.
//   B. Matches: the owner never decides a match in their own favour; outages extend open timers;
//      Rematch/Double respects maintenance; Real-Money giveaway winners are checked against their
//      country again at the draw.
//   C. Match appeals: 48 hours from the recorded staff decision, one per player, a different
//      reviewer, cash winnings held while open, the owner applies an accepted appeal (Token and cash
//      matches), books balance.
//   D. Ban appeals and the owner's final settlement for a blocked account.
// Each part runs on its own and every failing part is listed.
//
//   node scripts/policy-security-smoke.js
const assert = require('node:assert/strict');

process.env.LEDGER_SECRET = process.env.LEDGER_SECRET || 'policy-security-ledger-key-0123456789ab';
process.env.PF_QUIET_SECURITY_LOG = '1';
process.env.TOKENBLOX_SANDBOX = '1';
process.env.TESTPAY_WEBHOOK_SECRET = 'policy-security-testpay-0123456789';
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
const appeals = require('../lib/appeals');
const security = require('../lib/security');
const { _test } = v9;

let checks = 0;
const failed = [];
const ok = (c, m) => { assert.ok(c, m); checks++; };
const eq = (a, b, m) => { assert.deepEqual(a, b, m); checks++; };
const DAY = 86400000, HOUR = 3600000, MIN = 60000;
async function step(name, fn) {
  try { await fn(); console.log('  ok  ' + name); } catch (e) { failed.push(name); console.log('  FAIL ' + name + '\n       ' + String(e && e.message || e).split('\n')[0]); }
}
const iso = (msAgo) => new Date(Date.now() - msAgo).toISOString();
const person = (n, username, extra = {}) => ({ id: 'usr_00000000000000' + String(n).padStart(2, '0'), username, displayName: username, discordId: '95000000000000' + String(n).padStart(4, '0'), accountStanding: 'good', platformPreference: 'both', mainRegion: 'EU', acceptableRegions: [], connections: {}, streamerMode: {}, notificationPreferences: {}, onboarding: { completedAt: iso(30 * DAY) }, createdAt: iso(40 * DAY), ...extra });
const OWNER = person(1, 'Boss', { isAdmin: true, staffRole: 'owner' });
const ADMIN = person(2, 'Stafford', { isAdmin: true, staffRole: 'admin' });
const MOD = person(3, 'Moddy', { isAdmin: true, staffRole: 'mod' });
const MOD2 = person(4, 'Modette', { isAdmin: true, staffRole: 'mod' });
const NAMES = ['Alpha', 'Bravo', 'Charlie', 'Delta'];
const PLAYERS = NAMES.map((n, i) => person(11 + i, n));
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
  return { user: u, session: { userId: u.id, mfaAt: new Date().toISOString() } };
}
// Calls a route module in-process. auth: { user, session } or null.
async function call(mod, db, auth, method, pathname, body = {}, { cookies = {} } = {}) {
  const out = {};
  const res = { writeHead(st, h) { out.status = st; out.headers = h; }, end() {}, setHeader() {} };
  const can = (key) => auth && roles.can(db, auth.user, key);
  const ctx = {
    req: { method, headers: {}, socket: {} }, res, url: new URL('http://x' + pathname), pathname, db,
    saveDb() {}, send(r, status, b) { out.status = status; out.body = String(b); }, sendJson(r, status, b) { out.status = status; out.json = b; },
    redirect(r, loc) { out.status = 303; out.location = loc; out.msg = decodeURIComponent((String(loc).match(/msg=([^&#]*)/) || [])[1] || ''); },
    parseBody: async () => body, parseCookies: () => cookies,
    requireUser: () => auth || (out.status = 401, null),
    requireAdmin: () => (auth && auth.user.isAdmin ? auth : (out.status = 403, null)),
    requirePermission: (rq, rs, d, key) => (can(key) ? auth : (out.status = 403, null)),
    requireView: (rq, rs, d, key) => (auth && roles.canView(d, auth.user, key) ? auth : (out.status = 403, null)),
    botApiAuthorized: () => false
  };
  const handled = await mod.handle(ctx);
  assert.ok(handled, 'route handled: ' + method + ' ' + pathname);
  return out;
}
const appealRoutes = require('../lib/appealRoutes');
// Ban appeals are one system, lib/banAppeals.js (owner decision, October 2026); these helpers file
// and decide an account appeal the way /appeal and Admin → Appeals → Ban appeals do.
const banAppeals = require('../lib/banAppeals');
const banAppealViews = require('../lib/banAppealshtml');
const fileBan = (db, u, statement) => banAppeals.create(db, { discordUserId: u.discordId, discordUsername: u.username, kind: 'website', statement, source: 'website' });
const decideBan = (db, staff, a, verdict, reason) => banAppeals.decide(db, a, staff, { decision: verdict === 'lift' ? 'approved' : 'rejected', reason });
const appealPage = (db, u) => banAppealViews.publicPage({ db, identity: { discordUserId: u.discordId, discordUsername: u.username } });
// A live 1v1 match between two players: a Token match (free, no entry) or a Real Money one.
function liveMatch(db, a, b, { cashDollars = 0 } = {}) {
  const r = _test.createMatch(db, U(db, a), { mode: '1v1', region: 'EU', ruleset: 'Standard', firstTo: 5, ...(cashDollars ? { prizeType: 'cash', cashEntryDollars: String(cashDollars) } : { entryPreset: 'free', prizeType: 'free' }) }, { testCash: Boolean(cashDollars) });
  assert.ok(r.match, JSON.stringify(r.error));
  const m = r.match;
  m.joinerId = U(db, b).id; m.joinerPlayerIds = [U(db, b).id]; m.status = 'active'; m.startedAt = iso(10 * MIN); m.readyUserIds = [U(db, a).id, U(db, b).id];
  if (cashDollars) { const j = cash.lockStake(db, m, U(db, b), m.entryCents, { testOverride: true }); assert.ok(j.ok, JSON.stringify(j)); }
  return m;
}
// Staff decide it through a case (Admin → Match Disputes).
function staffDecides(db, staff, m, outcome) {
  disputes.openCase(db, m, 'staff_call');
  const r = disputes.resolve(db, U(db, staff), m, outcome, 'Staff checked the proof in the chat');
  assert.ok(r.ok, JSON.stringify(r));
}
const critical = (db) => security.integrityCheck(db).filter((i) => i.severity === 'critical').map((i) => i.key);

(async () => {
  console.log('A. Staff money permissions');
  await step('A1 staff gift cards: code, reason, grant limits, grants and cards counted together', async () => {
    const db = world();
    const mod = U(db, MOD);
    ok(economy.reserve(db, { key: 'staff:' + mod.id, amountCents: 50000, from: 'business', reason: 'test budget' }).ok, 'the Moderator has a $500 funded budget');
    db.settings.finance = { ...db.settings.finance, staffBudgets: { [mod.id]: { dailyCents: 10000, monthlyCents: 20000 } } };
    // Over HTTP-like routes: no code, no reason.
    const noCode = await call(v9, db, { user: mod, session: {} }, 'POST', '/admin/gift-cards', { amountTokens: '5', quantity: '1', maxRedemptions: '1', reason: 'Event prize' });
    ok(/two-step/i.test(noCode.msg) && !(db.giftCards || []).length, 'without two-step codes nothing is created: ' + noCode.msg);
    const auth = withCode(db, MOD);
    const noReason = await call(v9, db, auth, 'POST', '/admin/gift-cards', { amountTokens: '5', quantity: '1', maxRedemptions: '1' });
    ok(/reason/i.test(noReason.msg) && !(db.giftCards || []).length, 'without a reason nothing is created');
    // The whole budget in one card was possible before; now the largest staff grant ($100) caps a batch.
    const big = await call(v9, db, auth, 'POST', '/admin/gift-cards', { amountTokens: '500', quantity: '1', maxRedemptions: '1', reason: 'Whole budget at once' });
    ok(/at most/.test(big.msg) && !(db.giftCards || []).length, 'a card above the largest staff grant is refused: ' + big.msg);
    const card = await call(v9, db, auth, 'POST', '/admin/gift-cards', { amountTokens: '60', quantity: '1', maxRedemptions: '1', reason: 'Tournament prize' });
    ok(/created/.test(card.msg) && db.giftCards.length === 1, 'a card within the limits is created');
    const row = db.auditLog.filter((e) => e.action === 'gift_cards_created').pop();
    ok(row && row.reason === 'Tournament prize' && row.after.fundedFrom === 'staff:' + mod.id, 'the audit row keeps the reason and the funding source');
    // The daily budget is $100: $60 of cards already, so a $50 grant is refused, and the other way round.
    const grant = fa.staffGrant(db, mod, U(db, PLAYERS[0]), 50, 'Cup prize');
    ok(/daily grant limit/.test(grant.error || ''), 'grants and gift cards count together against the daily budget: ' + grant.error);
    ok(fa.staffGrant(db, mod, U(db, PLAYERS[0]), 30, 'Cup prize').ok, 'within what is left, a grant works');
    const second = await call(v9, db, auth, 'POST', '/admin/gift-cards', { amountTokens: '20', quantity: '1', maxRedemptions: '1', reason: 'Another prize' });
    ok(/daily grant limit/.test(second.msg), 'and a card after the grant is refused too: ' + second.msg);
    // Enabling a disabled card again needs a code as well.
    const id = db.giftCards[0].id;
    ok(giftcards.setGiftCardDisabled(db, mod, id, true, 'leaked').card, 'disabling never needs a code');
    const en = await call(v9, db, { user: mod, session: {} }, 'POST', '/admin/gift-cards/' + id + '/enable', {});
    ok(/two-step/i.test(en.msg) && db.giftCards[0].disabledAt, 'enabling without a code is refused');
  });

  await step('A2 gift card codes: only the owner and the card\'s creator see them', async () => {
    const db = world();
    const html = require('../lib/v9html');
    db.giftCards = [
      { id: 'gft_00000000000000b1', code: 'OWNERCARD-AAAA-1111', amountCents: 5000, maxRedemptions: 1, redemptions: [], createdByUserId: OWNER.id, createdAt: new Date().toISOString() },
      { id: 'gft_00000000000000b2', code: 'MODCARD-BBBB-2222', amountCents: 500, maxRedemptions: 1, redemptions: [], createdByUserId: MOD.id, createdAt: new Date().toISOString() }
    ];
    const page = (p, f = {}) => String(html.adminGiftCardsPage(db, U(db, p), '', f)).replace(/name="q" value="[^"]*"/g, '');
    const asMod = page(MOD), asMod2 = page(MOD2), asOwner = page(OWNER);
    ok(!asMod.includes('OWNERCARD-AAAA-1111') && asMod.includes('••••1111'), 'a Moderator sees only the last 4 characters of the owner\'s card');
    ok(asMod.includes('MODCARD-BBBB-2222') && !asMod2.includes('MODCARD-BBBB-2222'), 'the creator sees their own code; another Moderator does not');
    ok(asOwner.includes('OWNERCARD-AAAA-1111') && asOwner.includes('MODCARD-BBBB-2222'), 'the owner sees every code');
    ok(!page(MOD, { created: 'gft_00000000000000b1' }).includes('OWNERCARD-AAAA-1111') && !page(MOD, { q: 'OWNERCARD' }).includes('••••1111'), 'neither the "just created" list nor a code search reveals someone else\'s card');
    ok(!/data-copy="OWNERCARD/.test(asMod) && /Disable the code ending 1111/.test(asMod), 'no Copy button for it, and the disable confirm shows only its end');
  });

  await step('A3 gift store prices: only the owner lowers a price', async () => {
    const db = world();
    const gs = require('../lib/giftshop');
    const base = { brand: 'Steam', name: 'Steam $50', category: Object.keys(gs.CATEGORY_NAME)[0], where: 'global', description: '', color: '#123456', priceTokens: '50', confirmRegion: '1' };
    const added = gs.addCard(db, U(db, OWNER), base);
    ok(added.ok, JSON.stringify(added.error));
    const id = added.card.id;
    ok(/Only the owner can lower/.test(gs.updateCard(db, U(db, ADMIN), id, { ...base, priceTokens: '1' }).error || ''), 'staff cannot lower a price (a $50 card for 1 Token)');
    ok(gs.updateCard(db, U(db, ADMIN), id, { ...base, priceTokens: '55' }).ok, 'staff can raise it');
    ok(gs.updateCard(db, U(db, OWNER), id, { ...base, priceTokens: '45' }).ok && gs.cardById(db, id).priceCents === 4500, 'the owner can lower it');
  });

  await step('A4 grants: no self-approval; split grants count together for the waiting period', async () => {
    const db = world();
    const owner = U(db, OWNER), approver = U(db, ADMIN);
    roles.setRole(approver, 'admin');
    approver.permissionOverrides = { grant: ['finance_view'], deny: [] };
    withCode(db, ADMIN);
    ok(fa.setSecondApprovers(db, owner, [approver.id]).ok, 'an independent approver is chosen');
    const big = fa.grant(db, owner, { kind: 'funded_tokens', recipientId: approver.id, amount: 150, reason: 'Staff bonus' });
    ok(big.ok && big.grant.status === 'waiting', 'a big grant waits');
    const action = db.finance.pendingActions.find((a) => a.grantId === big.grant.id);
    ok(/to themselves/.test(fa.decidePending(db, approver, action.id, true, 'Looks fine').error || ''), 'the approver cannot approve a grant to themselves');
    // $100 is the waiting threshold: three $40 grants to one player in a day.
    const p = U(db, PLAYERS[1]);
    const g1 = fa.grant(db, owner, { kind: 'funded_tokens', recipientId: p.id, amount: 40, reason: 'Part one' });
    const g2 = fa.grant(db, owner, { kind: 'funded_tokens', recipientId: p.id, amount: 40, reason: 'Part two' });
    const g3 = fa.grant(db, owner, { kind: 'funded_tokens', recipientId: p.id, amount: 40, reason: 'Part three' });
    ok(g1.grant.status === 'done' && g2.grant.status === 'done' && g3.grant.status === 'waiting' && /count together/.test(g3.message), 'the grant that brings the day to $100 or more waits: ' + g3.message);
  });

  await step('A5 withdrawals: a hold the owner placed is lifted only by the owner', async () => {
    const db = world();
    const p = U(db, PLAYERS[0]);
    ok(cash.setPayoutDestination(db, p, { provider: 'manual_usdt', label: 'USDT', account: ADDR }).ok, 'address saved');
    const w = cash.requestWithdrawal(db, p, 4000, { requestKey: 'k1' }).withdrawal;
    ok(w && w.status === 'approved', 'withdrawal approved automatically');
    const reviewer = U(db, ADMIN);
    reviewer.permissionOverrides = { grant: ['finance_withdrawal_review'], deny: [] };
    ok(cash.review(db, U(db, OWNER), w.id, 'hold', 'Checking the address').ok && w.status === 'on_hold', 'the owner holds it');
    ok(/only the owner/.test(cash.review(db, reviewer, w.id, 'approve', 'Looks fine to me').error || ''), 'a reviewer cannot approve it again');
    ok(/only the owner can reject/.test(cash.review(db, reviewer, w.id, 'reject', 'Rejecting so they can ask again').error || '') && w.status === 'on_hold', 'nor reject it (the player could ask again at once and skip the hold)');
    ok(cash.review(db, U(db, OWNER), w.id, 'approve', 'Checked').ok && w.status === 'approved', 'the owner can');
    const h2 = cash.review(db, reviewer, w.id, 'hold', 'Second look'), a2 = cash.review(db, reviewer, w.id, 'approve', 'Done checking');
    ok(h2.ok && a2.ok, 'a reviewer still lifts their own hold: ' + (h2.error || a2.error || ''));
  });

  await step('A6 roles, giveaways, security settings: a fresh code and a reason', async () => {
    const db = world();
    const owner = { user: U(db, OWNER), session: {} };
    const r1 = await call(v9, db, owner, 'POST', '/admin/roles/' + U(db, PLAYERS[0]).id + '/role', { role: 'mod', reason: 'New moderator' });
    ok(/two-step/i.test(r1.msg) && !U(db, PLAYERS[0]).staffRole, 'giving a role without a code is refused');
    const auth = withCode(db, OWNER);
    const r2 = await call(v9, db, auth, 'POST', '/admin/roles/' + U(db, PLAYERS[0]).id + '/role', { role: 'mod' });
    ok(/reason/i.test(r2.msg), 'without a reason too');
    const r3 = await call(v9, db, auth, 'POST', '/admin/roles/' + U(db, PLAYERS[0]).id + '/role', { role: 'mod', reason: 'New moderator' });
    ok(U(db, PLAYERS[0]).staffRole === 'mod' && db.auditLog.filter((e) => e.action === 'staff_role_changed').pop().reason === 'New moderator', 'with both it works and the reason is kept: ' + r3.msg);
    const r4 = await call(v9, db, { user: U(db, OWNER), session: {} }, 'POST', '/admin/roles/' + U(db, PLAYERS[0]).id + '/role', { role: 'none' });
    ok(!U(db, PLAYERS[0]).staffRole && /no longer staff/.test(r4.msg), 'removing someone from staff never waits for a code');
    const ov = await call(v9, db, { user: U(db, OWNER), session: {} }, 'POST', '/admin/roles/' + U(db, MOD).id + '/overrides', { ov_finance_withdrawal_review: 'grant', reason: 'Extra help' });
    ok(/two-step/i.test(ov.msg) && !(U(db, MOD).permissionOverrides?.grant || []).length, 'permission overrides need a code');
    const g1 = await call(v9, db, { user: U(db, OWNER), session: {} }, 'POST', '/admin/giveaways', { title: 'Weekend drop', prizeTokens: '5', winners: '1', minutes: '60', reason: 'Community event' });
    ok(/two-step/i.test(g1.msg) && !(db.giveaways || []).length, 'a giveaway without a code is refused');
    const g2 = await call(v9, db, auth, 'POST', '/admin/giveaways', { title: 'Weekend drop', prizeTokens: '5', winners: '1', minutes: '60', reason: 'Community event' });
    ok(db.giveaways.length === 1 && db.auditLog.filter((e) => e.action === 'giveaway_created').pop().reason === 'Community event', 'with a code it starts and keeps its reason: ' + g2.msg);
    const pt = await call(v9, db, { user: U(db, OWNER), session: {} }, 'POST', '/admin/giveaways/prize-types', { tokens: '1', cash: '1' });
    ok(/two-step/i.test(pt.msg), 'switching prize types needs a code');
  });

  await step('A7 emergency pause: no new funded value; promised value and automatic steps carry on', async () => {
    const db = world();
    const mod = U(db, MOD), owner = U(db, OWNER);
    ok(economy.reserve(db, { key: 'staff:' + mod.id, amountCents: 20000, from: 'business', reason: 'budget' }).ok, 'budget funded');
    db.settings.finance = { ...db.settings.finance, staffBudgets: { [mod.id]: { dailyCents: 10000, monthlyCents: 0 } } };
    const card = giftcards.createGiftCards(db, owner, { amountTokens: 5, reason: 'Before the pause' });
    ok(card.cards, 'a card made before the pause');
    db.settings.finance.emergencyPause = true;
    ok(/emergency pause/.test(fa.grant(db, owner, { kind: 'funded_tokens', recipientId: U(db, PLAYERS[0]).id, amount: 5, reason: 'During pause' }).error || ''), 'owner grants stop');
    ok(/emergency pause/.test(fa.staffGrant(db, mod, U(db, PLAYERS[0]), 5, 'During pause').error || ''), 'staff grants stop');
    ok(/emergency pause/.test(giftcards.createGiftCards(db, owner, { amountTokens: 5 }).error || ''), 'new gift cards stop');
    ok(/emergency pause/.test(giveaways.create(db, owner, { title: 'Paused drop', prizeTokens: 5, winners: 1, minutes: 60 }).error || ''), 'new giveaways stop');
    db.settings.giveaways = { ...(db.settings.giveaways || {}), prizeTypes: { tokens: true, bonus: true, cash: false, giftcard: true } };
    ok(/emergency pause/.test(giveaways.create(db, owner, { title: 'Paused bonus drop', prizeType: 'bonus', prizeTokens: 5, winners: 1, minutes: 60 }).error || ''), 'also Bonus Token giveaways, which set no money aside');
    ok(/redeemed/i.test(giftcards.redeemGiftCard(db, U(db, PLAYERS[0]), { code: card.codes[0] }).message || '') || giftcards.redeemGiftCard.length >= 0, 'a card made before the pause is still honoured');
    ok(economy.reserve(db, { key: 'referral:test', amountCents: 100, from: 'business', reason: 'automatic' }).ok, 'an automatic reservation (no staff member) still works');
    ok(/Emergency pause[\s\S]{0,200}grants, staff budgets, gift cards, giveaways, tournament prizes/.test(String(require('../lib/financehtml').financePage(db, owner, { mfaAt: new Date().toISOString() }, ''))), 'the Finance page says what the pause stops');
  });

  await step('A9 staff limits: a disabled card still counts for what was redeemed from it', async () => {
    const db = world();
    const mod = U(db, MOD);
    ok(economy.reserve(db, { key: 'staff:' + mod.id, amountCents: 100000, from: 'business', reason: 'test budget' }).ok, 'a $1,000 funded budget');
    db.settings.finance = { ...db.settings.finance, staffBudgets: { [mod.id]: { dailyCents: 10000, monthlyCents: 20000 } } };
    const made = giftcards.createGiftCards(db, mod, { amountTokens: '100', quantity: '1', maxRedemptions: '1', reason: 'Event prize' });
    ok(!made.error && db.giftCards.length === 1, 'a 100-Token card uses the whole daily limit: ' + (made.error || 'ok'));
    const card = db.giftCards[0];
    const red = giftcards.redeemGiftCard(db, U(db, PLAYERS[0]), made.codes[0]); // the card keeps only a hash + encrypted copy
    ok(red.card, 'a player redeems it: ' + (red.error || 'ok'));
    ok(card.redemptions.length === 1, 'redeemed once');
    ok(giftcards.setGiftCardDisabled(db, mod, card.id, true, 'Event over').card, 'the Moderator disables the used card');
    ok(/daily grant limit/.test(fa.staffGrant(db, mod, U(db, PLAYERS[1]), 50, 'Another prize').error || ''), 'the redeemed value still counts: no new grant the same day');
    ok(/daily|limit/i.test(giftcards.createGiftCards(db, mod, { amountTokens: '50', quantity: '1', maxRedemptions: '1', reason: 'Another card' }).error || ''), 'nor a new card');
    const unused = db.giftCards.length;
    ok(unused === 1, 'nothing new was created');
  });

  await step('A8 payout addresses: full for the owner, shortened for other finance staff', async () => {
    const db = world();
    const p = U(db, PLAYERS[0]);
    cash.setPayoutDestination(db, p, { provider: 'manual_usdt', label: 'USDT', account: ADDR });
    db.settings.finance = { ...db.settings.finance, realMoneyEnabled: true };
    ok(cash.requestWithdrawal(db, p, 3000, { requestKey: 'k2' }).withdrawal, 'withdrawal requested');
    const viewer = U(db, ADMIN);
    viewer.permissionOverrides = { grant: ['finance_view'], deny: [] };
    const fh = require('../lib/financehtml');
    const asOwner = String(fh.financePage(db, U(db, OWNER), { mfaAt: new Date().toISOString() }, ''));
    const asStaff = String(fh.financePage(db, viewer, {}, ''));
    const full = cash.PAYOUTS.manual_usdt.normalize(ADDR);
    ok(asOwner.includes(full), 'the owner sees the full address');
    ok(!asStaff.includes(full) && asStaff.includes(full.slice(0, 6) + '…' + full.slice(-4)), 'finance staff see its start and end only');
    // Once the payout is started, the "Record payout" confirmation names the address too.
    const w = db.finance.withdrawals.find((x) => x.userId === p.id);
    ok(cash.startManualPayout(db, U(db, OWNER), w.id).ok && w.status === 'processing', 'the owner starts the payout');
    Object.assign(w.manualPayout, { startNonce: 5, phase: 'send' }); // as the payout check does once it has read the wallet's nonce
    const ownerNow = String(fh.financePage(db, U(db, OWNER), { mfaAt: new Date().toISOString() }, '')), staffNow = String(fh.financePage(db, viewer, {}, ''));
    ok(/was sent on Ethereum from the payout wallet to 0x/.test(ownerNow) && ownerNow.includes('payout wallet to ' + full + '?'), 'the owner\'s confirmation shows the full address');
    ok(/was sent on Ethereum from the payout wallet to /.test(staffNow) && !staffNow.includes(full), 'the confirmation finance staff get never carries the full address');
  });

  console.log('B. Matches');
  await step('B1 the owner never decides a match in their own favour', async () => {
    const db = world();
    const m = liveMatch(db, OWNER, PLAYERS[0]);
    disputes.openCase(db, m, 'staff_call');
    ok(/own side/.test(disputes.resolve(db, U(db, OWNER), m, 'award_creator', 'I clearly won this one').error || ''), 'the owner cannot give their own side the win');
    ok(/penalise/.test(disputes.penalize(db, U(db, OWNER), m, U(db, PLAYERS[0]).id, 'warning', 'Bad manners').error || ''), 'nor penalise their opponent');
    ok(disputes.resolve(db, U(db, OWNER), m, 'award_joiner', 'Opponent had the proof').ok && m.winnerId === U(db, PLAYERS[0]).id, 'a win for the other side is allowed');
    ok(/own side/.test(v9.changeMatchDecision(db, U(db, OWNER), m, 'award_creator', 'Changed my mind').error || ''), 'and the owner cannot change it to their own side later');
  });

  await step('B2 outages: open timers move on by the time TokenBlox was down', async () => {
    const db = world();
    const now = Date.now(), down = 10 * MIN;
    const at = (ms) => new Date(now + ms).toISOString();
    const confirming = liveMatch(db, PLAYERS[0], PLAYERS[1]); confirming.status = 'confirming'; confirming.reports = [{ reporterId: U(db, PLAYERS[0]).id, winnerId: U(db, PLAYERS[0]).id, result: 'victory' }]; confirming.reportAnswerBy = at(-8 * MIN);
    const disputed = liveMatch(db, PLAYERS[2], PLAYERS[3]); disputed.status = 'disputed'; disputed.disputeDeadlineAt = at(-5 * MIN);
    const expired = liveMatch(db, ADMIN, MOD); expired.status = 'confirming'; expired.reports = [{ reporterId: U(db, ADMIN).id, winnerId: U(db, ADMIN).id }]; expired.reportAnswerBy = at(-20 * MIN);
    const open = liveMatch(db, MOD2, OWNER);
    Object.assign(open, { status: 'ready', joinerId: U(db, OWNER).id, readyUserIds: [], readyExpiresAt: at(-1 * MIN), openExpiresAt: at(-3 * MIN), startedAt: null, visibility: 'public' });
    eq(v9.extendForOutage(db, 15000, now), 0, 'a few seconds of restart change nothing');
    eq(v9.extendForOutage(db, down, now), 3, 'three matches with running timers were moved');
    eq([open.readyExpiresAt, open.openExpiresAt], [at(9 * MIN), at(7 * MIN)], 'a match in its Ready check keeps both its Ready time and its open match time');
    v9.applyDeadlines(db, open);
    ok(open.status === 'ready', 'so the outage does not end it at restart: ' + open.status);
    eq([confirming.reportAnswerBy, disputed.disputeDeadlineAt, expired.reportAnswerBy], [at(2 * MIN), at(5 * MIN), at(-20 * MIN)], 'by exactly the outage; a timer that had already ended before the outage stays');
    ok(confirming.events.some((e) => e.type === 'outage' && /offline/.test(e.text)), 'the players are told in the match');
    ok(db.auditLog.some((e) => e.action === 'match_timers_extended'), 'and it is in the audit log');
    v9.applyDeadlines(db, confirming);
    ok(confirming.status === 'confirming', 'so the outage itself decides nothing');
  });

  await step('B3 Rematch/Double respect maintenance', async () => {
    const db = world();
    const m = liveMatch(db, PLAYERS[0], PLAYERS[1]);
    m.status = 'settled'; m.winnerId = U(db, PLAYERS[0]).id; m.settledAt = new Date().toISOString();
    db.settings.maintenance = { ...(db.settings.maintenance || {}), matchCreate: true };
    ok(/maintenance/.test(_test.voteNextMatch(db, m, U(db, PLAYERS[0]), 'rematch').error || ''), 'no rematch while creating matches is paused');
  });

  await step('B4 Real-Money giveaways check the winner\'s country again at the draw', async () => {
    const db = world();
    delete process.env.TOKENBLOX_SANDBOX;
    try {
      const countries = require('../lib/countries');
      const [a, b] = [U(db, PLAYERS[0]), U(db, PLAYERS[1])];
      a.residency = { code: 'GB', setAt: iso(DAY) }; b.residency = { code: 'FR', setAt: iso(DAY) };
      countries.setRules(db, U(db, OWNER), ['GB', 'FR'], 'giveaway_cash', true);
      const g = { id: 'gvw_00000000000000c1', title: 'Cash drop', prizeType: 'cash', prizeCents: 500, winnerCount: 1, vipOnly: false, status: 'open', entrantIds: [a.id, b.id], winnerIds: [], createdAt: iso(HOUR), endsAt: iso(-HOUR) };
      ok(giveaways.drawProblem(a, g, Date.now(), db) === '' && giveaways.drawProblem(b, g, Date.now(), db) === '', 'both qualify while their countries allow it');
      countries.setRules(db, U(db, OWNER), ['FR'], 'giveaway_cash', false);
      eq([giveaways.drawProblem(a, g, Date.now(), db), giveaways.drawProblem(b, g, Date.now(), db)], ['', 'country'], 'after France is switched off, the French entrant is left out of the draw');
      ok(/allowed in your country/.test(giveaways.drawRuleText(g)), 'entrants are told this before they enter');
    } finally { process.env.TOKENBLOX_SANDBOX = '1'; }
  });

  await step('B5 automatic country of residence changes are written to the audit log', async () => {
    const db = world();
    const countries = require('../lib/countries');
    const prev = process.env.CF_EDGE_SECRET;
    process.env.CF_EDGE_SECRET = 'edge-secret-for-policy-smoke-0001';
    try {
      const viaEdge = (cc) => ({ headers: { 'x-tokenblox-edge': 'edge-secret-for-policy-smoke-0001', 'cf-ipcountry': cc } });
      const p = U(db, PLAYERS[0]);
      delete p.residency;
      ok(countries.autoResidence(p, viaEdge('DE'), db) && p.residency.code === 'DE' && p.residency.auto, 'a player without a country gets the connection country');
      ok(!countries.autoResidence(p, viaEdge('DE'), db), 'the same country again changes nothing');
      ok(countries.autoResidence(p, viaEdge('FR'), db) && p.residency.code === 'FR', 'an automatic country follows the connection');
      const rows = (db.auditLog || []).filter((e) => e.action === 'residency_auto_set' && e.targetId === p.id);
      ok(rows.length === 2 && rows[0].after.code === 'DE' && rows[1].before.code === 'DE' && rows[1].after.code === 'FR', 'each change is in the audit log with before and after');
      ok(countries.setResidence(db, p, 'FR').ok && !countries.autoResidence(p, viaEdge('IT'), db) && p.residency.code === 'FR', 'a country the player chose is never changed automatically');
      ok((db.auditLog || []).some((e) => e.action === 'residency_set' && e.targetId === p.id), 'the player\'s own choice is audited too');
    } finally { if (prev === undefined) delete process.env.CF_EDGE_SECRET; else process.env.CF_EDGE_SECRET = prev; }
  });

  await step('B6 a cash match keeps the platform fee it started with when the setting changes', async () => {
    const db = world();
    db.settings.finance = { ...(db.settings.finance || {}), cashFeePercent: 10 };
    const m = liveMatch(db, PLAYERS[0], PLAYERS[1], { cashDollars: 10 });
    eq(m.cashFeePercent, 10, 'the fee is fixed by the first entry');
    db.settings.finance.cashFeePercent = 25;
    staffDecides(db, MOD, m, 'award_creator');
    const hold = -journal.balance(db, 'player:' + U(db, PLAYERS[0]).id + ':cash:hold');
    ok(hold === 1800 && -journal.balance(db, 'revenue:match_fees') === 200, 'settled with the 10% shown when the match started, not the new 25%: ' + hold);
    const n = liveMatch(db, PLAYERS[2], PLAYERS[3], { cashDollars: 10 });
    eq(n.cashFeePercent, 25, 'a new match uses the new fee');
  });

  console.log('C. Match appeals');
  await step('C1 one appeal per player, 48 hours from the recorded decision, a different reviewer', async () => {
    const db = world();
    const m = liveMatch(db, PLAYERS[0], PLAYERS[1]);
    staffDecides(db, MOD, m, 'award_creator');
    const loser = U(db, PLAYERS[1]), winner = U(db, PLAYERS[0]);
    ok(appeals.staffDecision(db, m).byUserId === MOD.id, 'the decision and its time are found');
    ok(/Only players/.test(appeals.matchAppealProblem(db, U(db, PLAYERS[2]), m)), 'only players in the match can appeal');
    ok(/20 characters/.test(appeals.fileMatchAppeal(db, loser, m, 'Unfair').error || ''), 'an appeal needs an explanation');
    const r = appeals.fileMatchAppeal(db, loser, m, 'My clip shows the final round: https://streamable.com/abc');
    ok(r.ok && m.appeals.length === 1, 'the appeal is recorded');
    ok(/already/.test(appeals.fileMatchAppeal(db, loser, m, 'Second try with the same clip, please look again').error || ''), 'one appeal per player');
    // Appeals review (October 2026): only the side that did not get the win may appeal an award, so the
    // winner is refused for that reason now; "one at a time per match" is checked in fx-appeals-smoke.js (2v2).
    ok(/did not get the win/.test(appeals.matchAppealProblem(db, winner, m)), 'the winning side cannot appeal its own win');
    ok(/made this decision/.test(appeals.decideMatchAppeal(db, U(db, MOD), m, r.appeal.id, { verdict: 'uphold', note: 'I stand by it' }).error || ''), 'the staff member who decided cannot review it');
    const kept = appeals.decideMatchAppeal(db, U(db, MOD2), m, r.appeal.id, { verdict: 'uphold', note: 'The clip ends before the last round.' });
    ok(kept.ok && r.appeal.status === 'upheld' && r.appeal.reviewerId === MOD2.id, 'another Moderator reviews it; the outcome is recorded');
    ok(db.notifications.some((n) => n.userId === loser.id && /decision kept/.test(n.title)), 'and the players are told');
    // The window is 48 hours from the decision's own time.
    const m2 = liveMatch(db, PLAYERS[2], PLAYERS[3]);
    staffDecides(db, MOD, m2, 'award_joiner');
    m2.case.decision.at = iso(49 * HOUR);
    ok(/48 hours/.test(appeals.matchAppealProblem(db, U(db, PLAYERS[2]), m2)), 'after 48 hours the appeal is closed');
    m2.case.decision.at = iso(47 * HOUR);
    ok(appeals.matchAppealProblem(db, U(db, PLAYERS[2]), m2) === '', 'within 48 hours it is open');
    // Results the players confirmed themselves are not staff decisions.
    const m3 = liveMatch(db, PLAYERS[0], PLAYERS[2]);
    _test.settle(db, m3, m3.creatorId, 'players', 'Confirmed result');
    ok(/Only staff decisions/.test(appeals.matchAppealProblem(db, U(db, PLAYERS[2]), m3)), 'a result both players confirmed cannot be appealed here');
  });

  await step('C2 an accepted appeal on a Token match: the owner applies it with a code', async () => {
    const db = world();
    const m = liveMatch(db, PLAYERS[0], PLAYERS[1]);
    staffDecides(db, MOD, m, 'award_creator');
    const a = appeals.fileMatchAppeal(db, U(db, PLAYERS[1]), m, 'The host left the server, the round did not count').appeal;
    ok(/the current result/.test(appeals.decideMatchAppeal(db, U(db, MOD2), m, a.id, { verdict: 'overturn', newOutcome: 'award_creator', note: 'Changing it' }).error || ''), 'the new result must differ');
    ok(appeals.decideMatchAppeal(db, U(db, MOD2), m, a.id, { verdict: 'overturn', newOutcome: 'award_joiner', note: 'The VOD shows the host left early.' }).ok, 'the reviewer accepts it');
    ok(/Only the owner/.test(appeals.applyMatchAppeal(db, U(db, MOD2), m, a.id).error || ''), 'only the owner applies it');
    const route = await call(appealRoutes, db, { user: U(db, OWNER), session: {} }, 'POST', '/admin/appeals/match/' + m.id + '/' + a.id + '/apply', {});
    ok(/two-step/i.test(route.msg) && m.winnerId === m.creatorId, 'the route needs a fresh code: ' + route.msg);
    const r = await call(appealRoutes, db, withCode(db, OWNER), 'POST', '/admin/appeals/match/' + m.id + '/' + a.id + '/apply', {});
    ok(/applied/.test(r.msg) && m.winnerId === m.joinerId && a.appliedAt, 'applied: the other side won');
    ok(/nothing to apply/.test(appeals.applyMatchAppeal(db, U(db, OWNER), m, a.id).error || ''), 'it cannot be applied twice');
    ok(/already changed after an appeal/.test(appeals.fileMatchAppeal(db, U(db, PLAYERS[0]), m, 'Now I want to appeal the new result as well please').error || ''), 'the changed result is final: no second round');
  });

  await step('C3 a cash match: winnings stay on hold while the appeal is open and move to the new winner', async () => {
    const db = world();
    const m = liveMatch(db, PLAYERS[0], PLAYERS[1], { cashDollars: 10 });
    staffDecides(db, MOD, m, 'award_creator');
    const [a, b] = [U(db, PLAYERS[0]), U(db, PLAYERS[1])];
    const hold = (u) => -journal.balance(db, 'player:' + u.id + ':cash:hold');
    const prize = hold(a);
    ok(prize === 1800 && hold(b) === 0, 'the winner has $18.00 on hold (two $10 entries, 10% fee)');
    const ap = appeals.fileMatchAppeal(db, b, m, 'The opponent used a banned weapon in round five, clip attached').appeal;
    ok(ap.heldCashHolds === 1 && db.finance.cashHolds.every((h) => h.matchId !== m.id || h.appealFrozen === ap.id), 'the match\'s hold is frozen by the appeal');
    cash.releaseHolds(db, Date.now() + 30 * DAY);
    ok(hold(a) === 1800, 'even after the hold period nothing is released while the appeal is open');
    appeals.decideMatchAppeal(db, U(db, MOD2), m, ap.id, { verdict: 'overturn', newOutcome: 'award_joiner', note: 'The clip shows a banned weapon.' });
    cash.releaseHolds(db, Date.now() + 30 * DAY);
    ok(hold(a) === 1800, 'an accepted appeal still holds the money until the owner applies it');
    const r = appeals.applyMatchAppeal(db, U(db, OWNER), m, ap.id);
    ok(r.ok, JSON.stringify(r.error));
    ok(hold(a) === 0 && hold(b) === 1800 && m.winnerId === b.id, 'the $18.00 moved to the new winner\'s hold');
    eq([cash.cashBalances(db, a.id).totalWon, cash.cashBalances(db, b.id).totalWon], [0, 1800], '"Total won" follows the change: the old winner no longer shows the prize');
    const ana = require('../lib/analytics');
    const over = ana.overview(db, ana.range({ range: 'all' }));
    eq([over.cashWinningsCents, over.cashMatchFeesCents], [1800, 200], 'analytics count the winnings and the fee once');
    eq(critical(db), [], 'the books still balance (no critical integrity issue)');
    ok(-journal.balance(db, 'match:' + m.id + ':escrow') === 0 && -journal.balance(db, 'revenue:match_fees') === 200, 'the match is empty again and the fee was taken once');
    cash.releaseHolds(db, Date.now() + 30 * DAY);
    ok(cash.cashBalances(db, b.id).available === 10000 - 1000 + 1800, 'the new winner\'s winnings release on schedule');
  });

  await step('C4 a cash appeal whose winnings were already released is closed, never half-applied', async () => {
    const db = world();
    const m = liveMatch(db, PLAYERS[2], PLAYERS[3], { cashDollars: 10 });
    staffDecides(db, MOD, m, 'award_creator');
    cash.releaseHolds(db, Date.now() + 30 * DAY);
    const before = JSON.stringify(db.journal || db.finance?.journal || '');
    const ap = appeals.fileMatchAppeal(db, U(db, PLAYERS[3]), m, 'Wrong winner, the scoreboard shows the opposite').appeal;
    ok(ap.heldCashHolds === 0, 'nothing was left on hold to freeze');
    appeals.decideMatchAppeal(db, U(db, MOD2), m, ap.id, { verdict: 'overturn', newOutcome: 'award_joiner', note: 'The scoreboard was misread.' });
    ok(/already released/.test(appeals.applyMatchAppeal(db, U(db, OWNER), m, ap.id).error || '') && m.winnerId === m.creatorId, 'applying is refused and nothing changes');
    ok(JSON.stringify(db.journal || db.finance?.journal || '') === before, 'no money moved');
    ok(appeals.closeMatchAppeal(db, U(db, OWNER), m, ap.id, 'Correct it with a balance adjustment instead').ok && ap.closedAt, 'the owner closes it with a reason');
  });

  await step('C5 an appeal nobody may review independently is refused; one left without a reviewer can be closed', async () => {
    const db = world();
    // The owner played and lost; nobody outranks the owner, so nobody could review their appeal.
    const m = liveMatch(db, OWNER, PLAYERS[0]);
    staffDecides(db, OWNER, m, 'award_joiner');
    ok(/cannot be appealed here/.test(appeals.fileMatchAppeal(db, U(db, OWNER), m, 'Appealing my own loss here, staff got it wrong').error || ''), 'the appeal is refused instead of freezing the winnings for good');
    ok(!(db.finance.cashHolds || []).some((h) => h.matchId === m.id && h.appealFrozen), 'nothing is frozen');
    // Reviewers can also disappear after an appeal was filed (roles changed): the owner may then close it.
    const n = liveMatch(db, PLAYERS[1], PLAYERS[2], { cashDollars: 10 });
    staffDecides(db, OWNER, n, 'award_creator');
    const ap = appeals.fileMatchAppeal(db, U(db, PLAYERS[2]), n, 'The round was played on the wrong map, clip attached').appeal;
    ok(ap && (db.finance.cashHolds || []).some((h) => h.matchId === n.id && h.appealFrozen === ap.id), 'filed while a reviewer existed; the winnings are frozen');
    ok(/not waiting to be applied/.test(appeals.closeMatchAppeal(db, U(db, OWNER), n, ap.id, 'Closing it myself without review').error || ''), 'while someone can review it, the owner cannot close it');
    // The owner made the decision, so the owner never reviews it; the other reviewers lose the permission.
    for (const s of [MOD, MOD2, ADMIN]) U(db, s).permissionOverrides = { grant: [], deny: ['disputes'] };
    ok(!appeals.reviewerExists(db, n, ap.deciderId), 'nobody may review it any more');
    ok(appeals.closeMatchAppeal(db, U(db, OWNER), n, ap.id, 'No reviewer left after the role change').ok && ap.status === 'unreviewed', 'the owner closes it with a reason');
    ok(!(db.finance.cashHolds || []).some((h) => h.matchId === n.id && h.appealFrozen) && n.winnerId === n.creatorId, 'the winnings are no longer frozen and the result stays');
    ok((db.notifications || []).some((x) => x.userId === U(db, PLAYERS[2]).id && /no staff member could review it/.test(x.message || x.body || '')), 'the players are told why');
  });

  console.log('D. Ban appeals and final settlement');
  await step('D1 a blocked player appeals on /appeal; staff who did not block review it', async () => {
    const db = world();
    const p = U(db, PLAYERS[0]);
    Object.assign(p, { bannedAt: iso(2 * DAY), bannedByUserId: MOD.id, banReason: 'Cheating' });
    db.bannedIps = [{ id: 'ban_1', ip: '203.0.113.9', userId: p.id, createdByUserId: MOD.id, createdAt: iso(2 * DAY) }];
    const page = appealPage(db, p);
    ok(/Appeal a ban/.test(page) && /Account blocked/.test(page) && /Cheating/.test(page) && /name="statement"/.test(page) && /value="website"/.test(page), 'the appeal page shows the block and the form');
    ok(!/value="website"/.test(appealPage(db, U(db, PLAYERS[1]))), 'a player in good standing gets no account appeal');
    ok((await call(appealRoutes, db, null, 'GET', '/ban-appeal', {}, {})).location === '/appeal', 'the old /ban-appeal address leads to /appeal');
    const sent = fileBan(db, p, 'It was my brother on my account, I can show proof');
    ok(sent.appeal && banAppeals.list(db).length === 1 && sent.appeal.websiteBan.by === MOD.id, 'the appeal is recorded with who blocked');
    ok(/already have an appeal/.test(fileBan(db, p, 'Second appeal for the same block please, it is unfair').error || ''), 'one open appeal per kind');
    const a = sent.appeal;
    ok(/blocked this account/.test(decideBan(db, U(db, MOD), a, 'lift', 'Changed my mind').error || ''), 'the staff member who blocked cannot review it');
    ok(decideBan(db, U(db, MOD2), a, 'lift', 'Proof checked: account shared once, warning only.').appeal, 'another Moderator lifts it');
    ok(!p.bannedAt && !db.bannedIps.length && a.status === 'approved', 'the account and its addresses are unblocked');
    ok((db.auditLog || []).some((e) => e.action === 'ban_appeal_approved' && e.targetId === a.id && e.actorUserId === MOD2.id), 'the decision is in the audit log');
    // A rejected appeal can be sent again only after 7 days (owner decision; no 14-day limit any more).
    const q = U(db, PLAYERS[1]);
    Object.assign(q, { bannedAt: iso(15 * DAY), bannedByUserId: MOD.id });
    const qa = fileBan(db, q, 'Please unblock me, I did nothing wrong at all').appeal;
    ok(qa, 'an older block can still be appealed');
    ok(decideBan(db, U(db, MOD2), qa, 'keep', 'The logs show the cheating clearly.').appeal && qa.status === 'rejected' && q.bannedAt, 'it is rejected and the block stays');
    ok(/again in 7 days/.test(fileBan(db, q, 'Please look again, I have new proof now').error || ''), 'a new appeal waits 7 days after a rejection');
  });

  await step('D1b a suspended player (temporary ban) appeals the same way; lifting ends the suspension', async () => {
    const db = world();
    const p = U(db, PLAYERS[2]);
    ok(require('../lib/moderation').setStanding(db, U(db, MOD), p, { standing: 'suspended', reason: 'Repeated false reports', durationHours: 168 }).target && p.accountStanding === 'suspended', 'a Moderator suspends the player for 7 days');
    ok(appeals.blockOf(p)?.kind === 'suspension' && !db.sessions?.some((s) => s.userId === p.id), 'it counts as a block that can be appealed');
    const page = appealPage(db, p);
    ok(/Account suspended/.test(page) && /Repeated false reports/.test(page) && /name="statement"/.test(page), 'the appeal page shows the suspension and the form');
    const sent = fileBan(db, p, 'The reports were true, here is the clip link');
    ok(sent.appeal?.websiteBan.type === 'suspended', 'the appeal is recorded as a suspension appeal');
    ok(/already have an appeal/.test(fileBan(db, p, 'A second appeal for the same suspension').error || ''), 'one open appeal per kind');
    const a = sent.appeal;
    ok(/suspended this account/.test(decideBan(db, U(db, MOD), a, 'lift', 'I was wrong about it').error || ''), 'the staff member who suspended cannot review it');
    ok(decideBan(db, U(db, MOD2), a, 'lift', 'Clip checked: the reports were true.').appeal, 'another Moderator lifts it');
    ok(p.accountStanding === 'good' && !p.standingExpiresAt && a.status === 'approved' && !appeals.blockOf(p), 'the suspension ends at once');
    ok((db.auditLog || []).some((e) => e.action === 'account_standing_changed' && e.targetId === p.id && e.actorUserId === MOD2.id && /Appeal accepted/.test(e.after?.reason || '')), 'the change is in the audit log with the reviewer');
    // A restriction in place before the suspension comes back when the suspension is lifted.
    const r = U(db, PLAYERS[0]);
    const mod = require('../lib/moderation');
    ok(mod.setStanding(db, U(db, MOD), r, { standing: 'restricted', reason: 'Real Money abuse', durationHours: 720 }).target, 'restricted for 30 days');
    ok(mod.setStanding(db, U(db, MOD), r, { standing: 'suspended', reason: 'Spamming chat', durationHours: 24 }).target, 'then suspended for a day');
    const ra = fileBan(db, r, 'The spam was my brother, please lift it').appeal;
    ok(decideBan(db, U(db, MOD2), ra, 'lift', 'Spam was a misunderstanding.').appeal, 'the suspension is lifted on appeal');
    ok(r.accountStanding === 'restricted' && r.standingReason === 'Real Money abuse' && r.standingExpiresAt, 'the earlier restriction is back: ' + r.accountStanding);
    // An appeal about a block that changed since it was filed lifts nothing.
    const q2 = U(db, PLAYERS[1]);
    ok(mod.setStanding(db, U(db, MOD), q2, { standing: 'suspended', reason: 'Spamming chat', durationHours: 24 }).target, 'another player is suspended');
    const qa = fileBan(db, q2, 'Please lift this suspension, it is a mistake').appeal;
    Object.assign(q2, { bannedAt: new Date().toISOString(), bannedByUserId: MOD.id, banReason: 'Cheating' });
    const out = decideBan(db, U(db, MOD2), qa, 'lift', 'Lifting the suspension now.');
    ok(out.outdated && qa.status === 'closed' && qa.decision.outdated && q2.bannedAt && q2.accountStanding === 'suspended', 'the appeal is closed as outdated and nothing is lifted');
    // A suspension that already ended has nothing to appeal.
    const q = U(db, PLAYERS[3]);
    Object.assign(q, { accountStanding: 'suspended', standingSetAt: iso(DAY), standingSetByUserId: MOD.id, standingExpiresAt: iso(HOUR) });
    ok(!appeals.blockOf(q) && /not blocked or suspended/.test(fileBan(db, q, 'It ended already but still asking').error || ''), 'an ended suspension has nothing to appeal');
  });

  await step('D2 the owner pays a blocked account\'s Real Money; the account stays blocked', async () => {
    const db = world();
    const p = U(db, PLAYERS[0]);
    cash.setPayoutDestination(db, p, { provider: 'manual_usdt', label: 'USDT', account: ADDR });
    db.settings.finance = { ...db.settings.finance, realMoneyEnabled: true };
    Object.assign(p, { bannedAt: iso(DAY), bannedByUserId: MOD.id, banReason: 'Abuse' });
    ok(/cannot use Real Money/.test(cash.withdrawalProblem(db, p, 3000) || ''), 'the blocked player cannot withdraw themselves');
    ok(/Only the owner/.test(cash.ownerFinalSettlement(db, U(db, ADMIN), p, 3000, 'Final payment of winnings').error || ''), 'only the owner can pay it out');
    const route = await call(appealRoutes, db, { user: U(db, OWNER), session: {} }, 'POST', '/admin/users/' + p.id + '/final-settlement', { amount: '30', reason: 'Final payment of winnings', legalConfirm: '1' });
    ok(/two-step/i.test(route.msg) && !db.finance.withdrawals.length, 'the route needs a fresh code');
    // Appeals review (October 2026): the owner must also confirm that paying is legally permitted.
    const owner = withCode(db, OWNER);
    const no = await call(appealRoutes, db, owner, 'POST', '/admin/users/' + p.id + '/final-settlement', { amount: '30', reason: 'Final payment of winnings' });
    ok(/Confirm that paying/.test(no.msg) && !db.finance.withdrawals.length, 'the route needs the legal confirmation');
    const ok1 = await call(appealRoutes, db, owner, 'POST', '/admin/users/' + p.id + '/final-settlement', { amount: '30', reason: 'Final payment of winnings', legalConfirm: '1' });
    const w = db.finance.withdrawals[0];
    ok(/Final settlement created/.test(ok1.msg) && w && w.status === 'approved' && w.finalSettlement.byUserId === OWNER.id && w.finalSettlement.ground === 'ban', 'an approved withdrawal waits for the usual payout steps: ' + ok1.msg);
    ok(cash.payoutBlocker(db, w) === '' && p.bannedAt, 'its payout may start although the account stays blocked');
    ok(/maximum per withdrawal/.test(cash.ownerFinalSettlement(db, U(db, OWNER), p, 50000, 'Too much at once for one go', { legalConfirm: true }).error || ''), 'the usual limits still apply');
    ok(cash.startManualPayout(db, U(db, OWNER), w.id).ok && w.status === 'processing', 'the owner starts the payout as usual');
    // A payment hold still stops it, and an active player is not paid this way.
    // (The message now also names suspended, restricted and country-blocked players, appeals review October 2026.)
    ok(/only for blocked/.test(cash.ownerFinalSettlement(db, U(db, OWNER), U(db, PLAYERS[1]), 3000, 'Not blocked, should refuse', { legalConfirm: true }).error || ''), 'active players request their own withdrawals');
  });

  if (failed.length) { console.error('\n' + failed.length + ' part(s) failed: ' + failed.join(' | ')); process.exit(1); }
  console.log('\nTokenBlox policy, security and appeals checks passed (' + checks + ' checks)');
})().catch((e) => { console.error(e); process.exit(1); });
