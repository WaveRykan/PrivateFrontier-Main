'use strict';
// Security audit (October 2026) fixes: each check below covers one change. In memory except the
// database-write check, which runs in a throwaway copy of lib/, and checks 8 to 10, which run the
// real server on the preview dummy data in throwaway copies (data/ is never touched).
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
process.env.LEDGER_SECRET = 'hardening-smoke-' + crypto.randomBytes(8).toString('hex');
process.env.PF_QUIET_SECURITY_LOG = '1';

const store = require('../lib/store');
const security = require('../lib/security');
const cash = require('../lib/cash');
const economy = require('../lib/economy');
const playercard = require('../lib/playercard');
const v9 = require('../lib/v9');
const { defaultDb, normalizeDb } = store;
const iso = (msAgo = 0) => new Date(Date.now() - msAgo).toISOString();
const DAY = 86400000;

function users(db, n, extra = {}) {
  const out = [];
  for (let i = 0; i < n; i++) { const u = { id: 'usr_h' + i, username: 'Hard' + i, discordId: String(300000000000000000n + BigInt(i)), createdAt: iso(30 * DAY), ...extra }; db.users.push(u); out.push(u); }
  return out;
}

// 1. A cut-off database write never replaces db.json (full disk).
{
  const box = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-hard-'));
  fs.cpSync(path.join(__dirname, '..', 'lib'), path.join(box, 'lib'), { recursive: true });
  fs.mkdirSync(path.join(box, 'data'));
  const script = `
    process.env.PF_QUIET_SECURITY_LOG='1';
    const fs=require('fs'),path=require('path'),store=require('./lib/store');
    const db=store.loadDb(); db.settings.marker='first'; store.saveDb(db);
    const real=fs.writeFileSync;
    fs.writeFileSync=function(target,data,...rest){ if(typeof target==='number'){ return real.call(fs,target,Buffer.from(data).subarray(0,Math.floor(data.length/2)),...rest); } return real.call(fs,target,data,...rest); };
    db.settings.marker='second'; let threw=false; try{ store.saveDb(db); }catch(e){ threw=/incomplete/.test(e.message); }
    fs.writeFileSync=real;
    const onDisk=JSON.parse(fs.readFileSync(path.join('data','db.json'),'utf8'));
    process.stdout.write(JSON.stringify({threw,marker:onDisk.settings.marker,leftover:fs.existsSync(path.join('data','db.json.tmp'))}));`;
  const out = JSON.parse(execFileSync(process.execPath, ['-e', script], { cwd: box, env: { ...process.env, NODE_ENV: 'test' } }).toString());
  fs.rmSync(box, { recursive: true, force: true });
  assert.equal(out.threw, true, 'a short write is reported');
  assert.equal(out.marker, 'first', 'db.json keeps the last complete save');
  assert.equal(out.leftover, false, 'the half-written temp file is removed');
}

// 2. GET pages that change something refuse navigations started by another website.
{
  const req = (headers) => ({ headers: { host: 'tokenblox.site', ...headers } });
  assert.equal(security.crossSiteNavigation(req({ 'sec-fetch-site': 'cross-site' })), true);
  assert.equal(security.crossSiteNavigation(req({ referer: 'https://evil.example/x' })), true);
  assert.equal(security.crossSiteNavigation(req({ 'sec-fetch-site': 'same-origin', referer: 'https://tokenblox.site/admin/security' })), false);
  assert.equal(security.crossSiteNavigation(req({})), false, 'old browsers without the headers still work');
  for (const bad of ['//evil.com/x', '/\\evil.com', '/\\/evil']) assert.equal(security.isLocalPath(bad), false, bad + ' is not a local path');
}

