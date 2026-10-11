#!/usr/bin/env node
// Restores data/db.json and the uploaded files from a backup made by TokenBlox
// (Admin -> Security -> Backups). Stop the website first, then run:
//   node scripts/restore-backup.js <backup file> [--remove-extra-files]
// The file may be a path or just a name from the backups folder. The current db.json is kept
// next to it as db.json.before-restore-<time>.
// Uploaded files (profile backgrounds, chat/evidence/ticket uploads, gift store pictures) come
// from the backup's file list (<name>.files.json.gz) and the files/ folder next to the backup.
// Missing or changed files are written back; files newer than the backup stay, unless
// --remove-extra-files is given. A file list naming a path outside the upload folders is
// refused before anything is changed. The ledger key is not in backups: set LEDGER_SECRET.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const store = require('../lib/store');
const security = require('../lib/security');

const args = process.argv.slice(2);
const removeExtra = args.includes('--remove-extra-files');
const arg = args.find((a) => !a.startsWith('--'));
const unknown = args.filter((a) => a.startsWith('--') && a !== '--remove-extra-files');
if (!arg || unknown.length) {
  console.log('Usage: node scripts/restore-backup.js <backup file> [--remove-extra-files]\n\nNewest backups:');
  for (const b of security.listBackups().slice(0, 10)) { const n = security.backupFileCount(b.name); console.log('  ' + b.name + '  ' + b.at + '  ' + (b.bytes / 1024).toFixed(1) + ' KB' + (n === null ? '' : '  ' + n + ' files')); }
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
// The file list is checked before anything is changed.
const listFile = security.backupManifestFor(file);
let files = null;
if (listFile && fs.existsSync(listFile)) {
  try { files = security.readBackupManifest(listFile); } catch (err) {
    console.error('This backup cannot be used: ' + err.message + '. Nothing was changed.');
    process.exit(1);
  }
}

fs.mkdirSync(store.DATA_DIR, { recursive: true });
if (fs.existsSync(store.DB_FILE)) {
  const keep = store.DB_FILE + '.before-restore-' + new Date().toISOString().replace(/[:.]/g, '-');
  fs.copyFileSync(store.DB_FILE, keep);
  console.log('Current database kept as ' + path.basename(keep));
}
// A deliberate restore: the saved ledger head would otherwise report the older ledger as
// tampering. Cleared before the restored file is written; the next start writes a fresh head.
fs.rmSync(path.join(store.DATA_DIR, 'ledger.head'), { force: true });
fs.writeFileSync(store.DB_FILE + '.tmp', JSON.stringify(parsed, null, 2), { mode: 0o600 });
fs.renameSync(store.DB_FILE + '.tmp', store.DB_FILE);
console.log('Restored ' + parsed.users.length + ' player' + (parsed.users.length === 1 ? '' : 's') + ' and ' + parsed.ledger.length + ' transactions from ' + path.basename(file) + '.');
if (!files) {
  console.log('This backup has no list of uploaded files (made before files were kept, or copied without ' + (listFile ? path.basename(listFile) : 'its file list') + '). Uploaded files were left as they are.');
} else {
  const r = security.restoreBackupFiles(file, { files, removeExtra });
  console.log(r.total + ' uploaded files: ' + r.written + ' written, ' + r.unchanged + ' already there' + (removeExtra ? ', ' + r.removed + ' newer files removed' : '') + '.');
  if (r.missing.length) console.error('Warning: ' + r.missing.length + ' file(s) are missing or damaged in ' + path.join(path.dirname(file), 'files') + ' and were not restored: ' + r.missing.slice(0, 10).join(', ') + (r.missing.length > 10 ? ' ...' : ''));
  if (r.skipped.length) console.error('Warning: ' + r.skipped.length + ' file(s) were skipped because a link or folder is in the way: ' + r.skipped.slice(0, 10).join(', '));
}
console.log('Start the website again.');
