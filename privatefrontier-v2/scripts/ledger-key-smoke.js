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

// The key is never replaced: with sealed data and no key, no new key file is made (the check
// says to restore it); LEDGER_SECRET different from an existing data/ledger.key is reported.
function keyNeverReplaced() {
  const fresh = (prefix) => {
    const box = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    boxes.push(box);
    for (const item of ['lib', 'package.json']) fs.cpSync(path.join(APP, item), path.join(box, item), { recursive: true });
    fs.mkdirSync(path.join(box, 'data'));
    return box;
  };
  const box = fresh('pf-ledger-lost-');
  fs.writeFileSync(path.join(box, 'data', 'db.json'), JSON.stringify({ ledger: [{ id: 'tx_1', userId: 'usr_1', amountCents: 100, seal: 'abcdef0123456789abcdef0123456789' }] }));
  const security = require(path.join(box, 'lib', 'security.js'));
  security.useKeyFile();
  assert.equal(security.hasPermanentKey(), false, 'sealed data without its key: no key is made');
  assert.ok(!fs.existsSync(path.join(box, 'data', 'ledger.key')), 'no new key file is written');
  assert.equal(security.ledgerKeySource(), 'missing');
  const issue = security.integrityCheck(require(path.join(box, 'lib', 'store.js')).normalizeDb(require(path.join(box, 'lib', 'store.js')).defaultDb())).find((i) => i.key === 'ledger_key_unavailable');
  assert.ok(issue && issue.severity === 'critical' && /never set a new one/.test(issue.text), 'and the owner is told to restore the original key: ' + JSON.stringify(issue));
  const box2 = fresh('pf-ledger-mismatch-');
  fs.writeFileSync(path.join(box2, 'data', 'ledger.key'), 'a'.repeat(64));
  process.env.LEDGER_SECRET = 'b'.repeat(40);
  try {
    const s2 = require(path.join(box2, 'lib', 'security.js'));
    s2.useKeyFile();
    assert.equal(s2.ledgerKeySource(), 'env');
    assert.equal(s2.keyFileMismatch(), true, 'LEDGER_SECRET different from data/ledger.key is reported');
    fs.writeFileSync(path.join(box2, 'data', 'ledger.key'), 'b'.repeat(40));
    assert.equal(s2.keyFileMismatch(), false, 'the same value is fine');
  } finally { delete process.env.LEDGER_SECRET; }
}

// data/ledger.head only moves forward along the same chain. db.json swapped for an older copy
// (to undo spending) stays reported after any number of ordinary saves, recorded once, with the
// automatic pause (the head keeps the departure as `left`); a deliberate reset (Accept ledger)
// clears the head and starts a fresh one.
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
  const moved = security.readLedgerHead();
  assert.deepEqual(moved.left, head, 'the head that was left is kept as evidence (never silently re-baselined)');
  assert.equal(moved.count, 1, 'and the head follows the current chain, so a later rollback is noticed too');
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

