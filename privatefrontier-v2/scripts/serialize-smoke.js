'use strict';
// The one-at-a-time lock (security.serialize) lets the next action run when one holds it for
// longer than its time limit, so a stuck action never freezes the site. Before the October 2026
// audit the stuck action kept running next to the following one on the same in-memory database:
// the next action saved the stuck one's half-made changes, and the stuck one later saved over
// the next one's. Now a stopped action's unsaved changes are dropped before the next action
// starts, and it can no longer load or save. Runs on a throw-away copy (data/ is never used).
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('node:assert/strict');

const APP = path.join(__dirname, '..');
const box = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-serialize-'));
process.on('exit', () => { try { fs.unlinkSync(path.join(box, 'node_modules')); } catch {} fs.rmSync(box, { recursive: true, force: true }); });
for (const item of ['package.json', 'lib']) fs.cpSync(path.join(APP, item), path.join(box, item), { recursive: true });
fs.mkdirSync(path.join(box, 'data'));
fs.symlinkSync(path.join(APP, 'node_modules'), path.join(box, 'node_modules'), 'junction');
process.env.LEDGER_SECRET = process.env.LEDGER_SECRET || 'serialize-smoke-ledger-secret-0123456789';
const { db } = require(path.join(APP, 'preview', 'seed.js'))(box);
const store = require(path.join(box, 'lib', 'store.js'));
assert.ok(path.resolve(store.DB_FILE).startsWith(box + path.sep), 'the test only writes inside its throw-away folder');
fs.writeFileSync(store.DB_FILE, JSON.stringify(db));
const security = require(path.join(box, 'lib', 'security.js'));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
// A custom display name (normalizeDb keeps it: displayNameChangedAt marks it as the player's own).
const rename = (live, id, name) => { const u = live.users.find((x) => x.id === id); u.displayName = name; u.displayNameChangedAt = new Date().toISOString(); };
const onDisk = () => JSON.parse(fs.readFileSync(store.DB_FILE, 'utf8'));
let checks = 0;
const check = (ok, text) => { checks++; assert.ok(ok, text); };

