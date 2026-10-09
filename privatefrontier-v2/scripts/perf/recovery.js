'use strict';
// Release B restart and recovery test (throwaway copy, synthetic data, free matches only):
//  1. Graceful stop under load (what Railway does on a deploy): SIGTERM while players are
//     creating matches. Every request that got an answer is kept, the server exits by itself,
//     and the restarted server has everything.
//  2. Crash in the middle of saving (SIGKILL): db.json is still complete and valid, nothing that
//     was confirmed to a player is lost, and the integrity checker finds nothing.
//  3. Many requests arriving while the server restarts: refused cleanly (no hang), then served.
//  4. An unreadable db.json at start-up: restored from the newest backup, never replaced by an
//     empty database.
//
//   node scripts/perf/recovery.js [--users 3000]
const fs = require('fs');
const path = require('path');
const assert = require('node:assert/strict');
const { sandbox, client, startServer, stopServer, randomPort, parseArgs, wait, matchIdOf, statusCount, pct, FREE_MATCH: CREATE, seriousIssues } = require('./harness');
const { synthId } = require('./synth');

const args = parseArgs();
const USERS = Number(args.users || 3000);
const box = sandbox('pf-recovery-');
process.on('exit', box.cleanup);
process.env.PF_QUIET_SECURITY_LOG = '1';
const { db, tokens } = require('./synth')(box.dir, USERS);
fs.writeFileSync(box.dbFile, JSON.stringify(db));
const PORT = randomPort();
const ENV = { LEDGER_SECRET: 'recovery-ledger-secret-0123456789' };
process.env.LEDGER_SECRET = ENV.LEDGER_SECRET;
const request = client(PORT);
const read = () => JSON.parse(fs.readFileSync(box.dbFile, 'utf8'));
let next = 0;
const out = [];
const ok = (name, detail) => { out.push({ name, ...detail }); console.log('  ✓ ' + name + ' ' + JSON.stringify(detail)); };

