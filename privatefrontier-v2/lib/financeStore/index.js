// PostgreSQL as the authority for TokenBlox's money records (owner decision 9, phase G1).
//
// Switched on by FINANCE_DATABASE_URL. The website keeps working on its in-memory data, but
// every save commits the money changes it contains (new ledger and journal entries, orders,
// withdrawals, holds, gift card redemptions, finance and country settings) to PostgreSQL in ONE
// serialisable transaction BEFORE the JSON file is written and before the player gets an
// answer. If PostgreSQL refuses (a duplicate, a balance that would go below zero, an unbalanced
// journal entry, another server writing at the same time, or the database is unreachable), the
// save fails, the request's changes are thrown away and nothing is acknowledged.
//
// Start-up: the schema is migrated; an empty database imports the existing records (seals are
// checked first and kept byte for byte, the ledger key is not touched); a database that is
// ahead of the JSON file (a crash between the two writes, or a restored backup) is copied back
// into memory, because PostgreSQL is the source of truth.
//
// The driver is asynchronous, so it runs on a worker thread; the main thread waits for each
// answer (Atomics.wait). POSTs already run one at a time, so this adds a few milliseconds per
// money save and never interleaves requests. The worker runs one operation at a time.
//
// A commit whose answer does not arrive in time is never guessed: the worker is stopped, its
// PostgreSQL backend is ended, and a new connection checks the commit's receipt (fin_commits,
// written in the same transaction). Committed → the save goes ahead; not committed → the
// request fails cleanly. If the database cannot be asked, money stays paused and the question
// is kept in data/finance-pending.json until it is answered (on retry or at the next start).
const path = require('path');
const crypto = require('crypto');
const { Worker, MessageChannel, receiveMessageOnPort } = require('worker_threads');

const RECORD_KINDS = ['orders', 'withdrawals', 'paymentEvents', 'holds', 'cashHolds', 'grants', 'pendingActions', 'fundingSources', 'exposures', 'termsAcceptances', 'riskFlags', 'reconciliations', 'shopOrders', 'reservations', 'receivables', 'adjustments'];
let worker = null;
const state = { enabled: false, ok: false, error: null, ledger: 0, journal: 0, hashes: new Map(), redemptions: new Set(), lastCommitAt: null, recovered: 0 };

function enabled() { return Boolean(process.env.FINANCE_DATABASE_URL); }
const notProduction = () => process.env.NODE_ENV !== 'production';
// How long the website waits for one answer (the whole site waits meanwhile). Tests shorten it.
function waitMs(op) {
  const t = Number(process.env.FINANCE_DB_TIMEOUT_MS);
  if (notProduction() && t >= 200) return t;
  return op === 'commit' ? 15000 : 8000;
}
function call(op, args = [], timeoutMs = waitMs(op)) {
  if (!worker) {
    worker = new Worker(path.join(__dirname, 'worker.js'), { workerData: { url: process.env.FINANCE_DATABASE_URL, allowRaw: notProduction() && process.env.FINANCE_DB_ALLOW_RAW === '1', testDelayAfterCommitMs: notProduction() ? Number(process.env.FINANCE_DB_TEST_COMMIT_DELAY_MS || 0) : 0 } });
    worker.unref();
    worker.on('error', (e) => { state.ok = false; state.error = 'worker: ' + e.message; worker = null; });
  }
  const flag = new Int32Array(new SharedArrayBuffer(4));
  const { port1, port2 } = new MessageChannel();
  worker.postMessage({ op, args, flag, port: port2 }, [port2]);
  const waited = Atomics.wait(flag, 0, 0, timeoutMs);
  const msg = receiveMessageOnPort(port1);
  port1.close();
  if (waited === 'timed-out' || !msg) {
    // A late read is harmless but would hold up the next operation: start a fresh worker.
    if (op !== 'commit') stop();
    throw Object.assign(new Error('The finance database did not answer in time.'), { code: 'TIMEOUT' });
  }
  return msg.message;
}