// 3. Cash risk: every pair of opponents counts, so 2v2 is scored too.
{
  const db = normalizeDb(defaultDb());
  const [a, b, c, d] = users(db, 4);
  c.createdAt = iso(DAY); // new account
  a.knownIps = ['203.0.113.7']; d.knownIps = ['203.0.113.7'];
  const match = { id: 'mat_h1', mode: '2v2', creatorId: a.id, joinerId: c.id, creatorPlayerIds: [a.id, b.id], joinerPlayerIds: [c.id, d.id], cashStakes: { [a.id]: {}, [b.id]: {}, [c.id]: {}, [d.id]: {} } };
  const r = cash.riskScore(db, match);
  assert.ok(r.score >= 2, '2v2 with a shared connection and a new account is flagged: ' + r.reasons.join('; '));
  const teammates = { ...match, joinerPlayerIds: [c.id, d.id], creatorPlayerIds: [a.id, b.id] };
  b.knownIps = ['203.0.113.9']; c.createdAt = iso(30 * DAY); a.knownIps = ['198.51.100.1']; d.knownIps = ['198.51.100.2'];
  assert.equal(cash.riskScore(db, teammates).score, 0, 'clean 2v2 is not flagged');
  a.knownIps = ['198.51.100.1']; b.knownIps = ['198.51.100.1'];
  assert.equal(cash.riskScore(db, teammates).score, 0, 'teammates sharing a connection are not compared');
}

// 4. Staff cannot clear a risk hold on their own winnings.
{
  const db = normalizeDb(defaultDb());
  const [staff] = users(db, 1, { isAdmin: true, staffRole: 'mod' });
  const f = require('../lib/financeAdmin').ensure(db);
  f.cashHolds = [{ id: 'hold_1', userId: staff.id, amountCents: 1000, review: true }];
  assert.match(cash.clearReview(db, staff, 'hold_1', 'Looks fine to me').error, /own winnings/);
  assert.equal(f.cashHolds[0].review, true);
}

// 5. A player under a payment hold cannot buy; paying with Real Money needs real money open.
{
  const db = normalizeDb(defaultDb());
  const [p] = users(db, 1);
  require('../lib/payments'); // holds live in db.finance.holds
  require('../lib/financeAdmin').ensure(db).holds = [{ id: 'hld_1', userId: p.id, reason: 'chargeback' }];
  const r = economy.sell(db, p, { sku: 'item:test:hat', name: 'Hat', priceCents: 100, deliver: () => {} });
  assert.match(r.error, /payment is being checked/);
  require('../lib/financeAdmin').ensure(db).holds = [];
  assert.match(economy.sell(db, p, { sku: 'item:test:hat', name: 'Hat', priceCents: 100, payWith: 'cash', deliver: () => {} }).error, /Real money is not available/);
}

// 6. A free match never qualifies a referral (only matches with an entry count).
{
  const db = normalizeDb(defaultDb());
  const [ref, newbie, opp] = users(db, 3);
  db.referrals = [{ id: 'ref_1', referrerUserId: ref.id, referredUserId: newbie.id, status: 'pending', createdAt: iso() }];
  db.matches.push({ id: 'mat_free', status: 'settled', free: true, entryCents: 0, creatorId: newbie.id, joinerId: opp.id, creatorPlayerIds: [newbie.id], joinerPlayerIds: [opp.id], winnerId: newbie.id, settledAt: iso() });
  v9.qualifyReferrals(db, newbie.id);
  assert.equal(db.referrals[0].status, 'pending', 'a free match does not qualify');
  // The friend counts after linking Roblox and finishing 3 matches with an entry (owner decision).
  newbie.connections = { roblox: { connected: true, username: 'Newbie' } };
  for (let i = 0; i < 3; i++) db.matches.push({ id: 'mat_free' + i, status: 'settled', free: true, entryCents: 0, creatorId: newbie.id, joinerId: opp.id, creatorPlayerIds: [newbie.id], joinerPlayerIds: [opp.id], winnerId: newbie.id, settledAt: iso() });
  v9.qualifyReferrals(db, newbie.id);
  assert.equal(db.referrals[0].status, 'pending', 'free matches never qualify, however many');
  for (let i = 0; i < 3; i++) db.matches.push({ id: 'mat_paid' + i, status: 'settled', entryCents: 100, creatorId: newbie.id, joinerId: opp.id, creatorPlayerIds: [newbie.id], joinerPlayerIds: [opp.id], winnerId: newbie.id, settledAt: iso() });
  v9.qualifyReferrals(db, newbie.id);
  assert.equal(db.referrals[0].status, 'qualified', 'three matches with an entry do');
}

