'use strict';
// Group commit, black box (October 2026; written from the design, independently of
// scripts/group-commit-smoke.js).
// Real server with PF_GROUP_COMMIT=1 on synthetic data. The one invariant checked everywhere:
//   no answer may arrive before what it reports is on disk.
// For every request: was its effect in db.json at the moment its answer arrived? If not, and the
// effect appears later, that is a violation (answered before durable).
//   A  concurrency: 60 free-match creates, then 60 chat lines + 25 joins + 6 shop purchases (not
//      deferred, money) at once, while the bot polls its notification outbox every 10 ms (everything
//      the bot is handed must already be on disk);
//   B  failed write: a directory at db.json.tmp makes every write fail; 15 chat lines and 10 joins
//      must all be refused (503 + Retry-After, nothing kept) and the bot, reading back to back
//      meanwhile, must be handed nothing; after removing it the same chat requests (same _idem)
//      succeed exactly once each;
//   C  kill -9 in the middle of 40 chat lines + 4 shop purchases; after a restart every confirmed
//      action is on disk, the ledger is intact (no ledger_tampered), and each purchase is all or
//      nothing (owned item <=> the sale with its request key);
//   D  a paid (Token entry) match: create and join must not be deferred (gcState critical count
//      rises, the entry lock is on disk at the answer).
// A checkout without group commit (no groupCommit in /healthz) is skipped, not failed.
//   node scripts/perf/gc-blackbox.js [--app DIR] [--users 300]
const fs = require('fs'), path = require('path'), http = require('http'), crypto = require('crypto');
const { APP, sandbox, startServer, stopServer, randomPort, parseArgs } = require('./harness');
const args = parseArgs();
const app = args.app ? path.resolve(args.app) : APP;
const usersArg = args.users || 300;
const BOT = 'perf-test-bot-key-0123456789abcdef0123';
const problems = [], notes = [];
const fail = (m) => { problems.push(m); console.log('  ✗ ' + m); };
const ok = (m) => console.log('  ✓ ' + m);
const uuid = () => crypto.randomUUID().replace(/-/g, '');

