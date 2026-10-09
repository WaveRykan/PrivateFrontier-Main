'use strict';
// Release B2-0 tests that need no database (the PostgreSQL ones are in appstore-pg-smoke.js):
//  1. row conversion round trip is byte-exact on the preview data, synthetic players and random
//     data with awkward values; money-owned keys are never converted;
//  2. data containing the reserved placeholder keys is refused;
//  3. the change tracker marks every kind of write the site's code uses, ignores per-request
//     helpers, keeps the raw data free of proxies, and rolls back exactly;
//  4. each known blind spot is shown to be CAUGHT by the shadow verifier (so the shadow test
//     suite would report it), and shared objects are reported;
//  5. the cost of reading through the tracker is measured (B2-0 performance gate input).
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const util = require('util');
process.env.PF_QUIET_SECURITY_LOG = '1';
process.env.LEDGER_SECRET = process.env.LEDGER_SECRET || 'appstore-smoke-' + crypto.randomBytes(6).toString('hex');

const R = require('../lib/appStore/rows');
const T = require('../lib/appStore/tracker');
const H = require('./perf/harness');
const { randomDb } = require('./helpers/appstoreData');

const exact = (db, label) => {
  const sets = R.toRowSets(db);
  const back = R.fromRowSets(sets, R.financePart(db));
  assert.equal(JSON.stringify(back), JSON.stringify(db), label + ': rebuilt data is byte-identical');
  for (const c of sets.collections) if (c.kind === 'finance') {
    const all = JSON.stringify([...sets.meta, ...sets.records, ...Object.values(sets.tables).flat()].map((r) => r.data));
    assert.ok(!all.includes('"' + c.key + '":'), label + ': money key ' + c.key + ' is never stored by the app store') ;
  }
  return sets;
};

// ---- 1. round trips ----
let preview;
{
  const box = H.sandbox('pf-as-');
  try {
    const { db } = require('../preview/seed.js')(box.dir);
    preview = require(path.join(box.dir, 'lib', 'store.js')).normalizeDb(db);
    const sets = exact(preview, 'preview data');
    assert.ok(sets.tables.users.length > 0 && sets.children.match_events.length > 0 && sets.children.support_messages.length > 0, 'preview data exercises the child tables');
    const synth = require('./perf/synth')(box.dir, 2000).db;
    exact(require(path.join(box.dir, 'lib', 'store.js')).normalizeDb(synth), '2 000 synthetic players');
  } finally { box.cleanup(); }
}
for (let seed = 1; seed <= 40; seed++) {
  const db = randomDb(seed);
  const sets = exact(db, 'random data #' + seed);
  assert.equal(sets.collections.find((c) => c.key === 'bannedIps').kind, 'meta', 'a list without ids is kept whole');
  assert.equal(sets.collections.find((c) => c.key === 'playerMarkers').kind, 'meta', 'a list with duplicate ids is kept whole');
  // Without the money source the money keys are left out, and settings keep only app keys.
  const noMoney = R.fromRowSets(sets, {});
  assert.ok(!('ledger' in noMoney) && !('finance' in noMoney) && !('giftCards' in noMoney) && !('finance' in noMoney.settings) && !('countries' in noMoney.settings), 'no money data comes out of the app store alone');
  assert.deepEqual(Object.keys(noMoney.settings), ['regions', 'games', 'deep'], 'app settings keep their order without the money keys');
}

// ---- 2. reserved keys ----
for (const bad of [{ users: [{ id: 'u', x: { __appstoreChild: 'events' } }] }, { settings: { a: { __appstoreFinance: 'finance' } } }, { matches: [{ id: 'm', events: [{ __appstoreChild: 1 }] }] }]) {
  assert.throws(() => R.toRowSets(bad), (e) => e.code === 'RESERVED_KEY', 'reserved keys are refused: ' + JSON.stringify(bad));
}