// 7. Player search and the leaderboard stay fast on a big site (one index, stats only for the top).
{
  const db = defaultDb();
  const list = users(db, 2000);
  for (let i = 0; i < 20000; i++) { const a = list[i % 2000].id, b = list[(i * 7 + 1) % 2000].id; db.matches.push({ id: 'mat_p' + i, status: 'settled', mode: '1v1', creatorId: a, joinerId: b, creatorPlayerIds: [a], joinerPlayerIds: [b], winnerId: a, winnerPlayerIds: [a], entryCents: 100, createdAt: iso(2 * DAY), settledAt: iso(DAY) }); db.ledger.push({ userId: a, matchId: 'mat_p' + i, type: 'match_prize', amountCents: 180, createdAt: iso(DAY) }); }
  let t = Date.now();
  const found = playercard.searchPlayers(db, 'hard', { limit: 8 });
  assert.equal(found.length, 8);
  assert.ok(Date.now() - t < 2000, 'search over 2000 players and 20000 matches takes ' + (Date.now() - t) + ' ms');
  assert.ok(found.every((r) => r.stats && typeof r.stats.wins === 'number'), 'results still carry stats');
  const viewer = { ...list[0], profileCosmetics: {} };
  t = Date.now();
  require('../lib/html').leaderboardPage(db, viewer, 'month');
  assert.ok(Date.now() - t < 3000, 'leaderboard (month) takes ' + (Date.now() - t) + ' ms');
  // The index follows the data: after a reload (new data version) new matches count.
  const before = store.statsIndex(db).matchesByUser.get(list[5].id).length;
  db.matches.push({ id: 'mat_new', status: 'settled', creatorId: list[5].id, joinerId: list[6].id, creatorPlayerIds: [list[5].id], joinerPlayerIds: [list[6].id], winnerId: list[5].id, settledAt: iso() });
  store.discardUncommitted();
  assert.equal(store.statsIndex(db).matchesByUser.get(list[5].id).length, before + 1, 'the index is rebuilt for a new data version');
  assert.equal(store.userStats(db, list[5].id).matches, store.userStats(db, list[5].id, store.statsIndex(db)).matches, 'indexed stats equal the plain ones');
}

