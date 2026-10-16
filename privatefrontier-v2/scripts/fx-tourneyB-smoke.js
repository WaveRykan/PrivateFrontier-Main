'use strict';
// Tournament review part B (October 2026). In memory, plus one local server in a throwaway sandbox
// copy (scripts/perf/harness, seed data only; nothing touches data/db.json, no network):
//   T3  staff who play in a tournament (entrant, current teammate or reserve) do not decide its
//       matches through the dispute tools or the staff match actions either.
//   T4  same internet connection: ladder pairs skipped, late joins refused, fixed pairings and
//       registrations flagged to staff (the regular-match rule, its switch and exemption).
//   T8  a 0-minute rematch cooldown stays 0.
//   T9  a staff entrant cannot close late joins.
//   T10 2v2 capacity is counted in teams (staging check, home card, bot API).
//   T12 2v2 teammates are checked against the Tournaments country rule; joining a team entered in
//       a tournament checks the joiner's country.
//   T13 Bonus Token prizes say "Bonus Tokens" everywhere.
//   WD  wind-down: new sign-ups (join, reserve; Discord and website) close; check-in for tournaments
//       that already exist goes on.
//
//   node scripts/fx-tourneyB-smoke.js
process.env.LEDGER_SECRET = process.env.LEDGER_SECRET || 'fx-tourneyB-ledger-key-0123456789abcdef';
process.env.PF_QUIET_SECURITY_LOG = '1';
const fs = require('fs');
const path = require('path');
const store = require('../lib/store');
const T = require('../lib/tournaments');
const v9 = require('../lib/v9');
const disputes = require('../lib/disputes');
const { fundBusiness } = require('./helpers/fund');

let n = 0;
const failed = [];
function check(name, cond, detail = '') {
  n++;
  const label = n + '. ' + name;
  if (cond) console.log('  ok  ' + label);
  else { failed.push(label); console.log('  FAIL ' + label + (detail ? '\n       ' + String(detail).slice(0, 240) : '')); }
}
async function part(name, fn) {
  try { await fn(); } catch (e) { n++; failed.push(n + '. ' + name + ' (threw)'); console.log('  FAIL ' + n + '. ' + name + ' threw: ' + String(e && e.stack || e).split('\n').slice(0, 3).join(' | ')); }
}
function user(id, username, extra = {}) {
  return { id, username, displayName: username, discordId: '3000000000000' + id.replace(/\D/g, '').padStart(5, '0'), accountStanding: 'good', platformPreference: 'both', mainRegion: 'EU', acceptableRegions: [], connections: {}, streamerMode: {}, notificationPreferences: {}, ...extra };
}
const OWNER = user('usr_owner', 'Owner', { staffRole: 'owner', isAdmin: true });
function baseDb(users, teams = []) {
  const db = store.defaultDb();
  db.users = [{ ...OWNER }, ...users.map((u) => ({ ...u }))];
  db.teams = teams;
  store.normalizeDb(db);
  fundBusiness(db, 100000);
  return db;
}
const U = (db, id) => db.users.find((u) => u.id === id);
function tournament(id, over = {}) {
  return { id, title: 'Fix Cup ' + id, format: 'single_elimination', mode: '1v1', region: 'EU', ruleset: 'Standard', firstTo: 5, maxEntrants: 16, maxPlayers: 16, prizeCents: 0, seeding: 'registration', checkInRequired: false, spectatorVisible: true, status: 'open', playerIds: [], teamIds: [], entrants: [], bracketStages: [], matchIds: [], prizeTransactionIds: [], createdAt: new Date().toISOString(), lateJoinMinutes: 0, ...over };
}
function add(db, t) { T.ensureTournament(t); db.tournaments.push(t); const r = T.fundPrize(db, t, U(db, 'usr_owner')); if (r.error) throw new Error(r.error); return t; }
const team = (id, a, b) => ({ id, name: id, ownerId: a, memberIds: [a, b], roles: {}, activity: [], maxMembers: 2 });
const settle = (m, side) => { m.status = 'settled'; m.winnerId = side === 'creator' ? m.creatorId : m.joinerId; m.winnerPlayerIds = [...(side === 'creator' ? m.creatorPlayerIds : m.joinerPlayerIds)]; m.settledAt = new Date().toISOString(); };
const PLAYS = /You play in this tournament/;

