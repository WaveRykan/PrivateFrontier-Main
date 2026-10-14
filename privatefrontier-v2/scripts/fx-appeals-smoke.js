'use strict';
// Appeals review fixes (October 2026), in memory (routes are called in-process with a fake request;
// no server, no network, nothing touches data/db.json):
//   C6  AP-1a a corrected match tells each player what was taken back from them, and why.
//   C7  AP-1b a result changed back to a player who still owes the prize keeps it back (no double prize).
//   C8  AP-1c a corrected match keeps its first decision time (streaks, next-match window).
//   C9  AP-1d a refunded Real Money match cannot be appealed into a result that can never apply.
//   C10 AP-2a only the side that did not get the win appeals an award; either side a no contest.
//   D3-D11 AP-2b block/suspension appeals nobody may review, and AP-3 the owner's final settlement for
//          blocked, suspended, restricted and country-blocked players (legal confirmation, risk review,
//          payment holds, pause, limits; the account's standing never changes).
// Each part runs on its own and every failing part is listed.
//
//   node scripts/fx-appeals-smoke.js
const assert = require('node:assert/strict');

process.env.LEDGER_SECRET = process.env.LEDGER_SECRET || 'fx-appeals-ledger-key-0123456789abcdef';
process.env.PF_QUIET_SECURITY_LOG = '1';
process.env.TOKENBLOX_SANDBOX = '1';
process.env.TESTPAY_WEBHOOK_SECRET = 'fx-appeals-testpay-0123456789';
for (const k of ['NODE_ENV', 'ETH_RPC_URL_2']) delete process.env[k];
Object.assign(process.env, { PAYOUTS_MANUAL_USDT: '1', ETH_RPC_URL: 'http://127.0.0.1:9/eth', PAYOUT_FROM_ADDRESS: '0x' + 'ab'.repeat(20) });

const store = require('../lib/store');
const journal = require('../lib/journal');
const economy = require('../lib/economy');
const cash = require('../lib/cash');
const terms = require('../lib/terms');
const mfa = require('../lib/mfa');
const roles = require('../lib/roles');
const v9 = require('../lib/v9');
const disputes = require('../lib/disputes');
const appeals = require('../lib/appeals');
const security = require('../lib/security');
const finance = require('../lib/finance');
const countries = require('../lib/countries');
const sandbox = require('../lib/sandbox');
const fa = require('../lib/financeAdmin');
const appealRoutes = require('../lib/appealRoutes');
// Ban appeals are one system, lib/banAppeals.js (owner decision, October 2026); these helpers file
// and decide an account appeal the way /appeal and Admin → Appeals → Ban appeals do.
const banAppeals = require('../lib/banAppeals');
const banAppealViews = require('../lib/banAppealshtml');
const fileBan = (db, u, statement) => banAppeals.create(db, { discordUserId: u.discordId, discordUsername: u.username, kind: 'website', statement, source: 'website' });
const decideBan = (db, staff, a, verdict, reason) => banAppeals.decide(db, a, staff, { decision: verdict === 'lift' ? 'approved' : 'rejected', reason });
const appealPage = (db, u) => banAppealViews.publicPage({ db, identity: { discordUserId: u.discordId, discordUsername: u.username } });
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
const PLAYERS = ['Alpha', 'Bravo', 'Charlie', 'Delta'].map((n, i) => person(11 + i, n));
const [A, B, C, D] = PLAYERS;
const ADDR = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed';

