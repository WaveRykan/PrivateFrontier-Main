'use strict';
// Release B concurrency and data-integrity test. Many synthetic players act at exactly the same
// moment against the real server (throwaway copy, synthetic data, free matches only: no Tokens or
// money move), then the saved data is checked: no match gets extra players, no result is counted
// twice, no decision or ticket claim happens twice, refused requests change nothing, and the
// integrity checker finds nothing new.
//
//   node scripts/perf/concurrency.js [--users 3000] [--burst 600]
const fs = require('fs');
const path = require('path');
const assert = require('node:assert/strict');
const { sandbox, client, startServer, stopServer, randomPort, parseArgs, wait, matchIdOf, statusCount, pct, FREE_MATCH: CREATE, seriousIssues } = require('./harness');
const { synthId } = require('./synth');

const args = parseArgs();
const USERS = Number(args.users || 3000);
const BURST = Number(args.burst || 600);

const box = sandbox('pf-concurrency-');
process.on('exit', box.cleanup);
const LEDGER_SECRET = 'concurrency-ledger-secret-' + Date.now();
process.env.LEDGER_SECRET = LEDGER_SECRET;
process.env.PF_QUIET_SECURITY_LOG = '1';
const { db, sessions, tokens } = require('./synth')(box.dir, USERS);
db.settings.resultDelaySeconds = 1;
// The Admin (Warden) and the Mod (Sentinel) may decide matches here (the owner can switch this
// on in Admin → Roles), so two different staff members can race on one dispute.
{
  const roles = require(path.join(box.dir, 'lib', 'roles.js'));
  db.settings.rolePermissions = { ...(db.settings.rolePermissions || {}) };
  for (const role of ['admin', 'mod']) db.settings.rolePermissions[role] = [...new Set([...roles.rolePermissions(db, role), 'match_control', 'support'])];
}
// Step I: only match tickets are opened on the website, with the link of a match the player
// played. Synthetic match ids (mat_s…) are not real match ids, so the last 40 players each get
// one of their matches under a real-format id (mat_e…, same digits, ledger rows follow).
const TICKET_PLAYERS = Array.from({ length: 40 }, (_, k) => USERS - 1 - k);
const ticketMatch = new Map();
for (const i of TICKET_PLAYERS) {
  const uid = synthId(i);
  const m = db.matches.find((x) => x.id.startsWith('mat_s') && (x.creatorId === uid || x.joinerId === uid));
  if (!m) continue;
  const newId = 'mat_e' + m.id.slice(5);
  for (const e of db.ledger) if (e.matchId === m.id) e.matchId = newId;
  m.id = newId;
  ticketMatch.set(i, newId);
}
fs.writeFileSync(box.dbFile, JSON.stringify(db));
const tokenOf = (i) => tokens[i];
let next = 0; // hands out unused synthetic players
const take = (n) => { const out = []; for (let k = 0; k < n; k++) out.push(next++); return out; };

const PORT = randomPort();
const request = client(PORT);
const read = () => JSON.parse(fs.readFileSync(box.dbFile, 'utf8'));
const results = [];
// Waits until the server has finished every queued action (internal /healthz).
async function drain() {
  for (let i = 0; i < 600; i++) {
    const h = await request('GET', '/healthz');
    try { const j = JSON.parse(h.body); if (!j.queued && !j.admitted && (j.inFlight || 0) <= 1) return j; } catch {}
    await wait(200);
  }
  throw new Error('the server did not finish its queue');
}
function record(name, detail) { results.push({ name, ...detail }); console.log('  ✓ ' + name + ' ' + JSON.stringify(detail)); }
const OPEN = new Set(['waiting', 'ready', 'active', 'confirming', 'disputed', 'staff_review']);

// Setting up a scenario (not the race itself) retries when the server says "busy" (503) or
// "too many at once" (429), as a player would, so every scenario starts with what it needs.
async function setupRequest(method, p, token, form) {
  for (let attempt = 0; ; attempt++) {
    const r = await request(method, p, token, form);
    if (![503, 429].includes(r.status) || attempt >= 20) return r;
    await wait(1000 + Math.random() * 2000);
  }
}
async function makeLiveMatches(pairs) {
  // create + join for each pair (one after the other per pair, all pairs at once)
  return Promise.all(pairs.map(async ([a, b]) => {
    const c = await setupRequest('POST', '/matches/create', tokenOf(a), CREATE);
    const id = matchIdOf(c.location);
    if (!id) return null;
    const j = await setupRequest('POST', '/matches/' + id + '/join', tokenOf(b), {});
    return { id, a, b, joined: [302, 303].includes(j.status) && !/msg=.*(full|not|no longer)/i.test(j.location) };
  }));
}

