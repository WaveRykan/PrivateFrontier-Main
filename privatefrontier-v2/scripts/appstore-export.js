'use strict';
// Release B2-0: rebuilds a db.json from the app schema (the rollback tool). Money-owned parts
// (ledger, finance, giftCards, settings.finance, settings.countries) come from --finance-from
// (a db.json copy); the finance store adds anything newer from its own database at start-up.
// Writes only to a NEW file: refuses to overwrite a file or to write the live data file.
//
// WITHOUT --finance-from the file holds application data only: no ledger, finance or gift cards,
// and settings.finance / settings.countries are left out. That is NOT a recovery file (a site
// started on it would show every balance as zero); the result line says "withFinance": false.
// Use --finance-from for any file meant for rollback.
//
//   Recovery file:      APPSTORE_DATABASE_URL=postgres://... node scripts/appstore-export.js --out restored.json --finance-from copy.json
//   Application data:   APPSTORE_DATABASE_URL=postgres://... node scripts/appstore-export.js --out app-data.json
const fs = require('fs');
const M = require('../lib/appStore/migration');
const R = require('../lib/appStore/rows');
const { parseArgs } = require('./perf/harness');

(async () => {
  const args = parseArgs();
  M.assertNotProduction();
  if (!args.out) throw new Error('--out <new file> is required.');
  M.refuseLiveFile(args.out);
  if (fs.existsSync(args.out)) throw new Error(args.out + ' already exists; choose a new file.');
  const url = args.url || process.env.APPSTORE_DATABASE_URL;
  if (!url) throw new Error('Set APPSTORE_DATABASE_URL (or --url).');
  const finance = args['finance-from'] ? R.financePart(JSON.parse(fs.readFileSync(args['finance-from'], 'utf8'))) : {};
  const { Client } = require('pg');
  const client = new Client({ connectionString: url, application_name: 'tokenblox-appstore-export' });
  await client.connect();
  try {
    const db = await M.exportDb(client, finance);
    const text = JSON.stringify(db);
    const fd = fs.openSync(args.out, 'wx', 0o600);
    try { fs.writeFileSync(fd, text); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    console.log(JSON.stringify({ ok: true, out: args.out, bytes: Buffer.byteLength(text), sha256: M.sha256(text), withFinance: Boolean(args['finance-from']) }));
  } finally { await client.end(); }
})().catch((e) => { console.error('Export refused: ' + e.message); process.exit(1); });
