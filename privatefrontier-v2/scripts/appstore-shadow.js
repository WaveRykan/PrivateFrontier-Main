'use strict';
// Release B2-0: runs existing test suites with the app store's change tracking in shadow mode
// (PF_APPSTORE_SHADOW=1). Storage does not change (db.json is written as always); every save also
// checks that the records the tracker marked as changed cover every real change. The run fails if
// anything was missed, and lists objects shared between records (aliases), which tracking can only
// cover when they are reached through each record.
//
//   node scripts/appstore-shadow.js ["suite args" ...]     (default: the suites below)
// Only suites that run the real server save through lib/store.js, so only they are listed. The
// check snapshots the whole database on every save, so it is far too slow for load tests; saves
// still run one at a time, so the code paths (not concurrency) are what decide coverage.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SUITES = process.argv.slice(2).length ? process.argv.slice(2) : ['site-smoke', 'workflow-smoke'];
// Known and harmless: server.js copies settings.maintenance onto the signed-in player
// (user.platformMaintenance) on every request. It is a real stored write (listed for B2-1 in
// RELEASE_B2_PLAN.md), and both records are marked. Any other shared object fails the run.
const known = (a) => a.keys.join(',').startsWith('enabled,message') && a.records.every((k) => k === 'meta/settings' || k.startsWith('users/'));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-shadow-'));
const report = path.join(dir, 'report.jsonl');
let failed = false;
const summary = [];
for (const entry of SUITES) {
  const [suite, ...suiteArgs] = entry.split(' ');
  try { fs.rmSync(report, { force: true }); fs.rmSync(report + '.status', { force: true }); } catch {}
  const started = Date.now();
  const r = spawnSync(process.execPath, [path.join(__dirname, suite + '.js'), ...suiteArgs], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, PF_APPSTORE_SHADOW: '1', PF_APPSTORE_SHADOW_REPORT: report }, timeout: 20 * 60000, maxBuffer: 64 * 1024 * 1024 });
  const lines = fs.existsSync(report) ? fs.readFileSync(report, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  const missed = lines.flatMap((l) => l.missed || []);
  const aliases = lines.flatMap((l) => l.aliases || []);
  let checks = 0;
  try { checks = JSON.parse(fs.readFileSync(report + '.status', 'utf8')).checks; } catch {}
  const unexpected = aliases.filter((a) => !known(a));
  summary.push({ suite, exit: r.status, seconds: Math.round((Date.now() - started) / 1000), checks, missed: missed.length, aliases: aliases.length, unexpected: unexpected.length });
  if (r.status !== 0) { failed = true; console.error('✗ ' + suite + ' failed under shadow mode:\n' + String(r.stderr || '').slice(-3000) + String(r.stdout || '').slice(-1500)); }
  if (missed.length) { failed = true; console.error('✗ ' + suite + ': changes the tracker did not mark:\n' + JSON.stringify(missed.slice(0, 20), null, 1)); }
  if (unexpected.length) { failed = true; console.error('✗ ' + suite + ': objects shared between records (tracking would miss a write reached through only one of them):\n' + JSON.stringify(unexpected.slice(0, 10), null, 1)); }
  if (aliases.length) console.log('  ' + suite + ': objects shared between records (all were marked): ' + JSON.stringify([...new Map(aliases.map((a) => [JSON.stringify(a.records.map((k) => k.split('/')[0])) + a.keys, a])).values()].slice(0, 10)));
}
fs.rmSync(dir, { recursive: true, force: true });
for (const s of summary) console.log((s.exit === 0 && !s.missed && !s.unexpected ? '  ✓ ' : '  ✗ ') + s.suite.padEnd(18) + ' saves checked in the last server: ' + String(s.checks).padStart(5) + '   missed: ' + s.missed + '   shared objects: ' + s.aliases + ' (unexpected ' + s.unexpected + ')   (' + s.seconds + ' s)');
if (failed) { console.error('App store shadow run FAILED'); process.exit(1); }
console.log('App store shadow run passed (' + summary.length + ' suites, nothing missed)');
