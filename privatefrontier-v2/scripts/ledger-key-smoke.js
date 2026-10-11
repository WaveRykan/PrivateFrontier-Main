'use strict';
// Ledger seal key at start-up. Before this fix, a start without LEDGER_SECRET sealed the
// existing transactions with a temporary key, switched to data/ledger.key afterwards, and
// then reported every older transaction as "changed outside TokenBlox" (and paused Token
// actions). These tests boot the real server.js in throw-away folders; data/ is never used.
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');

delete process.env.LEDGER_SECRET;
process.env.PF_QUIET_SECURITY_LOG = '1';
const APP = path.join(__dirname, '..');
const boxes = [];
const children = new Set();
process.on('exit', () => {
  for (const c of children) try { c.kill(); } catch {}
  for (const b of boxes) { try { fs.unlinkSync(path.join(b, 'node_modules')); } catch {} fs.rmSync(b, { recursive: true, force: true }); }
});

function makeBox() {
  const box = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-ledger-key-'));
  boxes.push(box);
  for (const item of ['server.js', 'package.json', 'lib', 'public']) fs.cpSync(path.join(APP, item), path.join(box, item), { recursive: true });
  fs.mkdirSync(path.join(box, 'data'));
  fs.symlinkSync(path.join(APP, 'node_modules'), path.join(box, 'node_modules'), 'junction');
  // Existing data with many transactions and no seals yet (as before Piece 11).
  const seeded = require(path.join(APP, 'preview', 'seed.js'))(box);
  return { box, ...seeded, dbFile: path.join(box, 'data', 'db.json'), keyFile: path.join(box, 'data', 'ledger.key') };
}