// ---- commits whose answer was lost ----
function pendingFile() { return path.join(require('./../store').DATA_DIR, 'finance-pending.json'); }
function readPending() { try { return JSON.parse(require('fs').readFileSync(pendingFile(), 'utf8')); } catch { return null; } }
function writePending(p) {
  const fs = require('fs'), file = pendingFile(), tmp = file + '.tmp';
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const fd = fs.openSync(tmp, 'w', 0o600);
  try { fs.writeFileSync(fd, JSON.stringify(p)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file);
}
function clearPending() { try { require('fs').unlinkSync(pendingFile()); } catch {} }
// Ends the stuck worker and asks a fresh connection whether the commit happened.
// Returns { committed: true|false } or { error }.
function outcomeOf(commitId, oldPid) {
  stop();
  if (notProduction() && process.env.FINANCE_DB_TEST_OUTCOME_FAIL === '1') return { error: 'test: the database cannot be asked' };
  try { const o = call('outcome', [commitId, oldPid], 20000); return o.error ? { error: o.error } : { committed: Boolean(o.committed) }; }
  catch (e) { stop(); return { error: e.message }; }
}

const hash = (v) => crypto.createHash('sha1').update(JSON.stringify(v)).digest('hex');
function recordsOf(db) {
  const out = [];
  const f = db.finance || {};
  for (const kind of RECORD_KINDS) for (const r of Array.isArray(f[kind]) ? f[kind] : []) if (r && r.id) out.push({ kind, id: String(r.id), data: r });
  for (const c of db.giftCards || []) if (c && c.id) out.push({ kind: 'giftCards', id: String(c.id), data: c });
  out.push({ kind: 'settings', id: 'finance', data: db.settings?.finance || {} });
  out.push({ kind: 'settings', id: 'countries', data: db.settings?.countries || {} });
  return out;
}
function redemptionsOf(db) {
  const out = [];
  for (const c of db.giftCards || []) for (const r of c.redemptions || []) out.push({ key: c.id + '|' + r.userId, cardId: c.id, userId: r.userId, transactionId: r.transactionId || null, redeemedAt: r.redeemedAt || null });
  return out;
}

// What changed since the last commit.
function delta(db, { all = false } = {}) {
  const ledger = db.ledger || [], journal = db.finance?.journal || [];
  const from = all ? 0 : state.ledger, jfrom = all ? 0 : state.journal;
  if (ledger.length < from || journal.length < jfrom) throw Object.assign(new Error('Finance history in memory is shorter than in the database (entries were removed?).'), { code: 'FORK' });
  const d = {
    ledger: ledger.slice(from).map((raw, i) => ({ seq: from + i, prevId: i === 0 ? (from ? ledger[from - 1].id : null) : undefined, raw })),
    journal: journal.slice(jfrom).map((raw, i) => ({ seq: jfrom + i, prevId: i === 0 ? (jfrom ? journal[jfrom - 1].id : null) : undefined, raw })),
    records: [], redemptions: []
  };
  for (const r of recordsOf(db)) { const h = hash(r.data); if (all || state.hashes.get(r.kind + '|' + r.id) !== h) d.records.push({ ...r, h }); }
  for (const r of redemptionsOf(db)) if (all || !state.redemptions.has(r.key)) d.redemptions.push(r);
  return d;
}
function remember(d) {
  if (d.ledger.length) state.ledger = d.ledger[d.ledger.length - 1].seq + 1;
  if (d.journal.length) state.journal = d.journal[d.journal.length - 1].seq + 1;
  for (const r of d.records) state.hashes.set(r.kind + '|' + r.id, r.h);
  for (const r of d.redemptions) state.redemptions.add(r.key);
  state.lastCommitAt = new Date().toISOString();
}

// Seals of a whole chain, checked before anything is imported (needs the ledger key). A problem
// with the saved end point only (verifyLedger's head flag: every entry seal checks out) does not
// stop the import; it stays reported by the integrity check until the owner accepts it.
function verifyChains(db) {
  const security = require('./../security');
  if (!security.hasPermanentKey()) return '';
  const v = security.verifyLedger(db);
  if (!v.ok && !v.head) return v.reason;
  const j = require('./../journal').verify(db).filter((i) => i.severity === 'critical');
  return j.length ? j[0].text : '';
}

// Copies what the database has and memory lacks (crash recovery). Returns how many entries.
function pullMissing(db) {
  const r = call('since', [Math.max(0, (db.ledger || []).length - 1), Math.max(0, (db.finance?.journal || []).length - 1)]);
  if (r.error) throw new Error(r.error);
  const ledger = db.ledger || (db.ledger = []);
  db.finance = db.finance || {};
  const journal = db.finance.journal || (db.finance.journal = []);
  let added = 0;
  for (const [list, rows] of [[ledger, r.ledger], [journal, r.journal]]) {
    if (!rows.length) continue;
    // The overlap entry must be the same one, otherwise the two histories differ.
    if (list.length && rows[0].id !== list[list.length - 1].id) throw Object.assign(new Error('The finance database and the JSON file disagree about the history.'), { code: 'FORK' });
    for (const e of list.length ? rows.slice(1) : rows) { list.push(e); added++; }
  }
  if (added) {
    for (const rec of r.records) {
      if (rec.kind === 'settings') { db.settings = db.settings || {}; db.settings[rec.id] = rec.data; continue; }
      const target = rec.kind === 'giftCards' ? (db.giftCards = db.giftCards || []) : (db.finance[rec.kind] = db.finance[rec.kind] || []);
      const i = target.findIndex((x) => x.id === rec.id);
      if (i === -1) target.push(rec.data); else target[i] = rec.data;
    }
  }
  return added;
}

// Start-up. Returns a short description; never throws (on failure money stays closed).
function init(db) {
  state.enabled = enabled();
  if (!state.enabled) return 'off';
  try {
    const m = call('migrate', [], 60000); if (m.error) throw new Error(m.error);
    // A commit from before (this run or the last) whose answer never came: settle it first.
    const pending = readPending();
    if (pending) {
      const o = outcomeOf(pending.commitId, pending.pid);
      if (o.error) throw new Error('an earlier money change is still unconfirmed: ' + o.error);
      if (o.committed) {
        state.lateCommit = pending;
        try { require('./../security').logEvent(db, { type: 'finance_late_commit', severity: 'critical', detail: 'A money change reached the finance database after its request had timed out (' + pending.at + ', ' + pending.ledger + ' ledger and ' + pending.journal + ' journal entries). The entries are restored from the database; check what the player did at that time.' }); } catch {}
      }
      clearPending();
    }
    const h = call('head'); if (h.error) throw new Error(h.error);
    const ledgerLen = (db.ledger || []).length, journalLen = (db.finance?.journal || []).length;
    if (h.ledger.count === 0 && h.journal.count === 0) {
      const bad = verifyChains(db);
      if (bad) throw new Error('Import refused: ' + bad);
      const d = delta(db, { all: true });
      d.importNote = 'first import from data/db.json';
      const r = send(d, 120000); if (r.error) throw new Error('Import failed: ' + r.error);
      remember(d);
    } else {
      // The newest entry both sides share must be the same one.
      const differs = (list, hd) => hd.count > 0 && list.length >= hd.count && list[hd.count - 1].id !== hd.lastId;
      if (differs(db.ledger || [], h.ledger) || differs(db.finance?.journal || [], h.journal)) throw Object.assign(new Error('The finance database and the JSON file disagree about the history.'), { code: 'FORK' });
      state.ledger = Math.min(h.ledger.count, ledgerLen); state.journal = Math.min(h.journal.count, journalLen);
      if (h.ledger.count > ledgerLen || h.journal.count > journalLen) state.recovered = pullMissing(db);
      state.ledger = h.ledger.count; state.journal = h.journal.count;
      // Start from what the database already holds, so only real changes are sent.
      const known = call('since', [h.ledger.count, h.journal.count]);
      if (known.error) throw new Error(known.error);
      for (const rec of known.records) state.hashes.set(rec.kind + '|' + rec.id, hash(rec.data));
      for (const red of known.redemptions) state.redemptions.add(red.card_id + '|' + red.user_id);
      const d = delta(db);
      if (d.ledger.length || d.journal.length || d.records.length || d.redemptions.length) {
        const r = send(d); if (r.error) throw new Error(r.error);
        remember(d);
      }
    }
    state.ok = true; state.error = null;
    return state.recovered ? 'recovered ' + state.recovered + ' entries from the finance database' : 'in sync';
  } catch (e) {
    state.ok = false; state.error = e.message;
    baseline(db);
    return 'failed: ' + e.message;
  }
}
// After a failed start: remember the current position so ordinary saves (chat, settings, ...)
// keep working, while every new money change is refused until the database is healthy.
function baseline(db) {
  state.ledger = (db.ledger || []).length; state.journal = (db.finance?.journal || []).length;
  for (const r of recordsOf(db)) state.hashes.set(r.kind + '|' + r.id, hash(r.data));
  for (const r of redemptionsOf(db)) state.redemptions.add(r.key);
}

// Called by saveDb before the JSON file is written. Throws when the database refuses.
const paused = (why) => Object.assign(new Error('The finance database is not available, so money changes are paused: ' + why), { code: 'FINANCE_DB' });
function markDown(why) { state.ok = false; state.error = why; }
// Sends one commit. Returns the worker's answer ({ ok } or { error }), or { ok, late } when the
// answer was lost but the receipt shows it committed. Throws FINANCE_DB when it did not commit in
// time (code TIMEOUT) or when nobody can tell (money is then paused and the question kept).
function send(d, timeoutMs) {
  // Which PostgreSQL backend will run this commit (needed if its answer is lost).
  let backend;
  try { const p = call('pid'); if (p.error) throw new Error(p.error); backend = p.pid; }
  catch (e) { markDown(e.message); throw paused(e.message); }
  d.commitId = crypto.randomUUID();
  try { return call('commit', [d], timeoutMs); }
  catch (e) {
    // No answer in time: find out for certain whether it committed.
    const o = outcomeOf(d.commitId, backend);
    if (o.committed === true) return { ok: true, late: true };
    if (o.committed === false) throw Object.assign(new Error('The finance database did not answer in time; nothing was saved.'), { code: 'FINANCE_DB', pg: 'TIMEOUT' });
    // Cannot tell: pause money and keep the question until it can be answered.
    try { writePending({ commitId: d.commitId, pid: backend, at: new Date().toISOString(), ledger: d.ledger.length, journal: d.journal.length }); } catch {}
    markDown('a money change could not be confirmed (' + o.error + ')');
    throw paused(state.error);
  }
}
function commit(db) {
  if (!state.enabled) return null;
  const d = delta(db);
  if (!d.ledger.length && !d.journal.length && !d.records.length && !d.redemptions.length) return null;
  if (!state.ok) throw paused(state.error || 'not started');
  const r = send(d);
  if (r.late) { remember(d); return r; }
  if (r.error) {
    if (r.code === 'FORK') { state.ok = false; state.error = r.error; }
    throw Object.assign(new Error('The finance database refused this change: ' + r.error), { code: 'FINANCE_DB', pg: r.code, constraint: r.constraint });
  }
  remember(d);
  return r;
}

// After the JSON file is read again (another process wrote it, or a failed request was thrown
// away), add anything the database has that the file lacks.
function reconcileLoaded(db) {
  if (!state.enabled || !state.ok) return 0;
  try {
    const h = call('head');
    if (h.error) throw new Error(h.error);
    if (h.ledger.count > (db.ledger || []).length || h.journal.count > (db.finance?.journal || []).length) return pullMissing(db);
  } catch (e) { state.ok = false; state.error = e.message; }
  return 0;
}

// Integrity: the database's balances must equal what memory computes.
function integrityIssues(db) {
  if (!state.enabled) return [];
  if (!state.ok) return [{ key: 'finance_db_unavailable', severity: 'critical', text: 'The finance database is not in sync: ' + state.error }];
  let b;
  try { b = call('balances'); } catch (e) { return [{ key: 'finance_db_unavailable', severity: 'critical', text: e.message }]; }
  if (b.error) return [{ key: 'finance_db_unavailable', severity: 'critical', text: b.error }];
  const issues = [];
  const finance = require('./../finance');
  for (const p of b.pools) {
    const mem = finance.poolBalances(db, p.userId)[p.pool] || 0;
    if (mem !== p.amount) issues.push({ key: 'finance_db_mismatch:' + p.userId + ':' + p.pool, severity: 'critical', text: 'Database and website disagree about a ' + p.pool + ' balance (' + p.amount + ' vs ' + mem + ').' });
  }
  const accounts = require('./../journal').balances(db, 'USD');
  for (const a of b.accounts.filter((x) => x.currency === 'USD')) if ((accounts[a.account] || 0) !== a.amount) issues.push({ key: 'finance_db_mismatch:' + a.account, severity: 'critical', text: 'Database and website disagree about ' + a.account + '.' });
  return issues;
}

// Server tick: after a failed start or a lost connection, try again (never after a fork, which
// needs the owner). Returns the init result, or null when nothing was tried.
function retry(db) {
  if (!state.enabled || state.ok || /disagree|mismatch|FORK|shorter/i.test(state.error || '')) return null;
  stop();
  Object.assign(state, { ledger: 0, journal: 0, recovered: 0 });
  state.hashes = new Map(); state.redemptions = new Set();
  return init(db);
}

function status() { return { enabled: state.enabled, ok: state.ok, error: state.error, ledger: state.ledger, journal: state.journal, lastCommitAt: state.lastCommitAt, recovered: state.recovered, pending: Boolean(readPending()) }; }
function raw(sql, params) { return call('raw', [sql, params]); }
function stop() { if (worker) { worker.terminate(); worker = null; } }

module.exports = { enabled, init, commit, retry, reconcileLoaded, integrityIssues, status, raw, stop, _state: state };
