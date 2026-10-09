'use strict';
// Release B2-0: read-only checks.
//   --db file.json --url ...   compares the file with the app schema: per-table counts and
//                              fingerprints, derived columns recomputed, full byte-for-byte rebuild.
//   --db file.json --invariants   lists violations of the rules B2-1 would turn into database
//                              constraints (no database needed).
// Exit code 1 when anything differs.
const fs = require('fs');
const M = require('../lib/appStore/migration');
const { parseArgs } = require('./perf/harness');

(async () => {
  const args = parseArgs();
  M.assertNotProduction();
  if (!args.db) throw new Error('--db <file> is required.');
  const db = JSON.parse(fs.readFileSync(args.db, 'utf8'));
  if (args.invariants) {
    const report = M.invariants(db);
    for (const r of report) console.log((r.violations ? '✗ ' : '✓ ') + r.rule + (r.violations ? ': ' + r.violations + ' ' + JSON.stringify(r.examples) : ''));
    if (!args.url && !process.env.APPSTORE_DATABASE_URL) process.exit(report.some((r) => r.violations) ? 1 : 0);
  }
  const url = args.url || process.env.APPSTORE_DATABASE_URL;
  if (!url) throw new Error('Set APPSTORE_DATABASE_URL (or --url), or use --invariants alone.');
  const { Client } = require('pg');
  const client = new Client({ connectionString: url, application_name: 'tokenblox-appstore-verify', statement_timeout: 600000 });
  await client.connect();
  try {
    await client.query('BEGIN READ ONLY');
    const v = await M.verifyDb(client, db);
    await client.query('COMMIT');
    for (const [t, r] of Object.entries(v.tables)) console.log((r.same ? '✓ ' : '✗ ') + t.padEnd(20) + ' file ' + r.file + '  database ' + r.database);
    if (v.stale.length) console.log('✗ derived columns out of date: ' + JSON.stringify(v.stale.slice(0, 5)));
    console.log((v.identical ? '✓' : '✗') + ' full rebuild identical to the file');
    process.exit(v.ok ? 0 : 1);
  } finally { await client.end().catch(() => {}); }
})().catch((e) => { console.error('Verify failed: ' + e.message); process.exit(1); });
