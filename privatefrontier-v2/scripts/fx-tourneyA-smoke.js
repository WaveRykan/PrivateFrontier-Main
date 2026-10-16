'use strict';
// Tournaments part A (payouts, placements, corrections; October 2026). In memory, except part 9,
// which runs the real server on the preview dummy data in a throwaway copy (data/ is never touched):
//   1. T1  A 2v2 prize goes to the players who played, and an eliminated team stays locked.
//   2. T2  One account on two entries sharing a place, a share already paid, a refused payment:
//          no throw, nothing paid twice; a tournament whose update throws never blocks the others.
//   3. T5  A disqualified finalist leaves 2nd place to the next players.
//   4. T6  Ladder entrants who never played hold no place and no prize.
//   5. T7  Unpaid Bonus prizes are credited as Bonus Tokens, never as backed Tokens.
//   6. T14 Paying unpaid prizes writes one audit row.
//   7. T11 The owner corrects a recorded result (single and double elimination, round robin, ladder).
//   8. T11 Owner-only correction form on the Staff tab.
//   9. T1 and T11 routes: invite-accept and remove on a locked team; the owner-only correct-result
//      route with a fresh two-step code.
// Each part runs on its own and every failing part is listed.
//
//   node scripts/fx-tourneyA-smoke.js
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
process.env.LEDGER_SECRET = process.env.LEDGER_SECRET || 'fx-tourneyA-' + crypto.randomBytes(8).toString('hex');
process.env.PF_QUIET_SECURITY_LOG = '1';

const store = require('../lib/store');
const T = require('../lib/tournaments');
const economy = require('../lib/economy');
const promo = require('../lib/promo');
const { fundBusiness } = require('./helpers/fund');

let checks = 0;
const failed = [];
const ok = (c, m) => { assert.ok(c, m); checks++; };
const eq = (a, b, m) => { assert.deepEqual(a, b, m); checks++; };
async function step(name, fn) {
  try { await fn(); console.log('  ok  ' + name); } catch (e) { failed.push(name); console.log('  FAIL ' + name + '\n       ' + String(e && e.message || e).split('\n')[0]); }
}

function user(id, username, extra = {}) {
  return { id, username, displayName: username, discordId: '3000000000000' + id.replace(/\D/g, '').padStart(5, '0') + String(username.length), accountStanding: 'good', platformPreference: 'both', mainRegion: 'EU', acceptableRegions: [], connections: {}, streamerMode: {}, notificationPreferences: {}, ...extra };
}
const OWNER = user('usr_owner', 'Owner', { staffRole: 'owner', isAdmin: true });
function baseDb(users, teams = []) {
  const db = store.defaultDb();
  db.users = [{ ...OWNER }, ...users];
  db.teams = teams;
  store.normalizeDb(db);
  fundBusiness(db, 100000);
  db.settings.finance = { ...(db.settings.finance || {}), bonusTokens: { enabled: true } }; // Bonus Tokens switched on (owner switch; off by default)
  return db;
}
const ownerOf = (db) => db.users.find((u) => u.id === OWNER.id);
const U = (db, id) => db.users.find((u) => u.id === id);
function tournament(id, over = {}) {
  return { id, title: 'Fix Cup ' + id, format: 'single_elimination', mode: '1v1', region: 'EU', ruleset: 'Standard', firstTo: 5, maxEntrants: 16, maxPlayers: 16, prizeCents: 0, seeding: 'registration', checkInRequired: false, spectatorVisible: true, status: 'open', playerIds: [], teamIds: [], entrants: [], bracketStages: [], matchIds: [], prizeTransactionIds: [], createdAt: new Date().toISOString(), lateJoinMinutes: 0, ...over };
}
function addFunded(db, t) {
  T.ensureTournament(t);
  db.tournaments.push(t);
  const r = T.fundPrize(db, t, ownerOf(db));
  if (r.error) throw new Error(r.error);
  return t;
}
// Settles every live match of the tournament for the side pick(match) returns ('creator' | 'joiner').
function settleAll(db, t, pick = () => 'creator') {
  for (const mid of t.matchIds) {
    const m = db.matches.find((x) => x.id === mid);
    if (!m || ['settled', 'cancelled', 'no_contest'].includes(m.status)) continue;
    const side = pick(m);
    Object.assign(m, { status: 'settled', winnerId: side === 'creator' ? m.creatorId : m.joinerId, winnerPlayerIds: [...(side === 'creator' ? m.creatorPlayerIds : m.joinerPlayerIds)], settledAt: new Date().toISOString() });
  }
}
const prizeOf = (db, t, uid) => db.ledger.filter((e) => e.type === 'tournament_prize' && e.tournamentId === t.id && e.userId === uid).reduce((s, e) => s + e.amountCents, 0);
const reserveLeft = (db, t, suffix = '') => economy.reservedLeft(db, 'tournament:' + t.id + suffix);
const SPLIT_4 = [{ from: 1, to: 1, amountCents: 500 }, { from: 2, to: 2, amountCents: 300 }, { from: 3, to: 4, amountCents: 100 }];
// The real teamRosterLock from server.js (not exported): read, not changed.
const teamRosterLock = (() => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const m = src.match(/function teamRosterLock\(db, team\) \{[\s\S]*?\n\}/);
  if (!m) throw new Error('teamRosterLock not found in server.js');
  return new Function(m[0] + '; return teamRosterLock;')();
})();
const team = (id, a, b) => ({ id, name: id, ownerId: 'usr_' + a, memberIds: ['usr_' + a, 'usr_' + b], roles: { ['usr_' + a]: 'owner', ['usr_' + b]: 'member' }, activity: [], maxMembers: 2 });
// A 2v2 single elimination with teams A-D (A beats D, B beats C in the semis when the creator wins).
function teamWorld(tid, over = {}, extraUsers = []) {
  const ids = ['a1', 'a2', 'b1', 'b2', 'c1', 'c2', 'd1', 'd2', 'x', ...extraUsers];
  const db = baseDb(ids.map((s) => user('usr_' + s, s.toUpperCase())), [team('team_a', 'a1', 'a2'), team('team_b', 'b1', 'b2'), team('team_c', 'c1', 'c2'), team('team_d', 'd1', 'd2')]);
  const t = addFunded(db, tournament(tid, { mode: '2v2', maxEntrants: 4, maxPlayers: 4, prizeCents: 1000, prizeSplit: SPLIT_4, ...over }));
  for (const [teamId, owner] of [['team_a', 'usr_a1'], ['team_b', 'usr_b1'], ['team_c', 'usr_c1'], ['team_d', 'usr_d1']]) { const r = T.registerEntrant(db, t, U(db, owner), teamId); if (r.error) throw new Error(r.error); }
  const s = T.startTournament(db, t, OWNER.id); if (s?.error) throw new Error(s.error);
  return { db, t };
}
const swapPlayed = (db, t, map) => { for (const m of db.matches.filter((x) => x.tournamentId === t.id)) for (const k of ['creatorPlayerIds', 'joinerPlayerIds']) m[k] = m[k].map((u) => map[u] || u); };