// The preview data holds paid Tokens and finance journal entries, so "Accept ledger" (reseal) is
// refused. Once db.json was swapped for an older copy the alarm used to stay forever (real money
// closed, no way out) and a second rollback went unreported. Now: every departure from the saved
// head is reported, the head follows the current chain, and the owner can accept the ledger end
// when every seal checks out (security.acceptLedgerHead), which reopens real money.
function stuckHeadRecovery() {
  const box = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-ledger-stuck-'));
  boxes.push(box);
  for (const item of ['lib', 'package.json']) fs.cpSync(path.join(APP, item), path.join(box, item), { recursive: true });
  fs.mkdirSync(path.join(box, 'data'));
  fs.symlinkSync(path.join(APP, 'node_modules'), path.join(box, 'node_modules'), 'junction');
  const { db: seed, ids } = require(path.join(APP, 'preview', 'seed.js'))(box);
  const dbFile = path.join(box, 'data', 'db.json');
  fs.writeFileSync(dbFile, JSON.stringify(seed));
  // Sandbox money mode (test money only) so cash.open() answers about the records, not the launch checklist.
  const env = { TOKENBLOX_SANDBOX: process.env.TOKENBLOX_SANDBOX, TESTPAY_WEBHOOK_SECRET: process.env.TESTPAY_WEBHOOK_SECRET };
  process.env.TOKENBLOX_SANDBOX = '1'; process.env.TESTPAY_WEBHOOK_SECRET = 'ledger-key-smoke-testpay-secret';
  try {
    const store = require(path.join(box, 'lib', 'store.js'));
    const security = require(path.join(box, 'lib', 'security.js'));
    const cash = require(path.join(box, 'lib', 'cash.js'));
    security.useKeyFile(); // as server.js does
    const count = (d, type) => (d.securityEvents || []).filter((e) => e.type === type).reduce((s, e) => s + (e.count || 1), 0);
    const tamper = (d) => (d.securityState?.lastIssues || []).find((i) => i.key === 'ledger_tampered');
    let n = 0;
    const spend = () => { const d = store.loadDb(); store.appendLedger(d, { userId: ids.vortex.id, amountCents: -100, type: 'shop_purchase', note: 'stuck head ' + (++n) }); store.saveDb(d); };
    const swapIn = (copy) => { fs.writeFileSync(dbFile, copy); const t = new Date(Date.now() + 2000 + n * 10); fs.utimesSync(dbFile, t, t); };
    const resume = (d) => { d.settings.maintenance = { ...d.settings.maintenance, transactions: false, matchCreate: false, matchJoin: false, shop: false, tips: false }; store.saveDb(d); };

    let db = store.loadDb(); store.saveDb(db); security.runIntegrity(db); store.saveDb(db);
    assert.equal(security.resealAllowed(db), false, 'paid Tokens or journal entries: the full reseal is refused');
    assert.ok(!tamper(db));
    assert.deepEqual(cash.open(db), { ok: true }, 'real money is open before');

    // Rollback 1.
    spend(); const copyA = fs.readFileSync(dbFile); spend();
    swapIn(copyA); db = store.loadDb(); store.saveDb(db);
    assert.equal(count(db, 'ledger_tampered'), 1, 'the first rollback is reported');
    assert.equal(db.settings.maintenance.transactions, true, 'and pauses Token actions');
    assert.equal(tamper(db)?.head, true, 'as a head-only problem: every seal checks out');
    assert.equal(cash.open(db).reason, 'integrity', 'real money closes');
    assert.throws(() => security.resealLedger(db), /paid Tokens/);

    // The owner resumes Token actions; ordinary saves neither re-report nor clear it.
    db = store.loadDb(); resume(db);
    for (let i = 0; i < 3; i++) spend();
    db = store.loadDb(); security.runIntegrity(db); store.saveDb(db);
    assert.equal(count(db, 'ledger_tampered'), 1, 'not reported again on every save or check');
    assert.equal(security.verifyLedger(db).head, true, 'still reported until the owner accepts it');
    assert.ok(tamper(db));
    const head = security.readLedgerHead();
    assert.equal(head.count, db.ledger.length, 'the head follows the current chain');
    assert.ok(head.left && head.departures === 1, 'and keeps the departure');

    // Rollback 2, after the first one was recorded: reported again, with the pause.
    spend(); const copyB = fs.readFileSync(dbFile); spend(); spend();
    swapIn(copyB); db = store.loadDb(); store.saveDb(db);
    assert.equal(count(db, 'ledger_tampered'), 2, 'a later rollback is reported again');
    assert.equal(count(db, 'transactions_paused'), 2, 'and pauses Token actions again');
    assert.equal(db.settings.maintenance.transactions, true);
    assert.match(tamper(db).text, /2 times/);
    security.runIntegrity(db); store.saveDb(db);
    assert.equal(count(store.loadDb(), 'ledger_tampered'), 2, 'each rollback once');

    // The owner accepts the current ledger end: nothing is resealed, real money reopens.
    db = store.loadDb();
    const seals = db.ledger.map((e) => e.seal);
    const accepted = security.acceptLedgerHead(db);
    assert.ok(accepted.ok, JSON.stringify(accepted));
    security.runIntegrity(db); store.saveDb(db);
    db = store.loadDb();
    assert.deepEqual(db.ledger.map((e) => e.seal), seals, 'no transaction was sealed again');
    assert.ok(security.verifyLedger(db).ok);
    assert.ok(!tamper(db), 'the alarm clears');
    assert.deepEqual(cash.open(db), { ok: true }, 'real money reopens');
    assert.equal(security.readLedgerHead().count, db.ledger.length);
    assert.equal(security.readLedgerHead().left, undefined);
    assert.match(security.acceptLedgerHead(db).error, /already ends/, 'nothing to accept now');

    // Rollback 3 after the acceptance: reported again.
    spend(); const copyC = fs.readFileSync(dbFile); spend();
    swapIn(copyC); db = store.loadDb(); store.saveDb(db);
    assert.equal(count(db, 'ledger_tampered'), 3);
    assert.equal(cash.open(db).reason, 'integrity');

    // A broken entry seal is never accepted this way: the head stays as it is.
    const edited = JSON.parse(fs.readFileSync(dbFile, 'utf8'));
    edited.ledger[edited.ledger.length - 3].amountCents += 100000;
    swapIn(JSON.stringify(edited)); db = store.loadDb();
    const headBefore = security.readLedgerHead();
    const refused = security.acceptLedgerHead(db);
    assert.match(refused.error || '', /seal does not check out/, 'refused when an entry seal is broken');
    assert.deepEqual(security.readLedgerHead(), headBefore, 'the head is not touched');
    assert.equal(security.verifyLedger(db).head, undefined, 'a seal problem is not a head-only problem');
  } finally {
    for (const [k, v] of Object.entries(env)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}

// The automatic restore clears the head before it writes the restored file: a crash right after
// that write must not leave the restored (older) ledger behind a newer head ("ledger looks edited").
function restoreClearsHeadFirst() {
  const box = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-ledger-restore-'));
  boxes.push(box);
  for (const item of ['lib', 'package.json']) fs.cpSync(path.join(APP, item), path.join(box, item), { recursive: true });
  fs.symlinkSync(path.join(APP, 'node_modules'), path.join(box, 'node_modules'), 'junction');
  const store = require(path.join(box, 'lib', 'store.js'));
  const security = require(path.join(box, 'lib', 'security.js'));
  security.useKeyFile();
  let db = store.loadDb();
  db.users.push({ id: 'usr_r1', username: 'RestoreTest', discordId: '100000000000000778', createdAt: new Date().toISOString() });
  store.appendLedger(db, { legacySeed: true, userId: 'usr_r1', amountCents: 10000, type: 'test_credit' });
  store.saveDb(db);
  security.backupNow('test');
  db = store.loadDb();
  store.appendLedger(db, { legacySeed: true, userId: 'usr_r1', amountCents: -500, type: 'match_lock', matchId: 'mat_restore' });
  store.saveDb(db);
  assert.equal(security.readLedgerHead().count, 2);
  fs.writeFileSync(store.DB_FILE, '{"users": [ broken');
  // The process dies right after the restored db.json is in place.
  const realRename = fs.renameSync, realError = console.error;
  fs.renameSync = function (from, to) { realRename.call(fs, from, to); if (to === store.DB_FILE) throw new Error('simulated crash after the restored file was written'); };
  console.error = () => {};
  try { assert.throws(() => store.loadDb()); } finally { fs.renameSync = realRename; console.error = realError; }
  assert.equal(security.readLedgerHead(), null, 'the head was cleared before the restored file was written');
  // The next start reads the restored file: no false tampering report.
  store.discardUncommitted();
  db = store.loadDb();
  assert.equal(db.ledger.length, 1, 'the backup is in use');
  store.saveDb(db); security.runIntegrity(db); store.saveDb(db);
  assert.ok(!(db.securityEvents || []).some((e) => e.type === 'ledger_tampered'), 'no false tampering report');
  assert.equal(security.readLedgerHead().count, 1);
}

// Admin -> Security over HTTP: the owner sees "Accept current ledger end" and can use it although
// the ledger holds paid Tokens and journal entries; staff without the owner-only security
// permission cannot.
async function ownerAcceptsLedgerEndOverHttp() {
  const { box, db, sessions, ids, dbFile } = makeBox();
  // Accepting the ledger needs a fresh two-step code (security review, October 2026): the owner has
  // codes on and this session entered one a moment ago.
  db.users.find((u) => u.id === ids.admin.id).mfa = { enabledAt: new Date().toISOString(), secret: 'test-sealed-secret' };
  for (const s of db.sessions.filter((x) => x.userId === ids.admin.id)) s.mfaAt = new Date().toISOString();
  fs.writeFileSync(dbFile, JSON.stringify(db));
  let run = await boot(box, dbFile, sessions.admin);
  await stop(run.child);
  const older = fs.readFileSync(dbFile);
  const store = require(path.join(box, 'lib', 'store.js'));
  const security = require(path.join(box, 'lib', 'security.js'));
  security.useKeyFile();
  const live = store.loadDb();
  assert.equal(security.resealAllowed(live), false, 'the preview data holds paid Tokens or journal entries');
  store.appendLedger(live, { userId: ids.vortex.id, amountCents: -100, type: 'shop_purchase', note: 'later spend' });
  store.saveDb(live);
  const lengthBefore = live.ledger.length;
  fs.writeFileSync(dbFile, older); // db.json swapped for the older copy while the site was down
  run = await boot(box, dbFile, sessions.admin);
  try {
    let after = readDb(dbFile);
    assert.ok(after.ledger.length < lengthBefore);
    assert.ok((after.securityState.lastIssues || []).some((i) => i.key === 'ledger_tampered' && i.head), 'reported as a head-only problem');
    const page = await request(run.port, 'GET', '/admin/security', { cookie: sessions.admin });
    assert.match(page.body, /Accept current ledger end/, 'the owner sees the head-only action');
    assert.match(page.body, /name="scope" value="head"/);
    const headBefore = fs.readFileSync(path.join(box, 'data', 'ledger.head'), 'utf8');
    for (const who of ['mod', 'helper', 'player']) {
      const r = await request(run.port, 'POST', '/admin/security/reseal', { cookie: sessions[who], form: { scope: 'head', confirm: 'ACCEPT' } });
      assert.ok(!/accepted/.test(decodeURIComponent(r.location)), who + ' cannot accept it: ' + r.status + ' ' + r.location);
    }
    const noWord = await request(run.port, 'POST', '/admin/security/reseal', { cookie: sessions.admin, form: { scope: 'head', confirm: '' } });
    assert.match(decodeURIComponent(noWord.location), /Type ACCEPT/);
    assert.equal(fs.readFileSync(path.join(box, 'data', 'ledger.head'), 'utf8'), headBefore, 'nothing changed so far');
    after = readDb(dbFile);
    assert.ok(!(after.securityEvents || []).some((e) => e.type === 'ledger_head_accepted'));
    const ok = await request(run.port, 'POST', '/admin/security/reseal', { cookie: sessions.admin, form: { scope: 'head', confirm: 'ACCEPT' } });
    assert.equal(ok.status, 303);
    assert.match(decodeURIComponent(ok.location), /current end of the ledger was accepted/, ok.location);
    after = readDb(dbFile);
    assert.ok(!(after.securityState.lastIssues || []).some((i) => i.key === 'ledger_tampered'), 'the integrity check ran again and is clean');
    const event = (after.securityEvents || []).find((e) => e.type === 'ledger_head_accepted');
    assert.ok(event && event.userId === ids.admin.id, 'recorded as a security event');
    assert.ok((after.auditLog || []).some((a) => a.action === 'ledger_head_accepted' && a.actorUserId === ids.admin.id), 'and in the audit log');
    const head = JSON.parse(fs.readFileSync(path.join(box, 'data', 'ledger.head'), 'utf8'));
    assert.equal(head.count, after.ledger.length);
    assert.equal(head.left, undefined);
  } finally { await stop(run.child); }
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

// Owner decision (October 2026): backups keep the uploaded files too (profile backgrounds, chat,
// evidence and ticket uploads, gift store pictures). Each distinct file is copied once into
// backups/files/<sha256>; every backup has a small gzipped file list next to its db copy.
function backupsKeepUploadedFiles() {
  const { spawnSync } = require('child_process');
  const zlib = require('zlib');
  const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
  const newBox = (prefix) => {
    const box = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    boxes.push(box);
    for (const item of ['lib', 'package.json']) fs.cpSync(path.join(APP, item), path.join(box, item), { recursive: true });
    fs.mkdirSync(path.join(box, 'scripts'));
    fs.copyFileSync(path.join(APP, 'scripts', 'restore-backup.js'), path.join(box, 'scripts', 'restore-backup.js'));
    fs.symlinkSync(path.join(APP, 'node_modules'), path.join(box, 'node_modules'), 'junction');
    fs.mkdirSync(path.join(box, 'data'));
    return box;
  };
  const env = { PATH: process.env.PATH, PF_QUIET_SECURITY_LOG: '1' };
  const restore = (box, args) => spawnSync(process.execPath, ['scripts/restore-backup.js', ...args], { cwd: box, env, encoding: 'utf8' });
  const nextMs = () => { const t = Date.now(); while (Date.now() === t) { /* one backup name per millisecond */ } };

  const oldBox = newBox('pf-backup-files-old-');
  const store = require(path.join(oldBox, 'lib', 'store.js'));
  const security = require(path.join(oldBox, 'lib', 'security.js'));
  security.useKeyFile();
  let db = store.loadDb();
  db.users.push({ id: 'usr_f1', username: 'FileTest', discordId: '100000000000000779', createdAt: new Date().toISOString() });
  store.saveDb(db);
  const same = crypto.randomBytes(4000);
  const uploads = {
    'backgrounds/bgc_0123456789abcdef.png': crypto.randomBytes(3000),
    'uploads/upl_chat_picture.png': crypto.randomBytes(5000),
    'uploads/upl_ticket_file.pdf': same,
    'uploads/upl_evidence_copy.pdf': same, // the same content twice: one copy in the file store
    'giftcard-images/gci_0123456789abcdef.webp': crypto.randomBytes(2000)
  };
  for (const [rel, data] of Object.entries(uploads)) { fs.mkdirSync(path.dirname(path.join(store.DATA_DIR, rel)), { recursive: true }); fs.writeFileSync(path.join(store.DATA_DIR, rel), data); }
  uploads['uploads/notes'] = Buffer.from('a file without an extension'); fs.writeFileSync(path.join(store.DATA_DIR, 'uploads', 'notes'), uploads['uploads/notes']);
  const first = security.backupNow('test');
  const dir = security.backupDir();
  const manifestFile = path.join(dir, 'files-' + first.file);
  assert.ok(fs.existsSync(manifestFile), 'the backup has a list of the uploaded files');
  const storeDir = path.join(dir, 'files');
  const copies = () => (fs.existsSync(storeDir) ? fs.readdirSync(storeDir) : []).filter((n) => /^[0-9a-f]{64}$/.test(n)).sort();
  const distinct = [...new Set(Object.values(uploads).map(sha))].sort();
  assert.deepEqual(copies(), distinct, 'every distinct uploaded file is in the backup once');
  for (const h of copies()) assert.equal(sha(fs.readFileSync(path.join(storeDir, h))), h, 'each copy is byte-identical');
  assert.equal(first.files, Object.keys(uploads).length);
  assert.equal(first.newFiles, distinct.length);
  const listed = JSON.parse(zlib.gunzipSync(fs.readFileSync(manifestFile)).toString('utf8'));
  assert.deepEqual(Object.keys(listed.files).sort(), Object.keys(uploads).sort(), 'the list maps each path to its copy');
  assert.ok(!Object.keys(listed.files).some((p) => /ledger\.(key|head)|db\.json|backups/.test(p)), 'no secrets, db.json or backups in the file list');
  assert.ok(security.listBackups().every((b) => !b.name.startsWith('files-')), 'file lists are not listed as database backups');
  assert.equal(fs.readdirSync(dir).filter((n) => n.startsWith('db-')).length, 1, 'nothing else in the folder starts with db-');
  assert.equal(security.backupFileCount(first.file), Object.keys(uploads).length, 'Admin -> Security can show the file count');

  // An hourly backup with unchanged files copies nothing again.
  const stamps = copies().map((h) => fs.statSync(path.join(storeDir, h)).mtimeMs);
  nextMs();
  const second = security.backupNow('test');
  assert.equal(second.newFiles, 0, 'unchanged files are not copied again');
  assert.equal(second.files, Object.keys(uploads).length);
  assert.deepEqual(copies(), distinct);
  assert.deepEqual(copies().map((h) => fs.statSync(path.join(storeDir, h)).mtimeMs), stamps, 'existing copies are not rewritten');

  // Restore onto a new server with an empty data folder: db.json and every file come back.
  const newServer = newBox('pf-backup-files-new-');
  fs.cpSync(dir, path.join(newServer, 'data', 'backups'), { recursive: true });
  let r = restore(newServer, [second.file]);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /Restored 1 player/);
  assert.match(r.stdout, new RegExp(Object.keys(uploads).length + ' uploaded files: ' + Object.keys(uploads).length + ' written'));
  assert.deepEqual(readDb(path.join(newServer, 'data', 'db.json')), readDb(store.DB_FILE), 'db.json is back');
  for (const [rel, data] of Object.entries(uploads)) assert.ok(fs.readFileSync(path.join(newServer, 'data', rel)).equals(data), rel + ' is back byte-identical');
  // Again: nothing to write. A changed file is put back; a newer extra file stays unless asked.
  fs.writeFileSync(path.join(newServer, 'data', 'uploads', 'upl_chat_picture.png'), 'changed');
  fs.writeFileSync(path.join(newServer, 'data', 'uploads', 'upl_newer.png'), 'made after the backup');
  r = restore(newServer, [second.file]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /1 written, 5 already there/);
  assert.ok(fs.readFileSync(path.join(newServer, 'data', 'uploads', 'upl_chat_picture.png')).equals(uploads['uploads/upl_chat_picture.png']), 'a changed file is put back');
  assert.ok(fs.existsSync(path.join(newServer, 'data', 'uploads', 'upl_newer.png')), 'a newer file is kept by default');
  r = restore(newServer, [second.file, '--remove-extra-files']);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!fs.existsSync(path.join(newServer, 'data', 'uploads', 'upl_newer.png')), '--remove-extra-files removes files the backup did not have');
  assert.ok(fs.existsSync(path.join(newServer, 'data', 'uploads', 'upl_ticket_file.pdf')));

  // A file list with a path outside the data folder is refused, and nothing is changed.
  const evilDir = path.join(newServer, 'data', 'backups');
  const evilName = 'db-2001-01-01T00-00-00-000Z.json.gz';
  fs.copyFileSync(path.join(evilDir, second.file), path.join(evilDir, evilName));
  const h0 = distinct[0];
  for (const bad of ['../escape.txt', 'uploads/../../escape.txt', '/tmp/escape.txt', 'ledger.key', 'backups/files/' + h0, 'uploads\\..\\..\\escape.txt']) {
    fs.writeFileSync(path.join(evilDir, 'files-' + evilName), zlib.gzipSync(JSON.stringify({ version: 1, files: { 'uploads/ok.png': { sha256: h0, bytes: 1 }, [bad]: { sha256: h0, bytes: 1 } } })));
    const dbBefore = fs.readFileSync(path.join(newServer, 'data', 'db.json'));
    r = restore(newServer, [evilName]);
    assert.notEqual(r.status, 0, 'refused: ' + bad);
    assert.match(r.stderr, /refused|outside/i, r.stderr);
    assert.ok(fs.readFileSync(path.join(newServer, 'data', 'db.json')).equals(dbBefore), 'db.json is untouched when the file list is refused');
    assert.ok(!fs.existsSync(path.join(newServer, 'escape.txt')) && !fs.existsSync(path.join(newServer, 'data', 'uploads', 'ok.png')), 'nothing is written: ' + bad);
    assert.throws(() => security.readBackupManifest(path.join(evilDir, 'files-' + evilName)), /outside|refused/i);
  }

  // The automatic restore (db.json unreadable at start-up) brings the files back as well.
  fs.rmSync(path.join(store.DATA_DIR, 'uploads'), { recursive: true });
  fs.rmSync(path.join(store.DATA_DIR, 'backgrounds', 'bgc_0123456789abcdef.png'));
  fs.writeFileSync(store.DB_FILE, '{"users": [ broken');
  store.discardUncommitted();
  const realError = console.error; console.error = () => {};
  try { db = store.loadDb(); } finally { console.error = realError; }
  assert.ok(db.users.some((u) => u.id === 'usr_f1'), 'the backup is in use');
  for (const [rel, data] of Object.entries(uploads)) assert.ok(fs.readFileSync(path.join(store.DATA_DIR, rel)).equals(data), rel + ' is back after the automatic restore');
  assert.equal(db.securityState.restoredFrom.files.written, 5, 'the four removed uploads and the background were written back');

  // Pruning: a copy stays while any kept backup lists it, and goes once none does.
  const gone = 'giftcard-images/gci_0123456789abcdef.webp';
  fs.rmSync(path.join(store.DATA_DIR, gone));
  for (let i = 0; i < 72; i++) { nextMs(); security.backupNow('test'); }
  assert.equal(security.listBackups().filter((b) => b.name.startsWith('db-')).length, 72, 'retention is unchanged: 72 hourly');
  assert.ok(!fs.existsSync(manifestFile), 'the file list of a pruned backup goes with it');
  assert.ok(copies().includes(sha(uploads[gone])), 'the daily backup still lists the removed picture, so its copy stays');
  // 30 newer daily copies push today's daily copy out (30 kept).
  const latest = security.listBackups().find((b) => b.name.startsWith('db-')).name;
  for (let d = 1; d <= 30; d++) {
    const name = 'daily-2099-01-' + String(d).padStart(2, '0');
    fs.copyFileSync(path.join(dir, latest), path.join(dir, name + '.json.gz'));
    fs.copyFileSync(path.join(dir, 'files-' + latest), path.join(dir, 'files-' + name + '.json.gz'));
    const t = new Date(Date.now() + d * 1000); fs.utimesSync(path.join(dir, name + '.json.gz'), t, t);
  }
  fs.writeFileSync(path.join(storeDir, '.tmp-leftover'), 'x'); const old = new Date(Date.now() - 3 * 3600000); fs.utimesSync(path.join(storeDir, '.tmp-leftover'), old, old);
  nextMs(); security.backupNow('test');
  assert.equal(security.listBackups().filter((b) => b.name.startsWith('daily-')).length, 30);
  assert.ok(!copies().includes(sha(uploads[gone])), 'a copy no kept backup lists is pruned');
  assert.deepEqual(copies(), distinct.filter((h) => h !== sha(uploads[gone])), 'copies still listed are kept');
  assert.ok(!fs.existsSync(path.join(storeDir, '.tmp-leftover')), 'leftover partial copies are removed');
  for (const name of fs.readdirSync(dir).filter((n) => n.startsWith('files-'))) assert.ok(fs.existsSync(path.join(dir, name.slice(6))), 'no file list without its backup: ' + name);
}

(async () => {
  noPermanentKey();
  keyNeverReplaced();
  swappedLedgerStaysReported();
  stuckHeadRecovery();
  restoreClearsHeadFirst();
  backupsKeepUploadedFiles();
  await ownerAcceptsLedgerEndOverHttp();
  await firstStartAndRestart();
  await damagedLedgerIsLeftAlone();
  await autoRestoreIsNotTampering();
  console.log('TokenBlox ledger key start-up tests passed');
})().catch((err) => {
  console.error(err);
  process.exitCode = 1;
  for (const c of children) try { c.kill(); } catch {}
});