// Every player: 100 legacy Tokens, $100 of released Real Money, withdrawal terms accepted. Two teams.
function world() {
  const db = store.defaultDb();
  db.users = [OWNER, ADMIN, MOD, MOD2, ...PLAYERS].map((u) => structuredClone(u));
  for (const u of db.users) store.appendLedger(db, { legacySeed: true, userId: u.id, amountCents: 10000, type: 'test_credit', note: 'test seed' });
  store.normalizeDb(db);
  db.settings.finance = { ...(db.settings.finance || {}), legacyTokensUsable: true, realMoneyEnabled: true };
  economy.ensureLegacyBaseline(db);
  journal.post(db, { kind: 'test_setup', idemKey: 'test:capital', refs: {}, lines: [{ account: 'provider:testpay:settled', currency: 'USD', amount: 500000 }, { account: 'equity:owner_capital', currency: 'USD', amount: -500000 }] });
  journal.post(db, { kind: 'test_setup', idemKey: 'test:winnings', refs: {}, lines: [{ account: 'provider:testpay:settled', currency: 'USD', amount: 40000 }, ...PLAYERS.map((p) => ({ account: 'player:' + p.id + ':cash:available', currency: 'USD', amount: -10000 }))] });
  for (const p of PLAYERS) terms.accept(db, db.users.find((u) => u.id === p.id), 'withdrawals', null);
  db.teams = [
    { id: 'team_a', name: 'A', ownerId: A.id, memberIds: [A.id, B.id], roles: { [A.id]: 'owner', [B.id]: 'member' }, activity: [], maxMembers: 5 },
    { id: 'team_b', name: 'B', ownerId: C.id, memberIds: [C.id, D.id], roles: { [C.id]: 'owner', [D.id]: 'member' }, activity: [], maxMembers: 5 }
  ];
  return db;
}
const U = (db, p) => db.users.find((u) => u.id === (p.id || p));
function withCode(db, p) {
  const u = U(db, p), setup = mfa.beginSetup(u);
  assert.ok(!mfa.confirmSetup(u, mfa.codeAt(setup.secret, mfa.stepAt())).error);
  return { user: u, session: { userId: u.id, mfaAt: new Date().toISOString() } };
}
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
  assert.ok(await mod.handle(ctx), 'route handled: ' + method + ' ' + pathname);
  return out;
}
// A live legacy-Token match (entry each) or Real Money match ($dollars each), 1v1 or 2v2 (split entries).
function liveMatch(db, a, b, { entry = 500, dollars = 0, mode = '1v1' } = {}) {
  const r = _test.createMatch(db, U(db, a), { mode, region: 'EU', ruleset: 'Standard', firstTo: 5, ...(dollars ? { prizeType: 'cash', cashEntryDollars: String(dollars) } : { entryCents: entry, prizeType: 'legacy' }), ...(mode === '2v2' ? { rosterChoice: 'team_a|' + B.id, teammateEntry: 'split' } : {}) }, { testCash: Boolean(dollars) });
  assert.ok(r.match, 'create: ' + JSON.stringify(r.error));
  const m = r.match;
  m.joinerId = U(db, b).id; m.joinerTeamId = mode === '2v2' ? 'team_b' : null;
  m.joinerPlayerIds = mode === '2v2' ? [C.id, D.id] : [U(db, b).id];
  for (const uid of [...(m.creatorPlayerIds || [m.creatorId]), ...m.joinerPlayerIds]) {
    if (dollars) { if (!(m.cashStakes || {})[uid]) assert.ok(cash.lockStake(db, m, U(db, uid), m.entryCents, { testOverride: true }).ok, 'lock stake'); }
    else if (!_test.hasEntryLock(db, m.id, uid)) finance.debit(db, { userId: uid, amountCents: entry, type: 'match_lock', matchId: m.id, note: 'Entry locked' });
  }
  m.status = 'active'; m.startedAt = iso(10 * MIN); m.readyUserIds = [...new Set([...(m.creatorPlayerIds || []), ...m.joinerPlayerIds])];
  return m;
}
function staffDecides(db, staff, m, outcome) {
  disputes.openCase(db, m, 'staff_call');
  const r = disputes.resolve(db, U(db, staff), m, outcome, 'Staff checked the proof in the chat');
  assert.ok(r.ok, JSON.stringify(r));
}
const bal = (db, p) => (db.ledger || []).filter((e) => e.userId === (p.id || p)).reduce((s, e) => s + Number(e.amountCents || 0), 0);
const critical = (db) => security.integrityCheck(db).filter((i) => i.severity === 'critical').map((i) => i.key);
const changed = (db, p) => (db.notifications || []).filter((n) => n.userId === p.id && n.title === 'Match result changed').map((n) => n.message || n.body || '');
const spendAll = (db, p) => finance.debit(db, { userId: p.id, amountCents: bal(db, p), type: 'shop_purchase', order: ['promo'], note: 'spent' });

