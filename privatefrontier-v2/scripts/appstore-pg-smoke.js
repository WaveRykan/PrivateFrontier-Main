'use strict';
// Release B2-0: app store tests on a real, private, throwaway PostgreSQL (scripts/helpers/
// pgcluster.js; Unix socket only, deleted afterwards). Synthetic data only. Proves:
//  1. migrations apply once, are append-only, and create objects only in the `app` schema;
//  2. import → export reproduces every record byte for byte (preview data, 10 000 synthetic
//     players, random data with awkward values), and the verifier agrees;
//  3. refusals change nothing (non-empty schema, reserved keys, finance data present, production);
//  4. the verifier catches a changed row, a missing row and a stale derived column;
//  5. a failing commit (bad row, timeout) leaves NO partial state;
//  6. killing the importing process, or crashing PostgreSQL itself, at random moments during a
//     commit leaves either the complete import (with its receipt) or nothing at all;
//  7. receipts answer "did this commit happen?" for a lost answer;
//  8. the finance tables (`fin_*`, created by the finance store's own migrations) are never
//     touched, and the two schemas can be migrated in either order;
//  9. rollback rehearsal: an exported file starts the real website and passes the integrity check.
// Skips when PostgreSQL's server programs are missing (APPSTORE_PG_REQUIRED=1 or
// FINANCE_PG_REQUIRED=1 makes that a failure).
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
process.env.PF_QUIET_SECURITY_LOG = '1';
process.env.LEDGER_SECRET = process.env.LEDGER_SECRET || 'appstore-pg-smoke-' + crypto.randomBytes(6).toString('hex');

const R = require('../lib/appStore/rows');
const A = require('../lib/appStore/pg');
const M = require('../lib/appStore/migration');
const H = require('./perf/harness');
const PG = require('./helpers/pgcluster');
const { randomDb } = require('./helpers/appstoreData');
const { Client } = require('pg');

