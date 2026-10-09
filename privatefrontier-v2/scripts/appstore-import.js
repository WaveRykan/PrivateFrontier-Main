'use strict';
// Release B2-0: imports a COPY of a TokenBlox db.json into an isolated staging PostgreSQL (app
// schema only), in one transaction. Refuses: NODE_ENV=production, a missing --staging flag, the
// live data file, a non-empty app schema, a database that holds finance records, and data that
// contains the app store's reserved keys. Never writes any file and never touches fin_* tables.
//
//   APPSTORE_DATABASE_URL=postgres://... node scripts/appstore-import.js --db copy-of-db.json --staging [--note "text"]
const fs = require('fs');
const M = require('../lib/appStore/migration');
const { parseArgs } = require('./perf/harness');

(async () => {
  const args = parseArgs();
  M.assertNotProduction();
  if (!args.staging) throw new Error('Pass --staging to confirm this is an isolated staging database with synthetic data.');
  if (!args.db) throw new Error('--db <copy of db.json> is required.');
  M.refuseLiveFile(args.db);
  const url = args.url || process.env.APPSTORE_DATABASE_URL;
  if (!url) throw new Error('Set APPSTORE_DATABASE_URL (or --url).');
  const db = JSON.parse(fs.readFileSync(args.db, 'utf8'));
  const { Client } = require('pg');
  const client = new Client({ connectionString: url, application_name: 'tokenblox-appstore-import', statement_timeout: 600000 });
  await client.connect();
  try {
    const t = Date.now();
    const r = await M.importDb(client, db, { note: args.note || 'imported from ' + args.db });
    console.log(JSON.stringify({ ok: true, commitId: r.commitId, rows: r.rows, ms: Date.now() - t, sourceSha256: r.sourceSha256, counts: r.counts }, null, 2));
  } finally { await client.end(); }
})().catch((e) => { console.error('Import refused: ' + e.message); process.exit(1); });
