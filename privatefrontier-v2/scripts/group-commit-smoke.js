'use strict';
// Group commit (PF_GROUP_COMMIT=1, lib/store.js; owner decision October 2026): low-risk actions
// may share one whole-file write, but
//  1. nobody is answered before the write that covers their action is on disk,
//  2. Tokens, money, results, entries, terms and staff lists always save at once,
//  3. a failed write answers "try again" (503) to everyone it held, keeps nothing of theirs, and a
//     retry with the same form key runs exactly once,
//  4. TokenBlox Bot only reads data that is on disk,
//  5. the switch is off by default, and refused while the finance PostgreSQL store is on.
// Synthetic data in a throwaway copy; free matches only, no Tokens move over HTTP.
const fs = require('fs');
const path = require('path');
const assert = require('node:assert/strict');
const { execFileSync } = require('child_process');
const { sandbox, client, startServer, stopServer, randomPort, wait, matchIdOf, FREE_MATCH, seriousIssues } = require('./perf/harness');

const BOT_KEY = 'perf-test-bot-key-0123456789abcdef0123';
const log = (name) => console.log('  ✓ ' + name);

// ---- 1. The store on its own (no HTTP): what defers and what saves at once ----
function unitChecks() {
  const box = sandbox('pf-gc-unit-');
  try {
    process.env.LEDGER_SECRET = 'gc-unit-ledger-secret';
    process.env.PF_QUIET_SECURITY_LOG = '1';
    const { db } = require('./perf/synth')(box.dir, 30);
    fs.writeFileSync(box.dbFile, JSON.stringify(db));
    const script = `
      const fs = require('fs'), assert = require('node:assert/strict');
      const store = require('./lib/store'), security = require('./lib/security');
      const file = 'data/db.json', text = () => fs.readFileSync(file, 'utf8');
      const out = {};
      (async () => {
        out.on = store.groupCommitOn();
        out.presenceMs = store.PRESENCE_SAVE_MS;
        if (!out.on) return console.log(JSON.stringify(out));
        let db = store.loadDb();
        // A low-risk change defers: nothing is written, and the answer would have to wait.
        await security.serialize(async () => {
          const task = security.currentTask(); store.beginDeferrable(task, db);
          db.users[0].guideDismissedAt = 'gc-mark-low-risk';
          store.saveDb(db);
          out.deferredNotWritten = !text().includes('gc-mark-low-risk');
          out.taskGen = task.needGen;
        });
        await store.whenDurable(out.taskGen);
        out.writtenAfterFlush = text().includes('gc-mark-low-risk');
        // A Token movement inside a listed action saves at once, inside the action.
        await security.serialize(async () => {
          const task = security.currentTask(); store.beginDeferrable(task, db);
          db.users[1].guideDismissedAt = 'gc-mark-before-ledger';
          store.appendLedger(db, { userId: db.users[1].id, amountCents: 0, type: 'admin_adjustment', note: 'gc-ledger-entry' });
          store.saveDb(db);
          out.ledgerSavedAtOnce = text().includes('gc-ledger-entry') && text().includes('gc-mark-before-ledger');
          out.ledgerCritical = task.critical;
        });
        // A money list that grows without markCritical (a code path that forgot it) also saves at once.
        await security.serialize(async () => {
          const task = security.currentTask(); store.beginDeferrable(task, db);
          db.finance = db.finance || {}; db.finance.journal = db.finance.journal || [];
          db.finance.journal.push({ id: 'gc-journal-entry', lines: [] });
          store.saveDb(db);
          out.journalSavedAtOnce = text().includes('gc-journal-entry');
        });
        // A failed action drops the low-risk changes waiting with it: their answers turn into
        // "try again", and that generation never counts as saved later.
        // (The failing action is queued before the low-risk one saves, so it runs before the
        // shared write that the save queues behind it.)
        let droppedGen = 0, lostAnswer = null;
        const low = security.serialize(async () => {
          const task = security.currentTask(); store.beginDeferrable(task, db);
          db.users[2].guideDismissedAt = 'gc-mark-dropped';
          store.saveDb(db); droppedGen = task.needGen;
          lostAnswer = store.whenDurable(droppedGen).then(() => 'saved', () => 'try again');
        });
        const failing = security.serialize(async () => { throw new Error('a failing action'); }).catch(() => {});
        await low; await failing;
        out.droppedAnswer = await lostAnswer;
        db = store.loadDb();
        out.droppedNotInMemory = db.users[2].guideDismissedAt !== 'gc-mark-dropped';
        // Later saves never make the lost generation count as saved.
        await security.serialize(async () => { const task = security.currentTask(); store.beginDeferrable(task, db); db.users[3].guideDismissedAt = 'gc-later'; store.saveDb(db); });
        await new Promise((r) => setTimeout(r, 50));
        out.lostStaysLost = await store.whenDurable(droppedGen).then(() => 'saved', () => 'try again');
        out.notOnDisk = !text().includes('gc-mark-dropped');
        console.log(JSON.stringify(out));
      })().catch((e) => { console.log(JSON.stringify({ error: e.stack })); });`;
    const run = (env) => JSON.parse(execFileSync(process.execPath, ['-e', script], { cwd: box.dir, env: { PATH: process.env.PATH, NODE_ENV: 'test', LEDGER_SECRET: 'gc-unit-ledger-secret', PF_QUIET_SECURITY_LOG: '1', ...env } }).toString().trim().split('\n').pop());
    const off = run({});
    assert.equal(off.on, false, 'group commit is off by default');
    assert.equal(off.presenceMs, 45000, 'presence marks wait 45 s (owner decision: 30–60 s)');
    log('off by default; presence marks wait 45 s');
    const withFinancePg = run({ PF_GROUP_COMMIT: '1', FINANCE_DATABASE_URL: 'postgres://unused.invalid/none' });
    assert.equal(withFinancePg.on, false, 'refused while the finance PostgreSQL store is on');
    log('refused while FINANCE_DATABASE_URL is set');
    const on = run({ PF_GROUP_COMMIT: '1' });
    assert.ok(!on.error, on.error);
    assert.equal(on.deferredNotWritten, true, 'a low-risk change is not written by its own save');
    assert.equal(on.writtenAfterFlush, true, 'the shared write puts it on disk before its answer may go');
    assert.equal(on.ledgerSavedAtOnce, true, 'a Token movement saves at once, with what waited before it');
    assert.equal(on.ledgerCritical, 'tokens');
    assert.equal(on.journalSavedAtOnce, true, 'a grown money list saves at once even without a mark');
    assert.equal(on.droppedAnswer, 'try again', 'a dropped change is answered "try again"');
    assert.equal(on.droppedNotInMemory, true, 'and is gone from memory');
    assert.equal(on.lostStaysLost, 'try again', 'a lost generation never counts as saved later');
    assert.equal(on.notOnDisk, true);
    log('low-risk saves wait for the shared write; Tokens and money lists save at once; dropped changes answer "try again"');
  } finally { box.cleanup(); }
}