// ---- 3. tracker ----
function fresh() { return JSON.parse(JSON.stringify(preview)); }
const proxyFree = (raw) => { let bad = 0; const walk = (v) => { if (v && typeof v === 'object') { if (util.types.isProxy(v)) bad++; else for (const k of Object.keys(v)) walk(v[k]); } }; walk(raw); return bad; };
function check(label, mutate, expect = {}) {
  const raw = fresh();
  const t = T.createTracker(raw);
  const before = T.snapshot(raw);
  const textBefore = JSON.stringify(raw);
  mutate(t.db, raw);
  const marks = t.changes();
  const missed = T.verify(before, T.snapshot(raw), marks);
  assert.deepEqual(missed, [], label + ': nothing missed');
  assert.equal(proxyFree(raw), 0, label + ': the stored data holds no proxies');
  if (expect.records) for (const [c, ids] of Object.entries(expect.records)) for (const id of ids) assert.ok(marks.records.get(c)?.has(id), label + ': marks ' + c + '/' + id);
  if (expect.membership) for (const c of expect.membership) assert.ok(marks.membership.has(c), label + ': marks the ' + c + ' list');
  if (expect.meta) for (const k of expect.meta) assert.ok(marks.meta.has(k), label + ': marks ' + k);
  if (expect.nothing) assert.ok(!marks.records.size && !marks.membership.size && !marks.meta.size, label + ': marks nothing');
  t.rollback();
  if (expect.moneyChanged) {
    // Rollback covers what the app store owns; money data is restored by the finance path.
    const appOnly = (d) => JSON.stringify(R.fromRowSets(R.toRowSets(d), {}));
    assert.equal(appOnly(raw), appOnly(JSON.parse(textBefore)), label + ': rollback restores all app data exactly');
    assert.notEqual(JSON.stringify(raw), textBefore, label + ': money changes are left to the finance path');
  } else assert.equal(JSON.stringify(raw), textBefore, label + ': rollback restores everything exactly');
  return marks;
}
const u0 = preview.users[0].id, u1 = preview.users[1].id, m0 = preview.matches[0].id;
check('set a field', (db) => { db.users[0].displayName = 'New'; }, { records: { users: [u0] } });
check('deep nested set', (db) => { db.users[0].profileCosmetics = db.users[0].profileCosmetics || {}; db.users[0].profileCosmetics.deep = { a: { b: 1 } }; db.users[0].profileCosmetics.deep.a.b = 2; }, { records: { users: [u0] } });
check('delete a field', (db) => { delete db.users[0].createdAt; }, { records: { users: [u0] } });
check('array methods inside a record', (db) => { const e = db.matches[0].events; e.push({ type: 'x' }); e.unshift({ type: 'y' }); e.splice(1, 1); e.reverse(); e.sort((a, b) => String(a.type).localeCompare(String(b.type))); e.pop(); e.length = Math.min(e.length, 1); }, { records: { matches: [m0] } });
check('fill / copyWithin', (db) => { db.matches[0].events.push(1, 2, 3); db.matches[0].events.fill(0, 0, 1); db.matches[0].events.copyWithin(0, 1); }, { records: { matches: [m0] } });
check('Object.assign and spread back', (db) => { Object.assign(db.users[1], { a: 1, b: { c: 2 } }); db.users[1].copy = { ...db.users[1].b }; }, { records: { users: [u1] } });
check('enumerable defineProperty', (db) => { Object.defineProperty(db.users[0], 'flag', { value: true, enumerable: true, configurable: true, writable: true }); }, { records: { users: [u0] } });
check('per-request helpers are not changes', (db) => { Object.defineProperty(db.users[0], '_db', { value: db, enumerable: false, configurable: true, writable: true }); Object.defineProperty(db.users[0], 'recent', { get() { return db.notifications.slice(0, 2); }, enumerable: false, configurable: true }); void db.users[0].recent[0].title; assert.equal(db.users[0]._db, db, 'user._db gives the tracked database'); }, { nothing: true });
check('add a record (push)', (db) => { db.notifications.push({ id: 'ntf_new', userId: u0, title: 'x' }); db.notifications[db.notifications.length - 1].title = 'y'; }, { records: { notifications: ['ntf_new'] }, membership: ['notifications'] });
check('remove a record (splice)', (db) => { db.notifications.splice(0, 1); }, { membership: ['notifications'] });
check('replace a list (filter)', (db) => { db.sessions = db.sessions.filter((s, i) => i > 0); }, { membership: ['sessions'] });
check('replace a record in place', (db) => { db.users[0] = { ...db.users[0], replaced: true }; }, { records: { users: [u0] }, membership: ['users'] });
check('settings and scalars', (db) => { db.settings.regions.push('XX'); db.schemaVersion = 10; db.newTopKey = { a: 1 }; }, { meta: ['settings', 'schemaVersion', 'newTopKey'] });
check('find / filter / map results are tracked', (db) => { db.users.find((u) => u.id === u1).displayName = 'Z'; db.matches.filter((m) => m.id === m0).forEach((m) => { m.status = 'x'; }); for (const n of db.notifications.slice(0, 2)) n.readAt = 'now'; }, { records: { users: [u1], matches: [m0] } });
check('a record moved between two lists', (db) => { const m = db.matches.pop(); db.matches.unshift(m); }, { membership: ['matches'] });
check('money data is never tracked', (db, raw) => { db.ledger.push({ id: 'led_x', amountCents: 1 }); db.settings.finance = db.settings.finance || {}; raw.settings.finance.touched = true; db.finance.x = 1; }, { moneyChanged: true });
{
  // Money keys pass through untouched (raw objects), so the finance store's worker messages and
  // hashes keep working on plain data.
  const raw = fresh(); const t = T.createTracker(raw);
  assert.ok(!util.types.isProxy(t.db.ledger) && !util.types.isProxy(t.db.finance) && !util.types.isProxy(t.db.giftCards), 'ledger, finance and gift cards are plain');
  if (raw.settings.finance) assert.ok(!util.types.isProxy(t.db.settings.finance), 'settings.finance is plain');
  assert.doesNotThrow(() => structuredClone(t.db.ledger), 'money data can still be cloned/sent to a worker');
}