const readDb = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function request(port, method, pathname, { cookie, form } = {}) {
  return new Promise((resolve, reject) => {
    const body = form ? new URLSearchParams(form).toString() : null;
    const req = http.request({ host: '127.0.0.1', port, method, path: pathname, headers: { ...(cookie ? { cookie: 'pf_session=' + cookie } : {}), ...(body ? { 'content-type': 'application/x-www-form-urlencoded', 'content-length': Buffer.byteLength(body) } : {}) } }, (res) => {
      let text = ''; res.setEncoding('utf8'); res.on('data', (c) => { text += c; }); res.on('end', () => resolve({ status: res.statusCode, location: res.headers.location || '', body: text }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

// Starts server.js without LEDGER_SECRET, then runs the owner's "Run the Token check now"
// (Admin -> Security), which saves the result, and returns the saved database.
async function boot(box, dbFile, ownerCookie) {
  const port = 4300 + Math.floor(Math.random() * 600);
  const child = spawn(process.execPath, ['server.js'], { cwd: box, stdio: 'ignore', env: { PATH: process.env.PATH, PORT: String(port), NODE_ENV: 'development', PF_QUIET_SECURITY_LOG: '1' } });
  children.add(child);
  let up = false;
  for (let i = 0; i < 80 && !up; i++) {
    await wait(250);
    try { up = (await request(port, 'GET', '/login')).status === 200; } catch {}
  }
  if (!up) throw new Error('the server did not start');
  const check = await request(port, 'POST', '/admin/security/check', { cookie: ownerCookie, form: {} });
  return { port, child, db: readDb(dbFile), check: decodeURIComponent(check.location) };
}
async function stop(child) {
  children.delete(child);
  child.kill();
  await new Promise((r) => (child.exitCode !== null ? r() : child.once('exit', r)));
}

// The same HMAC the website uses, so tests can check seals with a given key.
function verifyWith(key, ledger) {
  for (let i = 0; i < ledger.length; i++) {
    const e = ledger[i];
    const prev = i ? ledger[i - 1].seal : '';
    // Seal v2 (entries with funding classes) covers every field except the seal, in key order.
    const canonical = () => { const o = {}; for (const k of Object.keys(e).filter((k) => k !== 'seal' && e[k] !== undefined).sort()) o[k] = e[k]; return JSON.stringify(o); };
    const expect = e.sealV === 2
      ? crypto.createHmac('sha256', key).update('v2|' + prev + '|' + canonical()).digest('hex').slice(0, 32)
      : crypto.createHmac('sha256', key).update([prev, e.id, e.userId || '', Number(e.amountCents || 0), e.type || '', e.matchId || '', e.tournamentId || '', e.createdAt || ''].join('|')).digest('hex').slice(0, 32);
    if (e.seal !== expect) return i;
  }
  return -1;
}

async function firstStartAndRestart() {
  const { box, db, sessions, ids, dbFile, keyFile } = makeBox();
  assert.ok(db.ledger.length > 20 && db.ledger.every((e) => !e.seal), 'the existing ledger starts unsealed');
  fs.writeFileSync(dbFile, JSON.stringify(db));

  // 1. First start without LEDGER_SECRET, on existing transactions.
  let run = await boot(box, dbFile, sessions.admin);
  let after = run.db;
  assert.match(run.check, /every Token is accounted for/, 'first check is clean: ' + run.check);
  assert.ok(fs.existsSync(keyFile), 'the permanent key file is created');
  const key = fs.readFileSync(keyFile, 'utf8').trim();
  assert.ok(key.length >= 32);
  assert.ok(after.ledgerSeal, 'the ledger was sealed once');
  assert.ok(after.ledger.every((e) => e.seal), 'every existing transaction is sealed');
  assert.equal(verifyWith(key, after.ledger), -1, 'all seals were made with the permanent key');
  assert.ok(!(after.securityEvents || []).some((e) => e.type === 'ledger_tampered'), 'no false tampering report');
  assert.ok(!(after.securityState.lastIssues || []).some((i) => i.key === 'ledger_tampered'));
  assert.equal(after.settings.maintenance.transactions, false, 'Token actions keep running');
  const firstSeals = after.ledger.map((e) => e.seal);

  // 2. Restart: same key, seals untouched, still clean.
  await stop(run.child);
  run = await boot(box, dbFile, sessions.admin);
  after = run.db;
  assert.match(run.check, /every Token is accounted for/, 'check after restart is clean: ' + run.check);
  assert.equal(fs.readFileSync(keyFile, 'utf8').trim(), key, 'the key file is kept across restarts');
  assert.deepEqual(after.ledger.slice(0, firstSeals.length).map((e) => e.seal), firstSeals, 'a restart never re-seals');
  assert.ok(!(after.securityEvents || []).some((e) => e.type === 'ledger_tampered'));

  // 3. A new transaction after the restart chains onto the old ones and checks out.
  // Removing legacy Tokens needs a fresh two-step code: set one up for the owner first.
  const mfa = require(path.join(APP, 'lib', 'mfa.js'));
  const setup = await request(run.port, 'POST', '/admin/finance/mfa/start', { cookie: sessions.admin, form: {} });
  const secret = ((setup.body.match(/fin-secret"><code>([A-Z2-7 ]+)<\/code>/) || [])[1] || '').replace(/\s+/g, '');
  assert.ok(secret, 'two-step setup shows the key');
  assert.equal((await request(run.port, 'POST', '/admin/finance/mfa/confirm', { cookie: sessions.admin, form: { code: mfa.codeAt(secret, mfa.stepAt()) } })).status, 200);
  const adj = await request(run.port, 'POST', '/admin/users/' + ids.vortex.id + '/tokens', { cookie: sessions.admin, form: { amountTokens: '-2', reason: 'Ledger key restart test', returnTo: '/admin/players' } });
  assert.equal(adj.status, 303);
  const checked = await request(run.port, 'POST', '/admin/security/check', { cookie: sessions.admin, form: {} });
  assert.match(checked.location, /every%20Token%20is%20accounted%20for/, 'the owner check is clean: ' + checked.location);
  after = readDb(dbFile);
  assert.ok(after.ledger.some((e) => e.note === 'Ledger key restart test' && e.seal));
  assert.equal(verifyWith(key, after.ledger), -1);
  assert.ok(!(after.securityEvents || []).some((e) => e.type === 'ledger_tampered'));
  await stop(run.child);
}

// A ledger already damaged by the old bug (sealed with a key nobody has) stays flagged:
// nothing re-seals, accepts or repairs it, and paused Token actions stay paused.
async function damagedLedgerIsLeftAlone() {
  const { box, db, sessions, dbFile } = makeBox();
  const lostKey = crypto.randomBytes(32).toString('hex');
  for (let i = 0; i < db.ledger.length; i++) {
    const e = db.ledger[i];
    e.seal = crypto.createHmac('sha256', lostKey).update([i ? db.ledger[i - 1].seal : '', e.id, e.userId || '', Number(e.amountCents || 0), e.type || '', e.matchId || '', e.tournamentId || '', e.createdAt || ''].join('|')).digest('hex').slice(0, 32);
  }
  db.ledgerSeal = { version: 1, sealedAt: new Date(Date.now() - 3600000).toISOString(), entriesAtStart: db.ledger.length };
  db.settings.maintenance = { ...(db.settings.maintenance || {}), transactions: true };
  fs.writeFileSync(dbFile, JSON.stringify(db));
  const before = db.ledger.map((e) => e.seal);
  const run = await boot(box, dbFile, sessions.admin);
  const after = run.db;
  await stop(run.child);
  assert.deepEqual(after.ledger.map((e) => e.seal), before, 'existing seals are never rewritten');
  assert.ok((after.securityState.lastIssues || []).some((i) => i.key === 'ledger_tampered'), 'the problem is still reported');
  assert.equal(after.settings.maintenance.transactions, true, 'Token actions stay paused');
}

// Without any permanent key (no LEDGER_SECRET, key file not in use) nothing is sealed or
// marked as sealed, and the checker says the key is missing instead of "changed".
function noPermanentKey() {
  const box = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-ledger-nokey-'));
  boxes.push(box);
  for (const item of ['lib', 'package.json']) fs.cpSync(path.join(APP, item), path.join(box, item), { recursive: true });
  const store = require(path.join(box, 'lib', 'store.js'));
  const security = require(path.join(box, 'lib', 'security.js'));
  assert.equal(security.hasPermanentKey(), false);
  const db = store.normalizeDb(store.defaultDb());
  db.users.push({ id: 'usr_k1', username: 'KeyTest', createdAt: new Date().toISOString() });
  const e = store.appendLedger(db, { legacySeed: true, userId: 'usr_k1', amountCents: 500, type: 'test_credit' });
  assert.equal(e.seal, undefined, 'no seal without a permanent key');
  assert.equal(db.ledgerSeal, undefined, 'the ledger is not marked as sealed');
  const issues = security.integrityCheck(db).map((i) => i.key);
  assert.ok(issues.includes('ledger_key_unavailable'));
  assert.ok(!issues.includes('ledger_tampered'));
  assert.ok(!fs.existsSync(path.join(box, 'data', 'ledger.key')), 'tools and tests never create a key file');
}

// data/ledger.head only moves forward along the same chain. db.json swapped for an older copy
// (to undo spending) stays reported after any number of ordinary saves, recorded once, with the
// automatic pause; a deliberate reset (Accept ledger) clears the head and starts a fresh one.
function swappedLedgerStaysReported() {
  const box = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-ledger-head-'));
  boxes.push(box);
  for (const item of ['lib', 'package.json']) fs.cpSync(path.join(APP, item), path.join(box, item), { recursive: true });
  fs.symlinkSync(path.join(APP, 'node_modules'), path.join(box, 'node_modules'), 'junction');
  const store = require(path.join(box, 'lib', 'store.js'));
  const security = require(path.join(box, 'lib', 'security.js'));
  security.useKeyFile(); // as server.js does
  const dbFile = path.join(box, 'data', 'db.json');
  const touch = () => { const t = new Date(Date.now() + 2000); fs.utimesSync(dbFile, t, t); };
  const tamperEvents = (d) => (d.securityEvents || []).filter((e) => e.type === 'ledger_tampered').length;
  let db = store.loadDb();
  db.users.push({ id: 'usr_h1', username: 'HeadTest', discordId: '100000000000000777', createdAt: new Date().toISOString() });
  store.saveDb(db);
  db = store.loadDb();
  store.appendLedger(db, { legacySeed: true, userId: 'usr_h1', amountCents: 10000, type: 'test_credit' });
  store.saveDb(db);
  const older = fs.readFileSync(dbFile, 'utf8');
  db = store.loadDb();
  store.appendLedger(db, { legacySeed: true, userId: 'usr_h1', amountCents: -6000, type: 'match_lock', matchId: 'mat_head' });
  store.saveDb(db);
  const head = security.readLedgerHead();
  assert.equal(head.count, 2, 'ordinary saves move the head forward');
  // The swap, then an ordinary save (a "last seen" mark, any player action) before any check.
  fs.writeFileSync(dbFile, older); touch();
  db = store.loadDb();
  assert.equal(store.userBalance(db, 'usr_h1'), 10000);
  store.saveDb(db);
  assert.deepEqual(security.readLedgerHead(), head, 'the head is not moved back to the older ledger');
  db = store.loadDb();
  assert.equal(tamperEvents(db), 1, 'recorded as ledger_tampered in that save');
  assert.equal(db.settings.maintenance.transactions, true, 'Token actions are paused');
  assert.ok((db.securityState.lastIssues || []).some((i) => i.key === 'ledger_tampered'));
  assert.ok(security.integrityCheck(db).some((i) => i.key === 'ledger_tampered'), 'the integrity check keeps reporting it');
  store.saveDb(db); security.runIntegrity(db); store.saveDb(db);
  assert.equal(tamperEvents(store.loadDb()), 1, 'reported once, not on every save');
  // The owner accepts the ledger as it is: a deliberate reset clears the head.
  db = store.loadDb();
  security.resealLedger(db);
  store.saveDb(db);
  assert.equal(security.readLedgerHead().count, 1);
  assert.ok(!security.integrityCheck(store.loadDb()).some((i) => i.key === 'ledger_tampered'), 'clean after the owner accepted it');
}

// An unreadable db.json restored automatically from a backup is a deliberate reset too: the owner
// gets db_restored, but no false "ledger looks edited" and no automatic pause.
async function autoRestoreIsNotTampering() {
  const { box, db, sessions, ids, dbFile } = makeBox();
  fs.writeFileSync(dbFile, JSON.stringify(db));
  let run = await boot(box, dbFile, sessions.admin);
  const backups = path.join(box, 'data', 'backups');
  for (let i = 0; i < 60 && !(fs.existsSync(backups) && fs.readdirSync(backups).length); i++) await wait(250); // start-up backup, 3 s after start
  assert.ok(fs.readdirSync(backups).length, 'a backup was made');
  await stop(run.child);
  // Activity after the backup, saved by TokenBlox: the head moves past the backup's ledger.
  const store = require(path.join(box, 'lib', 'store.js'));
  const security = require(path.join(box, 'lib', 'security.js'));
  security.useKeyFile();
  const live = store.loadDb();
  store.appendLedger(live, { legacySeed: true, userId: ids.vortex.id, amountCents: -100, type: 'match_lock', matchId: 'mat_after_backup' });
  store.appendLedger(live, { legacySeed: true, userId: ids.vortex.id, amountCents: 100, type: 'match_refund', matchId: 'mat_after_backup' });
  store.saveDb(live);
  const lengthBefore = live.ledger.length;
  assert.equal(security.readLedgerHead().count, lengthBefore);
  fs.writeFileSync(dbFile, '{"users": [ broken');
  run = await boot(box, dbFile, sessions.admin);
  assert.match(run.check, /every Token is accounted for/, 'the owner check after the restore is clean: ' + run.check);
  for (let i = 0; i < 40 && !(readDb(dbFile).securityEvents || []).some((e) => e.type === 'db_restored'); i++) await wait(250);
  await stop(run.child);
  const after = readDb(dbFile);
  assert.ok(after.ledger.length < lengthBefore, 'the older ledger from the backup is in use');
  assert.ok((after.securityEvents || []).some((e) => e.type === 'db_restored'), 'the owner is told about the restore');
  assert.ok(!(after.securityEvents || []).some((e) => ['ledger_tampered', 'transactions_paused'].includes(e.type)), 'no false tampering report');
  assert.ok(!(after.securityState.lastIssues || []).some((i) => i.key === 'ledger_tampered'));
  assert.equal(after.settings.maintenance.transactions, false, 'Token actions are not paused automatically');
  assert.equal(security.readLedgerHead().count, after.ledger.length, 'a fresh head follows the restored ledger');
}

(async () => {
  noPermanentKey();
  swappedLedgerStaysReported();
  await firstStartAndRestart();
  await damagedLedgerIsLeftAlone();
  await autoRestoreIsNotTampering();
  console.log('TokenBlox ledger key start-up tests passed');
})().catch((err) => {
  console.error(err);
  process.exitCode = 1;
  for (const c of children) try { c.kill(); } catch {}
});
