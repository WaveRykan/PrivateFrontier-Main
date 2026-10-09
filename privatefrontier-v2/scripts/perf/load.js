'use strict';
// TokenBlox load test (Release B). Boots the real server.js in a throwaway folder on synthetic
// data (scripts/perf/synth.js), then drives it with many signed-in synthetic players over HTTP.
// Nothing external is called (no Discord, Roblox, Bloxlink or payment provider is configured),
// matches are free (no Tokens move) and the real data/db.json is never touched.
//
//   node scripts/perf/load.js --users 10000 --vus 200 --seconds 60 --mix browse
//
// Options
//   --users N      registered players in the synthetic data (default 2000)
//   --vus N        virtual players acting at the same time (default 100)
//   --seconds N    how long to run (default 30)
//   --think MS     pause between one player's requests (default 0 = as fast as possible)
//   --mix NAME     browse | actions | mixed | realistic (default mixed). realistic: every VU is one
//                  online player who reads each page for 8-20 s, and 3 in 10 times plays a match
//                  with another player instead, both match rooms polling every 2.5 s (as the
//                  browser does) for --play seconds before reporting
//   --play S       how long a realistic match is played (default 30)
//   --ramp a,b,c   run several steps with these VU counts, one after the other
//   --spike N      after the run, N players fire one request each at the same moment
//   --json FILE    also write the results as JSON
//   --prof DIR     write a CPU profile of the server into DIR
//   --series N     keep every Nth one-second sample (RSS, CPU, lag, queue) in the JSON, for endurance runs
//   --app DIR      test another checkout of privatefrontier-v2 (the synthetic data stays the same)
//
// Reported per step: requests/s, successes, errors by kind, p50/p95/p99 per route, server CPU
// and RAM (from /proc), event-loop lag and POST queue length (from the internal /healthz).
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { sandbox, client, startServer, stopServer, parseArgs, matchIdOf, pct, FREE_MATCH } = require('./harness');

const args = parseArgs();
const USERS = Number(args.users || 2000);
const SECONDS = Number(args.seconds || 30);
const THINK = Number(args.think || 0);
const MIX = args.mix || 'mixed';
const STEPS = args.ramp ? String(args.ramp).split(',').map(Number) : [Number(args.vus || 100)];
const SPIKE = Number(args.spike || 0);
const PLAY_MS = Number(args.play || 30) * 1000;

// --app DIR runs another checkout's server.js/lib/public (for before/after comparisons).
const box = sandbox('pf-load-', args.app ? path.resolve(args.app) : undefined);
const PORT = 4800 + Math.floor(Math.random() * 900);
let child = null;
process.on('exit', () => { if (child && child.exitCode === null) child.kill('SIGKILL'); box.cleanup(); });
process.on('SIGINT', () => process.exit(130));

const t0 = Date.now();
const { db, tokens, userIds } = require('./synth')(box.dir, USERS);
db.settings.resultDelaySeconds = 1; // results can be reported one second after the start
db.settings.shop = { ...(db.settings.shop || {}), vipMatchLimit: 6 };
fs.writeFileSync(box.dbFile, JSON.stringify(db));
const synthNames = db.users.filter((u) => u.id.startsWith('usr_s')).map((u) => u.username);
const userIdByToken = new Map(tokens.map((t, i) => [t, userIds[i]]));
console.log(`[load] synthetic data: ${db.users.length} players, ${db.matches.length} matches, ${db.ledger.length} ledger entries, ${(fs.statSync(box.dbFile).size / 1048576).toFixed(1)} MB (${Date.now() - t0} ms)`);

// Pages are not kept, only their size; a request with no answer after 30 s counts as an error.
const request = client(PORT, { keepBody: false, timeoutMs: 30000 });

async function boot() {
  const started = Date.now();
  // --prof DIR: CPU profile of the server (written when the test stops it with SIGTERM).
  const argv = args.prof ? ['--cpu-prof', '--cpu-prof-dir=' + path.resolve(args.prof), '-e', "process.on('SIGTERM',()=>process.exit(0));require('./server.js')"] : ['server.js'];
  child = await startServer(box.dir, PORT, args.nocooldowns ? { PF_TEST_NO_COOLDOWNS: '1' } : {}, argv);
  return Date.now() - started;
}