(async () => {
  // ---------- 1. T1 ----------
  await step('1. T1: a 2v2 prize goes to the players who played; an eliminated team stays locked', () => {
    const { db, t } = teamWorld('trn_t1roster');
    const teamC = () => db.teams.find((x) => x.id === 'team_c');
    settleAll(db, t); T.syncTournament(db, t); // semis: A beat D, B beat C
    eq(T.entrantRecord(t, 'team_c').status, 'eliminated', 'C is out after the semis');
    ok(/Its roster is locked until the tournament ends\./.test(teamRosterLock(db, teamC())), 'eliminated team C stays locked while the event runs: ' + teamRosterLock(db, teamC()));
    ok(/Its roster is locked until the tournament ends\./.test(teamRosterLock(db, db.teams.find((x) => x.id === 'team_d'))), 'so does D');
    // Bypass the routes (a roster changed before this fix): C2 swapped for X, team D deleted.
    teamC().memberIds = ['usr_c1', 'usr_x'];
    db.teams = db.teams.filter((x) => x.id !== 'team_d');
    settleAll(db, t); T.syncTournament(db, t); // final
    eq(t.status, 'completed', 'completed');
    eq(['usr_c1', 'usr_c2', 'usr_x', 'usr_d1', 'usr_d2'].map((u) => prizeOf(db, t, u)), [50, 50, 0, 50, 50], 'the players who played are paid; X (joined later) gets nothing; deleted team D is still paid');
    eq(reserveLeft(db, t), 0, 'nothing left reserved');
    eq(db.ledger.filter((e) => e.type === 'tournament_prize' && e.tournamentId === t.id).reduce((s, e) => s + e.amountCents, 0), 1000, 'the whole prize is paid');
    eq(teamRosterLock(db, teamC()), '', 'unlocked once completed');
  });

  await step('1b. T1: lock messages before the start, after a cancellation and for out entrants', () => {
    const db = baseDb(['a1', 'a2', 'b1', 'b2'].map((s) => user('usr_' + s, s.toUpperCase())), [team('team_a', 'a1', 'a2'), team('team_b', 'b1', 'b2')]);
    const t = addFunded(db, tournament('trn_t1msg', { mode: '2v2', maxEntrants: 4, maxPlayers: 4 }));
    T.registerEntrant(db, t, U(db, 'usr_a1'), 'team_a'); T.registerEntrant(db, t, U(db, 'usr_b1'), 'team_b');
    ok(/Withdraw it from the tournament first\.$/.test(teamRosterLock(db, db.teams[0])), 'before the start: withdraw first');
    t.status = 'running';
    for (const s of ['disqualified', 'withdrawn', 'no_show']) { t.entrants[0].status = s; eq(teamRosterLock(db, db.teams[0]), '', s + ' team is unlocked'); }
    t.entrants[0].status = 'eliminated';
    ok(/locked until the tournament ends/.test(teamRosterLock(db, db.teams[0])), 'eliminated: locked');
    t.status = 'cancelled';
    eq(teamRosterLock(db, db.teams[0]), '', 'cancelled: unlocked');
  });

  // ---------- 2. T2 ----------
  await step('2. T2: repro 02, one account on two 3rd-4th entries no longer stops every tournament', () => {
    const { db, t } = teamWorld('trn_t2dup', {}, ['p1', 'p2']);
    const t2 = addFunded(db, tournament('trn_t2other', { maxEntrants: 2, maxPlayers: 2 }));
    for (const uid of ['usr_p1', 'usr_p2']) T.registerEntrant(db, t2, U(db, uid));
    T.startTournament(db, t2, OWNER.id);
    settleAll(db, t); T.syncTournament(db, t);
    swapPlayed(db, t, { usr_c2: 'usr_x', usr_d2: 'usr_x' }); // X played for both C and D
    settleAll(db, t); settleAll(db, t2);
    let err = null; try { T.syncAllTournaments(db); } catch (e) { err = e; }
    eq(err && err.message, null, 'no throw');
    ok(t.status === 'completed' && t.prizeAwardedAt, 't completed and awarded');
    eq(t2.status, 'completed', 'the unrelated tournament after it completes too');
    eq([prizeOf(db, t, 'usr_x'), prizeOf(db, t, 'usr_c1'), prizeOf(db, t, 'usr_d1')], [100, 50, 50], 'X is paid both shares (50 + 50)');
    eq((t.unpaidPrizes || []).length, 0, 'nothing unpaid');
    eq(reserveLeft(db, t), 0, 'reserve settled');
    const keys = db.ledger.filter((e) => e.type === 'tournament_prize' && e.userId === 'usr_x').map((e) => e.idemKey).sort();
    eq(keys, ['tournament:trn_t2dup:team_c:usr_x:3rd-4th', 'tournament:trn_t2dup:team_d:usr_x:3rd-4th'], 'one key per entry and player');
  });

  await step('2b. T2: a share already paid under its key is skipped, never paid twice', () => {
    const { db, t } = teamWorld('trn_t2pre');
    settleAll(db, t); T.syncTournament(db, t); settleAll(db, t);
    economy.payFromReserve(db, 'tournament:' + t.id, { userId: 'usr_a1', amountCents: 250, type: 'tournament_prize', fundingRef: 'tournament:' + t.id, idemKey: 'tournament:' + t.id + ':team_a:usr_a1:1st', ledgerRefs: { tournamentId: t.id } });
    let err = null; try { T.syncAllTournaments(db); } catch (e) { err = e; }
    eq(err && err.message, null, 'no throw');
    eq([prizeOf(db, t, 'usr_a1'), prizeOf(db, t, 'usr_a2')], [250, 250], 'A1 keeps one share');
    eq([(t.unpaidPrizes || []).length, reserveLeft(db, t)], [0, 0], 'nothing unpaid, reserve 0');
  });

  await step('2c. T2: a payment the ledger refuses is listed unpaid (with its entry), the award still finishes', () => {
    const { db, t } = teamWorld('trn_t2ghost');
    settleAll(db, t); T.syncTournament(db, t);
    swapPlayed(db, t, { usr_c2: 'usr_ghost' });
    settleAll(db, t);
    let err = null; try { T.syncAllTournaments(db); } catch (e) { err = e; }
    eq(err && err.message, null, 'no throw');
    ok(t.status === 'completed' && t.prizeAwardedAt, 'completed and awarded');
    eq((t.unpaidPrizes || []).map((x) => [x.userId, x.entrantId, x.amountCents, x.label]), [['usr_ghost', 'team_c', 50, '3rd-4th']], 'the refused share is unpaid');
    eq((db.securityEvents || []).filter((e) => e.type === 'prize_unfunded').length, 1, 'the owner is told once');
    // T14: paying it fails again, stays on the list, the late reserve is released, one audit row.
    const r = T.payUnpaidPrizes(db, t, ownerOf(db));
    eq([r.ok, r.paidCount, r.failedCount], [true, 0, 1], 'failed entry counted');
    eq(reserveLeft(db, t, ':late'), 0, 'late reserve released');
    eq(db.auditLog.filter((a) => a.action === 'tournament_unpaid_prizes_paid' && a.targetId === t.id).length, 1, 'audit row written even when a row failed');
    ok(!t.unpaidPrizes[0].paidAt, 'it stays unpaid');
  });

  await step('2d. T2: a tournament whose update throws is skipped for 10 minutes; the others keep running', () => {
    const { db, t } = teamWorld('trn_t2good');
    const bad = tournament('trn_t2bad', { status: 'running' });
    T.ensureTournament(bad); db.tournaments.unshift(bad);
    Object.defineProperty(bad, 'bracketStages', { get() { throw new Error('boom'); }, configurable: true });
    settleAll(db, t);
    const t0 = Date.now();
    let err = null; try { T.syncAllTournaments(db, t0); } catch (e) { err = e; }
    eq(err && err.message, 'boom', 'the first run still throws (the tick job drops its half-made changes)');
    eq(t.bracketStages.length, 1, 'not advanced yet');
    err = null; try { T.syncAllTournaments(db, t0 + 1000); } catch (e) { err = e; }
    eq(err && err.message, null, 'the rerun does not throw');
    eq(t.bracketStages.length, 2, 'the good tournament advances');
    eq([bad.syncIssue, bad.needsAdmin], ['boom', true], 'the bad one is marked for staff');
    const events = () => (db.securityEvents || []).filter((e) => e.type === 'tournament_sync_failed').length;
    eq(events(), 1, 'reported once');
    T.syncAllTournaments(db, t0 + 2000);
    eq(events(), 1, 'not reported again');
    err = null; try { T.syncAllTournaments(db, t0 + 11 * 60000); } catch (e) { err = e; }
    eq(err && err.message, 'boom', 'retried after 10 minutes');
    Object.defineProperty(bad, 'bracketStages', { value: [], writable: true, configurable: true });
    err = null; try { T.syncAllTournaments(db, t0 + 22 * 60000); } catch (e) { err = e; }
    eq([err && err.message, bad.syncIssue], [null, null], 'fixed: runs and the issue clears');
    const html = require('../lib/tournamenthtml').tournamentDetailPage(db, ownerOf(db), Object.assign(bad, { syncIssue: 'boom' }), '');
    ok(html.includes('Automatic updates for this tournament failed (boom)'), 'the Staff tab says so');
  });

  await step('2f. T2: a tournament not started yet gets its earlier staff flag back after it recovers', () => {
    const db = baseDb([user('usr_t2fa', 'Fa'), user('usr_t2fb', 'Fb')]);
    const t = addFunded(db, tournament('trn_t2open', { maxEntrants: 4, maxPlayers: 4 }));
    ok(!T.registerEntrant(db, t, U(db, 'usr_t2fa')).error, 'one player signed up');
    eq([t.status, Boolean(t.needsAdmin)], ['open', false], 'open, nothing for staff');
    let boom = true; const real = t.startsAt;
    Object.defineProperty(t, 'startsAt', { get() { if (boom) throw new Error('transient'); return real; }, set() {}, configurable: true, enumerable: true });
    const t0 = Date.now();
    let err = null; try { T.syncAllTournaments(db, t0); } catch (e) { err = e; }
    eq(err && err.message, 'transient', 'the first run throws');
    T.syncAllTournaments(db, t0 + 1000);
    eq([t.syncIssue, t.needsAdmin], ['transient', true], 'quarantined and marked for staff');
    boom = false;
    T.syncAllTournaments(db, t0 + 11 * 60000);
    eq([t.status, t.syncIssue, t.needsAdmin], ['open', null, false], 'recovered: the staff flag is back to false (before: stuck on true)');
    const html = require('../lib/tournamenthtml').tournamentDetailPage(db, ownerOf(db), t, '');
    ok(!/A match needs a staff result/.test(html), 'the Staff tab asks for nothing');
  });

  await step('2e. T2: 1v1 prize keys are unchanged; Bonus 2v2 shares for one account on two entries are both credited', () => {
    const db = baseDb(['a', 'b'].map((s) => user('usr_' + s, s.toUpperCase())));
    const t = addFunded(db, tournament('trn_t2one', { maxEntrants: 2, maxPlayers: 2, prizeCents: 300, prizeSplit: [{ from: 1, to: 1, amountCents: 200 }, { from: 2, to: 2, amountCents: 100 }] }));
    for (const u of ['usr_a', 'usr_b']) T.registerEntrant(db, t, U(db, u));
    T.startTournament(db, t, OWNER.id); settleAll(db, t); T.syncTournament(db, t);
    eq(db.ledger.filter((e) => e.type === 'tournament_prize' && e.tournamentId === t.id).map((e) => e.idemKey).sort(), ['tournament:trn_t2one:usr_a:1st', 'tournament:trn_t2one:usr_b:2nd'], '1v1 keys as before');
    const w = teamWorld('trn_t2bonus', { prizeType: 'bonus' });
    settleAll(w.db, w.t); T.syncTournament(w.db, w.t);
    swapPlayed(w.db, w.t, { usr_c2: 'usr_x', usr_d2: 'usr_x' });
    settleAll(w.db, w.t); T.syncTournament(w.db, w.t);
    eq(w.t.status, 'completed', 'bonus tournament completed');
    eq((w.db.promoLedger || []).filter((e) => e.userId === 'usr_x').length, 2, 'two Bonus credits for X (none silently dropped)');
    eq(promo.balance(w.db, 'usr_x'), 100, 'X has both Bonus shares');
  });

  // ---------- 3. T5 ----------
  function dqRun(format, tid) {
    const users = ['a', 'b', 'c', 'd'].map((s) => user('usr_' + s, s.toUpperCase()));
    const db = baseDb(users);
    const t = addFunded(db, tournament(tid, { format, maxEntrants: 4, maxPlayers: 4, prizeCents: 1000, prizeSplit: [{ from: 1, to: 1, amountCents: 500 }, { from: 2, to: 2, amountCents: 300 }, { from: 3, to: 3, amountCents: 200 }] }));
    for (const u of users) T.registerEntrant(db, t, U(db, u.id));
    T.startTournament(db, t, OWNER.id);
    let guard = 0;
    while (T.activeEntrants(t).length > 2 && guard++ < 20) { settleAll(db, t); T.syncTournament(db, t); }
    const r = T.disqualifyEntrant(db, t, 'usr_b', 'Cheating confirmed after review', OWNER.id);
    if (r.error) throw new Error(r.error);
    while (t.status === 'running' && guard++ < 40) { settleAll(db, t); T.syncTournament(db, t); }
    const row = (id) => { const e = T.entrantRecord(t, id); return [e.placement, e.placementTo, prizeOf(db, t, id)]; };
    return { db, t, row };
  }
  await step('3. T5: single elimination, a finalist disqualified before the final', () => {
    const { db, t, row } = dqRun('single_elimination', 'trn_t5se');
    eq(t.status, 'completed', 'completed');
    eq(row('usr_a'), [1, 1, 500], 'A 1st');
    eq([row('usr_c'), row('usr_d')], [[2, 3, 250], [2, 3, 250]], 'the semi-final losers share 2nd-3rd (300 + 200)');
    eq(row('usr_b'), [4, 4, 0], 'B (disqualified) is placed last, unpaid');
    eq(['usr_a', 'usr_b', 'usr_c', 'usr_d'].reduce((s, u) => s + prizeOf(db, t, u), 0), 1000, 'the whole prize is paid');
  });
  await step('3b. T5: double elimination, a finalist disqualified', () => {
    const { db, t, row } = dqRun('double_elimination', 'trn_t5de');
    eq(t.status, 'completed', 'completed');
    eq([row('usr_a')[2], row('usr_c'), row('usr_d'), row('usr_b')], [500, [2, 2, 300], [3, 3, 200], [4, 4, 0]], 'everyone moves up; B last');
  });
  await step('3c. T5: disqualifying an eliminated semi-final loser moves the other one up alone', () => {
    const users = ['a', 'b', 'c', 'd'].map((s) => user('usr_' + s, s.toUpperCase()));
    const db = baseDb(users);
    const t = addFunded(db, tournament('trn_t5semi', { maxEntrants: 4, maxPlayers: 4, prizeCents: 1000, prizeSplit: [{ from: 1, to: 1, amountCents: 500 }, { from: 2, to: 2, amountCents: 300 }, { from: 3, to: 3, amountCents: 200 }] }));
    for (const u of users) T.registerEntrant(db, t, U(db, u.id));
    T.startTournament(db, t, OWNER.id); settleAll(db, t); T.syncTournament(db, t);
    const semiLosers = t.entrants.filter((e) => e.status === 'eliminated').map((e) => e.id);
    eq(semiLosers.length, 2, 'two semi-final losers');
    const r = T.disqualifyEntrant(db, t, semiLosers[0], 'Cheating confirmed after review', OWNER.id); if (r.error) throw new Error(r.error);
    settleAll(db, t); T.syncTournament(db, t);
    eq(t.status, 'completed', 'completed');
    const other = T.entrantRecord(t, semiLosers[1]);
    eq([other.placement, other.placementTo, prizeOf(db, t, other.id)], [3, 3, 200], 'the other semi-final loser is 3rd alone');
    ok(db.ledger.some((e) => e.idemKey === 'tournament:' + t.id + ':' + other.id + ':3rd'), 'label "3rd"');
    eq([T.entrantRecord(t, semiLosers[0]).placement, prizeOf(db, t, semiLosers[0])], [4, 0], 'the disqualified one is last, unpaid');
  });

  // ---------- 4. T6 ----------
  await step('4. T6: repro 08, ladder entrants who never played hold no place and no prize', () => {
    const users = ['a', 'b', 'c', 'd'].map((s) => user('usr_' + s, s.toUpperCase()));
    const db = baseDb(users);
    const t = addFunded(db, tournament('trn_t6idle', { format: 'most_wins', maxEntrants: 4, maxPlayers: 4, prizeCents: 600, openDurationMinutes: 30, prizeSplit: [{ from: 1, to: 1, amountCents: 300 }, { from: 2, to: 2, amountCents: 200 }, { from: 3, to: 3, amountCents: 100 }] }));
    for (const u of users) T.registerEntrant(db, t, U(db, u.id));
    T.startTournament(db, t, OWNER.id);
    T.queueLadderEntrant(db, t, U(db, 'usr_b')); T.queueLadderEntrant(db, t, U(db, 'usr_a'));
    settleAll(db, t, (m) => (m.creatorId === 'usr_a' ? 'creator' : 'joiner'));
    T.syncTournament(db, t);
    eq(T.standings(db, t).map((r) => r.entrant.id + '#' + r.rank + '(' + r.played + ')').join(' '), 'usr_a#1(1) usr_b#2(1) usr_c#3(0) usr_d#4(0)', 'live table lists idle entrants last');
    t.endsAt = new Date(Date.now() - 1000).toISOString();
    T.syncTournament(db, t);
    eq(t.status, 'completed', 'completed');
    eq(['usr_a', 'usr_b', 'usr_c', 'usr_d'].map((id) => [T.entrantRecord(t, id).placement, prizeOf(db, t, id)]), [[1, 300], [2, 200], [null, 0], [null, 0]], 'A 1st, B 2nd, C and D unplaced and unpaid');
    eq(reserveLeft(db, t), 0, 'the unreached 3rd prize is released');
  });
  await step('4b. T6: a ladder nobody played waits for staff; cancelling returns the prize', () => {
    const users = ['a', 'b', 'c', 'd'].map((s) => user('usr_' + s, s.toUpperCase()));
    const db = baseDb(users);
    const t = addFunded(db, tournament('trn_t6none', { format: 'points_race', maxEntrants: 4, maxPlayers: 4, prizeCents: 600, openDurationMinutes: 30, prizeSplit: [{ from: 1, to: 1, amountCents: 300 }, { from: 2, to: 2, amountCents: 200 }, { from: 3, to: 3, amountCents: 100 }] }));
    for (const u of users) T.registerEntrant(db, t, U(db, u.id));
    T.startTournament(db, t, OWNER.id);
    t.endsAt = new Date(Date.now() - 1000).toISOString();
    T.syncTournament(db, t);
    const msg = 'Nobody played a match, so nobody can be ranked. Cancel the tournament to return the prize.';
    eq([t.status, t.phaseIssue, t.needsAdmin, reserveLeft(db, t)], ['running', msg, true, 600], 'still running, staff told, prize still reserved');
    eq(T.finalizeTournament(db, t, 'Window over', OWNER.id).error, msg, 'staff finalize gives the same reason');
    T.cancelTournament(db, t, 'Nobody played', OWNER.id);
    eq([t.status, reserveLeft(db, t), users.map((u) => prizeOf(db, t, u.id))], ['cancelled', 0, [0, 0, 0, 0]], 'cancelled, prize returned, nobody paid');
  });

  // ---------- 5. T7 ----------
  await step('5. T7: repro 07, an unpaid Bonus prize is credited as Bonus Tokens, not backed Tokens', () => {
    const db = baseDb([user('usr_a', 'A')]);
    const t = tournament('trn_t7bonus', { prizeType: 'bonus', status: 'completed', prizeAwardedAt: new Date().toISOString(), unpaidPrizes: [{ userId: 'usr_a', amountCents: 500, label: '1st', reason: 'Bonus ledger refused.', at: new Date().toISOString(), bonus: true }] });
    T.ensureTournament(t); db.tournaments.push(t);
    const r = T.payUnpaidPrizes(db, t, ownerOf(db));
    eq([r.ok, r.paidCount, r.paidTokenCents, r.paidBonusCents], [true, 1, 0, 500], 'paid as Bonus');
    eq(db.ledger.filter((e) => e.type === 'tournament_prize' && e.userId === 'usr_a').length, 0, 'no backed Token prize entry');
    eq(promo.balance(db, 'usr_a'), 500, 'Bonus balance 500');
    eq(reserveLeft(db, t, ':late'), 0, 'no business money set aside');
    ok(!(db.finance?.journal || []).some((j) => JSON.stringify(j).includes('tournament:trn_t7bonus:late')), 'no late reservation at all');
  });

  // ---------- 6. T14 ----------
  await step('6. T14: paying unpaid prizes (Token, 1v1, Bonus) writes one audit row', () => {
    const db = baseDb([user('usr_a', 'A'), user('usr_b', 'B')]);
    const owner = ownerOf(db);
    const at = new Date().toISOString();
    const t = tournament('trn_old', { status: 'completed', prizeAwardedAt: at, unpaidPrizes: [
      { userId: 'usr_a', amountCents: 700, label: '1st', reason: 'Only 0 Tokens is set aside for this.', at },
      { userId: 'usr_b', entrantId: 'usr_b', amountCents: 300, label: '2nd', reason: 'Only 0 Tokens is set aside for this.', at },
      { userId: 'usr_b', entrantId: 'team_q', amountCents: 150, label: '3rd', reason: 'x', at, bonus: true }] });
    T.ensureTournament(t); db.tournaments.push(t);
    ok(/Only the owner/.test(T.payUnpaidPrizes(db, t, U(db, 'usr_a')).error || ''), 'owner only');
    eq(db.auditLog.filter((a) => a.action === 'tournament_unpaid_prizes_paid').length, 0, 'a refused call writes no row');
    const r = T.payUnpaidPrizes(db, t, owner);
    eq([r.paidCount, r.failedCount, r.paidTokenCents, r.paidBonusCents], [3, 0, 1000, 150], 'all three paid');
    eq(db.ledger.filter((e) => e.type === 'tournament_prize').map((e) => e.idemKey).sort(), ['tournament:trn_old:usr_a:1st:late', 'tournament:trn_old:usr_b:2nd:late'], 'legacy and 1v1 keep the old late key');
    eq((db.promoLedger || []).map((e) => e.idemKey), ['tournament:trn_old:team_q:usr_b:3rd:late'], 'Bonus entry credited with its entry key');
    eq(reserveLeft(db, t, ':late'), 0, 'late reserve settled');
    const rows = db.auditLog.filter((a) => a.action === 'tournament_unpaid_prizes_paid');
    eq(rows.length, 1, 'one audit row');
    eq([rows[0].actorUserId, rows[0].targetId, rows[0].after.paidTokenCents, rows[0].after.paidBonusCents, rows[0].after.paidCount, rows[0].after.prizes.length], [OWNER.id, 'trn_old', 1000, 150, 3, 3], 'audit row content');
    ok(t.unpaidPrizes.every((x) => x.paidAt && x.paidByUserId === OWNER.id), 'entries marked paid by the owner');
    eq(T.payUnpaidPrizes(db, t, owner).error, 'No unpaid prizes.', 'a second click pays nothing');
    eq(db.auditLog.filter((a) => a.action === 'tournament_unpaid_prizes_paid').length, 1, 'and writes no new row');
  });

  // ---------- 7. T11 ----------
  const mk = (format, n = 4, over = {}) => {
    const users = 'abcdefgh'.slice(0, n).split('').map((s) => user('usr_' + s, s.toUpperCase()));
    const db = baseDb(users);
    const t = addFunded(db, tournament('trn_c' + format.slice(0, 6) + n, { format, maxEntrants: n, maxPlayers: n, prizeCents: 1000, prizeSplit: SPLIT_4, ...over }));
    for (const u of users) T.registerEntrant(db, t, U(db, u.id));
    T.startTournament(db, t, OWNER.id);
    return { db, t, owner: ownerOf(db) };
  };
  const brief = (t, id) => { const e = T.entrantRecord(t, id); return [e.status, e.wins, e.losses, e.placement]; };
  await step('7. T11: the owner corrects a semi-final; the final starts again with the corrected player', () => {
    const { db, t, owner } = mk('single_elimination');
    settleAll(db, t); T.syncTournament(db, t);
    const semi = T.eliminationStages(t)[0].matches.find((n) => n.winnerEntrantId === 'usr_b');
    const finalNode = T.eliminationStages(t)[1].matches[0];
    const oldFinal = finalNode.matchId;
    eq(T.correctResult(db, t, semi.id, 'Wrong winner reported', U(db, 'usr_a')).error, 'Only the owner can correct a recorded result.', 'owner only');
    eq(T.correctResult(db, t, semi.id, 'no', owner).error, 'Provide a correction reason of at least 5 characters.', 'reason needed');
    const r = T.correctResult(db, t, semi.id, 'Video proof: C won 5-3', owner);
    ok(!r.error && r.replay, 'corrected: ' + (r.error || ''));
    eq([semi.winnerEntrantId, semi.reason], ['usr_c', 'Owner correction: Video proof: C won 5-3'], 'semi now won by C');
    eq([finalNode.entrantAId, finalNode.entrantBId].sort(), ['usr_a', 'usr_c'], 'final is A vs C');
    eq(db.matches.find((m) => m.id === oldFinal).status, 'cancelled', 'old final match cancelled');
    ok(finalNode.matchId && finalNode.matchId !== oldFinal && (finalNode.replacedMatchIds || []).includes(oldFinal), 'new final match');
    eq([brief(t, 'usr_b'), brief(t, 'usr_c')], [['eliminated', 0, 1, 3], ['active', 1, 0, null]], 'B out (3rd-4th), C through');
    const semiMatch = db.matches.find((m) => m.id === semi.matchId);
    eq([semiMatch.winnerId, semiMatch.winnerPlayerIds, semiMatch.settledBy], ['usr_c', ['usr_c'], 'tournament_correction'], 'the played match shows the corrected winner');
    ok((semiMatch.events || []).some((e) => e.type === 'tournament_corrected' && e.actorUserId === OWNER.id), 'match event added');
    eq(db.auditLog.filter((a) => a.action === 'tournament_result_corrected').length, 1, 'one audit row');
    const row = db.auditLog.find((a) => a.action === 'tournament_result_corrected');
    eq([row.actorUserId, row.before.winnerEntrantId, row.after.winnerEntrantId, row.after.cancelledMatchId, row.after.newMatchId], [OWNER.id, 'usr_b', 'usr_c', oldFinal, finalNode.matchId], 'audit before/after');
    ok(db.notifications.some((n) => n.userId === 'usr_b' && n.title === 'Tournament result corrected'), 'both sides told');
    settleAll(db, t); T.syncTournament(db, t);
    eq(t.status, 'completed', 'final played');
    eq(['usr_a', 'usr_c', 'usr_b', 'usr_d'].map((u) => prizeOf(db, t, u)), [500, 300, 100, 100], 'prizes follow the corrected result');
    ok(/completed and its prizes were paid.*Admin → Finance → Adjustments \(reason: Incorrect prize award\)/.test(T.correctResult(db, t, semi.id, 'Too late now', owner).error || ''), 'completed: refused with the adjustments pointer');
    eq(db.auditLog.filter((a) => a.action === 'tournament_result_corrected').length, 1, 'refusals write no audit row');
  });
  await step('7b. T11: refused once a later match was reported or played', () => {
    let w = mk('single_elimination');
    settleAll(w.db, w.t); T.syncTournament(w.db, w.t);
    const semi = T.eliminationStages(w.t)[0].matches.find((n) => n.winnerEntrantId === 'usr_b');
    w.db.matches.find((m) => m.id === T.eliminationStages(w.t)[1].matches[0].matchId).status = 'confirming';
    eq(T.correctResult(w.db, w.t, semi.id, 'Video proof: C won', w.owner).error, 'A later match was already played, so this result can no longer be corrected.', 'final reported');
    w = mk('single_elimination', 8);
    settleAll(w.db, w.t); T.syncTournament(w.db, w.t); settleAll(w.db, w.t); T.syncTournament(w.db, w.t);
    eq(T.correctResult(w.db, w.t, T.eliminationStages(w.t)[0].matches[0].id, 'Video proof shows other winner', w.owner).error, 'A later match was already played, so this result can no longer be corrected.', 'quarter-final after the semis');
    w = mk('double_elimination');
    settleAll(w.db, w.t); T.syncTournament(w.db, w.t);
    ok(w.t.bracketStages.length >= 2, 'DE stage 2 exists');
    eq(T.correctResult(w.db, w.t, w.t.bracketStages[0].matches.find((n) => n.status === 'settled').id, 'Video proof shows other winner', w.owner).error, 'A later match was already played, so this result can no longer be corrected.', 'DE earlier stage');
    eq(w.db.auditLog.filter((a) => a.action === 'tournament_result_corrected').length, 0, 'no audit rows');
  });
  await step('7c. T11: a result in a round still being played (single and double elimination)', () => {
    for (const [format, loserAfter] of [['single_elimination', ['eliminated', 0, 1, 3]], ['double_elimination', ['active', 0, 1, null]]]) {
      const { db, t, owner } = mk(format, 4, { prizeCents: 0, prizeSplit: [] });
      const m1 = db.matches.find((m) => m.id === t.matchIds[0]);
      Object.assign(m1, { status: 'settled', winnerId: m1.creatorId, winnerPlayerIds: [...m1.creatorPlayerIds] });
      T.syncTournament(db, t);
      const node = t.bracketStages[0].matches.find((n) => n.matchId === m1.id);
      const oldWinner = node.winnerEntrantId, oldLoser = node.loserEntrantId;
      const r = T.correctResult(db, t, node.id, 'Reported the wrong way round', owner);
      ok(!r.error && !r.replay, format + ': corrected ' + (r.error || ''));
      eq([node.winnerEntrantId, brief(t, oldLoser), brief(t, oldWinner)], [oldLoser, ['active', 1, 0, null], loserAfter], format + ': counters swapped');
      let g = 0; while (t.status === 'running' && g++ < 12) { settleAll(db, t); T.syncTournament(db, t); }
      eq(t.status, 'completed', format + ': finishes normally');
    }
  });
  await step('7d. T11: round robin and ladder results swap without a second history entry', () => {
    let { db, t, owner } = mk('round_robin', 3);
    settleAll(db, t); T.syncTournament(db, t);
    const node = t.bracketStages[0].matches.find((n) => n.status === 'settled');
    const wId = node.winnerEntrantId, lId = node.loserEntrantId;
    const snap = (id) => { const e = T.entrantRecord(t, id); return [e.wins, e.losses, e.points, e.matchesPlayed]; };
    const [w0, l0, h0] = [snap(wId), snap(lId), t.opponentHistory.length];
    ok(!T.correctResult(db, t, node.id, 'Reported the wrong way round', owner).error, 'round robin corrected');
    eq([snap(wId), snap(lId), t.opponentHistory.length], [[w0[0] - 1, w0[1] + 1, w0[2] - Number(t.pointsPerWin || 0) + Number(t.pointsPerLoss || 0), w0[3]], [l0[0] + 1, l0[1] - 1, l0[2] + Number(t.pointsPerWin || 0) - Number(t.pointsPerLoss || 0), l0[3]], h0], 'round robin counters swapped, history kept at one entry');
    ({ db, t, owner } = mk('most_wins', 4, { openDurationMinutes: 30, prizeCents: 0, prizeSplit: [] }));
    T.queueLadderEntrant(db, t, U(db, 'usr_b')); T.queueLadderEntrant(db, t, U(db, 'usr_a'));
    settleAll(db, t); T.syncTournament(db, t);
    const lad = t.ladderMatches[0];
    const winner = lad.winnerEntrantId, loser = lad.loserEntrantId;
    eq(t.opponentHistory.length, 1, 'one history entry');
    ok(!T.correctResult(db, t, lad.id, 'Reported the wrong way round', owner).error, 'ladder corrected');
    eq([lad.winnerEntrantId, snap(loser).slice(0, 2), snap(winner).slice(0, 2), snap(winner)[3], t.opponentHistory.length], [loser, [1, 0], [0, 1], 1, 1], 'ladder swapped; matches played and history unchanged');
  });
  await step('7e. T11: a rated match has its rating and Streak Shield change reversed', () => {
    const { db, t, owner } = mk('single_elimination');
    settleAll(db, t); T.syncTournament(db, t);
    const semi = T.eliminationStages(t)[0].matches.find((n) => n.winnerEntrantId === 'usr_b');
    const m = db.matches.find((x) => x.id === semi.matchId);
    Object.assign(U(db, 'usr_b'), { rating: 1016, ratedMatches: 1, ratingHistory: [{ matchId: m.id, delta: 16 }] });
    Object.assign(U(db, 'usr_c'), { rating: 990, ratedMatches: 1, streakShields: 0, streakProtectedMatchIds: [m.id], ratingHistory: [{ matchId: m.id, delta: -10 }] });
    Object.assign(m, { ratingApplied: true, ratingDeltas: { usr_b: 16, usr_c: -10 } });
    ok(!T.correctResult(db, t, semi.id, 'Video proof: C won 5-3', owner).error, 'corrected');
    eq([U(db, 'usr_b').rating, U(db, 'usr_b').ratedMatches, U(db, 'usr_b').ratingHistory.length, U(db, 'usr_c').rating, U(db, 'usr_c').streakShields, U(db, 'usr_c').streakProtectedMatchIds], [1000, 0, 0, 1000, 1, []], 'ratings and shield back');
    eq([m.ratingApplied, m.ratingDeltas], [false, null], 'match marked unrated');
  });

  // ---------- 8. T11 form ----------
  await step('8. T11: the correction form is shown to the owner only', () => {
    const users = 'abcd'.split('').map((s) => user('usr_' + s, s.toUpperCase()));
    const db = baseDb([...users, user('usr_mod', 'Moddy', { staffRole: 'mod', isAdmin: true })]);
    const t = addFunded(db, tournament('trn_c0form', { maxEntrants: 4, maxPlayers: 4 }));
    for (const u of users) T.registerEntrant(db, t, U(db, u.id));
    T.startTournament(db, t, OWNER.id); settleAll(db, t); T.syncTournament(db, t);
    const page = (u) => require('../lib/tournamenthtml').tournamentDetailPage(db, U(db, u), t, '');
    const html = page(OWNER.id);
    ok(html.includes('/admin/tournaments/trn_c0form/correct-result'), 'owner sees the form');
    eq((html.match(/give the win to/g) || []).length, 2, 'both semi-finals can be corrected');
    eq(T.correctableResults(db, t).length, 2, 'correctableResults lists them');
    ok(!page('usr_mod').includes('/correct-result'), 'other staff do not');
    ok(!page('usr_a').includes('/correct-result'), 'players do not');
  });

  // ---------- 9. Routes ----------
  await step('9. T1 + T11 routes: invite-accept/remove on a locked team; owner-only correct-result with a fresh code', async () => {
    const { sandbox, startServer, stopServer, client, randomPort } = require('./perf/harness');
    const seedInto = (dir) => require(path.join(__dirname, '..', 'preview', 'seed.js'))(dir);
    const msgOf = (r) => decodeURIComponent((String(r.location).match(/msg=([^&#]*)/) || [])[1] || '').replace(/\+/g, ' ');
    const auth = require('../lib/auth');
    const mfa = require('../lib/mfa');
    const box = sandbox('pf-fx-tA-');
    try {
      const { db, sessions, ids } = seedInto(box.dir);
      const vortex = ids.vortex.id, jinx = ids.jinx.id;
      const iso = () => new Date().toISOString();
      const teamE1 = 'team_00000000000000e1', teamE2 = 'team_00000000000000e2';
      db.teams.push({ id: teamE1, name: 'Out Team', ownerId: jinx, memberIds: [jinx], roles: { [jinx]: 'owner' }, activity: [], maxMembers: 2, createdAt: iso() });
      db.teams.push({ id: teamE2, name: 'Out Two', ownerId: jinx, memberIds: [jinx, vortex], roles: { [jinx]: 'owner', [vortex]: 'member' }, activity: [], maxMembers: 2, createdAt: iso() });
      db.tournaments.push({ id: 'trn_00000000000000e1', title: 'Lock Cup', format: 'single_elimination', mode: '2v2', region: 'EU', status: 'running', maxEntrants: 4, maxPlayers: 4, playerIds: [jinx, vortex], teamIds: [teamE1, teamE2], entrants: [
        { id: teamE1, type: 'team', status: 'eliminated', registrationIndex: 0 }, { id: teamE2, type: 'team', status: 'eliminated', registrationIndex: 1 }], bracketStages: [], matchIds: [], prizeTransactionIds: [], createdAt: iso() });
      db.teamInvites.push({ id: 'tinv_00000000000000e1', teamId: teamE1, invitedUserId: vortex, invitedByUserId: jinx, status: 'pending', createdAt: iso(), expiresAt: new Date(Date.now() + 86400000).toISOString() });
      // A running 1v1 single elimination of four seed players, semis played (creator won).
      const players = db.users.filter((u) => !u.isAdmin && !u.bannedAt && !['restricted', 'suspended'].includes(String(u.accountStanding || 'good'))).slice(0, 4);
      const t = tournament('trn_00000000000000e2', { maxEntrants: 4, maxPlayers: 4 });
      T.ensureTournament(t); db.tournaments.push(t);
      for (const p of players) { const r = T.registerEntrant(db, t, p); if (r.error) throw new Error('register: ' + r.error); }
      T.startTournament(db, t, ids.admin.id); settleAll(db, t); T.syncTournament(db, t);
      const semi = T.eliminationStages(t)[0].matches[0];
      const oldWinner = semi.winnerEntrantId, newWinner = semi.loserEntrantId;
      // The owner's two-step code is set up; one owner session confirmed it just now, the other did not.
      const owner = db.users.find((u) => u.id === ids.admin.id);
      const setup = mfa.beginSetup(owner);
      assert.ok(!mfa.confirmSetup(owner, mfa.codeAt(setup.secret, mfa.stepAt())).error, 'mfa setup');
      const fresh = auth.createSession(db, owner.id, { ip: '127.0.0.1', userAgent: 'TokenBlox preview' });
      db.sessions.find((s) => s.tokenHash === auth.hashToken(fresh)).mfaAt = iso();
      fs.writeFileSync(box.dbFile, JSON.stringify(db));
      const p = randomPort();
      const server = await startServer(box.dir, p, { PF_TEST_NO_COOLDOWNS: '1', LEDGER_SECRET: process.env.LEDGER_SECRET });
      const req = client(p);
      const read = () => JSON.parse(fs.readFileSync(box.dbFile, 'utf8'));
      try {
        let r = await req('POST', '/teams/invites/tinv_00000000000000e1/accept', sessions.player, {});
        ok(/Its roster is locked until the tournament ends/.test(msgOf(r)), 'accepting an invite to an eliminated team is refused: ' + msgOf(r));
        eq(read().teams.find((x) => x.id === teamE1).memberIds, [jinx], 'nobody joined');
        eq(read().teamInvites.find((x) => x.id === 'tinv_00000000000000e1').status, 'pending', 'the invite stays pending');
        r = await req('POST', '/teams/' + teamE2 + '/remove', sessions.rival, { memberId: vortex });
        ok(/Its roster is locked until the tournament ends/.test(msgOf(r)), 'removing a teammate is refused: ' + msgOf(r));
        eq(read().teams.find((x) => x.id === teamE2).memberIds, [jinx, vortex], 'both members stay');
        const url = '/admin/tournaments/' + t.id + '/correct-result';
        r = await req('POST', url, sessions.mod, { nodeId: semi.id, reason: 'Video proof shows other winner' });
        eq(msgOf(r), 'Only the owner can correct a recorded result.', 'a Mod is refused');
        r = await req('POST', url, sessions.admin, { nodeId: semi.id, reason: 'Video proof shows other winner' });
        ok(/two-step code/i.test(msgOf(r)), 'the owner needs a fresh two-step code: ' + msgOf(r));
        eq(read().tournaments.find((x) => x.id === t.id).bracketStages[0].matches[0].winnerEntrantId, oldWinner, 'nothing changed yet');
        r = await req('POST', url, fresh, { nodeId: semi.id, reason: 'no' });
        eq(msgOf(r), 'Provide a correction reason of at least 5 characters.', 'reason required');
        r = await req('POST', url, fresh, { nodeId: semi.id, reason: 'Video proof shows other winner' });
        eq(msgOf(r), 'Result corrected. The next match starts again with the corrected player.', 'corrected');
        const d = read();
        eq(d.tournaments.find((x) => x.id === t.id).bracketStages[0].matches[0].winnerEntrantId, newWinner, 'saved');
        eq(d.auditLog.filter((a) => a.action === 'tournament_result_corrected' && a.actorUserId === owner.id).length, 1, 'audited');
      } finally { await stopServer(server); }
    } finally { box.cleanup(); }
  });

  if (failed.length) { console.error('\n' + failed.length + ' part(s) failed: ' + failed.join(' | ')); process.exit(1); }
  console.log('\nTokenBlox tourneyA fix checks passed (' + checks + ' checks)');
})().catch((e) => { console.error(e); process.exit(1); });
