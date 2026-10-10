'use strict';
// Release B: every fast lookup must give exactly what the full scan it replaces gives, also right
// after changes made in the same request (added, changed in place, list replaced, saved), and
// the work saved must actually be saved. In memory except the saveSoon check, which runs in a
// throwaway copy of lib/ (data/ is never touched).
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
process.env.LEDGER_SECRET = 'releaseb-smoke-' + crypto.randomBytes(8).toString('hex');
process.env.PF_QUIET_SECURITY_LOG = '1';

const store = require('../lib/store');
const auth = require('../lib/auth');
const { defaultDb, normalizeDb } = store;
const iso = (msAgo = 0) => new Date(Date.now() - msAgo).toISOString();
const DAY = 86400000;
const rnd = (n) => Math.floor(Math.random() * n);

function world(nUsers = 300) {
  const db = normalizeDb(defaultDb());
  for (let i = 0; i < nUsers; i++) db.users.push({ id: 'usr_r' + i, username: 'Rb' + i, discordId: String(700000000000000000n + BigInt(i)), createdAt: iso(10 * DAY) });
  for (let i = 0; i < nUsers * 4; i++) db.ledger.push({ id: 'led_' + i, userId: 'usr_r' + rnd(nUsers), amountCents: rnd(2000) - 900, type: 'test_credit', createdAt: iso(rnd(5) * DAY) });
  for (let i = 0; i < nUsers * 3; i++) db.notifications.push({ id: 'ntf_' + i, userId: 'usr_r' + rnd(nUsers), type: i % 2 ? 'match_result' : 'system', title: 'T', createdAt: iso((nUsers * 3 - i) * 1000), readAt: i % 3 ? iso() : null });
  const statuses = ['waiting', 'ready', 'active', 'settled', 'cancelled', 'disputed', 'confirming'];
  for (let i = 0; i < nUsers * 2; i++) { const a = 'usr_r' + rnd(nUsers), b = 'usr_r' + rnd(nUsers); db.matches.push({ id: 'mat_' + i.toString(16), status: statuses[rnd(statuses.length)], mode: '1v1', creatorId: a, joinerId: i % 5 ? b : null, creatorPlayerIds: [a], joinerPlayerIds: i % 5 ? [b] : [], createdAt: iso(rnd(9) * DAY) }); }
  return db;
}
const same = (a, b, msg) => assert.deepEqual(a.map((x) => x.id), b.map((x) => x.id), msg);

// 1. Balances: running totals equal userBalance, while entries are added and after a reload.
{
  const db = world();
  for (const u of db.users) assert.equal(store.balanceOf(db, u.id), store.userBalance(db, u.id));
  for (let k = 0; k < 200; k++) { db.ledger.push({ id: 'led_x' + k, userId: 'usr_r' + rnd(300), amountCents: rnd(500) - 250, type: 'test_credit' }); const u = 'usr_r' + rnd(300); assert.equal(store.balanceOf(db, u), store.userBalance(db, u), 'after an append'); }
  db.ledger = db.ledger.slice(); // a different array (reload): rebuilt
  db.ledger.push({ id: 'led_y', userId: 'usr_r1', amountCents: 777, type: 'test_credit' });
  assert.equal(store.balanceOf(db, 'usr_r1'), store.userBalance(db, 'usr_r1'), 'after the list was replaced');
  assert.equal(store.balanceOf(db, 'usr_nobody'), 0);
}

// 2. Notifications: same items, same order; read marks show at once; additions are seen.
{
  const db = world();
  for (const u of db.users.slice(0, 50)) same(store.notificationsOf(db, u.id), db.notifications.filter((n) => n.userId === u.id), 'notifications of ' + u.id);
  const n = { id: 'ntf_new', userId: 'usr_r7', title: 'New', createdAt: iso() };
  db.notifications.push(n);
  assert.ok(store.notificationsOf(db, 'usr_r7').includes(n), 'a new notification is seen in the same request');
  n.readAt = iso();
  assert.ok(store.notificationsOf(db, 'usr_r7').find((x) => x.id === 'ntf_new').readAt, 'a read mark shows at once');
  db.notifications = db.notifications.filter((x) => x.userId !== 'usr_r7');
  assert.equal(store.notificationsOf(db, 'usr_r7').length, 0, 'removal by replacing the list is seen');
}