// ---- server resource sampling (Linux /proc) ----
const CLK = 100;
function procSample() {
  try {
    const stat = fs.readFileSync('/proc/' + child.pid + '/stat', 'utf8').split(') ')[1].split(' ');
    const cpuTicks = Number(stat[11]) + Number(stat[12]);
    const rss = Number(fs.readFileSync('/proc/' + child.pid + '/status', 'utf8').match(/VmRSS:\s+(\d+)/)[1]) / 1024;
    return { cpuTicks, rss, at: Date.now() };
  } catch { return null; }
}
function monitor() {
  const samples = [], t0 = Date.now();
  let prev = procSample(), stop = false;
  const tick = async () => {
    if (stop) return;
    const cur = procSample();
    const h = await new Promise((resolve) => {
      const req = http.get({ host: '127.0.0.1', port: PORT, path: '/healthz', agent: false, timeout: 5000 }, (res) => { let b = ''; res.on('data', (c) => { b += c; }); res.on('end', () => { try { resolve(JSON.parse(b)); } catch { resolve({}); } }); });
      req.on('error', () => resolve({})); req.on('timeout', () => { req.destroy(); resolve({}); });
    });
    if (prev && cur) samples.push({ t: Math.round((cur.at - t0) / 1000), cpu: ((cur.cpuTicks - prev.cpuTicks) / CLK) / ((cur.at - prev.at) / 1000) * 100, rss: cur.rss, lag: Number(h.lagMs || 0), queued: Number(h.queued || 0) });
    prev = cur;
    setTimeout(tick, 1000);
  };
  setTimeout(tick, 1000);
  return { done: () => { stop = true; return samples; } };
}

// ---- what a virtual player does ----
const pick = (list) => list[Math.floor(Math.random() * list.length)];
const BROWSE = [
  ['dashboard', () => '/dashboard'], ['matches', () => '/matches'], ['leaderboard', () => '/leaderboard'],
  ['leaderboard month', () => '/leaderboard?period=month'], ['profile (other)', () => '/players/' + pick(synthNames)],
  ['shop', () => '/shop'], ['tournaments', () => '/tournaments'], ['history', () => '/history'],
  ['player search', () => '/api/search/players?q=' + encodeURIComponent('Synth' + Math.floor(Math.random() * 999))],
  ['own profile', () => '/profile'], ['wallet', () => '/wallet']
];

// One full free 1v1 between two players: create, join, both Ready at once, chat, both report.
// playMs: both match rooms stay open that long, polling like the browser does (realistic mix).
async function matchFlow(a, b, rec, playMs = 0) {
  const c = await rec('match create', 'POST', '/matches/create', a, FREE_MATCH);
  const id = matchIdOf(c.location);
  if (!id) return;
  await rec('match join', 'POST', '/matches/' + id + '/join', b, {});
  await Promise.all([rec('match ready', 'POST', '/matches/' + id + '/ready', a, {}), rec('match ready', 'POST', '/matches/' + id + '/ready', b, {})]);
  await rec('match chat', 'POST', '/matches/' + id + '/chat', a, { message: 'gg, ready when you are' });
  await rec('match room', 'GET', '/matches/' + id, b);
  if (playMs) {
    const until = Date.now() + playMs;
    const poll = async (who) => { while (Date.now() < until) { await new Promise((r) => setTimeout(r, 2500)); await rec('match live poll', 'GET', '/matches/' + id + '/live', who); } };
    await Promise.all([poll(a), poll(b)]);
  } else await new Promise((r) => setTimeout(r, 1100));
  const winner = userIdByToken.get(a);
  await Promise.all([rec('match report', 'POST', '/matches/' + id + '/report', a, { winnerId: winner }), rec('match report', 'POST', '/matches/' + id + '/report', b, { winnerId: winner })]);
}