(async () => {
  console.log('C. Match appeals and corrected results');
  await step('C6 AP-1a a corrected match tells each player what was taken back, and why', async () => {
    // (a) Appeal applied; the old winner had spent the prize.
    let db = world(), m = liveMatch(db, A, B);
    staffDecides(db, MOD, m, 'award_creator');
    ok(bal(db, A) === 10400, 'A won 9 Tokens (two 5 Token entries, 10% fee)');
    spendAll(db, A);
    let ap = appeals.fileMatchAppeal(db, U(db, B), m, 'The host left the server, the round did not count').appeal;
    appeals.decideMatchAppeal(db, U(db, MOD2), m, ap.id, { verdict: 'overturn', newOutcome: 'award_joiner', note: 'The VOD shows the host left early.' });
    ok(appeals.applyMatchAppeal(db, U(db, OWNER), m, ap.id).ok, 'the owner applies the appeal');
    const msgA = changed(db, A).pop() || '';
    ok(/9 Tokens had already been spent and is recorded as owed/.test(msgA) && /Reason: Appeal accepted:/.test(msgA) && /"Team B wins"/.test(msgA), 'the old winner is told what is owed, and why: ' + msgA);
    eq(db.finance.receivables.map((r) => [r.userId, r.amountCents]), [[A.id, 900]], 'the 9 Tokens are recorded as owed');
    ok(!changed(db, B).length, 'the new winner loses nothing, so gets no such notice (they get "Match won")');
    eq(critical(db), [], 'no critical integrity issue');
    // (b) The owner changes it through Activity; nothing was spent.
    db = world(); m = liveMatch(db, A, B);
    staffDecides(db, MOD, m, 'award_creator');
    const ev = db.auditLog.filter((e) => e.targetId === m.id && e.action === 'dispute_resolved').pop();
    const r = v9.reverseStaffAction(db, U(db, OWNER), { ...ev, action: 'match_settled' }, 'Owner checked the VOD again', { outcome: 'award_joiner' });
    ok(r.ok, JSON.stringify(r.error));
    const msgB = changed(db, A).pop() || '';
    ok(/9 Tokens from it was taken back/.test(msgB) && /Owner checked the VOD again/.test(msgB), 'the old winner is told the amount and the owner\'s reason: ' + msgB);
    // (c) Real Money appeal: the held winnings move.
    db = world(); m = liveMatch(db, A, B, { dollars: 10 });
    staffDecides(db, MOD, m, 'award_creator');
    ap = appeals.fileMatchAppeal(db, U(db, B), m, 'The opponent used a banned weapon in round five, clip attached').appeal;
    appeals.decideMatchAppeal(db, U(db, MOD2), m, ap.id, { verdict: 'overturn', newOutcome: 'award_joiner', note: 'The clip shows a banned weapon.' });
    ok(appeals.applyMatchAppeal(db, U(db, OWNER), m, ap.id).ok, 'the cash appeal applies');
    ok(/\$18\.00 Real Money on hold from it was taken back/.test(changed(db, A).pop() || ''), 'the old winner is told $18.00 on hold was taken back');
    eq(critical(db), [], 'no critical integrity issue');
  });

  await step('C7 AP-1b a result changed back to a player who still owes the prize keeps it back', async () => {
    const db = world(), m = liveMatch(db, A, B);
    staffDecides(db, MOD, m, 'award_creator');
    spendAll(db, A);
    ok(_test.changeMatchDecision(db, U(db, OWNER), m, 'award_joiner', 'Owner looked at the VOD').ok, 'A → B');
    ok(bal(db, A) === 0 && bal(db, B) === 10400, 'B was paid; A owes the spent 9 Tokens');
    ok(_test.changeMatchDecision(db, U(db, OWNER), m, 'award_creator', 'Owner changed it back after all').ok, 'B → A');
    ok(bal(db, A) === 0, 'A gets the prize, minus the 9 Tokens still owed (not paid twice): ' + bal(db, A));
    ok(bal(db, B) === 9500, 'B is back to before the first change (100 − 5 entry)');
    const rcv = db.finance.receivables.filter((r) => r.userId === A.id && r.matchId === m.id);
    ok(rcv.some((r) => r.settledBy === 'offset' && r.amountCents === 900) && !rcv.some((r) => !r.settledAt), 'the receivable is settled by the offset; nothing open');
    const issues = security.integrityCheck(db).map((i) => i.key);
    ok(!issues.some((k) => /double_prize|overpaid/.test(k)), 'no double prize or overpaid match: ' + issues.join(','));
    ok(/9 Tokens from it was taken back/.test(changed(db, A).pop() || ''), 'A is told the prize was kept back');
    const rcvCount = db.finance.receivables.length, revs = db.ledger.filter((e) => e.userId === A.id && e.type === 'decision_reversal').length;
    ok(_test.changeMatchDecision(db, U(db, OWNER), m, 'award_joiner', 'And once more to B, final').ok, 'A → B again');
    ok(db.finance.receivables.length === rcvCount && db.ledger.filter((e) => e.userId === A.id && e.type === 'decision_reversal').length === revs && bal(db, A) === 0, 'A has nothing taken and nothing new owed');
    eq(critical(db), [], 'no critical integrity issue');
  });

  await step('C8 AP-1c a corrected match keeps its first decision time (streak, next-match window)', async () => {
    const db = world(), m1 = liveMatch(db, A, B, { entry: 100 });
    staffDecides(db, MOD, m1, 'award_creator');
    m1.settledAt = iso(10 * HOUR); m1.case.decision.at = iso(10 * HOUR);
    const first = m1.settledAt;
    for (let i = 0; i < 3; i++) { const m = liveMatch(db, A, C, { entry: 100 }); _test.settle(db, m, m.creatorId, 'players', 'Confirmed'); m.settledAt = iso((9 - i) * HOUR); }
    ok(store.streakOf(db, A.id).current === 4, 'A has a streak of 4');
    const ap = appeals.fileMatchAppeal(db, U(db, B), m1, 'The host left the server, the round did not count').appeal;
    appeals.decideMatchAppeal(db, U(db, MOD2), m1, ap.id, { verdict: 'overturn', newOutcome: 'award_joiner', note: 'VOD shows host left.' });
    ok(appeals.applyMatchAppeal(db, U(db, OWNER), m1, ap.id).ok, 'the appeal turns the first match into a loss');
    ok(store.streakOf(db, A.id).current === 3, 'the 3 later wins still count: ' + JSON.stringify(store.streakOf(db, A.id)));
    ok(m1.settledAt === first, 'the match keeps its first decision time');
    ok(_test.nextMatchOpen(m1) === false, 'the Rematch/Double window does not reopen');
  });

  await step('C9 AP-1d a refunded Real Money match cannot be appealed', async () => {
    const db = world(), m = liveMatch(db, A, B, { dollars: 10 });
    staffDecides(db, MOD, m, 'no_contest');
    ok(/cannot be appealed here/.test(appeals.matchAppealProblem(db, U(db, A), m)), 'the match page explains it');
    ok(/cannot be appealed here/.test(appeals.fileMatchAppeal(db, U(db, A), m, 'I won the match fairly, the staff cancel was wrong').error || ''), 'filing is refused');
    ok(!(m.appeals || []).length && !(db.finance.cashHolds || []).some((h) => h.matchId === m.id && h.appealFrozen), 'nothing recorded, nothing frozen');
  });

  await step('C10 AP-2a only the side that did not get the win appeals an award; either side a no contest', async () => {
    let db = world(), m = liveMatch(db, A, B, { dollars: 10 });
    staffDecides(db, MOD, m, 'award_creator');
    ok(/did not get the win/.test(appeals.matchAppealProblem(db, U(db, A), m)) && /did not get the win/.test(appeals.fileMatchAppeal(db, U(db, A), m, 'Just checking this decision, nothing more to add').error || ''), 'the winner cannot appeal (and so cannot lock the loser out)');
    ok(!(db.finance.cashHolds || []).some((h) => h.matchId === m.id && h.appealFrozen), 'the winner cannot freeze their own winnings');
    ok(appeals.matchAppealProblem(db, U(db, B), m) === '', 'the loser may appeal');
    // 2v2: the winner's teammate is refused; one loser files; the other is told one is being reviewed.
    db = world(); m = liveMatch(db, A, C, { mode: '2v2' });
    staffDecides(db, ADMIN, m, 'award_creator');
    ok(/did not get the win/.test(appeals.matchAppealProblem(db, U(db, B), m)), 'the winning captain\'s teammate is refused');
    ok(appeals.fileMatchAppeal(db, U(db, D), m, 'Wrong side was given the win, see the scoreboard').ok, 'a losing player files');
    ok(/already being reviewed/.test(appeals.matchAppealProblem(db, U(db, C), m)), 'one appeal at a time per match');
    // No contest: both sides may appeal (the first to file is reviewed).
    db = world(); m = liveMatch(db, A, B);
    staffDecides(db, MOD, m, 'no_contest');
    ok(appeals.matchAppealProblem(db, U(db, A), m) === '' && appeals.matchAppealProblem(db, U(db, B), m) === '', 'either side may appeal a no contest');
    ok(appeals.fileMatchAppeal(db, U(db, A), m, 'I won the final round clearly, see the clip').ok && /already being reviewed/.test(appeals.matchAppealProblem(db, U(db, B), m)), 'then one at a time');
  });

  console.log('D. Block appeals and the owner\'s final settlement');
  await step('D3 AP-2b a block nobody may review independently cannot be appealed', async () => {
    let db = world();
    for (const s of [ADMIN, MOD, MOD2]) U(db, s).permissionOverrides = { grant: [], deny: ['suspend_ban'] };
    const p = U(db, D); Object.assign(p, { bannedAt: iso(DAY), bannedByUserId: OWNER.id });
    ok(/cannot be appealed here/.test(fileBan(db, p, 'Please review this block, it was a mistake').error || '') && banAppeals.list(db).length === 0, 'only the owner may ban and the owner blocked: refused, nothing recorded');
    const page = appealPage(db, p);
    ok(/cannot be appealed here/.test(page) && !/value="website"/.test(page), 'the appeal page says so instead of offering an account appeal');
    // The owner blocked an Admin: nobody else outranks an Admin.
    const t = U(db, ADMIN); Object.assign(t, { bannedAt: iso(DAY), bannedByUserId: OWNER.id });
    ok(/cannot be appealed here/.test(fileBan(db, t, 'Please review this, I did not abuse any tools').error || ''), 'an owner-blocked Admin is told too');
    // A Moderator blocked a player and another Moderator may review: unchanged.
    db = world();
    const q = U(db, A); Object.assign(q, { bannedAt: iso(DAY), bannedByUserId: MOD.id });
    ok(fileBan(db, q, 'It was my brother on my account, I can show proof').appeal, 'an appeal someone can review is accepted as before');
  });

  // Final settlement world: every player has $100 available and a verified USDT address (sandbox on).
  const fsWorld = () => { const db = world(); for (const p of PLAYERS) assert.ok(cash.setPayoutDestination(db, U(db, p), { provider: 'manual_usdt', label: 'USDT', account: ADDR }).ok); return db; };
  const standingOf = (u) => JSON.stringify({ b: u.bannedAt || null, s: u.accountStanding, r: u.standingReason || null, e: u.standingExpiresAt || null });
  for (const [label, ground, set] of [['D4 a restricted player', 'restricted', { accountStanding: 'restricted', standingSetAt: iso(HOUR), standingSetByUserId: MOD.id, standingReason: 'Real Money abuse' }], ['D5 a suspended player', 'suspended', { accountStanding: 'suspended', standingSetAt: iso(HOUR), standingSetByUserId: MOD.id, standingReason: 'Spam' }]]) {
    await step(label + ': the owner settles their Real Money; the standing stays', async () => {
      const db = fsWorld(), p = U(db, A);
      Object.assign(p, set);
      const before = standingOf(p);
      ok(/cannot use Real Money/.test(cash.withdrawalProblem(db, p, 3000) || ''), 'the player still cannot withdraw themselves');
      ok(cash.settlementGround(db, p) === ground, 'the ground is ' + ground);
      ok(/Confirm that paying/.test(cash.ownerFinalSettlement(db, U(db, OWNER), p, 3000, 'Paying out the legitimate balance').error || '') && !db.finance.withdrawals.length, 'without the legal confirmation nothing is created');
      const r = cash.ownerFinalSettlement(db, U(db, OWNER), p, 3000, 'Paying out the legitimate balance', { legalConfirm: true });
      ok(r.ok, JSON.stringify(r.error));
      const w = r.withdrawal;
      ok(w.status === 'approved' && w.amountCents === 3000 && w.payoutCents === 2650 && w.finalSettlement.ground === ground && w.finalSettlement.legalConfirmed === true, 'an approved withdrawal with the usual fee: ' + [w.status, w.amountCents, w.payoutCents].join(','));
      ok(cash.cashBalances(db, p.id).available === 7000, 'the amount is reserved from the available balance');
      ok(standingOf(p) === before, 'the account standing never changes');
      ok(cash.payoutBlocker(db, w) === '', 'its payout may start');
      const a = db.auditLog.filter((e) => e.action === 'withdrawal_final_settlement').pop();
      ok(a && a.actorUserId === OWNER.id && a.after.ground === ground && a.after.legalConfirmed === true && a.reason === 'Paying out the legitimate balance', 'audited with the ground and the confirmation');
      ok(db.notifications.some((n) => n.userId === p.id && /being prepared for payment/.test(n.message || n.body || '') && new RegExp('stays ' + ground).test(n.message || n.body || '')), 'the player is told the account stays ' + ground);
      eq(critical(db), [], 'no critical integrity issue');
    });
  }

  await step('D6 a player whose country does not allow withdrawals; one whose country does is refused', async () => {
    const db = fsWorld();
    countries.setRules(db, U(db, OWNER), ['DE'], 'withdrawal', true);
    U(db, A).residency = { code: 'US', setAt: iso(40 * DAY) };
    U(db, B).residency = { code: 'DE', setAt: iso(40 * DAY) };
    ok(cash.settlementGround(db, U(db, A)) === 'country' && cash.settlementGround(db, U(db, B)) === '', 'US (withdrawals off by default) is a ground; DE is not');
    ok(/legally permitted in United States/.test(cash.ownerFinalSettlement(db, U(db, OWNER), U(db, A), 3000, 'Paying out the legitimate balance').error || ''), 'the confirmation names the country');
    const r = cash.ownerFinalSettlement(db, U(db, OWNER), U(db, A), 3000, 'Paying out the legitimate balance', { legalConfirm: true });
    ok(r.ok && r.withdrawal.finalSettlement.ground === 'country' && r.withdrawal.finalSettlement.country === 'US', 'settled on the country ground');
    ok(db.notifications.some((n) => n.userId === A.id && /still not available in your country/.test(n.message || n.body || '')), 'the player is told it is a one-off payment');
    ok(/only for blocked/.test(cash.ownerFinalSettlement(db, U(db, OWNER), U(db, B), 3000, 'Paying out the legitimate balance', { legalConfirm: true }).error || ''), 'a player who can withdraw requests their own');
    // A missing residence on a good-standing player is not a ground (they can set it themselves).
    ok(cash.settlementGround(db, U(db, C)) === '', 'no residence recorded and good standing: no ground');
  });

  await step('D7 payment holds, the emergency pause and the owner\'s own account still stop it', async () => {
    const db = fsWorld(), p = U(db, A);
    Object.assign(p, { bannedAt: iso(DAY), bannedByUserId: MOD.id });
    db.finance.holds = [...(db.finance.holds || []), { id: 'hold_x', userId: p.id, releasedAt: null }];
    ok(/payment hold/.test(cash.ownerFinalSettlement(db, U(db, OWNER), p, 3000, 'Paying out the legitimate balance', { legalConfirm: true }).error || ''), 'a payment hold refuses it');
    db.finance.holds = [];
    db.settings.finance.emergencyPause = true;
    ok(/not available|paused/.test(cash.ownerFinalSettlement(db, U(db, OWNER), p, 3000, 'Paying out the legitimate balance', { legalConfirm: true }).error || ''), 'the emergency pause refuses it');
    db.settings.finance.emergencyPause = false;
    ok(/maximum per withdrawal/.test(cash.ownerFinalSettlement(db, U(db, OWNER), p, 50000, 'Paying out the legitimate balance', { legalConfirm: true }).error || ''), 'the usual limits apply');
    const o = U(db, OWNER); o.accountStanding = 'restricted';
    ok(/your own account/.test(cash.ownerFinalSettlement(db, o, o, 3000, 'Paying out my own balance', { legalConfirm: true }).error || ''), 'the owner cannot settle their own account');
    ok(!db.finance.withdrawals.length, 'nothing was created');
  });

  await step('D8 risk signals keep it in review; only the owner approves it', async () => {
    const db = fsWorld(), p = U(db, C);
    Object.assign(p, { bannedAt: iso(DAY), bannedByUserId: MOD.id, banReason: 'Abuse' });
    (db.finance.riskFlags = db.finance.riskFlags || []).push({ id: 'risk_x', userId: p.id, type: 'cash_match_review', detail: 'test', createdAt: iso(HOUR) });
    const res = await call(appealRoutes, db, withCode(db, OWNER), 'POST', '/admin/users/' + p.id + '/final-settlement', { amount: '30', reason: 'Paying out the legitimate balance', legalConfirm: '1' });
    const w = db.finance.withdrawals[0];
    ok(w && w.status === 'pending_review' && /risk signals/.test(res.msg), 'it stays in review: ' + res.msg);
    U(db, ADMIN).permissionOverrides = { grant: ['finance_withdrawal_review'], deny: [] };
    ok(/Only the owner approves a final settlement/.test(cash.review(db, U(db, ADMIN), w.id, 'approve', 'Looks fine to me').error || '') && w.status === 'pending_review', 'finance staff cannot approve it');
    ok(cash.review(db, U(db, ADMIN), w.id, 'hold', 'Holding for the owner').ok && w.status === 'on_hold', 'finance staff may still hold it');
    ok(cash.review(db, U(db, OWNER), w.id, 'approve', 'Checked the flags').ok && w.status === 'approved', 'the owner approves it after checking');
    ok(cash.payoutBlocker(db, w) === '', 'its payout may start');
  });

  await step('D9 a block placed after the settlement stops the payout; an unchanged one does not', async () => {
    const db = fsWorld();
    U(db, A).residency = { code: 'US', setAt: iso(40 * DAY) };
    const w1 = cash.ownerFinalSettlement(db, U(db, OWNER), U(db, A), 3000, 'Paying out the legitimate balance', { legalConfirm: true }).withdrawal;
    Object.assign(U(db, A), { bannedAt: new Date().toISOString(), bannedByUserId: MOD.id });
    ok(/restricted/.test(cash.payoutBlocker(db, w1)), 'the country settlement waits after the player was blocked');
    Object.assign(U(db, B), { bannedAt: iso(DAY), bannedByUserId: MOD.id });
    const w2 = cash.ownerFinalSettlement(db, U(db, OWNER), U(db, B), 3000, 'Paying out the legitimate balance', { legalConfirm: true }).withdrawal;
    ok(cash.payoutBlocker(db, w2) === '', 'the block settlement pays while the block is unchanged');
    // An old record (before standingAt) still pays a blocked account.
    Object.assign(U(db, C), { bannedAt: iso(DAY), bannedByUserId: MOD.id });
    const old = { id: 'wdr_old', userId: C.id, amountCents: 3000, status: 'approved', createdAt: iso(HOUR), history: [{ status: 'approved', at: iso(HOUR) }], finalSettlement: { byUserId: OWNER.id, reason: 'Old final settlement', at: iso(HOUR) } };
    ok(cash.payoutBlocker(db, old) === '', 'an old final settlement record behaves as before');
  });

  await step('D10 the admin page shows the form for every ground, with the legal confirmation', async () => {
    const db = fsWorld(), html = require('../lib/adminhtml');
    Object.assign(U(db, A), { accountStanding: 'restricted' });
    const page = html.playerManage(db, U(db, A), '/admin/players', U(db, OWNER));
    ok(/final-settlement/.test(page) && /name="legalConfirm"/.test(page) && /Restricted account/.test(page) && /Country of residence: not recorded/.test(page), 'a restricted player gets the form');
    ok(!/final-settlement/.test(html.playerManage(db, U(db, B), '/admin/players', U(db, OWNER))), 'a player in good standing does not');
    ok(!/final-settlement/.test(html.playerManage(db, U(db, A), '/admin/players', U(db, ADMIN))), 'only the owner sees it');
  });

  await step('D11 without a recorded country of residence (real money) it is refused', async () => {
    const db = fsWorld(), p = U(db, D);
    Object.assign(p, { bannedAt: iso(DAY), bannedByUserId: MOD.id });
    const realOn = sandbox.on, realActive = fa.realMoneyActive;
    sandbox.on = () => false; fa.realMoneyActive = () => true;
    try {
      ok(/not recorded/.test(cash.ownerFinalSettlement(db, U(db, OWNER), p, 3000, 'Paying out the legitimate balance', { legalConfirm: true }).error || ''), 'refused: the country is not recorded');
      p.residency = { code: 'US', setAt: iso(40 * DAY) };
      const r = cash.ownerFinalSettlement(db, U(db, OWNER), p, 3000, 'Paying out the legitimate balance', { legalConfirm: true });
      ok(r.ok && r.withdrawal.finalSettlement.country === 'US', 'with the country recorded and confirmed it is created: ' + (r.error || ''));
    } finally { sandbox.on = realOn; fa.realMoneyActive = realActive; }
  });

  if (failed.length) { console.error('\n' + failed.length + ' part(s) failed: ' + failed.join(' | ')); process.exit(1); }
  console.log('\nTokenBlox appeals fix checks passed (' + checks + ' checks)');
})().catch((e) => { console.error(e); process.exit(1); });