// 3. Sign-in: the hash lookup finds exactly the sessions the old scan found.
{
  const db = world(50);
  const tokens = db.users.map((u) => auth.createSession(db, u.id, { ip: '127.0.0.1' }));
  for (let i = 0; i < tokens.length; i++) assert.equal(auth.findSession(db, tokens[i])?.user.id, db.users[i].id, 'session found');
  assert.equal(auth.findSession(db, 'not-a-token'), null);
  const extra = auth.createSession(db, 'usr_r3', {});
  assert.equal(auth.findSession(db, extra)?.user.id, 'usr_r3', 'a session made in the same request is found');
  auth.destroySession(db, extra);
  assert.equal(auth.findSession(db, extra), null, 'a signed-out session is gone at once');
  const s = db.sessions.find((x) => x.userId === 'usr_r4');
  s.expiresAt = iso(1000);
  assert.equal(auth.findSession(db, tokens[4]), null, 'an expired session is refused');
  // Old plain-token sessions are hashed during a save, after which the lookup is rebuilt.
  db.sessions.push({ id: 'ses_old', token: 'plain-old-token', userId: 'usr_r5', createdAt: iso(), lastSeenAt: iso(), expiresAt: iso(-DAY) });
  assert.equal(auth.findSession(db, 'plain-old-token')?.user.id, 'usr_r5', 'plain token still works before the save');
  normalizeDb(db); store.discardUncommitted();
  assert.equal(auth.findSession(db, 'plain-old-token')?.user.id, 'usr_r5', 'and after it was hashed');
}

// 4. Players by id, matches by player and unfinished matches.
{
  const db = world();
  for (const u of db.users.slice(0, 40)) {
    assert.equal(store.userById(db, u.id), u);
    same(store.matchesOf(db, u.id), db.matches.filter((m) => store.matchPlayerIds(m).includes(u.id)), 'matches of ' + u.id);
  }
  const OPEN = ['waiting', 'ready', 'active', 'confirming', 'disputed', 'staff_review'];
  same(store.openMatches(db), db.matches.filter((m) => OPEN.includes(m.status)), 'unfinished matches');
  const m = { id: 'mat_new1', status: 'waiting', mode: '1v1', creatorId: 'usr_r9', creatorPlayerIds: ['usr_r9'], joinerPlayerIds: [] };
  db.matches.push(m);
  assert.ok(store.matchesOf(db, 'usr_r9').includes(m), 'a new match is seen in the same request');
  assert.ok(store.openMatches(db).includes(m), 'and listed as unfinished');
  m.status = 'cancelled';
  assert.ok(!store.openMatches(db).includes(m), 'a match that finished is never listed');
  m.joinerId = 'usr_r10'; m.joinerPlayerIds = ['usr_r10'];
  store.discardUncommitted(); // a save: the joiner's index is rebuilt
  assert.ok(store.matchesOf(db, 'usr_r10').includes(m), 'a joiner is seen after the save');
  db.users.push({ id: 'usr_late', username: 'Late' });
  assert.equal(store.userById(db, 'usr_late')?.username, 'Late', 'a new player is found at once');
  const stats = store.statsIndex(db);
  assert.equal(store.statsIndex(db).matchesByUser, stats.matchesByUser, 'unchanged data: the same index');
  db.matches.push({ id: 'mat_new3', status: 'settled', creatorId: 'usr_r2', creatorPlayerIds: ['usr_r2'], joinerPlayerIds: [] });
  assert.notEqual(store.statsIndex(db).matchesByUser, stats.matchesByUser, 'statsIndex is rebuilt when a match was added');
  assert.ok(store.statsIndex(db).matchesByUser.get('usr_r2').some((m) => m.id === 'mat_new3'));
}

// 5. Snapshots: exact while nothing changed, at most one rebuild per period while busy.
{
  const db = world(10);
  let builds = 0;
  const get = () => store.snapshot(db, 'k', 60000, () => ++builds);
  assert.equal(get(), 1); assert.equal(get(), 1, 'cached while nothing changed');
  store.discardUncommitted();
  assert.equal(get(), 1, 'within the period a change does not force a rebuild');
  assert.equal(store.snapshot(db, 'k2', 0, () => 'fresh'), 'fresh');
  store.discardUncommitted();
  assert.equal(store.snapshot(db, 'k2', 0, () => 'rebuilt'), 'rebuilt', 'after the period a change rebuilds');
}