// 8, 9 and 10 run the real server (perf harness: throwaway copy, preview dummy data, random port).
(async () => {
  const { sandbox, startServer, stopServer, client, wait: sleep, randomPort: port } = require('./perf/harness');
  const seedInto = (dir) => require(path.join(__dirname, '..', 'preview', 'seed.js'))(dir);
  // Ports below the system's outgoing range (32768+), like every other server test.
  const msgOf = (r) => decodeURIComponent((String(r.location).match(/msg=([^&#]*)/) || [])[1] || '').replace(/\+/g, ' ');
  const filler = (n, ownerId, otherId) => ({ id: 'team_' + n.toString(16).padStart(16, '0'), name: 'Filler ' + n, ownerId, memberIds: [ownerId, otherId], roles: { [ownerId]: 'owner', [otherId]: 'member' }, activity: [], maxMembers: 2, createdAt: iso() });

  // 8. Team limits: an expired invite cannot be accepted, accepting respects the 12-team limit,
  // and ownership cannot be transferred to someone who already owns 5 teams.
  {
    // The teams page never offers an invite that has run out, even before a save marks it expired.
    const mem = normalizeDb(defaultDb());
    const [owner, guest] = users(mem, 2);
    mem.teams.push({ id: 'team_h1', name: 'Page Team', ownerId: owner.id, memberIds: [owner.id], roles: { [owner.id]: 'owner' }, activity: [], maxMembers: 2, createdAt: iso() });
    mem.teamInvites.push({ id: 'tinv_h1', teamId: 'team_h1', invitedUserId: guest.id, invitedByUserId: owner.id, status: 'pending', createdAt: iso(DAY), expiresAt: iso(1000) });
    const page = require('../lib/html').teamsPage(mem, guest);
    assert.ok(!page.includes('/teams/invites/tinv_h1/accept'), 'an expired invite is not listed');
    mem.teamInvites[0].expiresAt = new Date(Date.now() + DAY).toISOString();
    assert.ok(require('../lib/html').teamsPage(mem, guest).includes('/teams/invites/tinv_h1/accept'), 'a live one is');

    const box = sandbox('pf-hard-teams-');
    try {
      const { db, sessions, ids } = seedInto(box.dir);
      const vortex = ids.vortex.id, jinx = ids.jinx.id;
      const others = db.users.filter((u) => !u.isAdmin && u.id !== vortex && u.id !== jinx).map((u) => u.id);
      db.settings.teamInviteExpiryHours = 0.001; // 3.6 seconds
      let n = 0xa000;
      // Vortex owns "Hard Duo" with Jinx and is in 12 teams; Jinx owns 5 teams with "Hard Squad".
      db.teams.push({ ...filler(n++, vortex, jinx), name: 'Hard Duo' });
      while (db.teams.filter((t) => t.memberIds.includes(vortex)).length < 12) db.teams.push(filler(n++, others[n % others.length], vortex));
      db.teams.push({ id: 'team_' + (n++).toString(16).padStart(16, '0'), name: 'Hard Squad', ownerId: jinx, memberIds: [jinx], roles: { [jinx]: 'owner' }, activity: [], maxMembers: 2, createdAt: iso() });
      while (db.teams.filter((t) => t.ownerId === jinx).length < 5) db.teams.push(filler(n++, jinx, others[n % others.length]));
      fs.writeFileSync(box.dbFile, JSON.stringify(db));
      const p = port();
      const server = await startServer(box.dir, p, { PF_TEST_NO_COOLDOWNS: '1' });
      const req = client(p);
      const read = () => JSON.parse(fs.readFileSync(box.dbFile, 'utf8'));
      try {
        const squad = read().teams.find((t) => t.name === 'Hard Squad'), duo = read().teams.find((t) => t.name === 'Hard Duo');
        let r = await req('POST', '/teams/' + duo.id + '/transfer', sessions.player, { memberId: jinx });
        assert.match(msgOf(r), /already owns 5 teams/, 'transfer to an owner of 5 teams: ' + msgOf(r));
        assert.equal(read().teams.find((t) => t.id === duo.id).ownerId, vortex, 'the owner did not change');
        const vortexName = read().users.find((u) => u.id === vortex).username;
        r = await req('POST', '/teams/' + squad.id + '/invite', sessions.rival, { username: vortexName });
        assert.match(msgOf(r), /invite sent/);
        const invite = read().teamInvites.find((x) => x.teamId === squad.id && x.invitedUserId === vortex && x.status === 'pending');
        assert.ok(invite, 'the invite was made');
        r = await req('POST', '/teams/invites/' + invite.id + '/accept', sessions.player, {});
        assert.match(msgOf(r), /maximum number of teams/, 'accepting while in 12 teams: ' + msgOf(r));
        await sleep(Math.max(0, Date.parse(invite.expiresAt) - Date.now()) + 300);
        r = await req('POST', '/teams/invites/' + invite.id + '/accept', sessions.player, {});
        assert.match(msgOf(r), /expired|not found/i, 'accepting an expired invite: ' + msgOf(r));
        const d = read();
        assert.equal(d.teamInvites.find((x) => x.id === invite.id).status, 'expired');
        assert.deepEqual(d.teams.find((t) => t.id === squad.id).memberIds, [jinx], 'nobody joined');
        assert.equal(d.teams.filter((t) => t.memberIds.includes(vortex)).length, 12);
        assert.ok(!(await req('GET', '/teams', sessions.player)).body.includes('/teams/invites/' + invite.id + '/accept'), 'expired invites are not listed');
      } finally { await stopServer(server); }
    } finally { box.cleanup(); }
  }

  // 9. The 5-second jobs run one by one. One job that throws on every run (injected here: the VIP
  // reminders) does not stop the jobs after it, does not undo the work of the jobs before it or
  // waiting security events, and is reported to the owner once.
  {
    const box = sandbox('pf-hard-tick-');
    try {
      const { db, sessions, ids } = seedInto(box.dir);
      const ago = (ms) => new Date(Date.now() - ms).toISOString();
      const jinx = db.users.find((u) => u.id === ids.jinx.id);
      Object.assign(jinx, { accountStanding: 'suspended', standingReason: 'Hardening test', standingExpiresAt: ago(10 * 60000) }); // job before the failing one
      db.supportRequests.push({ id: 'sup_' + 'e'.repeat(16), userId: ids.vortex.id, category: 'general', subject: 'Unclaimed', status: 'open', createdAt: ago(45 * 60000), messages: [], claimedByDiscordId: null }); // after it
      db.giveaways.push({ id: 'gvw_' + 'f'.repeat(16), title: 'Ended giveaway', prizeType: 'tokens', prizeCents: 100, winnerCount: 1, vipOnly: false, status: 'open', entrantIds: [], winnerIds: [], createdByUserId: ids.admin.id, createdAt: ago(3600000), endsAt: ago(120000) }); // after it
      fs.writeFileSync(box.dbFile, JSON.stringify(db));
      fs.writeFileSync(path.join(box.dir, 'tick-fault.js'), "require(require('path').join(process.cwd(), 'lib', 'shop.js')).vipReminders = () => { throw new TypeError('test fault: a record this job cannot handle'); };\n");
      const p = port();
      // Security events from refused requests wait 12 s for their save (longer than a tick).
      const server = await startServer(box.dir, p, { PF_EVENT_SAVE_MS: '12000' }, ['-r', './tick-fault.js', 'server.js']);
      const req = client(p);
      const read = () => JSON.parse(fs.readFileSync(box.dbFile, 'utf8'));
      const reported = () => (read().securityEvents || []).filter((e) => e.type === 'tick_job_failed');
      try {
        for (let i = 0; i < 80 && !reported().length; i++) await sleep(250);
        for (let i = 0; i < 3; i++) assert.equal((await req('POST', '/matches/create', sessions.player, { mode: '1v1' }, { origin: 'https://evil.example' })).status, 403);
        await sleep(7000); // at least one more tick before the 12-second save
      } finally { await stopServer(server, 'SIGKILL'); } // only what was saved survives
      const d = read();
      assert.equal(d.users.find((u) => u.id === ids.jinx.id).accountStanding, 'good', 'the expired suspension (a job before it) was lifted and saved');
      assert.equal(d.supportRequests.find((r) => r.id === 'sup_' + 'e'.repeat(16)).status, 'resolved', 'the unclaimed ticket (a job after it) closed');
      assert.equal(d.giveaways.find((g) => g.id === 'gvw_' + 'f'.repeat(16)).status, 'ended', 'the ended giveaway (a job after it) was drawn');
      assert.match(server.log(), /\[tick job: VIP reminders\] TypeError: test fault/, 'the failing job is still logged');
      const events = reported();
      assert.equal(events.length, 1, 'reported once');
      assert.equal(events[0].count, 1);
      assert.match(events[0].detail, /VIP reminders/);
      assert.equal((d.securityEvents || []).filter((e) => e.type === 'csrf_blocked').reduce((s, e) => s + (e.count || 1), 0), 3, 'waiting security events are not thrown away');
    } finally { box.cleanup(); }
  }

  // 10. A job failing for the FIRST time drops the tick's unsaved changes; marks waiting for
  // saveSoon (here the security event of a refused request) are saved before the jobs run, so
  // they survive it.
  {
    const box = sandbox('pf-hard-tick1-');
    try {
      const { db, sessions } = seedInto(box.dir);
      fs.writeFileSync(box.dbFile, JSON.stringify(db));
      fs.writeFileSync(path.join(box.dir, 'tick-fault-once.js'), "const fs = require('fs'), path = require('path'); const shop = require(path.join(process.cwd(), 'lib', 'shop.js')); const orig = shop.vipReminders; const flag = path.join(process.cwd(), 'fail-once.flag'); shop.vipReminders = function (db) { if (fs.existsSync(flag)) { fs.unlinkSync(flag); throw new TypeError('test fault: fails once'); } return orig.apply(this, arguments); };\n");
      const p = port();
      // The security event of a refused request waits 9 s for its save (longer than a tick).
      const server = await startServer(box.dir, p, { PF_EVENT_SAVE_MS: '9000' }, ['-r', './tick-fault-once.js', 'server.js']);
      const req = client(p);
      try {
        await sleep(1500);
        const started = Date.now();
        assert.equal((await req('POST', '/matches/create', sessions.player, { mode: '1v1' }, { origin: 'https://evil.example' })).status, 403);
        fs.writeFileSync(path.join(box.dir, 'fail-once.flag'), '1');
        for (let i = 0; i < 60 && !/test fault: fails once/.test(server.log()); i++) await sleep(200);
        assert.match(server.log(), /\[tick job: VIP reminders\] TypeError: test fault: fails once/, 'the job failed once');
        await sleep(Math.max(0, 11000 - (Date.now() - started))); // past the 9-second save
      } finally { await stopServer(server, 'SIGKILL'); }
      const d = JSON.parse(fs.readFileSync(box.dbFile, 'utf8'));
      assert.equal((d.securityEvents || []).filter((e) => e.type === 'csrf_blocked').reduce((s, e) => s + (e.count || 1), 0), 1, 'the waiting security event survived the first failure');
      assert.ok(!(d.securityEvents || []).some((e) => e.type === 'tick_job_failed'), 'one failure is not reported');
    } finally { box.cleanup(); }
  }

  // 11. A presence mark ("last seen", heartbeat) waits for its own save (45 s, owner decision:
  // up to 30–60 s of such marks may be lost in a crash) instead of making the 5-second background
  // round save the whole database (performance, October 2026), and it is still saved.
  {
    const box = sandbox('pf-hard-tick2-');
    try {
      const { db, sessions } = seedInto(box.dir);
      for (const s of db.sessions || []) s.presentAt = iso(10 * 60000); // so the heartbeat makes a mark
      fs.writeFileSync(box.dbFile, JSON.stringify(db));
      const p = port();
      const server = await startServer(box.dir, p, {}, ['server.js']);
      const req = client(p);
      try {
        // Past the first background round, which tidies the seeded data once and saves.
        await sleep(7000);
        const before = fs.statSync(box.dbFile).mtimeMs, started = Date.now();
        assert.equal((await req('POST', '/session/presence', sessions.player, {}, { accept: 'application/json' })).status, 200);
        await sleep(Math.max(0, 30000 - (Date.now() - started)));
        assert.equal(fs.statSync(box.dbFile).mtimeMs, before, 'no whole-file save within 30 s of a presence mark');
        await sleep(Math.max(0, 50000 - (Date.now() - started)));
        assert.notEqual(fs.statSync(box.dbFile).mtimeMs, before, 'the mark is saved after its 45 s wait');
      } finally { await stopServer(server); }
    } finally { box.cleanup(); }
  }
  console.log('TokenBlox hardening tests passed');
})().catch((err) => { console.error(err); process.exit(1); });
