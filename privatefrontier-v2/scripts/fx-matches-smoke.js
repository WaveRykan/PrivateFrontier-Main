'use strict';
// Matches, outages and privacy requests (fix review, October 2026), in memory:
//   M1. A regular match where nobody reports a result and staff do not decide ends as a no contest
//       24 hours after its no-result case (every entry returned, no fee, never a win). Late
//       reports, staff asking for proof and tournament matches are not affected; a match already
//       stuck gets the full 24 hours from the first tick; a rematch starts a new 24 hours.
//   M5. Outages: the no-result end moves with the outage, and a scheduled tournament whose
//       check-in ran during the outage starts later by the same time.
//   O3. The owner's "Remove personal details" for a closed account: refusals, what is cleared and
//       what is kept (balances, financial and moderation records), the route (owner, fresh
//       two-step code, typed confirmation) and the Discord name sync (a copy of the app in a temp
//       folder runs the server; nothing touches data/db.json).
// Each part runs on its own and every failing part is listed.
//
//   node scripts/fx-matches-smoke.js
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');

process.env.LEDGER_SECRET = process.env.LEDGER_SECRET || 'fx-matches-ledger-key-0123456789abcdefgh';
process.env.PF_QUIET_SECURITY_LOG = '1';
process.env.TOKENBLOX_SANDBOX = '1';
process.env.TESTPAY_WEBHOOK_SECRET = 'fx-matches-testpay-0123456789';
for (const k of ['NODE_ENV', 'ETH_RPC_URL_2', 'DATABASE_URL']) delete process.env[k];

const store = require('../lib/store');
const journal = require('../lib/journal');
const economy = require('../lib/economy');
const cash = require('../lib/cash');
const terms = require('../lib/terms');
const finance = require('../lib/finance');
const v9 = require('../lib/v9');
const disputes = require('../lib/disputes');
const tournaments = require('../lib/tournaments');
const appeals = require('../lib/appeals');
const moderation = require('../lib/moderation');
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
const PLAYERS = ['Alpha', 'Bravo', 'Charlie', 'Delta'].map((n, i) => person(11 + i, n));