// 6. The Roblox-name check skips players whose name already matches (same result as before).
{
  const { useRobloxName } = require('../lib/connections');
  const db = world(5);
  const u = db.users[0];
  u.connections = { roblox: { connected: true, username: 'Rb0' } }; u.displayName = 'Rb0';
  assert.equal(useRobloxName(db, u), false, 'nothing to change');
  u.connections.roblox.username = 'NewRobloxName';
  assert.equal(useRobloxName(db, u), true, 'a new Roblox name is still applied');
  assert.equal(u.username, 'NewRobloxName');
  u.displayNameChangedAt = iso(); u.displayName = 'Custom';
  assert.equal(useRobloxName(db, u), false, 'a custom display name stays');
}

// 7. The integrity check still flags a negative balance (now from running totals).
{
  const db = world(20);
  db.ledger.push({ id: 'led_neg', userId: 'usr_r2', amountCents: -10000000, type: 'test_credit' });
  const security = require('../lib/security');
  assert.ok(security.integrityCheck(db).some((i) => i.key === 'negative_balance:usr_r2'), 'negative balance found');
}

// 8. Getting-started guide: new players only, never staff, gone once hidden or after 3 matches.
{
  const guide = require('../lib/guide');
  const db = world(5);
  // A player of their own: world() gives random players random settled matches, and about 1 run
  // in 100 the borrowed player already had 3, which (correctly) hides the guide.
  const u = { id: 'usr_guide', username: 'GuideNew', discordId: '700000000000009999', createdAt: iso(DAY) };
  db.users.push(u);
  assert.equal(guide.shouldShow(db, u), true);
  assert.match(guide.card(db, u), /Getting started/);
  assert.equal(guide.shouldShow(db, { ...u, isAdmin: true }), false, 'not for staff');
  assert.equal(guide.shouldShow(db, { ...u, createdAt: iso(40 * DAY) }), false, 'not for older accounts');
  assert.equal(guide.shouldShow(db, { ...u, guideDismissedAt: iso() }), false, 'hidden for good');
  for (let i = 0; i < 3; i++) db.matches.push({ id: 'mat_g' + i, status: 'settled', creatorId: u.id, creatorPlayerIds: [u.id], joinerPlayerIds: [] });
  store.discardUncommitted();
  assert.equal(guide.shouldShow(db, u), false, 'not after 3 finished matches');
}

// 9. Small marks are written after a short delay in one save, with the next real save instead if
// one comes first, and on shutdown at once.
{
  const box = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-rb-'));
  fs.cpSync(path.join(__dirname, '..', 'lib'), path.join(box, 'lib'), { recursive: true });
  fs.mkdirSync(path.join(box, 'data'));
  const script = `
    process.env.PF_QUIET_SECURITY_LOG='1';
    const fs=require('fs'),path=require('path'),store=require('./lib/store');
    const db=store.loadDb(); db.settings.mark='a'; store.saveDb(db);
    const before=store.saveStats().recent;
    db.settings.mark='b'; store.saveSoon(1500); store.saveSoon(1500); store.saveSoon(60000);
    const onDisk=()=>JSON.parse(fs.readFileSync(path.join('data','db.json'),'utf8')).settings.mark;
    const early=onDisk();
    setTimeout(()=>{ const late=onDisk(); const saves=store.saveStats().recent-before;
      db.settings.mark='c'; store.saveSoon(); store.flushSaveSoon().then(()=>{
        const flushed=onDisk(); const s0=store.saveStats().recent;
        db.settings.mark='d'; store.saveSoon(300); store.saveDb(db);
        setTimeout(()=>{ process.stdout.write(JSON.stringify({early,late,saves,flushed,extraAfterRealSave:store.saveStats().recent-s0-1})); }, 700); }); }, 2600);`;
  const out = JSON.parse(execFileSync(process.execPath, ['-e', script], { cwd: box, env: { ...process.env, NODE_ENV: 'test' } }).toString());
  fs.rmSync(box, { recursive: true, force: true });
  assert.equal(out.early, 'a', 'not written at once');
  assert.equal(out.late, 'b', 'written after the shortest delay asked for');
  assert.equal(out.saves, 1, 'three marks, one save');
  assert.equal(out.flushed, 'c', 'flushed at shutdown');
  assert.equal(out.extraAfterRealSave, 0, 'a real save also writes the waiting marks (no second save)');
}