(async () => {
  // ---------------- T3: conflict of interest on tournament matches ----------------
  await part('T3 dispute tools', () => {
    const users = [user('usr_s', 'StaffSam', { isAdmin: true, staffRole: 'admin' }), user('usr_h', 'HelperHal', { isAdmin: true, staffRole: 'admin' }), user('usr_b', 'Bravo'), user('usr_c', 'Charlie'), user('usr_d', 'Delta')];
    const db = baseDb(users);
    const staff = U(db, 'usr_s'), helper = U(db, 'usr_h');
    const t = add(db, tournament('trn_t3', { maxEntrants: 4, maxPlayers: 4, autoStartMatches: true }));
    for (const id of ['usr_s', 'usr_b', 'usr_c', 'usr_d']) T.registerEntrant(db, t, U(db, id));
    T.startTournament(db, t, 'usr_owner');
    const node = t.bracketStages[0].matches.find((x) => ![x.entrantAId, x.entrantBId].includes('usr_s'));
    const m = db.matches.find((x) => x.id === node.matchId);
    // request_evidence on a live tournament match (another pairing) without a case: refused before a case is opened.
    const r0 = v9.staffMatchAction(db, staff, m, 'request_evidence', 'Show me proof');
    check('T3 request_evidence by a staff entrant is refused and opens no case', r0.error && PLAYS.test(r0.error) && !m.case, JSON.stringify(r0));
    m.status = 'staff_review'; disputes.openCase(db, m, 'no_show');
    const r1 = disputes.resolve(db, staff, m, 'award_joiner', 'Decided by staff');
    check('T3 disputes.resolve by a staff entrant (another pairing) is refused', r1.error && PLAYS.test(r1.error), JSON.stringify(r1));
    const r2 = disputes.claim(db, staff, m);
    check('T3 disputes.claim by a staff entrant is refused', r2.error && PLAYS.test(r2.error), JSON.stringify(r2));
    const r2b = disputes.join(db, staff, m);
    check('T3 disputes.join by a staff entrant is refused', r2b.error && PLAYS.test(r2b.error), JSON.stringify(r2b));
    m.case.ownerId = 'usr_h';
    const r2c = disputes.takeOver(db, staff, m);
    check('T3 disputes.takeOver by a staff entrant is refused', r2c.error && PLAYS.test(r2c.error), JSON.stringify(r2c));
    m.case.ownerId = null;
    const r2d = disputes.penalize(db, staff, m, m.creatorId, 'warning', 'No show penalty');
    check('T3 disputes.penalize by a staff entrant is refused', r2d.error && PLAYS.test(r2d.error), JSON.stringify(r2d));
    const r3 = v9.staffMatchAction(db, staff, m, 'award_creator', 'Decided by staff');
    check('T3 staffMatchAction award by a staff entrant is refused', r3.error && PLAYS.test(r3.error), JSON.stringify(r3));
    // A case the entrant already owns: rematch and timer tools refused (ensureDecider).
    m.case.ownerId = staff.id;
    const r4 = disputes.requireRematch(db, staff, m, 'Need a rematch');
    check('T3 requireRematch by an entrant who owns the case is refused', r4.error && PLAYS.test(r4.error), JSON.stringify(r4));
    m.case.ownerId = null;
    check('T3 the match is still undecided after the refusals', m.status === 'staff_review' && !m.winnerId, m.status);
    const r6 = disputes.resolve(db, helper, m, 'award_joiner', 'Decided by neutral staff');
    check('T3 a staff member who does not play still resolves it', r6.ok === true && m.status === 'settled', JSON.stringify(r6));
    // Regular matches: unaffected for a staff member who plays in some tournament.
    const reg = { id: 'mat_regular01', status: 'staff_review', creatorId: 'usr_b', joinerId: 'usr_c', creatorPlayerIds: ['usr_b'], joinerPlayerIds: ['usr_c'], mode: '1v1', entryCents: 0, free: true, events: [], chat: [], reports: [] };
    db.matches.push(reg); disputes.openCase(db, reg, 'review');
    check('T3 regular matches: a tournament-playing staff member can still claim', disputes.claim(db, staff, reg).ok === true);
  });
  await part('T3 owner exemption', () => {
    const db = baseDb([user('usr_x', 'Xray'), user('usr_y', 'Yank'), user('usr_z', 'Zulu')]);
    const t = add(db, tournament('trn_t3o', { maxEntrants: 4, maxPlayers: 4, autoStartMatches: true }));
    for (const id of ['usr_owner', 'usr_x', 'usr_y', 'usr_z']) T.registerEntrant(db, t, U(db, id));
    T.startTournament(db, t, 'usr_owner');
    const node = t.bracketStages[0].matches.find((x) => ![x.entrantAId, x.entrantBId].includes('usr_owner'));
    const m = db.matches.find((x) => x.id === node.matchId); m.status = 'staff_review'; disputes.openCase(db, m, 'no_show');
    const r = disputes.resolve(db, U(db, 'usr_owner'), m, 'award_creator', 'Owner decides');
    check('T3 the owner who plays may still decide another match', r.ok === true, JSON.stringify(r));
  });
  await part('T3 reserves and teammates', () => {
    const db = baseDb([user('usr_s', 'StaffSam', { isAdmin: true, staffRole: 'admin' }), user('usr_p1', 'P1'), user('usr_p2', 'P2')]);
    const t = add(db, tournament('trn_res', { maxEntrants: 2, maxPlayers: 2 }));
    for (const id of ['usr_p1', 'usr_p2']) T.registerEntrant(db, t, U(db, id));
    const jr = T.joinReserve(db, t, U(db, 'usr_s'));
    check('T3 setup: staff joined the reserve list', !jr.error, JSON.stringify(jr));
    check('T3 a staff reserve cannot remove an entrant (would free their own slot)', PLAYS.test(T.staffConflict(db, t, U(db, 'usr_s'), ['usr_p1'], 'remove entrants')));
    const db2 = baseDb([user('usr_s2', 'StaffTwo', { isAdmin: true, staffRole: 'admin' }), user('usr_a1', 'A1'), user('usr_a2', 'A2')], [team('team_a', 'usr_a1', 'usr_a2')]);
    const t2 = add(db2, tournament('trn_mate', { mode: '2v2', maxEntrants: 4, maxPlayers: 4 }));
    T.registerEntrant(db2, t2, U(db2, 'usr_a1'), 'team_a');
    db2.teams[0].memberIds = ['usr_a1', 'usr_s2']; // roster changed after registration
    check('T3 a staff member now on a registered team counts as playing', PLAYS.test(T.staffConflict(db2, t2, U(db2, 'usr_s2'), [], 'decide its matches')));
  });

  // ---------------- T4: same internet connection ----------------
  const main = user('usr_main', 'Main', { lastIp: '203.0.113.7' }), alt = user('usr_alt', 'Alt', { lastIp: '203.0.113.7' });
  const o1 = user('usr_o1', 'Other1', { lastIp: '198.51.100.1' }), o2 = user('usr_o2', 'Other2', { lastIp: '198.51.100.2' });
  const steward = user('usr_st', 'Steward', { isAdmin: true, staffRole: 'admin', lastIp: '198.51.100.9' });
  const ladder = (settings = {}) => { const db = baseDb([main, alt, o1, o2, steward]); Object.assign(db.settings, settings); const t = add(db, tournament('trn_lad', { format: 'most_wins', maxEntrants: 8, maxPlayers: 8, openDurationMinutes: 60, repeatCooldownMinutes: 0 })); return { db, t }; };
  await part('T4 ladder', () => {
    const { db, t } = ladder();
    for (const id of ['usr_main', 'usr_alt', 'usr_o1', 'usr_o2']) { const r = T.registerEntrant(db, t, U(db, id)); if (r.error) throw new Error(r.error); }
    const flags = db.auditLog.filter((a) => a.action === 'tournament_same_network');
    check('T4 same-connection registrations are flagged to staff, not blocked', t.entrants.length === 4 && flags.length >= 1 && (db.notifications || []).some((x) => x.userId === 'usr_st' && /Same internet connection/.test(x.title)), 'flags=' + flags.length);
    T.startTournament(db, t, 'usr_owner');
    T.queueLadderEntrant(db, t, U(db, 'usr_alt'));
    const r = T.queueLadderEntrant(db, t, U(db, 'usr_main'));
    check('T4 ladder: a same-connection pair is not paired (both wait)', r.queued === true && !r.matched, JSON.stringify({ queued: r.queued, matched: r.matched }));
    const r2 = T.queueLadderEntrant(db, t, U(db, 'usr_o1'));
    const mm = r2.node && db.matches.find((x) => x.id === r2.node.matchId);
    check('T4 ladder: a player on another connection is paired with the first in the queue', r2.matched === true && mm && [mm.creatorId, mm.joinerId].includes('usr_o1'), JSON.stringify(mm && [mm.creatorId, mm.joinerId]));
    check('T4 ladder: no match between the two same-connection players', !db.matches.some((x) => x.tournamentId === t.id && [x.creatorId, x.joinerId].sort().join() === 'usr_alt,usr_main'));
  });
  await part('T4 ladder tick', () => {
    const db = baseDb([main, alt, o1]);
    const t = add(db, tournament('trn_tick', { format: 'points_race', maxEntrants: 8, maxPlayers: 8, openDurationMinutes: 60, repeatCooldownMinutes: 0 }));
    for (const id of ['usr_main', 'usr_alt', 'usr_o1']) T.registerEntrant(db, t, U(db, id));
    T.startTournament(db, t, 'usr_owner');
    t.ladderQueue = ['usr_main', 'usr_alt']; T.syncTournament(db, t);
    check('T4 tick: only a same-connection pair queued makes no match', db.matches.filter((m) => m.tournamentId === t.id).length === 0, JSON.stringify(t.ladderQueue));
    t.ladderQueue.push('usr_o1'); T.syncTournament(db, t);
    const ms = db.matches.filter((m) => m.tournamentId === t.id).map((m) => [m.creatorId, m.joinerId].sort().join());
    check('T4 tick: the next player on another connection is paired', ms.length === 1 && ms[0] === 'usr_main,usr_o1', JSON.stringify(ms));
  });
  await part('T4 exemption and switch', () => {
    for (const [label, setup] of [['staff exemption (allowSharedNetwork)', (db) => { U(db, 'usr_alt').allowSharedNetwork = true; }], ['Platform switch off', (db) => { db.settings.blockSameNetworkMatches = false; }]]) {
      const { db, t } = ladder(); setup(db);
      for (const id of ['usr_main', 'usr_alt']) T.registerEntrant(db, t, U(db, id));
      T.startTournament(db, t, 'usr_owner');
      T.queueLadderEntrant(db, t, U(db, 'usr_alt'));
      const r = T.queueLadderEntrant(db, t, U(db, 'usr_main'));
      check('T4 ladder: ' + label + ' pairs them as before', r.matched === true, JSON.stringify({ matched: r.matched }));
    }
  });
  await part('T4 late join', () => {
    const db = baseDb([main, alt, o1, o2, steward]);
    const t = add(db, tournament('trn_late', { maxEntrants: 4, maxPlayers: 4, lateJoinMinutes: 10 }));
    for (const id of ['usr_main', 'usr_o1', 'usr_o2']) T.registerEntrant(db, t, U(db, id));
    T.startTournament(db, t, 'usr_owner');
    const waiting = T.waitingNodes(t).map((x) => x.winnerEntrantId);
    const before = JSON.stringify({ e: t.entrants, p: t.playerIds, tm: t.teamIds, s: t.bracketStages });
    const r = T.registerEntrant(db, t, U(db, 'usr_alt'));
    check('T4 late join next to a same-connection waiting player is refused and changes nothing', waiting.join() === 'usr_main' && r.error && /can't be paired with any of the players waiting/.test(r.error) && !/internet|connection|network/i.test(r.error) && before === JSON.stringify({ e: t.entrants, p: t.playerIds, tm: t.teamIds, s: t.bracketStages }) && db.auditLog.some((a) => a.action === 'tournament_late_join_blocked_same_network'), JSON.stringify(r) + ' waiting=' + waiting);
    const r2 = T.registerEntrant(db, t, U(db, 'usr_st'));
    check('T4 late join by a player on another connection still works', r2.lateJoin === true && Boolean(r2.match), JSON.stringify(r2.error || Object.keys(r2)));
  });
  await part('T4 bracket pairing', () => {
    const db = baseDb([main, alt, steward]);
    const t = add(db, tournament('trn_br', { maxEntrants: 2, maxPlayers: 2 }));
    for (const id of ['usr_main', 'usr_alt']) T.registerEntrant(db, t, U(db, id));
    const n0 = db.auditLog.filter((a) => a.action === 'tournament_same_network').length;
    T.startTournament(db, t, 'usr_owner');
    const m = db.matches.find((x) => x.tournamentId === t.id);
    check('T4 bracket pairing of same-connection players: match created as usual and flagged once', m && m.status === 'ready' && m.sameNetworkFlaggedAt && db.auditLog.filter((a) => a.action === 'tournament_same_network').length === n0 + 1, JSON.stringify(m && { status: m.status, flag: m.sameNetworkFlaggedAt }));
  });

  // ---------------- T8: 0-minute rematch cooldown ----------------
  await part('T8 cooldown', () => {
    const t0 = T.ensureTournament(tournament('trn_cd0', { repeatCooldownMinutes: 0 }));
    const tu = T.ensureTournament(tournament('trn_cdu'));
    const t15 = T.ensureTournament(tournament('trn_cd15', { repeatCooldownMinutes: 15 }));
    check('T8 cooldown 0 stays 0; unset defaults to 10; 15 stays 15', t0.repeatCooldownMinutes === 0 && tu.repeatCooldownMinutes === 10 && t15.repeatCooldownMinutes === 15, [t0.repeatCooldownMinutes, tu.repeatCooldownMinutes, t15.repeatCooldownMinutes].join(','));
    T.ensureTournament(t0);
    check('T8 cooldown 0 survives a second ensureTournament', t0.repeatCooldownMinutes === 0, String(t0.repeatCooldownMinutes));
    const S = require('../lib/tournamentSettings');
    check('T8 old-style template with cooldown 0 keeps 0', S.legacyTemplateForm({ repeatCooldownMinutes: 0 }).repeatCooldownMinutes === '0' && S.legacyTemplateForm({}).repeatCooldownMinutes === '10', S.legacyTemplateForm({ repeatCooldownMinutes: 0 }).repeatCooldownMinutes);
    const run = (over) => {
      const db = baseDb([user('usr_ca', 'Ca'), user('usr_cb', 'Cb')]);
      const t = add(db, tournament('trn_cdl', { format: 'most_wins', maxEntrants: 4, maxPlayers: 4, maxOpponentRepeats: 2, openDurationMinutes: 60, ...over }));
      const a = U(db, 'usr_ca'), b = U(db, 'usr_cb');
      for (const u of [a, b]) T.registerEntrant(db, t, u);
      T.startTournament(db, t, 'usr_owner');
      T.queueLadderEntrant(db, t, a); const r1 = T.queueLadderEntrant(db, t, b);
      settle(db.matches.find((x) => x.id === r1.node.matchId), 'creator'); T.syncTournament(db, t);
      T.queueLadderEntrant(db, t, a); return T.queueLadderEntrant(db, t, b);
    };
    const r0 = run({ repeatCooldownMinutes: 0 });
    check('T8 cooldown 0: the second game against the same opponent pairs at once', r0.matched === true, JSON.stringify({ matched: r0.matched, queued: r0.queued }));
    const r10 = run({});
    check('T8 default cooldown (10): the same rematch still waits', r10.queued === true && !r10.matched, JSON.stringify({ matched: r10.matched, queued: r10.queued }));
  });

  // ---------------- T10: 2v2 capacity counted in teams ----------------
  await part('T10 capacity', () => {
    const migration = require('../lib/appStore/migration');
    const rule = (db) => migration.invariants(db).find((r) => r.rule === 'tournament never over capacity');
    const db = baseDb(['a1', 'a2', 'b1', 'b2', 'c1', 'c2'].map((s) => user('usr_' + s, s)), [team('team_a', 'usr_a1', 'usr_a2'), team('team_b', 'usr_b1', 'usr_b2'), team('team_c', 'usr_c1', 'usr_c2')]);
    const t = add(db, tournament('trn_cap', { title: 'Home Duo', mode: '2v2', maxEntrants: 4, maxPlayers: 4 }));
    for (const [tid, o] of [['team_a', 'usr_a1'], ['team_b', 'usr_b1'], ['team_c', 'usr_c1']]) T.registerEntrant(db, t, U(db, o), tid);
    check('T10 2v2 with 3 of 4 teams (6 players) is not over capacity', rule(db).violations === 0, JSON.stringify(rule(db)));
    const home = require('../lib/html').dashboardPage(db, U(db, 'usr_a1'), '');
    const card = (home.match(/home-tournament-card-meta"><span>([^<]*)/) || [])[1];
    check('T10 home page card counts teams in 2v2 ("3/4 teams")', card === '3/4 teams', card);
    const db2 = baseDb(['p1', 'p2', 'p3'].map((s) => user('usr_' + s, s)));
    const t2 = add(db2, tournament('trn_cap2', { maxEntrants: 2, maxPlayers: 2 }));
    t2.entrants.push({ id: 'usr_p1', type: 'user', status: 'active' }, { id: 'usr_p2', type: 'user', status: 'no_show' }, { id: 'usr_p3', type: 'user', status: 'checked_in', fromReserve: true });
    t2.playerIds = ['usr_p1', 'usr_p2', 'usr_p3'];
    check('T10 1v1 with a promoted reserve (no-show kept) is not over capacity', rule(db2).violations === 0, JSON.stringify(rule(db2)));
    const db3 = baseDb([]);
    db3.tournaments.push({ id: 'trn_cap3', mode: '1v1', maxEntrants: 4, maxPlayers: 4, playerIds: ['a', 'b', 'c', 'd', 'e'], entrants: ['a', 'b', 'c', 'd', 'e'].map((x) => ({ id: x, status: 'registered' })) });
    db3.tournaments.push({ id: 'trn_cap4', mode: '1v1', maxPlayers: 2, playerIds: ['a', 'b', 'c'] });
    const r3 = rule(db3);
    check('T10 a real over-capacity is still reported (entrants and old rows)', r3.violations === 2 && r3.examples[0].value === '5 > 4' && r3.examples[1].value === '3 > 2', JSON.stringify(r3));
  });

  // ---------------- T12: teammates' country ----------------
  await part('T12 teammates', () => {
    const at = new Date().toISOString();
    const db = baseDb([user('usr_ow', 'Captain', { residency: { code: 'GB', setAt: at } }), user('usr_mt', 'Mate', { residency: { code: 'DE', setAt: at } }), user('usr_fr', 'Freeby'), user('usr_x1', 'X1'), user('usr_x2', 'X2'), user('usr_y1', 'Y1'), user('usr_y2', 'Y2'), user('usr_z1', 'Z1'), user('usr_z2', 'Z2')],
      [team('team_blk', 'usr_ow', 'usr_mt'), team('team_ok', 'usr_fr', 'usr_ow'), team('team_x', 'usr_x1', 'usr_x2'), team('team_y', 'usr_y1', 'usr_y2'), team('team_z', 'usr_z1', 'usr_z2')]);
    db.settings.countries = { byCountry: { DE: { tournaments: false } } };
    const own = U(db, 'usr_ow');
    const t = add(db, tournament('trn_ctry', { mode: '2v2', maxEntrants: 4, maxPlayers: 4 }));
    const r = T.registerEntrant(db, t, own, 'team_blk');
    check('T12 registration refused when a teammate lives where Tournaments is blocked', r.error && /teammate @Mate cannot take part: Tournaments is not available in Germany/.test(r.error), JSON.stringify(r));
    const r2 = T.registerEntrant(db, t, U(db, 'usr_fr'), 'team_ok');
    check('T12 a teammate with an allowed (or no) country registers normally', Boolean(r2.entrant), JSON.stringify(r2.error || 'ok'));
    const t3 = add(db, tournament('trn_ctry_r', { mode: '2v2', maxEntrants: 2, maxPlayers: 2 }));
    T.registerEntrant(db, t3, U(db, 'usr_x1'), 'team_x'); T.registerEntrant(db, t3, U(db, 'usr_y1'), 'team_y');
    const r3 = T.joinReserve(db, t3, own, 'team_blk');
    check('T12 the reserve list is refused for the same team', r3.error && /cannot take part/.test(r3.error), JSON.stringify(r3));
    const t4 = add(db, tournament('trn_ctry_l', { mode: '2v2', maxEntrants: 4, maxPlayers: 4, lateJoinMinutes: 10 }));
    for (const [tid, o] of [['team_x', 'usr_x1'], ['team_y', 'usr_y1'], ['team_z', 'usr_z1']]) T.registerEntrant(db, t4, U(db, o), tid);
    T.startTournament(db, t4, 'usr_owner');
    const r4 = T.lateJoinOpen(t4) ? T.registerEntrant(db, t4, own, 'team_blk') : { error: 'setup: late joins not open' };
    check('T12 a late join is refused for the same team', r4.error && /cannot take part/.test(r4.error), JSON.stringify(r4));
    db.teams = db.teams.filter((x) => x.id !== 'team_ok');
    const t5 = add(db, tournament('trn_ctry_d', { mode: '2v2', maxEntrants: 4, maxPlayers: 4 }));
    const offered = db.teams.filter((tm) => tm.ownerId === 'usr_ow').filter((tm) => !T.eligibleTeamForRegistration(db, t5, own, tm.id).error);
    check('T12 the Discord team picker offers no team with a blocked teammate', offered.length === 0, JSON.stringify(offered.map((x) => x.id)));
  });

  // ---------------- T13: Bonus Token labels ----------------
  await part('T13 labels', () => {
    const ps = ['b1', 'b2', 'b3', 'b4'].map((s) => user('usr_' + s, s));
    const db = baseDb(ps);
    const t = tournament('trn_bonus', { maxEntrants: 4, maxPlayers: 4, prizeType: 'bonus', prizeCents: 3000, prizeSplit: [{ from: 1, to: 1, amountCents: 2000 }, { from: 2, to: 2, amountCents: 800 }, { from: 3, to: 4, amountCents: 100 }] });
    T.ensureTournament(t); db.tournaments.push(t);
    t.promoCommittedCents = 3000; t.prizeFundedFrom = 'promotional';
    const DT = require('../lib/discordTournaments');
    const field = (tt, name) => DT.tournamentMessage(db, tt).embeds[0].fields.find((f) => f.name === name)?.value || '';
    const dist = field(t, 'Prize distribution');
    check('T13 Discord Prize distribution says Bonus Tokens', dist === '1st: 20 Bonus Tokens · 2nd: 8 Bonus Tokens · 3rd-4th: 1 Bonus Tokens each', dist);
    check('T13 Discord Prize pool line unchanged', field({ ...t, prizeCents: 100, prizeSplit: [] }, 'Prize pool') === '1 Bonus Tokens (promotional)');
    const TH = require('../lib/tournamenthtml');
    const page = TH.tournamentDetailPage(db, U(db, 'usr_b1'), t, '');
    check('T13 Prizes tab: "Bonus Tokens each" and the Bonus pool caption', /2 places · 1 Bonus Tokens each/.test(page) && /TOTAL BONUS TOKEN PRIZE POOL/.test(page), (page.match(/places · [^<]*/) || [''])[0]);
    const real = { ...t, id: 'trn_real', prizeType: 'tokens' };
    const page2 = TH.tournamentDetailPage(db, U(db, 'usr_b1'), real, '');
    check('T13 Real Token tournament pages are unchanged', /2 places · 1 Tokens each/.test(page2) && /TOTAL PRIZE POOL/.test(page2) && !/Bonus Token/.test(page2));
    check('T13 prizeMoney: Bonus Tokens for bonus prizes only', T.prizeMoney(t, 2000) === '20 Bonus Tokens' && T.prizeMoney(t, 100) === '1 Bonus Token' && T.prizeMoney(real, 2000) === '20 Tokens');
    for (const u of ps) T.registerEntrant(db, t, U(db, u.id));
    T.startTournament(db, t, 'usr_owner');
    for (let g = 0; g < 10 && t.status !== 'completed'; g++) { for (const m of db.matches.filter((x) => x.tournamentId === t.id && !['settled', 'cancelled', 'no_contest'].includes(x.status))) settle(m, 'creator'); T.syncTournament(db, t); }
    const winners = field(t, 'Winners');
    check('T13 Discord Winners lines say Bonus Tokens', t.status === 'completed' && /\(20 Bonus Tokens\)/.test(winners), t.status + ' ' + winners);
    const page3 = TH.tournamentDetailPage(db, U(db, t.championEntrantId), t, '');
    check('T13 "Your result" says won ... Bonus Tokens', /won 20 Bonus Tokens/.test(page3), (page3.match(/won [^<]*/) || [''])[0]);
  });

  // ---------------- Wind-down: only new sign-ups close (review, October 2026) ----------------
  await part('Wind-down Discord', () => {
    const DT = require('../lib/discordTournaments');
    const db = baseDb([user('usr_w1', 'Wone'), user('usr_w2', 'Wtwo'), user('usr_w3', 'Wthree')]);
    const now = Date.now();
    const t = add(db, tournament('trn_wind', { maxEntrants: 4, maxPlayers: 4, checkInRequired: true, checkInLeadMinutes: 30, startsAt: new Date(now + 10 * 60000).toISOString() }));
    for (const id of ['usr_w1', 'usr_w2']) { const r = T.registerEntrant(db, t, U(db, id)); if (r.error) throw new Error(r.error); }
    const open = add(db, tournament('trn_windopen', { maxEntrants: 4, maxPlayers: 4 }));
    T.syncAllTournaments(db, now);
    check('Wind-down setup: check-in is open; another tournament is open for sign-ups', t.status === 'checkin' && open.status === 'open', t.status + ' ' + open.status);
    const on = require('../lib/financeAdmin').setWindDown(db, U(db, 'usr_owner'), true, 'Closing the site');
    check('Wind-down setup: the owner starts the wind-down', on.ok === true, JSON.stringify(on));
    check('Wind-down: tournaments are not paused, new sign-ups are', !store.featurePaused(db, 'tournaments') && store.featurePaused(db, 'tournamentJoin'));
    const title = (r) => r && r.reply && r.reply.embeds && r.reply.embeds[0].title;
    const text = (r) => JSON.stringify(r && r.reply || r);
    const j = DT.interact(db, U(db, 'usr_w3'), 'tr', 'join', open.id);
    check('Wind-down: a Discord join press is refused ("sign-ups are closed")', title(j) === 'Sign-ups closed' && /sign-ups are closed/.test(text(j)) && open.entrants.length === 0, text(j));
    const rs = DT.interact(db, U(db, 'usr_w3'), 'tr', 'reserve', open.id);
    check('Wind-down: a Discord reserve press is refused too', title(rs) === 'Sign-ups closed', text(rs));
    const ci = DT.interact(db, U(db, 'usr_w1'), 'tr', 'checkin', t.id);
    check('Wind-down: Discord check-in for a tournament that already exists goes on', title(ci) === '✅ Checked in' && !/Sign-ups closed|Temporarily unavailable/.test(title(ci)), text(ci));
  });

  // ---------------- HTTP (local sandbox server): T9, T12 invite accept, T10/T13 bot API ----------------
  await part('HTTP routes', async () => {
    const harness = require('./perf/harness');
    const box = harness.sandbox('pf-fx-trnB-');
    let server;
    try {
      const { db, sessions, ids } = require('../preview/seed.js')(box.dir);
      const engine = require(path.join(box.dir, 'lib', 'tournaments.js'));
      const byName = (x) => db.users.find((u) => u.username === x);
      const at = new Date().toISOString();
      const cup = (id, title, over) => ({ id, title, format: 'single_elimination', mode: '1v1', region: 'EU', maxEntrants: 4, maxPlayers: 4, prizeCents: 0, status: 'open', playerIds: [], teamIds: [], entrants: [], bracketStages: [], matchIds: [], prizeTransactionIds: [], createdAt: at, ...over });
      const late = cup('trn_' + 'ba'.repeat(8), 'Late Cup', { lateJoinMinutes: 10 });
      engine.ensureTournament(late); db.tournaments.push(late);
      for (const u of [db.users.find((x) => x.id === ids.mod.id), byName('Nyx'), byName('Halcyon')]) { const r = engine.registerEntrant(db, late, u); if (r.error) throw new Error(r.error); }
      engine.startTournament(db, late, ids.admin.id);
      const waiting = engine.waitingNodes(late).map((x) => x.winnerEntrantId);
      const capt = byName('Talon'), mate = byName('Orbit');
      const q = { id: 'team_' + 'cd'.repeat(8), name: 'Fix Duo', ownerId: capt.id, memberIds: [capt.id, mate.id], roles: { [capt.id]: 'owner', [mate.id]: 'member' }, activity: [], maxMembers: 2, createdAt: at };
      db.teams.push(q);
      const duo = cup('trn_' + 'bb'.repeat(8), 'Duo Cup', { mode: '2v2', prizeType: 'bonus', prizeCents: 500, prizeSplit: [{ from: 1, to: 1, amountCents: 500 }], promoCommittedCents: 500 });
      engine.ensureTournament(duo); db.tournaments.push(duo);
      { const r = engine.registerEntrant(db, duo, capt, q.id); if (r.error) throw new Error('duo: ' + r.error); }
      q.memberIds = [capt.id]; delete q.roles[mate.id]; // a member left after registration
      const vortex = db.users.find((u) => u.id === ids.vortex.id);
      vortex.residency = { code: 'DE', setAt: at };
      db.settings.countries = { byCountry: { DE: { tournaments: false } } };
      db.teamInvites = db.teamInvites || [];
      const inv = { id: 'tinv_' + 'ef'.repeat(8), teamId: q.id, invitedUserId: vortex.id, invitedByUserId: capt.id, status: 'pending', createdAt: at, expiresAt: new Date(Date.now() + 86400000).toISOString() };
      const free = { id: 'team_' + 'ce'.repeat(8), name: 'Free Team', ownerId: mate.id, memberIds: [mate.id], roles: { [mate.id]: 'owner' }, activity: [], maxMembers: 2, createdAt: at };
      db.teams.push(free);
      const inv2 = { id: 'tinv_' + 'fe'.repeat(8), teamId: free.id, invitedUserId: vortex.id, invitedByUserId: mate.id, status: 'pending', createdAt: at, expiresAt: new Date(Date.now() + 86400000).toISOString() };
      db.teamInvites.push(inv, inv2);
      // Wind-down: an existing tournament in check-in with one entrant (Jinx); new sign-ups are closed.
      const wind = cup('trn_' + 'bc'.repeat(8), 'Wind Cup', { checkInRequired: true, checkInLeadMinutes: 30, startsAt: new Date(Date.now() + 10 * 60000).toISOString() });
      engine.ensureTournament(wind); db.tournaments.push(wind);
      { const r = engine.registerEntrant(db, wind, db.users.find((u) => u.id === ids.jinx.id)); if (r.error) throw new Error('wind: ' + r.error); }
      { const r = engine.openCheckIn(db, wind, ids.admin.id); if (r.error) throw new Error('wind: ' + r.error); }
      const windOpen = cup('trn_' + 'bd'.repeat(8), 'Wind Open Cup', {});
      engine.ensureTournament(windOpen); db.tournaments.push(windOpen);
      db.settings.finance = { ...(db.settings.finance || {}), windDown: true, windDownSince: at };
      for (const e of db.finance?.journal || []) delete e.seal;
      fs.writeFileSync(box.dbFile, JSON.stringify(db));
      const port = harness.randomPort();
      server = await harness.startServer(box.dir, port, { PF_TEST_NO_COOLDOWNS: '1' });
      const req = harness.client(port);
      const msg = (r) => decodeURIComponent((r.location.match(/msg=([^#&]*)/) || [])[1] || '');
      const saved = () => JSON.parse(fs.readFileSync(box.dbFile, 'utf8'));

      check('HTTP setup: the Moderator plays and waits on a bye', waiting.includes(ids.mod.id), JSON.stringify(waiting));
      const a = await req('POST', '/admin/tournaments/' + late.id + '/close-late-joins', sessions.mod, { x: '1' });
      check('T9 a staff entrant cannot close late joins (nothing changes)', /You play in this tournament, so another staff member has to close late joins/.test(msg(a)) && !saved().tournaments.find((t) => t.id === late.id).lateJoinClosedAt, msg(a));
      const b = await req('POST', '/admin/tournaments/' + late.id + '/close-late-joins', sessions.helper, { x: '1' });
      check('T9 staff who do not play still close late joins', /Late joins closed/.test(msg(b)) && Boolean(saved().tournaments.find((t) => t.id === late.id).lateJoinClosedAt), msg(b));
      const c = await req('POST', '/teams/invites/' + inv.id + '/accept', sessions.player, { x: '1' });
      check('T12 nobody joins a team entered in a tournament (the roster is locked; every teammate\'s country is checked at registration)', /This team is entered in Duo Cup\./.test(msg(c)) && !saved().teams.find((t) => t.id === q.id).memberIds.includes(vortex.id), msg(c));
      const d = await req('POST', '/teams/invites/' + inv2.id + '/accept', sessions.player, { x: '1' });
      check('T12 joining a team that is not entered anywhere is unchanged', /Team joined/.test(msg(d)), msg(d));
      const api = await req('GET', '/api/bot/tournaments', null, null, { authorization: 'Bearer perf-test-bot-key-0123456789abcdef0123' });
      const list = JSON.parse(api.body || '{}').tournaments || [];
      const duoRow = list.find((t) => t.id === duo.id), lateRow = list.find((t) => t.id === late.id);
      check('T13 the bot API tells the bot the prize type', duoRow?.prizeType === 'bonus' && lateRow?.prizeType === 'tokens', JSON.stringify(list.slice(0, 2)));
      check('T10 the bot API counts a 2v2 team once (joined 1, not 2)', duoRow?.joined === 1 && lateRow?.joined === 3, JSON.stringify([duoRow?.joined, lateRow?.joined]));
      check('Wind-down HTTP setup: check-in is open; another tournament is open for sign-ups', wind.status === 'checkin' && windOpen.status === 'open', wind.status + ' ' + windOpen.status);
      const wj = await req('POST', '/tournaments/' + windOpen.id + '/join', sessions.helper, { x: '1' });
      check('Wind-down: POST /tournaments/:id/join is refused (sign-ups are closed)', /New tournament sign-ups are closed: TokenBlox is winding down/.test(msg(wj)) && saved().tournaments.find((t) => t.id === windOpen.id).entrants.length === 0, msg(wj));
      const wr = await req('POST', '/tournaments/' + windOpen.id + '/reserve', sessions.helper, { x: '1' });
      check('Wind-down: POST /tournaments/:id/reserve is refused too', /New tournament sign-ups are closed/.test(msg(wr)), msg(wr));
      const wc = await req('POST', '/tournaments/' + wind.id + '/check-in', sessions.rival, { x: '1' });
      check('Wind-down: POST /tournaments/:id/check-in for an existing entrant is not refused', /Check-in complete/.test(msg(wc)) && !/winding down|temporarily unavailable/i.test(msg(wc)), msg(wc));
    } finally {
      await harness.stopServer(server).catch(() => {});
      box.cleanup();
    }
  });

  if (failed.length) { console.error('\nTokenBlox tourneyB fix checks FAILED (' + failed.length + ' of ' + n + '):\n  ' + failed.join('\n  ')); process.exit(1); }
  console.log('\nTokenBlox tourneyB fix checks passed (' + n + ' checks)');
})().catch((e) => { console.error(e); process.exit(1); });