// ---- 4. blind spots: each is caught by the shadow verifier ----
{
  // (a) A raw object kept by the code from before it was added, written after the save.
  const raw = fresh(); const t = T.createTracker(raw);
  const obj = { id: 'ntf_kept', userId: u0, title: 'a' };
  t.db.notifications.push(obj); t.clear();
  const before = T.snapshot(raw);
  obj.title = 'changed through a kept raw reference';
  const missed = T.verify(before, T.snapshot(raw), t.changes());
  assert.equal(missed.length, 1, 'blind spot (a) is detected by the shadow verifier');
  assert.equal(missed[0].id, 'ntf_kept');
}
{
  // (b) An object shared by two records, written through the one it was reached by only.
  const raw = fresh(); const shared = { note: 1 }; raw.users[0].shared = shared; raw.users[1].shared = shared;
  const t = T.createTracker(raw); const before = T.snapshot(raw);
  t.db.users[0].shared.note = 2; // users[1] changes too, but was never reached
  const missed = T.verify(before, T.snapshot(raw), t.changes());
  assert.deepEqual(missed.map((m) => m.id), [u1], 'blind spot (b) is detected by the shadow verifier');
  // Once both records have been reached, the object is reported as shared and both are marked.
  const t2 = T.createTracker(raw); const b2 = T.snapshot(raw);
  void t2.db.users[1].shared.note; t2.db.users[0].shared.note = 3;
  assert.deepEqual(T.verify(b2, T.snapshot(raw), t2.changes()), [], 'reached through both: nothing missed');
  assert.equal(t2.aliases().length, 1, 'the shared object is reported');
}
{
  // (c) Writes to raw objects taken from money-owned parts (ledger/finance) are not tracked by
  // design: the app store never stores them (the finance store does).
  const raw = fresh(); const t = T.createTracker(raw); const before = T.snapshot(raw);
  t.db.ledger.push({ id: 'led_y' });
  assert.deepEqual(T.verify(before, T.snapshot(raw), t.changes()), [], 'money changes are outside the app store');
}
{
  // (d) Object.getOwnPropertyDescriptor(...).value hands out the raw value; a write through it is
  // not seen. The site's code does not do this (checked by search); the verifier catches it.
  const raw = fresh(); raw.users[0].connections = { ...(raw.users[0].connections || {}) };
  const t = T.createTracker(raw); const before = T.snapshot(raw);
  const rawConnections = Object.getOwnPropertyDescriptor(t.db.users[0], 'connections').value;
  rawConnections.__descriptorWrite = 1;
  assert.equal(T.verify(before, T.snapshot(raw), t.changes()).length, 1, 'blind spot (d) is detected by the shadow verifier');
}
{
  // (e) structuredClone() of a tracked record throws (proxies cannot be cloned). The site's code
  // does not clone records (checked by search); B2-1 code must clone `unwrap(record)`.
  const raw = fresh(); const t = T.createTracker(raw);
  assert.throws(() => structuredClone(t.db.users[0]), 'cloning a tracked record throws');
  assert.doesNotThrow(() => structuredClone(T.unwrap(t.db.users[0])), 'cloning the unwrapped record works');
}

{
  // (f) Objects that are not plain (Date, Map, Set, class instances) are not proxied: storing one
  // is seen, but changing it in place afterwards (date.setTime, map.set) is not. JSON keeps only
  // their text form, so the site never reads them back as such; the verifier catches the change.
  const raw = fresh(); const t = T.createTracker(raw);
  t.db.users[0].probeDate = new Date(0); t.clear();
  const before = T.snapshot(raw);
  t.db.users[0].probeDate.setTime(86400000);
  assert.equal(T.verify(before, T.snapshot(raw), t.changes()).length, 1, 'blind spot (f) is detected by the shadow verifier');
}

// ---- 5. read overhead (measured, input for the B2-0 performance gate) ----
let overhead;
{
  const box = H.sandbox('pf-as-perf-');
  try {
    const big = require('./perf/synth')(box.dir, 10000).db;
    const t = T.createTracker(big);
    const scan = (db) => { let n = 0; for (const u of db.users) { if (u.connections?.roblox?.connected) n++; n += (u.profileCosmetics?.avatar ? 1 : 0); } for (const m of db.matches) if (m.status === 'settled' && m.winnerId) n++; return n; };
    const time = (fn) => { const s = process.hrtime.bigint(); for (let i = 0; i < 20; i++) fn(); return Number(process.hrtime.bigint() - s) / 1e6 / 20; };
    scan(t.db); scan(big);
    const plain = time(() => scan(big)), tracked = time(() => scan(t.db));
    overhead = { players: big.users.length, matches: big.matches.length, plainMs: +plain.toFixed(2), trackedMs: +tracked.toFixed(2), factor: +(tracked / plain).toFixed(1) };
  } finally { box.cleanup(); }
}

console.log('TokenBlox app store tests passed (B2-0: round trips, reserved keys, tracker, rollback, blind spots); read overhead through the tracker: ' + JSON.stringify(overhead));