// 10. Speed: the lookups stay fast on a big site (synthetic: 50 000 players).
{
  const db = defaultDb();
  for (let i = 0; i < 50000; i++) db.users.push({ id: 'usr_b' + i, username: 'B' + i });
  for (let i = 0; i < 200000; i++) db.ledger.push({ id: 'l' + i, userId: 'usr_b' + (i % 50000), amountCents: 1, type: 'test_credit' });
  for (let i = 0; i < 150000; i++) db.notifications.push({ id: 'n' + i, userId: 'usr_b' + (i % 50000), createdAt: iso() });
  store.balanceOf(db, 'usr_b1'); store.notificationsOf(db, 'usr_b1'); store.userById(db, 'usr_b1');
  const t = process.hrtime.bigint();
  for (let i = 0; i < 10000; i++) { store.balanceOf(db, 'usr_b' + i); store.notificationsOf(db, 'usr_b' + i); store.userById(db, 'usr_b' + i); }
  const ms = Number(process.hrtime.bigint() - t) / 1e6;
  assert.ok(ms < 500, '10 000 lookups of each kind take ' + Math.round(ms) + ' ms');
}

// 11. While actions are queued, new connections are still taken in (Node takes one per turn of its
// event loop; serialize gives it more turns between actions). 40 visitors connect while 20 slow
// actions are queued: all are taken in within two actions of the first one arriving.
{
  const out = JSON.parse(execFileSync(process.execPath, ['-e', `
    const http=require('http'),security=require(${JSON.stringify(path.join(__dirname, '..', 'lib', 'security.js'))});
    const busy=(ms)=>{const end=Date.now()+ms;while(Date.now()<end);};
    let accepted=0,actionsDone=0,acceptedAtAction=null,firstAtAction=null;
    const server=http.createServer((req,res)=>{ if(req.url==='/act') security.serialize(()=>{busy(150);actionsDone++;res.end('ok');}); else res.end('ok'); });
    server.on('connection',(s)=>{ security.trackConnection(s,1000); accepted++; if(accepted===21) firstAtAction=actionsDone; if(accepted===60) acceptedAtAction=actionsDone; });
    server.listen(0,()=>{ const port=server.address().port; const net=require('net');
      for(let i=0;i<20;i++) http.get({port,path:'/act',agent:false},(r)=>r.resume());
      setTimeout(()=>{ const { spawn }=require('child_process');
        const c=spawn(process.execPath,['-e','const net=require("net");for(let i=0;i<40;i++){const s=net.connect('+port+');s.on("error",()=>{});}setTimeout(()=>process.exit(0),4000);']);
        c.on('exit',()=>{ process.stdout.write(JSON.stringify({accepted,firstAtAction,acceptedAtAction,actionsDone})); process.exit(0); });
      },50); });
  `]).toString());
  assert.equal(out.accepted, 60, 'every connection was taken in: ' + JSON.stringify(out));
  assert.ok(out.firstAtAction !== null && out.firstAtAction < 18, 'the visitors arrived while actions were still queued: ' + JSON.stringify(out));
  assert.ok(out.acceptedAtAction !== null && out.acceptedAtAction - out.firstAtAction <= 2, 'the 40 visitors were taken in within two queued actions, not one per action: ' + JSON.stringify(out));
}

// Notifications are deleted for good after 24 hours (server tick, at most once a minute).
{
  const t = Date.now(), H = 3600000;
  const db = { notifications: [{ id: 'ntf_old', createdAt: new Date(t - 25 * H).toISOString() }, { id: 'ntf_new', createdAt: new Date(t - 23 * H).toISOString() }, { id: 'ntf_now', createdAt: new Date(t).toISOString() }] };
  assert.equal(store.pruneNotifications(db, t), true, 'something was deleted');
  assert.deepEqual(db.notifications.map((n) => n.id), ['ntf_new', 'ntf_now'], 'only notifications older than 24 hours go');
  db.notifications.unshift({ id: 'ntf_old2', createdAt: new Date(t - 30 * H).toISOString() });
  assert.equal(store.pruneNotifications(db, t + 30000), false, 'runs at most once a minute');
  assert.equal(store.pruneNotifications(db, t + 61000), true);
  assert.deepEqual(db.notifications.map((n) => n.id), ['ntf_new', 'ntf_now']);
  assert.equal(store.pruneNotifications(db, t + 122000), false, 'nothing left to delete');
}

console.log('TokenBlox Release B smoke tests passed');
