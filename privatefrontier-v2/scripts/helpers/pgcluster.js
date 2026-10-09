'use strict';
// A private, throwaway PostgreSQL cluster for tests (Release B2-0): initdb + pg_ctl in a temporary
// folder, Unix socket only (no TCP), deleted afterwards. It never connects to any other database.
// PG_BIN can point at the folder holding initdb and pg_ctl. Returns null when PostgreSQL's server
// programs are not installed (callers skip, or fail when *_PG_REQUIRED=1).
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

function findBin() {
  const ok = (dir) => dir && fs.existsSync(path.join(dir, 'initdb')) && fs.existsSync(path.join(dir, 'pg_ctl'));
  if (ok(process.env.PG_BIN)) return process.env.PG_BIN;
  try { for (const v of fs.readdirSync('/usr/lib/postgresql').sort((a, b) => Number(b) - Number(a))) if (ok('/usr/lib/postgresql/' + v + '/bin')) return '/usr/lib/postgresql/' + v + '/bin'; } catch {}
  try { const w = execFileSync('sh', ['-c', 'command -v initdb'], { encoding: 'utf8' }).trim(); if (w && ok(path.dirname(w))) return path.dirname(w); } catch {}
  return null;
}

// fsync stays on by default: crash tests need real durability.
function start({ fsync = true } = {}) {
  const bin = findBin();
  if (!bin) return null;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-apppg-'));
  const data = path.join(root, 'data'), sock = path.join(root, 'sock');
  fs.mkdirSync(sock);
  const asRoot = typeof process.getuid === 'function' && process.getuid() === 0;
  // initdb refuses to run as root: use the postgres system account when we are root.
  const run = (cmd) => (asRoot ? execFileSync('su', ['postgres', '-s', '/bin/sh', '-c', cmd], { stdio: 'pipe' }) : execFileSync('sh', ['-c', cmd], { stdio: 'pipe' }));
  if (asRoot) execFileSync('chown', ['-R', 'postgres', root]);
  fs.chmodSync(root, 0o755);
  const port = 20000 + crypto.randomInt(9000);
  const q = (s) => "'" + s.replace(/'/g, "'\\''") + "'";
  let started = false;
  const stop = () => {
    if (started) { try { run(q(bin + '/pg_ctl') + ' -D ' + q(data) + ' -m immediate stop'); } catch {} started = false; }
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
  };
  process.on('exit', stop);
  run(q(bin + '/initdb') + ' -D ' + q(data) + ' --auth=trust -U tb -E UTF8 --no-locale');
  run(q(bin + '/pg_ctl') + ' -D ' + q(data) + ' -l ' + q(path.join(root, 'pg.log')) + ' -w -o ' + q('-p ' + port + ' -k ' + sock + " -c listen_addresses='' -c fsync=" + (fsync ? 'on' : 'off')) + ' start');
  started = true;
  const url = (db = 'postgres') => 'postgresql://tb@' + encodeURIComponent(sock) + ':' + port + '/' + db;
  // A database crash (no shutdown work at all) and a restart with crash recovery.
  const crash = () => { run(q(bin + '/pg_ctl') + ' -D ' + q(data) + ' -m immediate stop'); started = false; };
  const restart = () => { run(q(bin + '/pg_ctl') + ' -D ' + q(data) + ' -l ' + q(path.join(root, 'pg.log')) + ' -w -o ' + q('-p ' + port + ' -k ' + sock + " -c listen_addresses='' -c fsync=" + (fsync ? 'on' : 'off')) + ' start'); started = true; };
  return { bin, root, url, stop, crash, restart, version: path.basename(path.dirname(bin)) };
}

module.exports = { start, findBin };