(async () => {
  // 1. Graceful stop under load.
  {
    let server = await startServer(box.dir, PORT, ENV);
    const existing = new Set(read().matches.map((m) => m.id));
    const players = Array.from({ length: 150 }, () => next++);
    const inflight = players.map((i, k) => wait(k * 4).then(() => request('POST', '/matches/create', tokens[i], CREATE)));
    await wait(120);
    const t0 = Date.now();
    const exit = stopServer(server, 'SIGTERM');
    const res = await Promise.all(inflight);
    const code = await exit;
    const stopMs = Date.now() - t0;
    const confirmed = res.map((r) => matchIdOf(r.location)).filter(Boolean);
    const after = read();
    const saved = new Set(after.matches.map((m) => m.id));
    for (const id of confirmed) assert.ok(saved.has(id), 'a match confirmed to the player before the stop is saved: ' + id);
    // Every player gets an answer: carried out, or refused with "busy, try again" (503) when it
    // could not finish before the server had to exit. Nothing is reset or left hanging, and
    // nothing is created without telling the player.
    assert.deepEqual(res.filter((r) => ![303, 503].includes(r.status)).map((r) => r.status + ' ' + (r.error || '')).slice(0, 5), [], 'every request during a graceful stop gets an answer');
    const made = after.matches.filter((m) => !existing.has(m.id) && players.some((i) => m.creatorId === synthId(i))).length;
    assert.equal(made, confirmed.length, 'only confirmed actions were carried out');
    assert.equal(code, 0, 'the server exits by itself after finishing');
    server = await startServer(box.dir, PORT, ENV);
    const back = await request('GET', '/dashboard', tokens[0]);
    assert.equal(back.status, 200, 'serves again after the restart');
    await stopServer(server);
    ok('1. SIGTERM while 150 players create matches', { answers: statusCount(res), confirmedAndSaved: confirmed.length, createdWithoutAnswer: 0, exitCode: code, stopMs });
  }

  // 2. Crash while saving: SIGKILL at random moments during a stream of creates.
  {
    for (let round = 0; round < 3; round++) {
      const server = await startServer(box.dir, PORT, ENV);
      const players = Array.from({ length: 80 }, () => next++);
      const confirmed = [];
      const inflight = players.map((i, k) => wait(k * 3).then(async () => { const r = await request('POST', '/matches/create', tokens[i], CREATE); const id = matchIdOf(r.location); if (id) confirmed.push(id); return r; }));
      // Killed after a random number of confirmed actions, at a random moment (often in the
      // middle of a save).
      const target = 1 + Math.floor(Math.random() * 15);
      let settled = 0;
      inflight.forEach((p) => p.then(() => { settled++; }));
      while (confirmed.length < target && settled < inflight.length) await wait(5);
      await wait(Math.floor(Math.random() * 150));
      server.kill('SIGKILL');
      await Promise.all(inflight);
      await new Promise((r) => (server.exitCode !== null || server.signalCode ? r() : server.once('exit', r)));
      const raw = fs.readFileSync(box.dbFile, 'utf8');
      const data = JSON.parse(raw); // throws if the file was left half-written
      const saved = new Set(data.matches.map((m) => m.id));
      for (const id of confirmed) assert.ok(saved.has(id), 'confirmed match survives a crash: ' + id);
      const security = require(path.join(box.dir, 'lib', 'security.js'));
      const issues = seriousIssues(security, data);
      assert.deepEqual(issues, [], 'integrity after a crash: ' + JSON.stringify(issues.slice(0, 2)));
      ok('2. SIGKILL during saves, round ' + (round + 1), { confirmedBeforeKill: confirmed.length, allSaved: true, fileValid: true, leftoverTemp: fs.existsSync(box.dbFile + '.tmp') });
    }
  }

  // 3. A crowd arrives while the server is down and starting again.
  {
    const crowd = Array.from({ length: 300 }, (_, k) => request('GET', k % 2 ? '/matches' : '/leaderboard', tokens[k]));
    const down = await Promise.all(crowd);
    // Refused at once: no listener (ECONNREFUSED), or a kept-open connection to the killed
    // process that is found dead (ECONNRESET, EPIPE, hang up). Never a hang until the timeout.
    assert.ok(down.every((r) => r.status === 0 && /ECONNREFUSED|ECONNRESET|EPIPE|socket hang up/.test(r.error || '') && r.ms < 5000), 'refused at once while down (no hang): ' + JSON.stringify(statusCount(down)) + ' max ' + Math.round(Math.max(...down.map((r) => r.ms))) + ' ms');
    const startAt = Date.now();
    const server = await startServer(box.dir, PORT, ENV);
    const bootMs = Date.now() - startAt;
    const burst = await Promise.all(Array.from({ length: 300 }, (_, k) => request('GET', k % 2 ? '/matches' : '/leaderboard', tokens[k])));
    assert.equal(burst.filter((r) => r.status !== 200).length, 0, 'all served after the restart');
    await stopServer(server);
    ok('3. 300 requests while down, 300 right after start', { whileDown: 'refused immediately', bootMs, afterRestart: statusCount(burst), p95ms: Math.round(pct(burst.map((r) => r.ms).sort((a, b) => a - b), 0.95)) });
  }

  // 4. db.json unreadable at start-up: restored from the newest backup.
  {
    let server = await startServer(box.dir, PORT, ENV);
    await wait(4500); // the start-up backup runs 3 s after start
    await stopServer(server);
    const backups = fs.existsSync(path.join(box.dir, 'data', 'backups')) ? fs.readdirSync(path.join(box.dir, 'data', 'backups')) : [];
    assert.ok(backups.length > 0, 'a backup exists');
    const before = read().matches.length;
    fs.writeFileSync(box.dbFile, '{"users": [ broken');
    server = await startServer(box.dir, PORT, ENV);
    const restored = read();
    assert.ok(restored.matches.length >= before - 0 && restored.users.length > USERS, 'the data came back from the backup, not an empty database');
    const broken = fs.readdirSync(path.join(box.dir, 'data')).filter((f) => f.startsWith('db.json.broken-'));
    assert.ok(broken.length >= 1, 'the unreadable file is kept for inspection');
    await stopServer(server);
    ok('4. unreadable db.json at start-up', { backups: backups.length, players: restored.users.length, matches: restored.matches.length, brokenCopyKept: broken.length });
  }

  if (args.json) fs.writeFileSync(args.json, JSON.stringify(out, null, 2));
  console.log('TokenBlox recovery tests passed (' + out.length + ' checks)');
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