async function runStep(vus) {
  const routes = new Map(), statuses = new Map();
  let total = 0, ok = 0, bytes = 0;
  const errors = { server5xx: 0, busy503: 0, limited429: 0, client4xx: 0, network: 0 };
  const netErrors = [], slowOnes = [];
  const rec = async (label, method, p, token, form) => {
    const issuedAt = Date.now();
    const r = await request(method, p, token, form);
    if (r.status === 0 && netErrors.length < 2000) netErrors.push({ at: issuedAt - started, error: r.error });
    if (r.ms > 5000 && slowOnes.length < 2000) slowOnes.push({ at: issuedAt - started, ms: Math.round(r.ms), label });
    total++; bytes += r.size;
    if (!routes.has(label)) routes.set(label, []);
    routes.get(label).push(r.ms);
    const sc = statuses.get(label) || {}; const key = r.status || 0; sc[key] = (sc[key] || 0) + 1; statuses.set(label, sc);
    if (r.status === 0) errors.network++;
    else if (r.status === 503) errors.busy503++;
    else if (r.status === 429) errors.limited429++;
    else if (r.status >= 500) errors.server5xx++;
    else if (r.status >= 400) errors.client4xx++;
    else ok++;
    return r;
  };
  const started = Date.now();
  const deadline = started + SECONDS * 1000;
  const mon = monitor();
  // Each loop acts as a different synthetic player (real players make a few requests a minute,
  // so one identity per virtual user would only measure the per-player rate limit).
  const worker = async (i) => {
    while (Date.now() < deadline) {
      const n = Math.floor(Math.random() * tokens.length);
      if (MIX === 'realistic') {
        // One VU = one online player; a match brings in a second player, so it counts for two.
        if (Math.random() < 0.3) await matchFlow(tokens[n], tokens[(n + 1) % tokens.length], rec, PLAY_MS);
        else { const [label, make] = pick(BROWSE); await rec(label, 'GET', make(), tokens[n]); await new Promise((r) => setTimeout(r, 8000 + Math.random() * 12000)); }
        continue;
      }
      const doActions = MIX === 'actions' || (MIX === 'mixed' && Math.random() < 0.15);
      if (doActions) await matchFlow(tokens[n], tokens[(n + 1) % tokens.length], rec);
      else { const [label, make] = pick(BROWSE); await rec(label, 'GET', make(), tokens[n]); }
      if (THINK) await new Promise((r) => setTimeout(r, THINK * (0.5 + Math.random())));
    }
  };
  await Promise.all(Array.from({ length: vus }, (_, i) => worker(i)));
  const elapsed = (Date.now() - started) / 1000;
  const samples = mon.done();
  const all = [...routes.values()].flat().sort((x, y) => x - y);
  const per = Object.fromEntries([...routes].map(([k, v]) => { v.sort((x, y) => x - y); return [k, { n: v.length, p50: Math.round(pct(v, 0.5)), p95: Math.round(pct(v, 0.95)), p99: Math.round(pct(v, 0.99)), statuses: statuses.get(k) }]; }));
  const avg = (k) => samples.length ? Math.round(samples.reduce((s, x) => s + x[k], 0) / samples.length) : 0;
  const max = (k) => samples.length ? Math.round(Math.max(...samples.map((x) => x[k]))) : 0;
  return {
    vus, seconds: +elapsed.toFixed(1), requests: total, rps: Math.round(total / elapsed), ok, errorRate: total ? +((total - ok) / total * 100).toFixed(2) : 0, errors,
    p50: Math.round(pct(all, 0.5)), p95: Math.round(pct(all, 0.95)), p99: Math.round(pct(all, 0.99)), max: Math.round(all[all.length - 1] || 0),
    mbOut: +(bytes / 1048576).toFixed(1),
    slowOver5s: slowOnes.length ? { count: slowOnes.length, issuedFromMs: Math.min(...slowOnes.map((e) => e.at)), issuedToMs: Math.max(...slowOnes.map((e) => e.at)), examples: slowOnes.slice(0, 5) } : null,
    networkErrors: netErrors.length ? { count: netErrors.length, firstIssuedMs: Math.min(...netErrors.map((e) => e.at)), lastIssuedMs: Math.max(...netErrors.map((e) => e.at)), kinds: [...new Set(netErrors.map((e) => e.error))].slice(0, 3) } : null, ...(args.series ? { series: samples.filter((_, i) => i % Number(args.series) === 0).map((x) => ({ t: x.t, rssMb: Math.round(x.rss), cpu: Math.round(x.cpu), lagMs: x.lag, queued: x.queued })) } : {}), cpuAvg: avg('cpu'), cpuMax: max('cpu'), rssMaxMb: max('rss'), lagAvgMs: avg('lag'), lagMaxMs: max('lag'), queueMax: max('queued'), routes: per
  };
}

async function spike(n) {
  const started = Date.now();
  const results = await Promise.all(Array.from({ length: n }, (_, i) => request('GET', i % 3 ? '/matches' : '/tournaments', tokens[i % tokens.length])));
  const ms = results.map((r) => r.ms).sort((a, b) => a - b);
  const byStatus = {};
  for (const r of results) byStatus[r.status] = (byStatus[r.status] || 0) + 1;
  const after = await request('GET', '/dashboard', tokens[0]);
  return { requests: n, wallMs: Date.now() - started, byStatus, p50: Math.round(pct(ms, 0.5)), p95: Math.round(pct(ms, 0.95)), p99: Math.round(pct(ms, 0.99)), max: Math.round(ms[ms.length - 1]), recoveredStatus: after.status, recoveredMs: Math.round(after.ms) };
}

(async () => {
  const bootMs = await boot();
  console.log(`[load] server ready in ${bootMs} ms on port ${PORT} (cores here: ${os.cpus().length})`);
  const out = { users: USERS, mix: MIX, think: THINK, bootMs, node: process.version, cores: os.cpus().length, steps: [] };
  for (const vus of STEPS) {
    const r = await runStep(vus);
    out.steps.push(r);
    console.log(`[load] ${vus} VUs: ${r.rps} req/s, ${r.requests} requests, errors ${r.errorRate}% ${JSON.stringify(r.errors)}, p50 ${r.p50} ms, p95 ${r.p95} ms, p99 ${r.p99} ms, CPU avg ${r.cpuAvg}% max ${r.cpuMax}%, RSS max ${r.rssMaxMb} MB, lag avg ${r.lagAvgMs} ms max ${r.lagMaxMs} ms, queue max ${r.queueMax}`);
    for (const [k, v] of Object.entries(r.routes)) console.log(`         ${k.padEnd(18)} n=${String(v.n).padStart(6)}  p50 ${String(v.p50).padStart(5)}  p95 ${String(v.p95).padStart(5)}  p99 ${String(v.p99).padStart(5)} ms  ${JSON.stringify(v.statuses)}`);
  }
  if (SPIKE) { out.spike = await spike(SPIKE); console.log('[load] spike', JSON.stringify(out.spike)); }
  if (args.json) fs.writeFileSync(args.json, JSON.stringify(out, null, 2));
  if (args.prof) await stopServer(child);
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
