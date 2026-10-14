'use strict';
// Test-only preload (node -r ./scripts/perf/fail-writes.js server.js): while data/FAIL_WRITES
// exists, writing the database's temporary file fails the way a full disk does (ENOSPC), so the
// tests can check that nothing unsaved is ever reported as done. Never loaded by the site itself.
const fs = require('fs');
const path = require('path');
const flag = path.join(process.cwd(), 'data', 'FAIL_WRITES');
const original = fs.writeFileSync;
fs.writeFileSync = function (target, ...rest) {
  if (typeof target === 'number' && fs.existsSync(flag)) throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
  return original.call(this, target, ...rest);
};
// While data/SLOW_WRITES exists, putting the new database file in place takes 400 ms longer (a
// slow disk), so a test can see what a reader is given while a write is still under way.
const slow = path.join(process.cwd(), 'data', 'SLOW_WRITES');
const rename = fs.renameSync;
fs.renameSync = function (from, to, ...rest) {
  if (String(to).endsWith('db.json') && fs.existsSync(slow)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400);
  return rename.call(this, from, to, ...rest);
};
// While data/SLOW_ACTIONS exists, every save an action makes takes 25 ms longer (busy handlers),
// so several actions are queued while earlier ones wait for their shared write.
const slowActions = path.join(process.cwd(), 'data', 'SLOW_ACTIONS');
const store = require(path.join(process.cwd(), 'lib', 'store.js'));
const saveDb = store.saveDb;
store.saveDb = function (...args) {
  const r = saveDb.apply(this, args);
  if (fs.existsSync(slowActions)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
  return r;
};
