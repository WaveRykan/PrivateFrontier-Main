'use strict';
// Measures what one database save costs at a given data size: normalizeDb, JSON.stringify,
// the fsynced write and the JSON.parse on reload. Runs in a throwaway copy of lib/.
//   node scripts/perf/save-cost.js <db.json> [runs]
const fs = require('fs'), os = require('os'), path = require('path');
const src = path.resolve(process.argv[2]);
const runs = Number(process.argv[3] || 3);
const box = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-savecost-'));
fs.cpSync(path.join(__dirname, '..', '..', 'lib'), path.join(box, 'lib'), { recursive: true });
fs.mkdirSync(path.join(box, 'data'));
fs.copyFileSync(src, path.join(box, 'data', 'db.json'));
process.chdir(box);
process.env.PF_QUIET_SECURITY_LOG = '1';
process.env.LEDGER_SECRET = process.env.LEDGER_SECRET || 'save-cost-secret';
const store = require(path.join(box, 'lib', 'store.js'));
const time = (fn) => { const t = process.hrtime.bigint(); const r = fn(); return [Number(process.hrtime.bigint() - t) / 1e6, r]; };
const [loadMs, db] = time(() => store.loadDb());
const out = { file: path.basename(src), mb: +(fs.statSync(src).size / 1048576).toFixed(1), firstLoadMs: Math.round(loadMs), runs: [] };
for (let i = 0; i < runs; i++) {
  const [normMs] = time(() => store.normalizeDb(db));
  const [strMs, json] = time(() => JSON.stringify(db));
  const [saveMs] = time(() => store.saveDb(db));
  const [parseMs] = time(() => JSON.parse(json));
  out.runs.push({ normalizeMs: Math.round(normMs), stringifyMs: Math.round(strMs), saveDbMs: Math.round(saveMs), parseMs: Math.round(parseMs) });
}
out.rssMb = Math.round(process.memoryUsage().rss / 1048576);
console.log(JSON.stringify(out));
fs.rmSync(box, { recursive: true, force: true });
