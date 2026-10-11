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
  console.log(`TokenBlox one-at-a-time lock tests passed (${checks} checks)`);
})().catch((err) => { console.error(err); process.exit(1); });