// ---- 2. Over HTTP, with the switch on ----
async function httpChecks() {
  const box = sandbox('pf-gc-http-');
  process.on('exit', box.cleanup);
  fs.copyFileSync(path.join(__dirname, 'perf', 'fail-writes.js'), path.join(box.dir, 'fail-writes.js'));
  process.env.LEDGER_SECRET = 'gc-http-ledger-secret';
  const { db, tokens, userIds } = require('./perf/synth')(box.dir, 200);
  // The bot's DM outbox offers the 25 oldest waiting messages: the players of the first scenes
  // have Discord DMs off, so the joins checked below are the ones it offers.
  for (const u of db.users) if (userIds.indexOf(u.id) >= 0 && userIds.indexOf(u.id) < 40) u.notificationPreferences = { ...(u.notificationPreferences || {}), discordDms: false };
  fs.writeFileSync(box.dbFile, JSON.stringify(db));
  const PORT = randomPort();
  const request = client(PORT);
  const server = await startServer(box.dir, PORT, { LEDGER_SECRET: 'gc-http-ledger-secret', PF_GROUP_COMMIT: '1', PF_TEST_NO_COOLDOWNS: '1', BOT_API_KEY: BOT_KEY }, ['-r', './fail-writes.js', 'server.js']);
  const onDisk = () => fs.readFileSync(box.dbFile, 'utf8');
  const health = async () => JSON.parse((await request('GET', '/healthz')).body);
  const retrying = async (method, p, token, form) => { for (let i = 0; ; i++) { const r = await request(method, p, token, form); if (![503, 429].includes(r.status) || i > 20) return r; await wait(500); } };
  try {
    let next = 0;
    // 20 live free matches (create, join, ready, ready).
    const pairs = Array.from({ length: 20 }, () => [next++, next++]);
    const live = await Promise.all(pairs.map(async ([a, b]) => {
      const c = await retrying('POST', '/matches/create', tokens[a], FREE_MATCH); const id = matchIdOf(c.location); assert.ok(id, 'match created: ' + c.status + ' ' + c.location);
      assert.equal((await retrying('POST', '/matches/' + id + '/join', tokens[b], {})).status, 303);
      for (const p of [a, b]) assert.equal((await retrying('POST', '/matches/' + id + '/ready', tokens[p], {})).status, 303);
      return { id, a, b };
    }));
    const started = JSON.parse(onDisk()).matches.filter((m) => live.some((x) => x.id === m.id) && m.status === 'active').length;
    assert.equal(started, 20, 'all 20 matches started and are on disk');
    log('20 free matches created, joined and started through listed actions');

    // Every chat answer arrives only once its message is on disk; the writes are shared.
    const before = await health();
    const chats = live.flatMap((m) => [[m.id, m.a], [m.id, m.b]]).map(([id, p], k) => ({ id, p, text: 'gc-chat-' + k + '-' + Date.now() }));
    const answers = await Promise.all(chats.map(async (c) => {
      const r = await request('POST', '/matches/' + c.id + '/chat', tokens[c.p], { message: c.text });
      return { ...c, status: r.status, durableAtAnswer: onDisk().includes(c.text) };
    }));
    assert.ok(answers.every((x) => x.status === 303), 'every chat answered: ' + JSON.stringify(answers.map((x) => x.status)));
    assert.ok(answers.every((x) => x.durableAtAnswer), 'every chat was on disk when its answer arrived');
    const after = await health();
    const writes = after.groupCommit.writes - before.groupCommit.writes;
    assert.ok(writes < chats.length, 'the 40 chats shared writes (' + writes + ' writes)');
    log('40 simultaneous chats: every answer only after its message was on disk; ' + writes + ' whole-file writes instead of 40');

    // TokenBlox Bot only reads what is on disk: 20 joins (each notifies its host, a Discord DM)
    // while the bot polls its DM outbox.
    const hosts = Array.from({ length: 20 }, () => next++);
    const waiting = [];
    for (const h of hosts) { const c = await retrying('POST', '/matches/create', tokens[h], FREE_MATCH); waiting.push(matchIdOf(c.location)); }
    let polls = 0, seen = 0, notDurable = 0, stop = false;
    const poller = (async () => {
      while (!stop) {
        const r = await request('GET', '/api/bot/notifications/outbox', null, null, { authorization: 'Bearer ' + BOT_KEY, accept: 'application/json' });
        const disk = onDisk();
        if (r.status === 200) {
          polls++;
          for (const n of (JSON.parse(r.body).notifications || JSON.parse(r.body).items || [])) { seen++; if (!disk.includes(n.id)) notDurable++; }
        }
        await wait(1);
      }
    })();
    // (A slow disk and busy handlers: each write takes 400 ms longer and each action 25 ms, so
    // unsaved data would be readable for a while.)
    fs.writeFileSync(path.join(box.dir, 'data', 'SLOW_WRITES'), '1');
    fs.writeFileSync(path.join(box.dir, 'data', 'SLOW_ACTIONS'), '1');
    const joins = await Promise.all(waiting.map((id) => { const p = next++; return request('POST', '/matches/' + id + '/join', tokens[p], {}); }));
    await wait(300); stop = true; await poller;
    fs.unlinkSync(path.join(box.dir, 'data', 'SLOW_WRITES'));
    fs.unlinkSync(path.join(box.dir, 'data', 'SLOW_ACTIONS'));
    assert.ok(joins.every((r) => r.status === 303), 'joins answered');
    assert.ok(polls > 0 && seen > 0, 'the bot saw the join notifications (' + polls + ' polls, ' + seen + ' items)');
    assert.equal(notDurable, 0, 'every notification the bot was given was already on disk');
    log('TokenBlox Bot polled ' + polls + ' times during 20 joins: all ' + seen + ' notifications it got were on disk');

    // A failed write: everyone held gets "try again", nothing of theirs is kept, and the retry
    // with the same form key runs exactly once.
    const failing = chats.slice(0, 10).map((c, k) => ({ ...c, text: 'gc-failed-' + k + '-' + Date.now(), key: 'gc-idem-' + k + '-' + Date.now() }));
    fs.writeFileSync(path.join(box.dir, 'data', 'FAIL_WRITES'), '1');
    const refused = await Promise.all(failing.map((c) => request('POST', '/matches/' + c.id + '/chat', tokens[c.p], { message: c.text, _idem: c.key })));
    fs.unlinkSync(path.join(box.dir, 'data', 'FAIL_WRITES'));
    assert.ok(refused.every((r) => r.status === 503), 'every held answer became "try again": ' + JSON.stringify(refused.map((r) => r.status)));
    // Right after the failure, before any other player action: TokenBlox Bot reads again, and an
    // action that saves at once is answered as done (the dropped batch holds up nothing else).
    const botAfter = await request('GET', '/api/bot/notifications/outbox', null, null, { authorization: 'Bearer ' + BOT_KEY, accept: 'application/json' });
    assert.equal(botAfter.status, 200, 'the bot reads normally right after a failed write');
    assert.ok(botAfter.ms < 1500, 'and without waiting (' + Math.round(botAfter.ms) + ' ms)');
    const direct = await request('POST', '/onboarding/roblox/later', tokens[failing[0].p], {});
    assert.equal(direct.status, 303, 'an action that saves at once is answered as done after a failed write (' + direct.status + ')');
    assert.ok(refused.every((r) => /Not saved, please try again/.test(r.body)), 'form posts get the "Not saved, please try again" page');
    assert.ok(refused.every((r) => !r.location), 'no success redirect leaked');
    assert.ok(failing.every((c) => !onDisk().includes(c.text)), 'nothing of the failed batch is on disk');
    const room = await request('GET', '/matches/' + failing[0].id, tokens[failing[0].p]);
    assert.ok(!room.body.includes(failing[0].text), 'nor in memory: the match room does not show it');
    const retried = await Promise.all(failing.map((c) => request('POST', '/matches/' + c.id + '/chat', tokens[c.p], { message: c.text, _idem: c.key })));
    assert.ok(retried.every((r) => r.status === 303), 'the retries succeed');
    const disk = JSON.parse(onDisk());
    for (const c of failing) assert.equal(disk.matches.find((m) => m.id === c.id).chat.filter((x) => x.content === c.text).length, 1, 'each retried message exactly once');
    log('failed write: 10 held answers became 503 "try again", nothing kept; retries with the same form key saved each message once');

    // The same form sent twice at once (double click) still runs once.
    const dbl = { id: live[0].id, p: live[0].a, text: 'gc-double-' + Date.now(), key: 'gc-double-key-' + Date.now() };
    const both = await Promise.all([0, 1].map(() => request('POST', '/matches/' + dbl.id + '/chat', tokens[dbl.p], { message: dbl.text, _idem: dbl.key })));
    assert.ok(both.every((r) => r.status === 303));
    assert.equal(JSON.parse(onDisk()).matches.find((m) => m.id === dbl.id).chat.filter((x) => x.content === dbl.text).length, 1, 'a double click runs once');
    log('a double-submitted form runs once');

    const security = require(path.join(box.dir, 'lib', 'security.js'));
    assert.deepEqual(seriousIssues(security, JSON.parse(onDisk())).map((i) => i.key), [], 'integrity check clean');
    log('integrity check clean');
  } finally { await stopServer(server); }
}

(async () => {
  unitChecks();
  await httpChecks();
  console.log('TokenBlox group commit check passed');
})().catch((err) => { console.error(err); process.exit(1); });