// Four players with 100 legacy Tokens and $100 of released Real Money each.
function world() {
  const db = store.defaultDb();
  db.users = [OWNER, ADMIN, ...PLAYERS].map((u) => structuredClone(u));
  store.normalizeDb(db);
  db.settings.finance = { ...(db.settings.finance || {}), legacyTokensUsable: true };
  for (const p of PLAYERS) store.appendLedger(db, { legacySeed: true, userId: p.id, amountCents: 10000, type: 'test_credit', note: 'test seed' });
  economy.ensureLegacyBaseline(db);
  journal.post(db, { kind: 'test_setup', idemKey: 'test:capital', refs: {}, lines: [{ account: 'provider:testpay:settled', currency: 'USD', amount: 500000 }, { account: 'equity:owner_capital', currency: 'USD', amount: -500000 }] });
  journal.post(db, { kind: 'test_setup', idemKey: 'test:winnings', refs: {}, lines: [{ account: 'provider:testpay:settled', currency: 'USD', amount: 40000 }, ...PLAYERS.map((p) => ({ account: 'player:' + p.id + ':cash:available', currency: 'USD', amount: -10000 }))] });
  for (const p of PLAYERS) terms.accept(db, db.users.find((u) => u.id === p.id), 'withdrawals', null);
  db.teams = [
    { id: 'team_a', name: 'A', ownerId: PLAYERS[0].id, memberIds: [PLAYERS[0].id, PLAYERS[1].id], roles: { [PLAYERS[0].id]: 'owner', [PLAYERS[1].id]: 'member' }, activity: [], maxMembers: 5 },
    { id: 'team_b', name: 'B', ownerId: PLAYERS[2].id, memberIds: [PLAYERS[2].id, PLAYERS[3].id], roles: { [PLAYERS[2].id]: 'owner', [PLAYERS[3].id]: 'member' }, activity: [], maxMembers: 5 }
  ];
  return db;
}
const U = (db, p) => db.users.find((u) => u.id === (p.id || p));
// A live match that started `startedAgo` ms ago. kind: 'token' (legacy Token entries), 'cash', 'free'.
function liveMatch(db, { kind = 'token', mode = '1v1', entry = 500, startedAgo = 10 * MIN } = {}) {
  const [a, b, c, d] = PLAYERS.map((p) => U(db, p));
  const raw = { mode, region: 'EU', ruleset: 'Standard', firstTo: 5 };
  if (kind === 'cash') Object.assign(raw, { prizeType: 'cash', cashEntryDollars: String(entry / 100) });
  else if (kind === 'free') Object.assign(raw, { entryPreset: 'free', prizeType: 'free' });
  else Object.assign(raw, { prizeType: 'legacy', entryCents: entry });
  if (mode === '2v2') Object.assign(raw, { rosterChoice: 'team_a|' + b.id, teammateEntry: 'split' });
  const r = _test.createMatch(db, a, raw, { testCash: kind === 'cash' });
  assert.ok(r.match, 'create: ' + JSON.stringify(r.error));
  const m = r.match;
  const joiners = mode === '2v2' ? [c, d] : [b];
  m.joinerId = joiners[0].id; m.joinerPlayerIds = joiners.map((u) => u.id); if (mode === '2v2') m.joinerTeamId = 'team_b';
  if (kind !== 'free') for (const u of mode === '2v2' ? [b, c, d] : [b]) {
    if (kind === 'cash') assert.ok(cash.lockStake(db, m, u, m.entryCents, { testOverride: true }).ok, 'cash lock');
    else finance.debit(db, { userId: u.id, amountCents: m.entryCents, type: 'match_lock', matchId: m.id, note: 'Entry locked on Ready' });
  }
  m.status = 'active'; m.startedAt = iso(startedAgo); m.resultAvailableAt = iso(startedAgo - 2 * MIN);
  m.readyUserIds = [...new Set([...(m.creatorPlayerIds || [m.creatorId]), ...m.joinerPlayerIds])];
  return m;
}
const balances = (db) => PLAYERS.map((p) => [finance.spendable(db, p.id, ['promo']), cash.cashBalances(db, p.id).available]);
const critical = (db) => security.integrityCheck(db).filter((i) => i.severity === 'critical').map((i) => i.key);