(async () => {
  console.log(`[concurrency] ${db.users.length} players; burst size ${BURST}`);
  const server = await startServer(box.dir, PORT, { LEDGER_SECRET });

  // A. Many players create a match at the same moment. Requests beyond the server's queue are
  // turned away with 503 (and must change nothing); every accepted one creates exactly one match.
  {
    const players = take(BURST);
    const before = read().matches.length;
    const res = await Promise.all(players.map((i) => request('POST', '/matches/create', tokenOf(i), CREATE)));
    const created = res.filter((r) => matchIdOf(r.location));
    const health = await drain();
    const after = read();
    // Every confirmed create made one match. Refused (503) or abandoned actions are never carried
    // out later; only a request whose player gave up while it was already running can finish
    // (it had started), so extra matches are at most the number of timed-out requests.
    const extra = after.matches.length - before - created.length;
    const timedOut = res.filter((r) => r.status === 0).length;
    assert.ok(extra >= 0 && extra <= timedOut, 'matches: ' + (after.matches.length - before) + ' for ' + created.length + ' confirmed, ' + timedOut + ' timed out; statuses ' + JSON.stringify(statusCount(res)));
    assert.equal(res.filter((r) => r.status >= 500 && r.status !== 503).length, 0, 'no server errors');
    for (const i of players) assert.ok(after.matches.filter((m) => m.creatorId === synthId(i) && OPEN.has(m.status)).length <= 1, 'one unfinished match per player');
    // A second create from the same players at once: refused by the one-match limit.
    const again = await Promise.all(players.slice(0, 200).map((i) => request('POST', '/matches/create', tokenOf(i), CREATE)));
    const after2 = read();
    for (const i of players.slice(0, 200)) assert.ok(after2.matches.filter((m) => m.creatorId === synthId(i) && OPEN.has(m.status)).length <= 1, 'still one unfinished match per player');
    await drain();
    record('A. simultaneous match creation', { requests: BURST, statuses: statusCount(res), created: created.length, finishedAfterPlayerGaveUp: extra, abandonedSkipped: health.abandoned || 0, secondTry: statusCount(again), p95ms: Math.round(pct(res.map((r) => r.ms).sort((x, y) => x - y), 0.95)) });
  }

  // B. 50 players try to join the same open match at once: exactly one gets in.
  {
    const [owner] = take(1);
    const c = await request('POST', '/matches/create', tokenOf(owner), CREATE);
    const id = matchIdOf(c.location);
    const joiners = take(50);
    const res = await Promise.all(joiners.map((i) => request('POST', '/matches/' + id + '/join', tokenOf(i), {})));
    await drain();
    const m = read().matches.find((x) => x.id === id);
    const players = new Set([m.creatorId, m.joinerId, ...(m.creatorPlayerIds || []), ...(m.joinerPlayerIds || [])].filter(Boolean));
    assert.equal(players.size, 2, 'a 1v1 match has exactly two players');
    assert.ok(joiners.map(synthId).includes(m.joinerId), 'the joiner is one of the racers');
    record('B. 50 players join the same match', { statuses: statusCount(res), playersInMatch: players.size, status: m.status });
  }

  // C. Both players press Ready at the same moment, in 100 matches at once. A match starts exactly
  // when both Ready presses were accepted; a press refused under load (busy, timeout) leaves the
  // match waiting with only the accepted ones marked.
  const pairsC = Array.from({ length: 100 }, () => take(2));
  const liveC = (await makeLiveMatches(pairsC)).filter(Boolean);
  await drain();
  {
    const accepted = (r) => r.status === 303 && /msg=(Ready|Everyone)/.test(r.location);
    const res = await Promise.all(liveC.map((x) => Promise.all([request('POST', '/matches/' + x.id + '/ready', tokenOf(x.a), {}), request('POST', '/matches/' + x.id + '/ready', tokenOf(x.b), {})])));
    await drain();
    const live = read();
    let started = 0;
    liveC.forEach((x, i) => {
      const m = live.matches.find((y) => y.id === x.id);
      const ok = [accepted(res[i][0]), accepted(res[i][1])];
      if (ok[0] && ok[1]) { assert.equal(m.status, 'active', 'both Ready accepted → started'); assert.ok(m.startedAt); started++; }
      else { assert.equal(m.status, 'ready', 'a refused Ready never starts the match'); assert.deepEqual([...(m.readyUserIds || [])].sort(), [x.a, x.b].filter((_, k) => ok[k]).map(synthId).sort(), 'only accepted presses are marked'); }
    });
        record('C. both players Ready at the same moment (' + liveC.length + ' matches)', { requests: res.length * 2, statuses: statusCount(res.flat()), started, waitingConsistent: liveC.length - started });
  }
  // Matches whose Ready was refused under load are started now (one press at a time, retried),
  // so the following scenarios have their full set of live matches.
  {
    const live = read();
    for (const x of liveC) {
      const m = live.matches.find((y) => y.id === x.id);
      if (m.status !== 'ready') continue;
      for (const p of [x.a, x.b]) if (!(m.readyUserIds || []).includes(synthId(p))) await setupRequest('POST', '/matches/' + x.id + '/ready', tokenOf(p), {});
    }
    await drain();
  }
  const liveCActive = () => { const live = read(); return liveC.filter((x) => live.matches.find((y) => y.id === x.id).status === 'active'); };
  assert.ok(liveCActive().length >= 95, 'enough live matches for the next scenarios: ' + liveCActive().length);
  await wait(1500);

  // D. Opponents report conflicting results at the same moment: never settled, both reports kept.
  const activeC = liveCActive();
  const conflict = activeC.slice(0, 30);
  {
    await Promise.all(conflict.flatMap((x) => [request('POST', '/matches/' + x.id + '/report', tokenOf(x.a), { winnerId: synthId(x.a) }), request('POST', '/matches/' + x.id + '/report', tokenOf(x.b), { winnerId: synthId(x.b) })]));
    const live = read();
    for (const x of conflict) {
      const m = live.matches.find((y) => y.id === x.id);
      assert.notEqual(m.status, 'settled', 'conflicting results never settle a match');
      const reporters = (m.reports || []).map((r) => r.reporterId);
      assert.equal(new Set(reporters).size, reporters.length, 'one report per captain');
    }
    record('D. conflicting results at the same moment (30 matches)', { matchStates: statusCount(conflict.map((x) => live.matches.find((m) => m.id === x.id))) });
  }

  // E. Thousands of players finish at once: both captains report the same winner in 60 matches,
  // while 200 leaderboard views run. Each match settles exactly once; ratings move once.
  const agree = activeC.slice(30, 90);
  {
    const before = read();
    const rated = new Map(before.users.map((u) => [u.id, Number(u.ratedMatches || 0)]));
    const res = await Promise.all([
      ...agree.flatMap((x) => [request('POST', '/matches/' + x.id + '/report', tokenOf(x.a), { winnerId: synthId(x.a) }), request('POST', '/matches/' + x.id + '/report', tokenOf(x.b), { winnerId: synthId(x.a) })]),
      ...Array.from({ length: 200 }, (_, i) => request('GET', i % 2 ? '/leaderboard' : '/leaderboard?period=month', tokenOf(next + i)))
    ]);
    await drain();
    const live = read();
    let settledCount = 0;
    for (const x of agree) {
      const m = live.matches.find((y) => y.id === x.id);
      const reporters = new Set((m.reports || []).map((r) => r.reporterId));
      if (reporters.size === 2) {
        assert.equal(m.status, 'settled', 'two agreeing reports settle the match');
        assert.equal(m.winnerId, synthId(x.a), 'the agreed winner');
        for (const uid of [synthId(x.a), synthId(x.b)]) assert.equal(Number(live.users.find((u) => u.id === uid).ratedMatches || 0), rated.get(uid) + 1, 'rating applied exactly once');
        settledCount++;
      } else {
        assert.notEqual(m.status, 'settled', 'one report alone never settles');
        for (const uid of [synthId(x.a), synthId(x.b)]) assert.equal(Number(live.users.find((u) => u.id === uid).ratedMatches || 0), rated.get(uid), 'no rating change without a result');
      }
    }
    assert.equal(res.filter((r) => r.status >= 500).length, 0, 'no server errors');
    record('E. ' + agree.length + ' matches finish at once + 200 leaderboard views', { requests: res.length, statuses: statusCount(res), settled: settledCount });
  }

  // F. One player votes to cancel while the other reports, at the same moment.
  const raced = activeC.slice(90, 100);
  {
    assert.ok(raced.length >= 5, 'scenario F has live matches to race on: ' + raced.length);
    await Promise.all(raced.flatMap((x) => [request('POST', '/matches/' + x.id + '/cancel-vote', tokenOf(x.a), {}), request('POST', '/matches/' + x.id + '/report', tokenOf(x.b), { winnerId: synthId(x.b) })]));
    const live = read();
    for (const x of raced) {
      const m = live.matches.find((y) => y.id === x.id);
      assert.ok(!(m.status === 'settled' && (m.cancelVotes || []).length >= 2), 'not both settled and cancelled');
      assert.ok(['active', 'confirming', 'disputed', 'cancelled', 'settled', 'staff_review'].includes(m.status), 'a known state: ' + m.status);
    }
    record('F. cancel vote and result report at the same moment (10 matches)', { matchStates: statusCount(raced.map((x) => live.matches.find((m) => m.id === x.id))) });
  }

  // G. The same form sent 5 times at once (double click, resend): one match at most.
  {
    const [p] = take(1);
    const form = { ...CREATE, _idem: 'same-key-' + Date.now() };
    const res = await Promise.all(Array.from({ length: 5 }, () => request('POST', '/matches/create', tokenOf(p), form)));
    await drain();
    // (synthetic players also have older, finished matches: only new ones count)
    const mine = read().matches.filter((m) => m.creatorId === synthId(p) && !m.id.startsWith('mat_s'));
    assert.equal(mine.length, 1, 'one match from five identical submissions');
    assert.equal(new Set(res.map((r) => r.location)).size, 1, 'all five get the same answer');
    record('G. one form submitted 5 times at once', { statuses: statusCount(res), matchesCreated: mine.length });
  }

  // H. Two staff members (Admin and Mod) decide the same disputed match at the same moment with
  // different outcomes: one decision stands, the other is refused (only the owner may change a
  // finished match).
  {
    const live = read();
    const disputed = conflict.map((x) => live.matches.find((m) => m.id === x.id)).filter((m) => m && ['disputed', 'staff_review', 'confirming'].includes(m.status)).slice(0, 15);
    const auditBefore = live.auditLog.length;
    const res = await Promise.all(disputed.flatMap((m) => [
      request('POST', '/admin/matches/' + m.id + '/decide', sessions.helper, { outcome: 'award_creator', reason: 'Admin decision in a race test' }),
      request('POST', '/admin/matches/' + m.id + '/decide', sessions.mod, { outcome: 'award_joiner', reason: 'Mod decision in a race test' })
    ]));
    await drain();
    const after = read();
    disputed.forEach((m0, k) => {
      const m = after.matches.find((y) => y.id === m0.id);
      const answers = [res[2 * k], res[2 * k + 1]];
      // A decision is accepted when the redirect carries the success message.
      const accepted = answers.filter((r) => r.status === 303 && !/msg=[^&]*(cannot|Choose|Write|not|only|already|finished)/i.test(decodeURIComponent(r.location || ''))).length;
      if (!accepted) { assert.ok(!['settled', 'cancelled', 'no_contest'].includes(m.status) || m0.status === m.status, 'no decision accepted, nothing decided'); return; }
      assert.ok(['settled', 'cancelled', 'no_contest'].includes(m.status), 'decided: ' + m.status + ' ' + JSON.stringify(answers.map((r) => [r.status, decodeURIComponent(r.location || '').slice(0, 120)])));
      // One decision writes its own row plus the usual "match settled" row.
      const decisions = after.auditLog.slice(auditBefore).filter((a) => a.targetId === m.id && a.action === 'staff_match_decision');
      assert.equal(decisions.length, 1, 'exactly one staff decision on ' + m.id + ': ' + JSON.stringify(decisions.map((d) => d.action)));
    });
    record('H. two decisions on the same dispute at once (' + disputed.length + ' matches)', { statuses: statusCount(res), auditEntries: after.auditLog.length - auditBefore });
  }

  // I. 40 players open a ticket at once; then two staff claim each one at the same moment.
  {
    // Only match tickets are opened on the website: each player reports a match they played.
    assert.ok(next <= USERS - TICKET_PLAYERS.length, 'the ticket players were not used by earlier steps');
    const players = TICKET_PLAYERS.filter((i) => ticketMatch.has(i));
    const before = read().supportRequests.length;
    const res = await Promise.all(players.map((i) => request('POST', '/support', tokenOf(i), { category: 'match_issue', matchLink: '/matches/' + ticketMatch.get(i), details: 'Concurrency test ticket from a synthetic player.' })));
    const after = read();
    const made = after.supportRequests.slice(before);
    assert.equal(made.length, res.filter((r) => [302, 303].includes(r.status) && /\/support\/sup_/.test(r.location)).length, 'one ticket per accepted request');
    assert.ok(made.length >= players.length / 2, 'most tickets were accepted: ' + JSON.stringify(statusCount(res)) + ' ' + ((res.find((r) => r.status === 400) || {}).body || '').match(/<div class="error">([^<]*)/)?.[1]);
    for (const i of players) assert.ok(made.filter((t) => t.userId === synthId(i)).length <= 1, 'one open ticket per player');
    const claims = await Promise.all(made.flatMap((t) => [request('POST', '/support/' + t.id + '/claim', sessions.mod, {}), request('POST', '/support/' + t.id + '/claim', sessions.helper, {})]));
    const after2 = read();
    let claimed = 0;
    for (const t0 of made) {
      const t = after2.supportRequests.find((x) => x.id === t0.id);
      const claimMsgs = (t.messages || []).filter((m) => /claimed by|taken over/i.test(String(m.content || '')));
      // Staff without "Take over tickets" cannot take a claimed ticket: one claim, one claimer
      // (claims refused by the per-staff limits leave the ticket unclaimed, never half-claimed).
      assert.equal(claimMsgs.length, t.claimedByDiscordId ? 1 : 0, 'a ticket is claimed at most once: ' + JSON.stringify(claimMsgs.map((m) => m.content)));
      if (t.claimedByDiscordId) claimed++;
    }
    assert.ok(claimed > 0, 'some tickets were claimed: ' + JSON.stringify(statusCount(claims)));
    record('I. 40 tickets at once, two staff claim each at once', { tickets: statusCount(res), claims: statusCount(claims), claimed });
  }

  // J. A tournament with 10 places left: 60 players register at the same moment.
  {
    const live = read();
    const t = live.tournaments.find((x) => x.status === 'registration' || x.status === 'open' || x.status === 'upcoming');
    if (t) {
      const racers = take(60);
      const res = await Promise.all(racers.map((i) => request('POST', '/tournaments/' + t.id + '/join', tokenOf(i), {})));
      const after = read().tournaments.find((x) => x.id === t.id);
      const list = after.playerIds || [];
      assert.equal(new Set(list).size, list.length, 'nobody registered twice');
      if (Number(after.maxPlayers)) assert.ok(list.length <= Number(after.maxPlayers), 'never more players than places');
      record('J. 60 players register for one tournament at once', { statuses: statusCount(res), registered: list.length, max: after.maxPlayers || null });
    } else record('J. tournament registration race', { skipped: 'no tournament open for registration in the synthetic data' });
  }

  // K. The same player changes their display name from two tabs at once: one valid result.
  {
    const [p] = take(1);
    const res = await Promise.all(['RaceNameOne', 'RaceNameTwo'].map((name) => request('POST', '/settings/identity', tokenOf(p), { displayName: name })));
    const u = read().users.find((x) => x.id === synthId(p));
    assert.ok(['RaceNameOne', 'RaceNameTwo', 'Synth' + p].includes(u.displayName), 'a valid display name: ' + u.displayName);
    record('K. two profile edits at once', { statuses: statusCount(res), displayName: u.displayName });
  }

  // Whole-database checks: 1v1 matches never have more than two players, finished matches have
  // a winner who played, and the integrity checker finds no problem.
  const exitCode = await stopServer(server, 'SIGTERM');
  const final = read();
  for (const m of final.matches) {
    if (m.mode !== '1v1') continue;
    const players = new Set([m.creatorId, m.joinerId, ...(m.creatorPlayerIds || []), ...(m.joinerPlayerIds || [])].filter(Boolean));
    assert.ok(players.size <= 2, 'match ' + m.id + ' has ' + players.size + ' players');
    if (m.status === 'settled' && m.winnerId) assert.ok(players.has(m.winnerId), 'winner played in ' + m.id);
    const reporters = (m.reports || []).map((r) => r.reporterId);
    assert.equal(new Set(reporters).size, reporters.length, 'one report per captain in ' + m.id);
  }
  const security = require(path.join(box.dir, 'lib', 'security.js'));
  const issues = seriousIssues(security, final);
  assert.deepEqual(issues, [], 'integrity check: ' + JSON.stringify(issues.slice(0, 3)));
  record('Whole-database checks', { matches: final.matches.length, integrityIssues: issues.length, gracefulExit: exitCode });
  if (args.json) fs.writeFileSync(args.json, JSON.stringify(results, null, 2));
  console.log('TokenBlox concurrency tests passed (' + results.length + ' checks)');
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