// ---- child mode: import a file, used by the crash tests ----
if (process.argv[2] === '--child-import') {
  (async () => {
    const c = new Client({ connectionString: process.argv[3] });
    await c.connect();
    process.stdout.write('connected\n');
    await M.importDb(c, JSON.parse(fs.readFileSync(process.argv[4], 'utf8')), { note: 'crash test' });
    process.stdout.write('imported\n');
    await c.end();
  })().catch((e) => { process.stdout.write('error ' + e.message + '\n'); process.exit(3); });
  return;
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const ok = (name, detail = {}) => { results.push({ name, ...detail }); console.log('  ✓ ' + name + ' ' + JSON.stringify(detail)); };

(async () => {
  const cluster = PG.start();
  if (!cluster) {
    const msg = 'TokenBlox app store PostgreSQL tests skipped: PostgreSQL server programs (initdb, pg_ctl) are not installed here.';
    if (process.env.APPSTORE_PG_REQUIRED === '1' || process.env.FINANCE_PG_REQUIRED === '1') { console.error(msg); process.exit(1); }
    console.log(msg); return;
  }
  // Idle connections see the database crash in group 6 as an 'error' event: that is expected.
  const connect = async (url) => { const c = new Client({ connectionString: url }); c.on('error', () => {}); await c.connect(); return c; };
  let admin = await connect(cluster.url());
  let n = 0;
  const newDb = async () => { const name = 'tb_app_' + (++n); await admin.query('CREATE DATABASE ' + name); const c = await connect(cluster.url(name)); return { name, c, url: cluster.url(name) }; };
  const box = H.sandbox('pf-apg-');
  const work = fs.mkdtempSync(path.join(require('os').tmpdir(), 'pf-apg-files-'));
  try {
    const seed = require('../preview/seed.js')(box.dir);
    const store = require(path.join(box.dir, 'lib', 'store.js'));
    const preview = store.normalizeDb(seed.db);
    const synth = store.normalizeDb(require('./perf/synth')(box.dir, 10000).db);
    const synthFile = path.join(work, 'synth.json');
    fs.writeFileSync(synthFile, JSON.stringify(synth));
    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

    // 1. Migrations
    {
      const { c } = await newDb();
      assert.deepEqual(await A.migrate(c), [1], 'the first run applies migration 1');
      assert.deepEqual(await A.migrate(c), [], 'a second run applies nothing');
      const pub = (await c.query("SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'public'")).rows[0].n;
      assert.equal(pub, 0, 'nothing is created outside the app schema');
      await c.query("UPDATE app.schema_migrations SET fingerprint = 'changed' WHERE version = 1");
      await assert.rejects(A.migrate(c), (e) => e.code === 'MIGRATION_CHANGED', 'a changed migration is refused');
      const tables = (await c.query("SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'app'")).rows[0].n;
      ok('1. migrations: once, append-only, app schema only', { appTables: tables });
    }

    // 2. Round trips
    {
      const timings = {};
      for (const [label, db] of [['preview', preview], ['10 000 synthetic players', synth], ...Array.from({ length: 8 }, (_, i) => ['random #' + (i + 1), randomDb(100 + i)])]) {
        const { c } = await newDb();
        const t = Date.now();
        const r = await M.importDb(c, db, { note: label });
        const importMs = Date.now() - t;
        const t2 = Date.now();
        const back = await M.exportDb(c, R.financePart(db));
        const exportMs = Date.now() - t2;
        assert.ok(same(back, db), label + ': export is byte-identical to the imported data');
        const v = await M.verifyDb(c, db);
        assert.ok(v.ok, label + ': verifier agrees ' + JSON.stringify(v.stale.slice(0, 2)) + JSON.stringify(Object.entries(v.tables).filter(([, x]) => !x.same).slice(0, 2)));
        assert.equal((await c.query('SELECT count(*)::int AS n FROM app.imports')).rows[0].n, 1, label + ': one import record');
        if (!label.startsWith('random')) timings[label] = { rows: r.rows, importMs, exportMs, bytes: JSON.stringify(db).length };
        await c.end();
      }
      ok('2. import → export is byte-identical (preview, 10 000 players, 8 random databases)', timings);
    }

    // 3. Refusals change nothing
    {
      const { c } = await newDb();
      await M.importDb(c, preview);
      const before = await A.rowCount(c), receipts = (await c.query('SELECT count(*)::int AS n FROM app.commits')).rows[0].n;
      await assert.rejects(M.importDb(c, preview), (e) => e.code === 'NOT_EMPTY', 'a second import is refused');
      assert.equal(await A.rowCount(c), before, 'nothing changed');
      assert.equal((await c.query('SELECT count(*)::int AS n FROM app.commits')).rows[0].n, receipts, 'no receipt for a refused import');
      const { c: c2 } = await newDb();
      const bad = JSON.parse(JSON.stringify(preview)); bad.users[3].x = { __appstoreChild: 'events' };
      await assert.rejects(M.importDb(c2, bad), (e) => e.code === 'RESERVED_KEY', 'reserved keys are refused');
      assert.equal(await A.rowCount(c2), 0, 'nothing written');
      const { c: c3 } = await newDb();
      await c3.query('CREATE TABLE public.fin_ledger (id text)'); await c3.query("INSERT INTO public.fin_ledger VALUES ('led_1')");
      const objects = async () => (await c3.query("SELECT n.nspname || '.' || coalesce(cl.relname, '') AS name FROM pg_namespace n LEFT JOIN pg_class cl ON cl.relnamespace = n.oid WHERE n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema' ORDER BY 1")).rows.map((r) => r.name);
      const objectsBefore = await objects();
      await assert.rejects(M.importDb(c3, preview), (e) => e.code === 'FINANCE_DATA', 'a database holding finance records is refused');
      assert.deepEqual(await objects(), objectsBefore, 'the refused import created no schema, table or index (the check runs before migrating)');
      assert.equal((await c3.query("SELECT to_regnamespace('app') AS s")).rows[0].s, null, 'no app schema');
      const old = process.env.NODE_ENV; process.env.NODE_ENV = 'production';
      try { await assert.rejects(M.importDb(c2, preview), (e) => e.code === 'PRODUCTION', 'production is refused'); } finally { process.env.NODE_ENV = old; if (old === undefined) delete process.env.NODE_ENV; }
      assert.throws(() => M.refuseLiveFile(require('../lib/store').DB_FILE), (e) => e.code === 'LIVE_FILE');
      ok('3. refused imports change nothing (non-empty, reserved keys, finance data, production, live file)');
    }

    // 4. The verifier catches tampering
    {
      const { c } = await newDb();
      await M.importDb(c, preview);
      const u = preview.users[2].id;
      await c.query("UPDATE app.users SET data = '{\"id\":\"" + u + "\",\"tampered\":true}' WHERE id = $1", [u]);
      let v = await M.verifyDb(c, preview);
      assert.ok(!v.ok && !v.tables.users.same && !v.identical, 'a changed row is caught');
      const { c: c2 } = await newDb(); await M.importDb(c2, preview);
      await c2.query('DELETE FROM app.notifications WHERE id = $1', [preview.notifications[5].id]);
      v = await M.verifyDb(c2, preview);
      assert.ok(!v.ok && v.tables.notifications.database === v.tables.notifications.file - 1, 'a missing row is caught');
      const { c: c3 } = await newDb(); await M.importDb(c3, preview);
      await c3.query("UPDATE app.matches SET status = 'tampered' WHERE id = $1", [preview.matches[0].id]);
      v = await M.verifyDb(c3, preview);
      assert.ok(!v.ok && v.stale.some((s) => s.column === 'status'), 'a stale derived column is caught');
      ok('4. verifier catches a changed row, a missing row and a stale derived column');
    }

    // 5. A failing commit leaves no partial state
    {
      const { c } = await newDb();
      await M.importDb(c, preview);
      const before = await A.rowCount(c), receipts = (await c.query('SELECT count(*)::int AS n FROM app.commits')).rows[0].n;
      const user = R.rowsForRecord('users', { id: 'usr_partial', username: 'Partial' }, 9999).row;
      const cs = { tables: { users: { upsert: [user] } }, children: { match_events: { parents: [], rows: [{ parent_id: 'mat_missing', seq: 0, cols: {}, data: '{}' }] } } };
      await assert.rejects(A.commit(c, cs, { kind: 'test' }), 'a commit with a bad row fails');
      assert.equal(await A.rowCount(c), before, 'no rows kept');
      assert.equal((await c.query("SELECT count(*)::int AS n FROM app.users WHERE id = 'usr_partial'")).rows[0].n, 0, 'the valid part was not kept either');
      assert.equal((await c.query('SELECT count(*)::int AS n FROM app.commits')).rows[0].n, receipts, 'no receipt');
      const { c: c2 } = await newDb();
      await A.migrate(c2);
      await c2.query("SET statement_timeout = '30ms'");
      await assert.rejects(M.importDb(c2, synth), 'a commit that times out fails');
      await c2.query('RESET statement_timeout');
      assert.equal(await A.rowCount(c2), 0, 'nothing kept after a timeout');
      ok('5. a failing commit (bad row, timeout) keeps nothing');
    }

    // 6. Crashes during a commit: the import process killed, and PostgreSQL itself crashed.
    {
      const outcomes = [];
      const probe = await newDb();
      const tProbe = Date.now(); await M.importDb(probe.c, synth); const fullMs = Date.now() - tProbe; await probe.c.end();
      const check = async (url, label) => {
        let c; for (let i = 0; i < 50; i++) { try { c = await connect(url); break; } catch { c = null; await wait(200); } }
        assert.ok(c, label + ': database reachable again');
        await A.migrate(c);
        const receipts = (await c.query("SELECT count(*)::int AS n FROM app.commits WHERE kind = 'import'")).rows[0].n;
        const rows = await A.rowCount(c);
        if (receipts === 0) assert.equal(rows, 0, label + ': no receipt, so not one row may exist');
        else { assert.equal(receipts, 1); const v = await M.verifyDb(c, synth); assert.ok(v.ok, label + ': with a receipt the import is complete and exact'); }
        await c.end();
        return receipts ? 'complete' : 'nothing';
      };
      for (let round = 0; round < 4; round++) {
        const { name, c, url } = await newDb(); await A.migrate(c); await c.end(); void name;
        const child = spawn(process.execPath, [__filename, '--child-import', url, synthFile], { stdio: ['ignore', 'pipe', 'pipe'] });
        await new Promise((r) => child.stdout.once('data', r));
        const delay = Math.floor(Math.random() * fullMs * 1.2);
        await wait(delay);
        child.kill('SIGKILL');
        await new Promise((r) => (child.exitCode !== null || child.signalCode ? r() : child.once('exit', r)));
        await wait(300); // PostgreSQL notices the dropped connection and rolls back
        outcomes.push({ kind: 'process killed', afterMs: delay, result: await check(url, 'killed process round ' + (round + 1)) });
      }
      for (let round = 0; round < 3; round++) {
        const { c, url } = await newDb(); await A.migrate(c); await c.end();
        const child = spawn(process.execPath, [__filename, '--child-import', url, synthFile], { stdio: ['ignore', 'pipe', 'pipe'] });
        await new Promise((r) => child.stdout.once('data', r));
        const delay = Math.floor(Math.random() * fullMs * 1.2);
        await wait(delay);
        await admin.end().catch(() => {});
        cluster.crash();
        await new Promise((r) => (child.exitCode !== null || child.signalCode ? r() : child.once('exit', r)));
        cluster.restart();
        outcomes.push({ kind: 'PostgreSQL crashed', afterMs: delay, result: await check(url, 'database crash round ' + (round + 1)) });
        admin = await connect(cluster.url());
      }
      // Durability: PostgreSQL crashes right after the importer heard COMMIT succeed.
      {
        const { c, url } = await newDb(); await A.migrate(c); await c.end();
        const child = spawn(process.execPath, [__filename, '--child-import', url, synthFile], { stdio: ['ignore', 'pipe', 'pipe'] });
        let out = '';
        await new Promise((r) => child.stdout.on('data', (d) => { out += d; if (/imported|error/.test(out)) r(); }));
        assert.match(out, /imported/, 'the import committed');
        await admin.end().catch(() => {});
        cluster.crash();
        await new Promise((r) => (child.exitCode !== null || child.signalCode ? r() : child.once('exit', r)));
        cluster.restart();
        const result = await check(url, 'crash after commit');
        assert.equal(result, 'complete', 'a confirmed commit survives a database crash');
        outcomes.push({ kind: 'PostgreSQL crashed after COMMIT', result });
        admin = await connect(cluster.url());
      }
      ok('6. crash during a commit: complete or nothing, never partial', { fullImportMs: fullMs, outcomes });
    }

    // 7. Receipts answer a lost answer
    {
      const { c } = await newDb(); await A.migrate(c);
      const id = crypto.randomUUID();
      await A.commit(c, { meta: { upsert: [{ key: 'probe', data: '1' }] } }, { kind: 'test', commitId: id });
      assert.equal(await A.committed(c, id), true);
      assert.equal(await A.committed(c, crypto.randomUUID()), false);
      ok('7. receipts tell whether a commit happened');
    }

    // 8. Coexistence with the finance tables (the finance store's own migrations, unchanged)
    {
      const { MIGRATIONS: FIN } = require('../lib/financeStore/schema');
      const finMigrate = async (c) => {
        await c.query('CREATE TABLE IF NOT EXISTS fin_migrations (version int PRIMARY KEY, name text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())');
        const done = new Set((await c.query('SELECT version FROM fin_migrations')).rows.map((r) => r.version));
        for (const m of FIN) { if (done.has(m.version)) continue; await c.query('BEGIN'); await c.query(m.sql); await c.query('INSERT INTO fin_migrations (version, name) VALUES ($1, $2)', [m.version, m.name]); await c.query('COMMIT'); }
      };
      const publicState = async (c) => {
        const tables = (await c.query("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY 1")).rows.map((r) => r.table_name);
        const out = {};
        for (const t of tables) out[t] = (await c.query('SELECT md5(coalesce(string_agg(x::text, \'|\' ORDER BY x::text), \'\')) AS h, count(*)::int AS n FROM public."' + t + '" x')).rows[0];
        return out;
      };
      for (const order of ['finance first', 'app first']) {
        const { c } = await newDb();
        if (order === 'finance first') { await finMigrate(c); await A.migrate(c); } else { await A.migrate(c); await finMigrate(c); }
        const before = await publicState(c);
        assert.ok(Object.keys(before).some((t) => t.startsWith('fin_')), 'finance tables exist');
        await M.importDb(c, preview);
        const back = await M.exportDb(c, R.financePart(preview));
        assert.ok(same(back, preview), order + ': round trip still exact next to the finance tables');
        await finMigrate(c); await A.migrate(c); // both re-run cleanly
        assert.deepEqual(await publicState(c), before, order + ': finance tables untouched');
        // The two schemas' locks are independent: holding one never blocks the other.
        const other = new Client({ connectionString: cluster.url('tb_app_' + n) }); await other.connect();
        await c.query('SELECT pg_advisory_lock(727001)');
        const t = Date.now(); await other.query('BEGIN'); await other.query('SELECT pg_advisory_xact_lock($1)', [A.LOCK_KEY]); await other.query('COMMIT');
        assert.ok(Date.now() - t < 1000, 'the app lock does not wait for the finance lock');
        await c.query('SELECT pg_advisory_unlock(727001)'); await other.end();
      }
      ok('8. finance tables never touched; schemas migrate in either order; separate locks');
    }

    // 9. Rollback rehearsal: an exported file runs the real website
    {
      const { c } = await newDb();
      await M.importDb(c, preview);
      const restored = path.join(work, 'restored.json');
      const back = await M.exportDb(c, R.financePart(preview));
      fs.writeFileSync(restored, JSON.stringify(back));
      assert.equal(fs.readFileSync(restored, 'utf8'), JSON.stringify(preview), 'the restored file is byte-identical');
      const site = H.sandbox('pf-apg-site-');
      try {
        fs.copyFileSync(restored, site.dbFile);
        const port = H.randomPort();
        const server = await H.startServer(site.dir, port, { LEDGER_SECRET: process.env.LEDGER_SECRET, TOKENBLOX_SANDBOX: '1', TESTPAY_WEBHOOK_SECRET: 'apg-testpay-secret-0123456789' });
        const request = H.client(port);
        const login = await request('GET', '/login');
        const dash = await request('GET', '/matches', seed.sessions.player);
        const admin2 = await request('GET', '/admin', seed.sessions.admin);
        const { stopServer } = H; await stopServer(server);
        assert.equal(login.status, 200, 'sign-in page');
        assert.equal(dash.status, 200, 'a player\'s Matches page');
        assert.equal(admin2.status, 200, 'the admin overview');
        const security = require(path.join(site.dir, 'lib', 'security.js'));
        const issues = H.seriousIssues(security, JSON.parse(fs.readFileSync(site.dbFile, 'utf8')));
        assert.deepEqual(issues, [], 'integrity check after running on the restored file');
      } finally { site.cleanup(); }
      ok('9. rollback rehearsal: exported file is identical and runs the website');
    }

    await admin.end().catch(() => {});
    console.log('TokenBlox app store PostgreSQL tests passed (' + results.length + ' groups, PostgreSQL ' + cluster.version + ')');
    process.exit(0);
  } finally { box.cleanup(); fs.rmSync(work, { recursive: true, force: true }); }
})().catch((e) => { console.error(e); process.exit(1); });