(async () => {
  console.log('M1. No result and no staff decision for 24 hours: no contest');
  for (const [label, opts] of [['Token 1v1 (5 Tokens)', { kind: 'token', entry: 500 }], ['Real Money 1v1 ($10)', { kind: 'cash', entry: 1000 }], ['Token 2v2 split (4 x 5)', { kind: 'token', mode: '2v2', entry: 500 }], ['Real Money 2v2 (4 x $5)', { kind: 'cash', mode: '2v2', entry: 500 }], ['free 1v1', { kind: 'free' }]]) {
    await step('M1 ' + label + ': case at 25 min, 24 hours later no contest with every entry back', async () => {
      const db = world(); const start = balances(db);
      const m = liveMatch(db, { ...opts, startedAgo: 26 * MIN });
      ok(v9.matchLimitBlock(db, [U(db, PLAYERS[0]).id]), 'a live match blocks a new one (non-VIP)');
      v9.applyDeadlines(db, m);
      eq([m.status, m.case.kind], ['active', 'no_result'], 'a staff case at 25 minutes, the match keeps going');
      ok(m.noResultEndsAt && Math.abs(Date.parse(m.noResultEndsAt) - (Date.now() + 24 * HOUR)) < 5000, 'the end is 24 hours after the case');
      ok(m.events.some((e) => e.type === 'no_result_timer'), 'the players are told in the match chat');
      ok((m.case.log || []).some((e) => e.type === 'no_result_timer' || e.kind === 'no_result_timer' || /24 hours/.test(e.text || '')), 'the case log says so');
      const ends = m.noResultEndsAt;
      v9.applyDeadlines(db, m); eq(m.noResultEndsAt, ends, 'the end is set once');
      m.noResultEndsAt = iso(1000);
      v9.applyDeadlines(db, m);
      eq([m.status, m.winnerId || null], ['no_contest', null], 'no contest, no winner');
      eq(balances(db), start, 'every Token and Real Money entry returned exactly');
      ok(!db.ledger.some((e) => e.matchId === m.id && e.type === 'platform_fee'), 'no fee');
      eq([m.case.status, m.case.decision.outcome, m.case.decision.byUserId], ['resolved', 'no_contest', null], 'the case is resolved as a system no contest');
      ok(db.auditLog.some((e) => e.action === 'match_no_result_ended' && e.targetId === m.id), 'an audit row');
      ok(db.auditLog.some((e) => e.action === 'match_refund' && e.targetId === m.id), 'the usual refund audit row');
      ok(!appeals.staffDecision(db, m), 'not a staff decision (nothing to appeal)');
      eq(critical(db), [], 'no critical integrity issue');
      ok(!v9.matchLimitBlock(db, [U(db, PLAYERS[0]).id]), 'the players can play again');
      if (opts.kind === 'cash') eq(PLAYERS.map((p) => cash.cashBalances(db, p.id).escrow || 0), [0, 0, 0, 0], 'escrow is empty');
    });
  }
  await step('M1 a late report still counts (the timer is ignored once a host reported)', async () => {
    const db = world(); const m = liveMatch(db, { startedAgo: 26 * MIN }); v9.applyDeadlines(db, m);
    m.reports = [{ reporterId: m.creatorId, winnerId: m.creatorId, result: 'victory', method: 'score', createdAt: new Date().toISOString() }];
    m.status = 'confirming'; m.reportAnswerBy = new Date(Date.now() + 5 * MIN).toISOString();
    m.noResultEndsAt = iso(1000); v9.applyDeadlines(db, m);
    eq(m.status, 'confirming', 'a report stops the no-result end');
    m.reportAnswerBy = iso(1000); v9.applyDeadlines(db, m);
    eq([m.status, m.winnerId], ['settled', m.creatorId], 'the usual result rule decides it');
  });
  await step('M1 staff asked for proof: nothing ends by itself', async () => {
    const db = world(); const m = liveMatch(db, { startedAgo: 26 * MIN }); v9.applyDeadlines(db, m);
    ok(v9.staffMatchAction(db, U(db, ADMIN), m, 'request_evidence', 'Send the replay').ok, 'staff ask for proof');
    m.noResultEndsAt = iso(1000); m.disputeDeadlineAt = iso(1000); v9.applyDeadlines(db, m); v9.applyDeadlines(db, m);
    eq(m.status, 'staff_review', 'staff keep the match');
  });
  await step('M1 tournament matches keep their own flow (staff decide, no 24-hour end)', async () => {
    const db = world(); const m = liveMatch(db, { kind: 'free', startedAgo: 3 * DAY }); m.tournamentId = 'trn_x'; m.source = 'tournament';
    v9.applyDeadlines(db, m); v9.applyDeadlines(db, m);
    eq([m.status, m.noResultEndsAt || null], ['active', null], 'still active, no end time');
  });
  await step('M1 a match already stuck for days gets the full 24 hours from the first tick', async () => {
    const db = world(); const start = balances(db); const m = liveMatch(db, { startedAgo: 5 * DAY });
    disputes.openCase(db, m, 'no_result', null, Date.now() - 5 * DAY + 25 * MIN);
    v9.applyDeadlines(db, m);
    eq(m.status, 'active', 'not ended at deploy');
    ok(Date.parse(m.noResultEndsAt) > Date.now() + 23 * HOUR, '24 hours from now');
    m.noResultEndsAt = iso(1000); v9.applyDeadlines(db, m);
    eq([m.status, balances(db)], ['no_contest', start], 'and then ends as a no contest with the entries back');
  });
  await step('M1 a rematch starts a new 24 hours (an old end never fires early)', async () => {
    const db = world(); const m = liveMatch(db, { startedAgo: 26 * MIN }); v9.applyDeadlines(db, m);
    m.noResultEndsAt = iso(60 * MIN);
    m.reports = [{ reporterId: m.creatorId, winnerId: m.creatorId, result: 'victory' }, { reporterId: m.joinerId, winnerId: m.joinerId, result: 'victory' }]; m.status = 'disputed'; m.disputeDeadlineAt = new Date(Date.now() + 5 * MIN).toISOString();
    ok(disputes.requireRematch(db, U(db, ADMIN), m, 'Proof unclear').ok, 'rematch required');
    disputes.voteRematch(db, U(db, PLAYERS[0]), m, 'continue'); disputes.voteRematch(db, U(db, PLAYERS[1]), m, 'continue');
    eq([m.status, m.noResultEndsAt], ['active', null], 'rematch started, end cleared');
    m.startedAt = iso(26 * MIN); v9.applyDeadlines(db, m);
    eq(m.status, 'active', 'not ended by the old end');
    ok(Date.parse(m.noResultEndsAt) > Date.now() + 23 * HOUR, 'a new 24 hours for the rematch');
  });

  console.log('M5. Outages');
  await step('M5 the no-result end moves with the outage', async () => {
    const db = world(); const now = Date.now(); const m = liveMatch(db, { startedAgo: 26 * MIN }); v9.applyDeadlines(db, m);
    m.noResultEndsAt = new Date(now - 2 * MIN).toISOString();
    eq(v9.extendForOutage(db, 10 * MIN, now), 1, 'one match moved');
    eq(m.noResultEndsAt, new Date(now + 8 * MIN).toISOString(), 'by exactly the outage');
    v9.applyDeadlines(db, m); eq(m.status, 'active', 'the outage itself ends nothing');
  });
  for (const [label, startOffset, checkIn, expectMoved] of [['start passed during the outage', -5 * MIN, true, true], ['start after the restart, check-in during the outage', 10 * MIN, true, true], ['started before the outage', -30 * MIN, true, false], ['check-in opens after the restart', 60 * MIN, true, false], ['no check-in', -5 * MIN, false, false]]) {
    await step('M5 tournament: ' + label, async () => {
      const db = world(); require('./helpers/fund').fundBusiness(db, 100000);
      const now = Date.now(), down = 20 * MIN, start = now + startOffset;
      const t = { id: 'trn_fx', title: 'Fix Cup', format: 'single_elimination', mode: '1v1', region: 'EU', ruleset: 'Standard', firstTo: 5, maxEntrants: 4, maxPlayers: 4, prizeCents: 0, seeding: 'registration', checkInRequired: checkIn, checkInLeadMinutes: 30, spectatorVisible: true, status: 'open', playerIds: [], teamIds: [], entrants: [], bracketStages: [], matchIds: [], prizeTransactionIds: [], createdAt: new Date(now - DAY).toISOString(), startsAt: new Date(start).toISOString() };
      db.tournaments = [t]; tournaments.ensureTournament(t);
      for (const p of PLAYERS) tournaments.registerEntrant(db, t, U(db, p));
      eq([v9.extendForOutage(db, down, now), t.startsAt], [expectMoved ? 1 : 0, new Date(start + (expectMoved ? down : 0)).toISOString()], 'moved only when check-in ran during the outage');
      if (expectMoved) {
        eq(db.notifications.filter((x) => x.title === 'Tournament start moved').length, 4, 'every registered player is told');
        const row = db.auditLog.find((e) => e.action === 'tournament_start_extended');
        ok(row && row.before.startsAt === new Date(start).toISOString() && row.after.downSeconds === 1200, 'an audit row with before and after');
        tournaments.syncAllTournaments(db, now);
        ok(['open', 'full', 'checkin'].includes(t.status) && !t.entrants.some((e) => e.status === 'no_show'), 'nobody loses their slot at the restart (' + t.status + ')');
      }
    });
  }

  console.log('O3. Remove personal details (closed accounts)');
  const fill = (p) => Object.assign(p, {
    discordUsername: 'alpha_real', discordGlobalName: 'Alpha Real', discordAvatar: 'a'.repeat(32), discordRoleIds: ['1'], knownIps: ['203.0.113.5'], lastIp: '203.0.113.5', signupIp: '203.0.113.5',
    location: { country: 'GB', firstSeenAt: iso(DAY), lastSeenAt: iso(0), changes: [] }, countryMismatches: [{ net: 'FR', home: 'GB', at: iso(0) }], previousUsernames: [{ username: 'alpha_old', changedAt: iso(DAY) }],
    connections: { twitch: { connected: true, userId: '7001', username: 'alpha_streams' } }, connectionBlocks: { x: { until: null, reason: 'Fake account links', byUserId: ADMIN.id } },
    residency: { code: 'GB', setAt: iso(DAY) }, payoutDestinations: [{ id: 'pd_1', provider: 'manual_usdt', account: '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed', verifiedAt: iso(DAY) }]
  });
  const req = (p, extra = {}) => ({ reason: 'Privacy request in a ticket', confirm: 'REMOVE @' + p.username, ...extra });
  await step('O3 refusals: not closed, time-limited suspension, staff, not the owner, no reason, wrong confirmation, live match, open withdrawal', async () => {
    const db = world(); const owner = U(db, OWNER), p = U(db, PLAYERS[0]); fill(p);
    ok(/Close the account first/.test(moderation.removePersonalDetails(db, owner, p, req(p)).error), 'an account in good standing');
    moderation.setStanding(db, U(db, ADMIN), p, { standing: 'suspended', reason: 'Closed at the player\'s request', durationHours: 24 });
    ok(/Close the account first/.test(moderation.removePersonalDetails(db, owner, p, req(p)).error), 'a suspension that ends by itself');
    moderation.setStanding(db, U(db, ADMIN), p, { standing: 'suspended', reason: 'Closed at the player\'s request', durationHours: 0 });
    ok(/Staff accounts/.test(moderation.removePersonalDetails(db, owner, U(db, ADMIN), req(U(db, ADMIN))).error), 'a staff account');
    ok(/Only the owner/.test(moderation.removePersonalDetails(db, U(db, ADMIN), p, req(p)).error), 'an Admin is not the owner');
    ok(/reason/.test(moderation.removePersonalDetails(db, owner, p, req(p, { reason: 'x' })).error), 'no reason');
    ok(/Type REMOVE @Alpha/.test(moderation.removePersonalDetails(db, owner, p, req(p, { confirm: 'REMOVE' })).error), 'no typed confirmation');
    const m = liveMatch(db, { kind: 'free' });
    ok(/unfinished match/.test(moderation.removePersonalDetails(db, owner, p, req(p)).error), 'a player still in a match');
    m.status = 'cancelled';
    db.finance.withdrawals = [...(db.finance.withdrawals || []), { id: 'wdr_fx', userId: p.id, amountCents: 1000, status: 'requested', createdAt: iso(0) }];
    ok(/withdrawal/.test(moderation.removePersonalDetails(db, owner, p, req(p)).error), 'a withdrawal in progress');
    eq([p.username, p.lastIp, p.personalDataRemovedAt || null], ['Alpha', '203.0.113.5', null], 'nothing changed');
  });
  await step('O3 success: personal details cleared; balances, financial, moderation and match records kept', async () => {
    const db = world(); const owner = U(db, OWNER), p = U(db, PLAYERS[0]); fill(p);
    const won = liveMatch(db, { kind: 'token' }); _test.settle(db, won, p.id, 'players', 'test');
    const lost = liveMatch(db, { kind: 'cash', entry: 1000 }); _test.settle(db, lost, lost.joinerId, 'players', 'test');
    db.playerMarkers.push({ id: 'mark_1', ownerUserId: U(db, PLAYERS[1]).id, targetUserId: p.id, note: 'good player' });
    moderation.setStanding(db, U(db, ADMIN), p, { standing: 'suspended', reason: 'Closed at the player\'s request', durationHours: 0 });
    const before = { bal: [finance.spendable(db, p.id, ['promo']), cash.cashBalances(db, p.id)], ledger: db.ledger.filter((e) => e.userId === p.id).length, journal: (db.finance.journal || []).filter((e) => JSON.stringify(e.lines).includes('player:' + p.id + ':')).length, terms: db.finance.termsAcceptances.filter((a) => a.userId === p.id).length, crit: critical(db), modHistory: (p.moderationHistory || []).length };
    ok(before.ledger > 0 && before.journal > 0 && before.terms > 0, 'the player has financial records');
    const r = moderation.removePersonalDetails(db, owner, p, req(p));
    ok(r.ok, JSON.stringify(r));
    store.normalizeDb(db);
    eq([p.username, p.displayName], ['closed_00000011', 'closed_00000011'], 'name replaced');
    eq([p.discordUsername, p.discordGlobalName, p.discordAvatar, p.discordRoleIds, p.knownIps, p.lastIp, p.signupIp, p.location, p.locationOverride, p.countryMismatches, p.previousUsernames, Object.keys(p.connections).filter((k) => k !== 'discord' && p.connections[k]?.connected), p.connections.discord?.username || null], [null, null, null, [], [], null, null, null, null, [], [], [], null], 'Discord profile, IPs, location, old names and linked accounts cleared (normalizeDb keeps a Discord entry from the kept Discord ID)');
    ok(p.profileHiddenAt && p.leaderboardHiddenAt && p.personalDataRemovedAt && p.personalDataRemovedBy === owner.id, 'profile and leaderboard hidden, removal recorded');
    eq([p.discordId, p.residency.code, p.accountStanding, p.payoutDestinations.length, Boolean(p.connectionBlocks.x)], [PLAYERS[0].discordId, 'GB', 'suspended', 1, true], 'Discord ID, residence, standing, payout address and connection block kept');
    eq((p.moderationHistory || []).length, before.modHistory + 1, 'moderation history kept (plus this action)');
    eq([finance.spendable(db, p.id, ['promo']), cash.cashBalances(db, p.id)], before.bal, 'Token and Real Money balances unchanged');
    eq([db.ledger.filter((e) => e.userId === p.id).length, (db.finance.journal || []).filter((e) => JSON.stringify(e.lines).includes('player:' + p.id + ':')).length, db.finance.termsAcceptances.filter((a) => a.userId === p.id).length], [before.ledger, before.journal, before.terms], 'ledger, journal and terms records kept');
    ok(db.matches.includes(won) && db.matches.includes(lost) && won.winnerId === p.id, 'match records kept');
    eq(critical(db), before.crit, 'no new critical integrity issue');
    ok(!db.sessions.some((s) => s.userId === p.id) && !db.playerMarkers.some((x) => x.targetUserId === p.id), 'sessions and markers removed');
    const row = db.auditLog.filter((e) => e.action === 'personal_data_removed').pop();
    ok(row && row.actorUserId === owner.id && row.targetId === p.id && row.after.fields.includes('knownIps') && row.after.reason, 'an audit row with the field names and the reason');
    ok(!/203\.0\.113\.5|alpha_real|Alpha Real|alpha_old/.test(JSON.stringify(row)), 'the audit row holds no old values');
    ok(/already removed/.test(moderation.removePersonalDetails(db, owner, p, req(p)).error), 'only once');
    eq(p.connections.twitch, { connected: false, userId: '7001', removedForPrivacy: true }, 'a linked account keeps only its ID (no name or picture)');
    ok(/already linked to another TokenBlox player/.test(require('../lib/connections').applyLink(db, U(db, PLAYERS[1]), 'twitch', { userId: '7001', username: 'alpha_streams' }).error || ''), 'that account cannot be linked to a new TokenBlox account (no way around the block)');
    { const other = U(db, PLAYERS[2]), oldName = other.username; const target = U(db, PLAYERS[1]); other.username = 'closed_' + String(target.id).slice(-8);
      Object.assign(target, { id: target.id, bannedAt: new Date().toISOString(), bannedByUserId: owner.id, banReason: 'Closed at request' });
      const r2 = moderation.removePersonalDetails(db, owner, target, { reason: 'Player asked to close', confirm: 'REMOVE @' + target.username });
      ok(r2.ok && target.username === other.username + '_2' && db.users.filter((u) => u.username.toLowerCase() === target.username.toLowerCase()).length === 1, 'the closed_ name never duplicates an existing username: ' + JSON.stringify(r2) + ' ' + target.username);
      other.username = oldName; }
    const page = require('../lib/v9html').matchPage(db, U(db, PLAYERS[1]), won);
    ok(typeof page === 'string' && page.includes('closed_00000011'), 'the old match page still renders');
    const card = require('../lib/adminhtml').playerManage(db, p, '/admin/players', owner);
    ok(/Personal details/.test(card) && /Removed/.test(card) && !/remove-personal-details/.test(card), 'the admin card shows it was done');
  });
  await step('O3 admin card: owner only, closed accounts only', async () => {
    const db = world(); const owner = U(db, OWNER), p = U(db, PLAYERS[0]);
    const html = (viewer) => require('../lib/adminhtml').playerManage(db, p, '/admin/players', viewer);
    ok(!/remove-personal-details/.test(html(owner)), 'not for an open account');
    moderation.setStanding(db, U(db, ADMIN), p, { standing: 'suspended', reason: 'Closed at the player\'s request', durationHours: 0 });
    ok(/remove-personal-details/.test(html(owner)) && /Type REMOVE @Alpha/.test(html(owner)), 'the owner sees it for a closed account');
    ok(!/remove-personal-details/.test(html(U(db, ADMIN))), 'an Admin does not');
  });

  // ---- The route and the Discord name sync on a running copy of the server.
  await step('O3 route (owner, fresh two-step code, typed confirmation) and Discord sync guards', async () => {
    const APP = path.join(__dirname, '..');
    const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-fx-matches-'));
    const PORT = 4800 + Math.floor(Math.random() * 900);
    const BOT_KEY = 'fx-matches-bot-key';
    let child = null;
    try {
      for (const item of ['server.js', 'package.json', 'lib', 'public']) fs.cpSync(path.join(APP, item), path.join(SANDBOX, item), { recursive: true });
      fs.mkdirSync(path.join(SANDBOX, 'data'), { recursive: true });
      fs.symlinkSync(path.join(APP, 'node_modules'), path.join(SANDBOX, 'node_modules'), 'junction');
      const sstore = require(path.join(SANDBOX, 'lib', 'store.js'));
      const dbFile = path.resolve(sstore.DB_FILE);
      assert.ok(dbFile.startsWith(SANDBOX + path.sep), 'only ever writes inside the sandbox');
      const { db, sessions, ids } = require(path.join(APP, 'preview', 'seed.js'))(SANDBOX);
      const auth = require(path.join(SANDBOX, 'lib', 'auth.js')), smfa = require(path.join(SANDBOX, 'lib', 'mfa.js'));
      const owner = db.users.find((u) => u.id === ids.admin.id);
      const setup = smfa.beginSetup(owner); assert.ok(!smfa.confirmSetup(owner, smfa.codeAt(setup.secret, smfa.stepAt())).error);
      const freshToken = auth.createSession(db, owner.id, { ip: '127.0.0.1', userAgent: 'fx' }); db.sessions.at(-1).mfaAt = new Date().toISOString();
      const target = { id: 'usr_c105ed0000000001', username: 'ClosedOne', displayName: 'ClosedOne', discordId: '100000000000009301', discordUsername: 'closed_one_real', discordGlobalName: 'Closed Real', isAdmin: false, accountStanding: 'suspended', standingReason: 'Closed at the player\'s request', standingSetAt: iso(HOUR), knownIps: ['198.51.100.7'], lastIp: '198.51.100.7', residency: { code: 'GB' }, createdAt: iso(10 * DAY), onboarding: { completedAt: iso(10 * DAY), grandfatheredAt: iso(10 * DAY) }, connections: {} };
      db.users.push(target);
      fs.writeFileSync(dbFile, JSON.stringify(db, null, 2));
      child = spawn(process.execPath, ['server.js'], { cwd: SANDBOX, stdio: ['ignore', 'ignore', 'pipe'], env: { PATH: process.env.PATH, NODE_ENV: 'development', PORT: String(PORT), BOT_API_KEY: BOT_KEY, LEDGER_SECRET: process.env.LEDGER_SECRET, PF_QUIET_SECURITY_LOG: '1', PF_TEST_NO_COOLDOWNS: '1', TESTPAY_WEBHOOK_SECRET: 'fx-matches-testpay-0123456789', PUBLIC_URL: 'http://127.0.0.1:' + PORT } });
      let serverErrors = ''; child.stderr.on('data', (d) => { serverErrors += d; });
      const request = (method, pathname, { token = null, form = null, json = null, headers = {} } = {}) => new Promise((resolve, reject) => {
        const body = form ? new URLSearchParams(form).toString() : json ? JSON.stringify(json) : null;
        const r = http.request({ host: '127.0.0.1', port: PORT, method, path: pathname, headers: { ...(token ? { cookie: 'pf_session=' + token } : {}), ...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}), ...(json ? { 'content-type': 'application/json' } : {}), ...(body ? { 'content-length': Buffer.byteLength(body) } : {}), ...headers } }, (res) => { let data = ''; res.setEncoding('utf8'); res.on('data', (c) => { data += c; }); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data })); });
        r.on('error', reject); if (body) r.write(body); r.end();
      });
      const deadline = Date.now() + 20000;
      for (;;) { try { if ((await request('GET', '/login')).status === 200) break; } catch {} if (Date.now() > deadline) throw new Error('server did not start: ' + serverErrors.slice(0, 300)); await new Promise((r) => setTimeout(r, 200)); }
      const bot = { authorization: 'Bearer ' + BOT_KEY };
      const synced = async () => (JSON.parse((await request('GET', '/api/bot/users/discord-sync', { headers: bot })).body).users || []).map((u) => u.discordId);
      ok((await synced()).includes(target.discordId), 'before: a suspended account is offered to the Discord name sync');
      const msg = (r) => decodeURIComponent((String(r.headers.location || '').match(/msg=([^&#]*)/) || [])[1] || '');
      const form = { reason: 'Privacy request in a ticket', confirm: 'REMOVE @ClosedOne', returnTo: '/admin/players' };
      const url = '/admin/users/' + target.id + '/remove-personal-details';
      ok(/two-step code/.test(msg(await request('POST', url, { token: sessions.admin, form }))), 'the owner needs a fresh two-step code');
      ok(/Only the owner/.test(msg(await request('POST', url, { token: sessions.helper, form }))), 'an Admin cannot');
      ok([303, 302, 401, 403].includes((await request('POST', url, { token: sessions.player, form })).status), 'a player cannot');
      ok(/Type REMOVE @ClosedOne/.test(msg(await request('POST', url, { token: freshToken, form: { ...form, confirm: 'REMOVE' } }))), 'the typed confirmation is required');
      ok(/Personal details removed/.test(msg(await request('POST', url, { token: freshToken, form }))), 'the owner with a fresh code removes them');
      ok(!(await synced()).includes(target.discordId), 'after: the account is no longer offered to the Discord name sync');
      await request('POST', '/api/bot/users/discord-sync', { headers: bot, json: { users: [{ discordId: target.discordId, username: 'closed_one_real', globalName: 'Closed Real', avatar: 'b'.repeat(32) }] } });
      const tools = await request('GET', '/admin/players/' + target.id + '/tools', { token: freshToken });
      ok(tools.status === 200 && /Removed/.test(tools.body), 'the admin player tools show it was done');
      const saved = JSON.parse(fs.readFileSync(dbFile, 'utf8')).users.find((u) => u.id === target.id);
      eq([saved.username, saved.discordUsername, saved.discordGlobalName, saved.discordAvatar || null, saved.knownIps, saved.lastIp, saved.discordId, saved.residency?.code], ['closed_00000001', null, null, null, [], null, target.discordId, 'GB'], 'a bot sync for its Discord ID writes nothing back; Discord ID and residence kept');
      ok(!/TypeError|ReferenceError/.test(serverErrors), 'no server errors: ' + serverErrors.slice(0, 200));
    } finally {
      if (child && !child.killed) child.kill();
      try { fs.unlinkSync(path.join(SANDBOX, 'node_modules')); } catch {}
      try { fs.rmSync(SANDBOX, { recursive: true, force: true }); } catch {}
    }
  });

  if (failed.length) { console.log('\nTokenBlox matches fix checks FAILED (' + failed.length + '):\n  - ' + failed.join('\n  - ')); process.exit(1); }
  console.log('\nTokenBlox matches fix checks passed (' + checks + ' checks)');
  process.exit(0);
})();
