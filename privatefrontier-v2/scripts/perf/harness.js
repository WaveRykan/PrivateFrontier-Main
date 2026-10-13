'use strict';
// Shared by the Release B test scripts: copies server.js, lib/ and public/ into a throwaway
// folder, writes synthetic data there and runs the real server on it. Nothing external is
// configured (no Discord, Roblox, Bloxlink or payment provider), so nothing leaves the machine,
// and the real data/db.json is never read or written.
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');

const APP = path.join(__dirname, '..', '..');

function sandbox(prefix = 'pf-perf-', app = APP) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  for (const item of ['server.js', 'package.json', 'lib', 'public']) fs.cpSync(path.join(app, item), path.join(dir, item), { recursive: true });
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
  fs.symlinkSync(fs.realpathSync(path.join(APP, 'node_modules')), path.join(dir, 'node_modules'), 'junction');
  const dbFile = path.join(dir, 'data', 'db.json');
  if (!path.resolve(dbFile).startsWith(dir + path.sep)) throw new Error('refusing to write outside the sandbox');
  return { dir, dbFile, cleanup: () => { try { fs.unlinkSync(path.join(dir, 'node_modules')); } catch {} try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} } };
}

// keepBody: false only counts the response bytes (load tests do not need the pages).
function client(port, { keepBody = true, timeoutMs = 60000 } = {}) {
  const agent = new http.Agent({ keepAlive: true, maxSockets: 4096 });
  return function request(method, pathname, token, form, extraHeaders = {}) {
    return new Promise((resolve) => {
      const body = form ? new URLSearchParams(form).toString() : null;
      const started = process.hrtime.bigint();
      const req = http.request({ host: '127.0.0.1', port, method, path: pathname, agent, timeout: timeoutMs, headers: {
        'user-agent': 'Mozilla/5.0 (TokenBlox test) Chrome/130', accept: 'text/html,application/json',
        ...(token ? { cookie: 'pf_session=' + token } : {}),
        ...(body !== null ? { 'content-type': 'application/x-www-form-urlencoded', 'content-length': Buffer.byteLength(body), origin: 'http://127.0.0.1:' + port } : {}),
        ...extraHeaders
      } }, (res) => {
        let data = '', size = 0;
        if (keepBody) res.setEncoding('utf8');
        res.on('data', (c) => { size += c.length; if (keepBody) data += c; });
        res.on('end', () => resolve({ status: res.statusCode, location: res.headers.location || '', body: data, size, ms: Number(process.hrtime.bigint() - started) / 1e6 }));
      });
      req.on('timeout', () => req.destroy(new Error('timeout')));
      req.on('error', (e) => resolve({ status: 0, error: e.message, body: '', size: 0, location: '', ms: Number(process.hrtime.bigint() - started) / 1e6 }));
      if (body !== null) req.write(body);
      req.end();
    });
  };
}

// Starts server.js in the sandbox and resolves once /healthz answers. `argv` replaces the node
// arguments (for example a CPU profile).
function startServer(dir, port, env = {}, argv = ['server.js']) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, argv, {
      cwd: dir, stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH: process.env.PATH, NODE_ENV: 'development', PORT: String(port), LEDGER_SECRET: 'perf-ledger-secret-' + port, PF_QUIET_SECURITY_LOG: '1', BOT_API_KEY: 'perf-test-bot-key-0123456789abcdef0123', ...env }
    });
    // A test that fails or is interrupted must not leave its server running.
    const reap = () => { if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL'); };
    process.on('exit', reap);
    child.once('exit', () => process.removeListener('exit', reap));
    let log = '';
    const keep = (d) => { log += d; if (log.length > 40000) log = log.slice(-20000); };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    child.log = () => log;
    const request = client(port);
    const started = Date.now();
    const poll = async () => {
      if (child.exitCode !== null) return reject(new Error('server exited: ' + log.slice(-2000)));
      const r = await request('GET', '/healthz');
      if (r.status === 200) return resolve(child);
      if (Date.now() - started > 600000) return reject(new Error('server did not start: ' + log.slice(-2000)));
      setTimeout(poll, 200);
    };
    poll();
  });
}

function stopServer(child, signal = 'SIGTERM') {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null) return resolve(child ? child.exitCode : null);
    child.once('exit', (code, sig) => resolve(code === null ? sig : code));
    child.kill(signal);
  });
}

// Chromium never opens some ports (net::ERR_UNSAFE_PORT), so a browser test on one of them fails.
const UNSAFE_PORTS = new Set([5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697]);
const randomPort = () => { let port; do port = 5000 + Math.floor(Math.random() * 3000); while (UNSAFE_PORTS.has(port)); return port; };

// --name value / --flag command-line options.
function parseArgs(argv = process.argv.slice(2)) {
  return Object.fromEntries(argv.reduce((acc, a, i, all) => { if (a.startsWith('--')) acc.push([a.slice(2), all[i + 1] && !all[i + 1].startsWith('--') ? all[i + 1] : '1']); return acc; }, []));
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const matchIdOf = (location) => (String(location).match(/\/matches\/(mat_[a-f0-9]+)/) || [])[1] || null;
const statusCount = (list) => list.reduce((acc, r) => { const k = r.status || ('0 ' + (r.error || 'no answer')); acc[k] = (acc[k] || 0) + 1; return acc; }, {});
const pct = (sorted, p) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] : 0);
// The free 1v1 every test plays (no Tokens move).
const FREE_MATCH = { mode: '1v1', region: 'EU', entryPreset: 'free', firstTo: '5', ruleset: 'Standard', platformPreference: 'both', visibility: 'public' };
// Integrity problems that matter after a test (the key notice and fast-gain alerts are expected
// with synthetic data).
const seriousIssues = (security, data) => security.integrityCheck(data).filter((i) => ['high', 'critical'].includes(i.severity) && !/^(ledger_key|fast_gain)/.test(i.key));

module.exports = { APP, sandbox, client, startServer, stopServer, randomPort, parseArgs, wait, matchIdOf, statusCount, pct, FREE_MATCH, seriousIssues };