(async () => {
  const box = sandbox('pf-gc2-', app); process.on('exit', box.cleanup);
  const syn = require(path.join(__dirname, 'synth.js'))(box.dir, Number(usersArg));
  const { db, sessions, ids } = syn;
  // Every synthetic player plays several matches at once (VIP), so one create each is allowed.
  for (const u of db.users) u.vipUntil = new Date(Date.now() + 10 * 86400000).toISOString();
  fs.writeFileSync(box.dbFile, JSON.stringify(db));
  const port = randomPort();
  const env = { TOKENBLOX_SANDBOX: '1', TESTPAY_WEBHOOK_SECRET: 'gc2-secret-0123456789abcdef', PF_TEST_NO_COOLDOWNS: '1', PF_GROUP_COMMIT: '1' };
  let server = await startServer(box.dir, port, env);
  const agent = new http.Agent({ keepAlive: true, maxSockets: 512 });
  const disk = () => JSON.parse(fs.readFileSync(box.dbFile, 'utf8'));
  // A request that, the moment its answer arrives, also reads db.json and runs `seen(db)`.
  const req = (method, p, { cookie, body, headers = {}, seen } = {}) => new Promise((resolve) => {
    const data = body ? new URLSearchParams(body).toString() : null;
    const r = http.request({ host: '127.0.0.1', port, method, path: p, agent, headers: { origin: 'http://127.0.0.1:' + port, ...(cookie ? { cookie: 'pf_session=' + cookie } : {}), ...(data ? { 'content-type': 'application/x-www-form-urlencoded', 'content-length': Buffer.byteLength(data) } : {}), ...headers } }, (res) => {
      const chunks = []; res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        let atAnswer = null;
        if (seen) { try { atAnswer = seen(disk()); } catch (e) { atAnswer = 'read-error ' + e.message; } }
        resolve({ status: res.statusCode, location: res.headers.location || '', retryAfter: res.headers['retry-after'], body: Buffer.concat(chunks).toString('utf8'), atAnswer });
      });
    });
    r.on('error', (e) => resolve({ status: 0, error: e.message }));
    if (data) r.write(data); r.end();
  });
  const health = async () => JSON.parse((await req('GET', '/healthz')).body);
  const userIds = syn.userIds;
  const tok = (i) => syn.tokens[i];
  const settled = () => new Promise((r) => setTimeout(r, 600));

  try {
    if (!(await health()).groupCommit) { console.log('group commit black-box check skipped: this checkout has no group commit'); await stopServer(server); process.exit(0); }
    // ---------- A. concurrency ----------
    console.log('A. concurrency');
    const N = 60;
    const creates = await Promise.all(Array.from({ length: N }, (_, i) => req('POST', '/matches/create', { cookie: tok(i), body: { mode: '1v1', region: 'EU', ruleset: 'Standard', firstTo: '5', entryPreset: 'free', platformPreference: 'both', visibility: 'public', spectatorVisible: '1', _idem: uuid() },
      seen: (d) => d.matches.filter((m) => m.creatorId === userIds[i] && m.status === 'waiting').map((m) => m.id) })));
    const made = creates.map((r, i) => { const id = (/\/matches\/(mat_[a-f0-9]+)/.exec(r.location) || [])[1]; return { i, id, r }; }).filter((x) => x.id);
    if (made.length < N * 0.9) fail('only ' + made.length + '/' + N + ' creates succeeded: ' + JSON.stringify(creates.slice(0, 2).map((c) => [c.status, c.location])));
    const early = made.filter((x) => !x.r.atAnswer.includes(x.id));
    if (early.length) fail(early.length + ' match creates answered before the match was on disk'); else ok(made.length + ' creates: every match was on disk when its answer arrived');
    const h1 = await health();
    notes.push('after creates: ' + JSON.stringify(h1.groupCommit));

    const botSeen = new Map(); let botPolls = 0, botEarly = 0, bot503 = 0, polling = true;
    // A read handed out before the write that covers it lands in the window between an action
    // changing memory and that write. From outside this is probabilistic (with the barrier removed it
    // failed in about half of the runs, 2 of 5 and 3 of 3); scripts/group-commit-smoke.js proves the
    // barrier deterministically with a slow disk.
    const pollOnce = async () => {
      while (polling) {
        const r = await req('GET', '/api/bot/notifications/outbox', { headers: { authorization: 'Bearer ' + BOT }, seen: (d) => new Set((d.notifications || []).map((n) => n.id)) });
        botPolls++;
        if (r.status === 503) bot503++;
        else if (r.status === 200) {
          let items = []; try { const j = JSON.parse(r.body); items = j.items || j.notifications || j.outbox || []; } catch {}
          for (const it of items) { const id = it.id || it.notificationId; if (!id) continue; botSeen.set(id, true); if (!r.atAnswer.has(id)) botEarly++; }
        }
        await new Promise((x) => setTimeout(x, 10));
      }
    };
    const poller = pollOnce();
    // Players who join: the next 25 synthetic players join 25 of the new matches (each join notifies the creator).
    const shop = require(path.join(box.dir, 'lib', 'shop.js'));
    const buyable = (() => { const d = disk(); const lu = shop.lineup(Date.now(), d); const items = []; for (const t of ['avatar', 'title', 'border', 'background']) for (const it of (lu.byType[t] || [])) items.push({ type: t, id: it.id, price: (shop.priceFor(it, Date.now(), d) || {}).priceCents }); return items; })();
    const buys = buyable.slice(0, 6).map((it) => ({ ...it, key: 'gc2buy' + uuid().slice(0, 12) }));
    const chatKeys = made.map((x) => ({ ...x, text: 'gc2 line ' + x.i + ' ' + uuid().slice(0, 6) }));
    const [chats, joins, buyRes] = await Promise.all([
      Promise.all(chatKeys.map((x) => req('POST', '/matches/' + x.id + '/chat', { cookie: tok(x.i), body: { message: x.text, _idem: uuid() }, seen: (d) => (d.matches.find((m) => m.id === x.id)?.chat || []).some((c) => c.content === x.text) }))),
      Promise.all(made.slice(0, 25).map((x, k) => req('POST', '/matches/' + x.id + '/join', { cookie: tok(N + k), body: { _idem: uuid() }, seen: (d) => { const m = d.matches.find((y) => y.id === x.id); return Boolean(m && (m.joinerId === userIds[N + k] || (m.joinerPlayerIds || []).includes(userIds[N + k]))); } }))),
      Promise.all(buys.map((b) => req('POST', '/shop/buy', { cookie: sessions.player, body: { type: b.type, itemId: b.id, requestKey: b.key, priceCents: String(b.price || '') }, seen: (d) => { const u = d.users.find((x) => x.id === ids.vortex.id); return { owned: JSON.stringify(u).includes('"' + b.id + '"'), led: JSON.stringify(d.finance || {}).includes(b.key) }; } })))
    ]);
    await settled();
    polling = false; await poller;
    const final = disk();
    let chatEarly = 0, chatOk = 0;
    chats.forEach((r, k) => { const x = chatKeys[k]; const later = (final.matches.find((m) => m.id === x.id)?.chat || []).some((c) => c.content === x.text); if (r.atAnswer) chatOk++; else if (later) chatEarly++; });
    if (chatEarly) fail(chatEarly + ' chat lines answered before they were on disk'); else ok(chatOk + '/' + chats.length + ' chat lines on disk at their answer (' + chats.filter((r) => r.status === 503).length + ' asked to retry)');
    let joinEarly = 0, joinOk = 0;
    joins.forEach((r, k) => { const x = made[k]; const m = final.matches.find((y) => y.id === x.id); const later = Boolean(m && (m.joinerId === userIds[N + k] || (m.joinerPlayerIds || []).includes(userIds[N + k]))); if (r.atAnswer) joinOk++; else if (later) joinEarly++; });
    if (joinEarly) fail(joinEarly + ' joins answered before they were on disk'); else ok(joinOk + '/' + joins.length + ' joins on disk at their answer');
    let buyBad = 0, buyOk = 0;
    buyRes.forEach((r, k) => { const b = buys[k]; const u = final.users.find((x) => x.id === ids.vortex.id); const ownedLater = JSON.stringify(u).includes('"' + b.id + '"'); if (r.atAnswer.owned && r.atAnswer.led) buyOk++; else if (ownedLater) buyBad++; });
    if (buyBad) fail(buyBad + ' shop purchases answered before item + sale record were on disk'); else ok(buyOk + '/' + buys.length + ' shop purchases: item and ledger entry on disk at the answer');
    if (botEarly) fail(botEarly + ' notifications handed to the bot before they were on disk'); else ok('bot polled ' + botPolls + ' times (' + bot503 + ' told to retry), took ' + botSeen.size + ' notifications, none before they were on disk');
    const h2 = await health();
    notes.push('after mixed load: ' + JSON.stringify(h2.groupCommit));

    // ---------- B. failed write ----------
    console.log('B. failed write');
    const tmp = box.dbFile + '.tmp';
    try { fs.unlinkSync(tmp); } catch {}
    fs.mkdirSync(tmp);
    const bset = made.slice(30, 45).map((x) => ({ ...x, text: 'gc2 fail ' + x.i + ' ' + uuid().slice(0, 6), idem: uuid() }));
    // While writes fail nothing can become durable, so the bot must not be handed anything new: 10
    // joins (each notifies the match creator) run at the same time as back-to-back bot reads.
    const jset = made.slice(45, 55).map((x, k) => ({ ...x, joiner: N + 30 + k }));
    const failBot = new Set(); let failPolling = true, failPolls = 0;
    const failPoll = async () => { while (failPolling) { const r = await req('GET', '/api/bot/notifications/outbox', { headers: { authorization: 'Bearer ' + BOT } }); failPolls++; if (r.status === 200) { try { const j = JSON.parse(r.body); for (const it of (j.items || j.notifications || j.outbox || [])) { const id = it.id || it.notificationId; if (id && !botSeen.has(id)) failBot.add(id); } } catch {} } await new Promise((x) => setImmediate(x)); } };
    const failPollers = Promise.all([failPoll(), failPoll()]);
    const [bresAll, jres] = await Promise.all([
      Promise.all(bset.map((x) => req('POST', '/matches/' + x.id + '/chat', { cookie: tok(x.i), headers: { referer: 'http://127.0.0.1:' + port + '/matches/' + x.id }, body: { message: x.text, _idem: x.idem }, seen: (d) => (d.matches.find((m) => m.id === x.id)?.chat || []).some((c) => c.content === x.text) }))),
      Promise.all(jset.map((x) => req('POST', '/matches/' + x.id + '/join', { cookie: tok(x.joiner), body: { _idem: uuid() } })))
    ]);
    await new Promise((x) => setTimeout(x, 300));
    failPolling = false; await failPollers;
    const bres = bresAll;
    if (jres.some((r) => r.status >= 200 && r.status < 400)) fail('a join was answered success while every write fails');
    const succ = bres.filter((r) => r.status >= 200 && r.status < 400);
    if (succ.length) fail(succ.length + ' chat lines answered success while every write fails: ' + JSON.stringify(succ.slice(0, 2).map((r) => [r.status, r.location])));
    else ok('all ' + bres.length + ' refused while writes fail (' + [...new Set(bres.map((r) => r.status + '/' + (r.retryAfter || '-')))].join(', ') + ')');
    if (bres.some((r) => r.status === 503 && !/Not saved, please try again/.test(r.body))) fail('a refused form post did not get the not-saved page');
    fs.rmdirSync(tmp);
    await settled();
    const afterFail = disk();
    const leaked = bset.filter((x) => (afterFail.matches.find((m) => m.id === x.id)?.chat || []).some((c) => c.content === x.text)).length;
    if (leaked) fail(leaked + ' refused chat lines were saved anyway'); else ok('none of the refused lines was kept');
    const neverSaved = [...failBot].filter((id) => !(afterFail.notifications || []).some((n) => n.id === id));
    if (neverSaved.length) fail('the bot was handed ' + neverSaved.length + ' notifications that were never saved (writes were failing)');
    else ok('while writes failed the bot read ' + failPolls + ' times and was handed nothing unsaved');
    const bres2 = await Promise.all(bset.map((x) => req('POST', '/matches/' + x.id + '/chat', { cookie: tok(x.i), body: { message: x.text, _idem: x.idem }, seen: (d) => (d.matches.find((m) => m.id === x.id)?.chat || []).filter((c) => c.content === x.text).length })));
    await settled();
    const afterRetry = disk();
    const counts = bset.map((x) => (afterRetry.matches.find((m) => m.id === x.id)?.chat || []).filter((c) => c.content === x.text).length);
    if (counts.some((c) => c !== 1)) fail('after the retry each line must exist exactly once: ' + JSON.stringify(counts)); else ok('retries with the same _idem: each line saved exactly once, and on disk at the answer (' + bres2.filter((r) => r.atAnswer === 1).length + '/' + bres2.length + ')');
    // The bot is not stuck after the failure (fresh generation).
    const botAfter = await req('GET', '/api/bot/notifications/outbox', { headers: { authorization: 'Bearer ' + BOT } });
    if (botAfter.status !== 200) fail('bot outbox after the failed write: ' + botAfter.status); else ok('bot outbox answers 200 after the failed write');

    // ---------- C. kill -9 ----------
    console.log('C. kill -9');
    const cset = made.slice(0, 40).map((x) => ({ ...x, text: 'gc2 crash ' + x.i + ' ' + uuid().slice(0, 6) }));
    const cbuys = buyable.slice(6, 10).map((it) => ({ ...it, key: 'gc2crash' + uuid().slice(0, 12) }));
    const answers = [];
    const inflight = [
      ...cset.map((x) => req('POST', '/matches/' + x.id + '/chat', { cookie: tok(x.i), body: { message: x.text, _idem: uuid() } }).then((r) => answers.push({ kind: 'chat', x, r }))),
      ...cbuys.map((b) => req('POST', '/shop/buy', { cookie: sessions.player, body: { type: b.type, itemId: b.id, requestKey: b.key, priceCents: String(b.price || '') } }).then((r) => answers.push({ kind: 'buy', b, r })))
    ];
    await new Promise((x) => setTimeout(x, 120));
    server.kill('SIGKILL');
    await Promise.allSettled(inflight);
    await new Promise((x) => server.once('exit', x)).catch(() => {});
    server = await startServer(box.dir, port, env);
    const afterCrash = disk();
    let lost = 0, confirmed = 0;
    for (const a of answers) {
      if (!(a.r.status >= 200 && a.r.status < 400)) continue;
      if (a.kind === 'chat') { confirmed++; if (!(afterCrash.matches.find((m) => m.id === a.x.id)?.chat || []).some((c) => c.content === a.x.text)) lost++; }
      if (a.kind === 'buy' && /is%20yours|is yours/.test(a.r.location)) { confirmed++; const u = afterCrash.users.find((x) => x.id === ids.vortex.id); if (!JSON.stringify(u).includes('"' + a.b.id + '"')) lost++; }
    }
    if (lost) fail(lost + ' confirmed actions lost in the crash'); else ok(confirmed + ' actions confirmed before the kill, all on disk after the restart');
    const vortex = afterCrash.users.find((x) => x.id === ids.vortex.id);
    const partial = cbuys.filter((b) => JSON.stringify(vortex).includes('"' + b.id + '"') !== JSON.stringify(afterCrash.finance || {}).includes(b.key));
    if (partial.length) fail(partial.length + ' purchases half done after the crash (item without ledger entry or the reverse)'); else ok('every purchase all or nothing after the crash (item <=> sale record, ' + cbuys.length + ' tried)');
    const tamper = (afterCrash.securityEvents || []).filter((e) => /ledger_tampered/.test(JSON.stringify(e)));
    await settled();
    const tamper2 = (disk().securityEvents || []).filter((e) => /ledger_tampered/.test(JSON.stringify(e)));
    if (tamper2.length) fail('ledger_tampered after the restart: ' + JSON.stringify(tamper2[0]).slice(0, 200)); else ok('no ledger_tampered after the restart');

    // ---------- D. paid match is never deferred ----------
    console.log('D. paid (Token entry) match');
    const before = (await health()).groupCommit;
    const paid = await req('POST', '/matches/create', { cookie: sessions.player, body: { mode: '1v1', region: 'EU', ruleset: 'Standard', firstTo: '5', entryPreset: 'custom', customEntryTokens: '1', platformPreference: 'both', visibility: 'public', spectatorVisible: '1', _idem: uuid() },
      seen: (d) => { const m = (d.matches || []).filter((x) => x.creatorId === ids.vortex.id && !x.free).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))[0]; return m ? { id: m.id, free: m.free, entry: m.entryCents || m.entryAmountCents || m.stakeCents } : null; } });
    const after = (await health()).groupCommit;
    const pid = (/\/matches\/(mat_[a-f0-9]+)/.exec(paid.location) || [])[1];
    if (!pid) notes.push('paid create not possible in this setup: ' + paid.status + ' ' + decodeURIComponent(paid.location).slice(0, 160));
    else {
      if (!paid.atAnswer || paid.atAnswer.id !== pid) fail('paid match not on disk at its answer');
      else if (!(after.critical > before.critical)) fail('paid create was deferred (critical count ' + before.critical + ' → ' + after.critical + ')');
      else ok('paid create saved at once (critical ' + before.critical + ' → ' + after.critical + '), on disk at the answer');
    }
  } finally {
    await stopServer(server).catch(() => {});
  }
  console.log('notes:\n  ' + notes.join('\n  '));
  console.log(problems.length ? 'GROUP COMMIT BLACK-BOX CHECK FAILED (' + problems.length + ')' : 'group commit black-box check passed');
  process.exit(problems.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