(async () => {
  const quietErr = console.error; console.error = () => {};
  const slowId = db.users[0].id, nextId = db.users[1].id;
  let slowError = null;
  // A: changes a player, then waits on something slow (over the 150 ms limit), then changes and
  // saves more. B: queued behind it, changes another player and saves.
  const slow = security.serialize(async () => {
    const live = store.loadDb();
    rename(live, slowId, 'Half done');
    await wait(400);
    try {
      rename(live, slowId, 'Done late');
      rename(live, nextId, 'Overwritten by the slow one');
      store.saveDb(live);
    } catch (err) { slowError = err; }
    try { store.loadDb(); } catch (err) { slowError = slowError || err; }
  }, 150);
  const next = security.serialize(async () => {
    const live = store.loadDb();
    rename(live, nextId, 'Saved by the next one');
    store.saveDb(live);
  });
  await Promise.allSettled([slow, next]);
  await wait(600);
  console.error = quietErr;

  const saved = onDisk();
  const slowUser = saved.users.find((u) => u.id === slowId), nextUser = saved.users.find((u) => u.id === nextId);
  check(slowUser.displayName !== 'Half done', 'the next action must not save the stopped action\'s half-made change');
  check(slowUser.displayName !== 'Done late', 'a stopped action must not save after the next action ran');
  check(nextUser.displayName === 'Saved by the next one', 'the next action\'s change must survive: ' + nextUser.displayName);
  check(slowError && slowError.code === 'ACTION_ABANDONED', 'the stopped action is told it was stopped (its later load/save are refused)');
  check(security.abandonedCount() === 1, 'the stopped action is counted (internal /healthz stoppedActions)');

  // A slow action that finishes within the limit is untouched, and the lock still runs actions
  // strictly one after another.
  const order = [];
  await Promise.all([
    security.serialize(async () => { order.push('a1'); await wait(50); const live = store.loadDb(); rename(live, slowId, 'In time'); store.saveDb(live); order.push('a2'); }, 1000),
    security.serialize(async () => { order.push('b'); })
  ]);
  check(order.join(',') === 'a1,a2,b', 'actions within the limit still run one at a time: ' + order.join(','));
  check(onDisk().users.find((u) => u.id === slowId).displayName === 'In time', 'an action within the limit saves normally');
  // Outside any action (page views) loading and saving work as before.
  const live = store.loadDb(); rename(live, nextId, 'Outside'); store.saveDb(live);
  check(onDisk().users.find((u) => u.id === nextId).displayName === 'Outside', 'loading and saving outside an action is unchanged');

  // A failed action has its half-made changes dropped by the lock itself, whoever queued it (the
  // payout job and provider syncs too, not only requests), so the next save cannot store them.
  console.error = () => {};
  await security.serialize(async () => { const live = store.loadDb(); rename(live, slowId, 'Half of a failed job'); throw new Error('job failed'); }).catch(() => {});
  await security.serialize(async () => { const live = store.loadDb(); rename(live, nextId, 'After the failed job'); store.saveDb(live); });
  console.error = quietErr;
  check(onDisk().users.find((u) => u.id === slowId).displayName === 'In time', 'a failed action\'s half-made change is not saved by the next action');
  check(onDisk().users.find((u) => u.id === nextId).displayName === 'After the failed job', 'the next action saves normally after a failed one');
  // onAbandon (how a request answers its visitor) runs only for a stopped action.
  let stoppedCalls = 0, inTimeCalls = 0;
  console.error = () => {};
  await security.serialize(async () => { await wait(300); }, 100, () => { stoppedCalls++; });
  await security.serialize(async () => {}, 1000, () => { inTimeCalls++; });
  await wait(300);
  console.error = quietErr;
  check(stoppedCalls === 1 && inTimeCalls === 0, 'onAbandon runs once, only for the stopped action: ' + stoppedCalls + '/' + inTimeCalls);

  // Over HTTP: a stopped request is answered at once (503, "took too long"), also when it had
  // already started its answer, and the request queued behind it still saves. Before the fix the
  // visitor waited until the connection timed out (60 s) and got no answer at all.
  const H = require('./perf/harness.js');
  const web = H.sandbox('pf-serialize-http-');
  const seeded = require(path.join(APP, 'preview', 'seed.js'))(web.dir);
  fs.writeFileSync(web.dbFile, JSON.stringify(seeded.db));
  const port = H.randomPort();
  const server = await H.startServer(web.dir, port, { SLOW_HOOK_LIMIT_MS: '300', PF_TEST_NO_COOLDOWNS: '1' }, ['-r', path.join(__dirname, 'helpers', 'slow-action-hook.js'), 'server.js']);
  try {
    const req = H.client(port, { timeoutMs: 20000 });
    const [a, b] = seeded.db.users.map((u) => u.id);
    const nameOnDisk = (id) => JSON.parse(fs.readFileSync(web.dbFile, 'utf8')).users.find((u) => u.id === id).displayName;
    const stuck = req('POST', '/__test/slow?user=' + a + '&name=Stuck&ms=1500', null, { go: '1' });
    await wait(50);
    const queued = await req('POST', '/__test/fast?user=' + b + '&name=Queued', null, { go: '1' });
    const answer = await stuck;
    check(answer.status === 503 && /took too long/.test(answer.body), 'a stopped request gets the 503 "took too long" page: ' + answer.status + ' ' + (answer.error || ''));
    check(answer.ms < 1200, 'it is answered when it is stopped, not when the connection times out: ' + Math.round(answer.ms) + ' ms');
    check(queued.status === 200, 'the request queued behind it runs: ' + queued.status);
    const started = await req('POST', '/__test/slow?user=' + a + '&name=Stuck2&ms=1500&headers=1', null, { go: '1' });
    check(started.status === 200 && started.ms < 1200, 'one that already began its answer is closed when stopped: ' + started.status + ' after ' + Math.round(started.ms) + ' ms');
    await wait(1700);
    check(!/Stuck/.test(nameOnDisk(a)), 'nothing a stopped request changed is saved: ' + nameOnDisk(a));
    check(nameOnDisk(b) === 'Queued', 'the queued request\'s change is saved');
  } finally {
    await H.stopServer(server);
    web.cleanup();
  }
  console.log(`TokenBlox one-at-a-time lock tests passed (${checks} checks)`);
})().catch((err) => { console.error(err); process.exit(1); });
