#!/usr/bin/env node
// Restores data/db.json from a backup made by TokenBlox (Admin -> Security -> Backups).
// Stop the website first, then run:  node scripts/restore-backup.js <backup file>
// The file may be a path or just a name from the backups folder. The current db.json is kept
// next to it as db.json.before-restore-<time>.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const store = require('../lib/store');
const security = require('../lib/security');

const arg = process.argv[2];
if (!arg) {
  console.log('Usage: node scripts/restore-backup.js <backup file>\n\nNewest backups:');
  for (const b of security.listBackups().slice(0, 10)) console.log('  ' + b.name + '  ' + b.at + '  ' + (b.bytes / 1024).toFixed(1) + ' KB');
  process.exit(1);
}
const file = fs.existsSync(arg) ? arg : path.join(security.backupDir(), path.basename(arg));
if (!fs.existsSync(file)) { console.error('Backup not found: ' + arg); process.exit(1); }

let parsed;
try {
  const raw = file.endsWith('.gz') ? zlib.gunzipSync(fs.readFileSync(file)) : fs.readFileSync(file);
  parsed = JSON.parse(raw.toString('utf8'));
  if (!parsed || !Array.isArray(parsed.users) || !Array.isArray(parsed.ledger)) throw new Error('it does not look like a TokenBlox database');
} catch (err) {
  console.error('This backup cannot be used: ' + err.message);
  process.exit(1);
}

fs.mkdirSync(store.DATA_DIR, { recursive: true });
if (fs.existsSync(store.DB_FILE)) {
  const keep = store.DB_FILE + '.before-restore-' + new Date().toISOString().replace(/[:.]/g, '-');
  fs.copyFileSync(store.DB_FILE, keep);
  console.log('Current database kept as ' + path.basename(keep));
}
fs.writeFileSync(store.DB_FILE + '.tmp', JSON.stringify(parsed, null, 2), { mode: 0o600 });
fs.renameSync(store.DB_FILE + '.tmp', store.DB_FILE);
// A deliberate restore: the saved ledger head would otherwise report the older ledger as
// tampering. The next start writes a fresh head.
fs.rmSync(path.join(store.DATA_DIR, 'ledger.head'), { force: true });
console.log('Restored ' + parsed.users.length + ' players and ' + parsed.ledger.length + ' transactions from ' + path.basename(file) + '. Start the website again.');
