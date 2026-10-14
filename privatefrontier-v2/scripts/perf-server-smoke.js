'use strict';
// Server hot paths (performance, October 2026): the Discord bot profile / leaderboard, the match
// room live poll and its @name masking, Admin → Players, Admin → Analytics, player search and
// profile pages, and the Match Disputes list reload. Each check proves the faster path gives
// exactly what the old full scans gave, and that the work is actually saved. Runs in a throwaway
// copy of the app (scripts/perf/harness.js sandbox); data/ is never touched.
//   node scripts/perf-server-smoke.js
// Checks marked [new] fail on 2f5cca6 (before these fixes).
const assert = require('node:assert/strict');
const path = require('path');
const vm = require('vm');
process.env.LEDGER_SECRET = process.env.LEDGER_SECRET || 'perf-server-smoke-ledger-secret';
process.env.PF_QUIET_SECURITY_LOG = '1';
const H = require('./perf/harness');

let checks = 0;
const check = async (name, fn) => { try { await fn(); checks++; console.log('ok ' + checks + ' - ' + name); } catch (e) { console.error('FAILED ' + (checks + 1) + ' - ' + name); throw e; } };
// The render time written into pages (prefetch guard, "Updated" stamps) is not compared.
const clean = (html) => String(html).replace(/Date\.now\(\)-\d+/g, 'Date.now()-T').replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z/g, 'T').replace(/\d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC/g, 'T');
// Equal pages, or the first difference with some context.
function samePage(x, y, msg) {
  x = clean(x); y = clean(y);
  if (x === y) return;
  let i = 0; while (i < x.length && x[i] === y[i]) i++;
  assert.fail(msg + ': differs at ' + i + ':\n  ' + JSON.stringify(x.slice(Math.max(0, i - 120), i + 120)) + '\n  ' + JSON.stringify(y.slice(Math.max(0, i - 120), i + 120)));
}
// Counts calls of one array method on one list (an own property, so nothing else is affected).
function counting(list, method) {
  const counter = { n: 0 };
  Object.defineProperty(list, method, { configurable: true, writable: true, enumerable: false, value: function (...a) { counter.n++; return Array.prototype[method].apply(this, a); } });
  counter.stop = () => { delete list[method]; };
  return counter;
}
// With `fn` patched in for module[key] while `body` runs.
function withPatched(mod, key, fn, body) { const old = mod[key]; mod[key] = fn; try { return body(); } finally { mod[key] = old; } }

// The old maskText (2f5cca6): every player scanned for each text. The reference for check 1.
function oldMaskText(identity, db, match, viewer, text) {
  const hidden = identity.hiddenIds(db, match, viewer);
  const out = String(text ?? '');
  if (!out.includes('@')) return out;
  const players = new Set([...identity.sidePlayers(match, 'creator'), ...identity.sidePlayers(match, 'joiner')]);
  const byName = new Map();
  for (const u of Array.prototype.filter.call(db.users || [], (x) => players.has(x.id) || hidden.has(x.id))) {
    for (const n of [u.username, ...(Array.isArray(u.previousUsernames) ? u.previousUsernames.map((p) => p && p.username) : [])]) {
      if (n && !byName.has(String(n).toLowerCase())) byName.set(String(n).toLowerCase(), u);
    }
  }
  if (!byName.size) return out;
  const pattern = [...byName.keys()].sort((x, y) => y.length - x.length).map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  return out.replace(new RegExp('@(' + pattern + ')(?![A-Za-z0-9_])', 'gi'), (whole, name) => {
    const u = byName.get(name.toLowerCase());
    if (!u) return whole;
    return '@' + (hidden.has(u.id) ? identity.alias(match, u.id, viewer) : u.username);
  });
}

(async () => {
  const box = H.sandbox('pf-perf-server-');
  process.on('exit', box.cleanup);
  const lib = (name) => require(path.join(box.dir, 'lib', name));
  const USERS = 2000;
  const built = require('./perf/synth')(box.dir, USERS);
  const store = lib('store.js');
  const { db: raw, sessions, ids, tokens } = built;
  const L = raw.users.length;
  const a = raw.users[L - 1], b = raw.users[L - 2], c = raw.users[L - 3], d = raw.users[L - 4];
  a.discordId = a.discordId || '599999999999999999';
  // A started match (names visible) with a staff-flagged message and one by a deleted player, and a
  // match that has not started (opponents hidden) whose creator (c) is later in db.users than the
  // joiner (d) and once used d's name.
  const t0 = Date.now() - 20 * 60000;
  const live = raw.matches.find((m) => m.id === ids.live1v1);
  const m1 = JSON.parse(JSON.stringify(live));
  Object.assign(m1, { id: 'mat_ffffffffffff', creatorId: a.id, joinerId: b.id, creatorPlayerIds: [a.id], joinerPlayerIds: [b.id], status: 'active' });
  m1.chat = Array.from({ length: 60 }, (_, i) => ({ id: 'mmsg_s' + i, userId: i === 9 ? 'usr_gone00000000' : i % 2 ? a.id : b.id, content: 'gg @' + (i % 2 ? b : a).username + ' ' + i, createdAt: new Date(t0 + i * 1000).toISOString(), ...(i === 7 || i === 9 ? { staff: true } : {}) }));
  raw.matches.push(m1);
  c.previousUsernames = [{ username: 'OldNameC' }, { username: d.username }];
  d.previousUsernames = [{ username: 'OldNameD' }];
  const m2 = JSON.parse(JSON.stringify(live));
  Object.assign(m2, { id: 'mat_fffffffffffe', creatorId: c.id, joinerId: d.id, creatorPlayerIds: [c.id], joinerPlayerIds: [d.id], status: 'ready', readyUserIds: [c.id] });
  delete m2.startedAt;
  m2.chat = Array.from({ length: 40 }, (_, i) => ({ id: 'mmsg_h' + i, userId: i % 2 ? c.id : d.id, content: '@' + d.username + ' @OldNameC @' + c.username.toLowerCase() + ' @oldnamed x' + i, createdAt: new Date(t0 + i * 1000).toISOString() }));
  m2.events = Array.from({ length: 40 }, (_, i) => ({ id: 'mev_h' + i, type: 'note', text: '@' + (i % 2 ? c : d).username + ' did ' + i, createdAt: new Date(t0 + i * 1000).toISOString() }));
  raw.matches.push(m2);
  require('fs').writeFileSync(box.dbFile, JSON.stringify(raw));
  const db = store.normalizeDb(JSON.parse(JSON.stringify(raw)));
  const byId = (id) => db.users.find((u) => u.id === id);
  const admin = byId(ids.admin.id), mod = byId(ids.mod.id), vortex = byId(ids.vortex.id);
  const identity = lib('identity.js');

  await check('maskText gives what the full scan gave (hidden and visible players, old names, a name two players share, spectators, staff)', () => {
    const viewers = [byId(c.id), byId(d.id), vortex, admin, mod, null];
    const texts = ['@' + d.username + ' vs @' + c.username, '@OLDNAMEC and @oldnamed', 'no at sign', '@' + d.username.toUpperCase() + '_x @' + d.username + '!', '@Nobody @' + a.username, ...db.matches.find((m) => m.id === m2.id).chat.map((x) => x.content)];
    let n = 0;
    for (const m of [db.matches.find((x) => x.id === m2.id), db.matches.find((x) => x.id === m1.id), db.matches.find((x) => x.id === ids.ready2v2), db.matches.find((x) => x.id === ids.disputed)]) {
      for (const v of viewers) for (const t of texts) { assert.equal(identity.maskText(db, m, v, t), oldMaskText(identity, db, m, v, t), 'maskText ' + m.id + ' ' + (v && v.username) + ' ' + t); n++; }
    }
    // The shared name goes to the player first in db.users (d), not to the creator listed first.
    const hm = db.matches.find((x) => x.id === m2.id);
    assert.equal(identity.maskText(db, hm, admin, '@' + d.username), '@' + d.username);
    assert.equal(identity.maskText(db, hm, byId(c.id), '@' + d.username + ' @OldNameC'), '@Opponent @' + c.username);
    assert.ok(n > 100);
  });

  await check('[new] maskText looks up only the match players, not every player', () => {
    const hm = db.matches.find((x) => x.id === m2.id);
    const scan = counting(db.users, 'filter');
    try { for (let i = 0; i < 50; i++) identity.maskText(db, hm, byId(c.id), '@' + d.username + ' hi'); } finally { scan.stop(); }
    assert.equal(scan.n, 0, 'db.users.filter ran ' + scan.n + ' times');
  });

  await check('the player index gives the same object find() gives, and nothing for a missing id', () => {
    for (const u of db.users) assert.equal(store.userById(db, u.id), db.users.find((x) => x.id === u.id));
    for (const missing of ['usr_gone00000000', '', null, undefined, 'x']) assert.equal(store.userById(db, missing) || undefined, db.users.find((x) => x.id === missing));
  });

  // Every page the changed player helpers (lib/v9html.js p, and player() in adminhtml, disputeshtml,
  // financehtml, staffhtml, securityhtml, appealshtml) render, with the index and with a plain find.
  await check('pages that name players render the same with the player index as with a full scan', () => {
    const findUser = (dbx, id) => (dbx.users || []).find((u) => u.id === id) || null;
    const v = lib('v9html.js'), adm = lib('adminhtml.js'), dsp = lib('disputeshtml.js'), fin = lib('financehtml.js'), staff = lib('staffhtml.js'), sec = lib('securityhtml.js'), app = lib('appealshtml.js');
    const pages = [
      () => v.matchPage(db, byId(a.id), db.matches.find((x) => x.id === m1.id)),
      () => v.matchPage(db, byId(c.id), db.matches.find((x) => x.id === m2.id)),
      () => v.matchPage(db, admin, db.matches.find((x) => x.id === ids.disputed)),
      () => v.profilePage(db, vortex, byId(a.id)),
      () => adm.overviewPage(db, admin), () => adm.matchesAdminPage(db, admin), () => adm.playersPage(db, admin, '', { q: 'Synth19' }),
      () => dsp.listPage(db, admin), () => dsp.casePage(db, admin, db.matches.find((x) => x.id === ids.disputed)),
      () => fin.financePage(db, admin, null), () => staff.activityPage(db, admin), () => staff.rolesPage(db, admin), () => staff.searchPage(db, admin, 'Synth9'),
      () => sec.securityPage(db, admin), () => app.adminAppealsPage(db, admin)
    ];
    let rendered = 0;
    for (const [i, page] of pages.entries()) {
      let fast, slow;
      try { fast = page(); } catch (e) { if (/is not a function/.test(e.message)) continue; throw e; }
      slow = withPatched(store, 'userById', findUser, page);
      samePage(fast, slow, 'page #' + i);
      rendered++;
    }
    assert.ok(rendered >= 12, 'pages rendered: ' + rendered);
  });

  await check('player search, Admin → Players, a profile and the role lookup card render the same with the stats index as with full scans', () => {
    const html = lib('html.js'), adm = lib('adminhtml.js'), v = lib('v9html.js'), staff = lib('staffhtml.js');
    const pages = [
      () => html.playersPage(db, vortex, 'Synth1'), () => html.playersPage(db, vortex, ''), () => html.playersPage(db, vortex, 'nobody-zz'),
      () => adm.playersPage(db, admin, '', {}), () => adm.playersPage(db, admin, '', { q: 'Synth1', sort: 'name' }), () => adm.playersPage(db, admin, '', { filter: 'new', page: 3 }), () => adm.playersPage(db, admin, '', { q: 'nobody-zz' }),
      () => v.profilePage(db, vortex, byId(a.id)), () => v.profilePage(db, byId(a.id), byId(a.id)), () => staff.roleLookupCard(db, byId(b.id))
    ];
    for (const [i, page] of pages.entries()) samePage(page(), withPatched(store, 'statsIndex', () => null, page), 'page #' + i);
  });

  await check('[new] Admin → Players and player search scan the ledger once, not once per listed player', () => {
    const html = lib('html.js'), adm = lib('adminhtml.js');
    store.statsIndex(db); // the index is kept between requests
    for (const [label, page] of [['admin players', () => adm.playersPage(db, admin, '', {})], ['player search', () => html.playersPage(db, vortex, 'Synth1')]]) {
      const scan = counting(db.ledger, 'filter');
      try { page(); } finally { scan.stop(); }
      assert.ok(scan.n <= 2, label + ': db.ledger.filter ran ' + scan.n + ' times');
    }
  });

  await check('[new] the Players tab counts skip the sort but count exactly what the list shows', () => {
    const mod2 = lib('moderation.js');
    const users = db.users;
    users[5].lastIp = '10.9.8.7'; users[6].knownIps = ['10.9.8.7'];
    for (const actor of [admin, mod, null]) for (const q of ['', 'synth1', '@Synth19', '10.9.8', 'nobody-zz']) for (const filter of ['all', 'flagged', 'blocked', 'restricted', 'warning', 'notes', 'new', 'staff']) {
      const sorted = mod2.searchPlayers(db, { q, filter, actor }), counted = mod2.searchPlayers(db, { q, filter, actor, sort: 'none' });
      assert.equal(counted.length, sorted.length, [actor && actor.username, q, filter].join(' '));
      assert.deepEqual(counted.map((u) => u.id), users.filter((u) => sorted.includes(u)).map((u) => u.id), 'db.users order, nothing sorted');
    }
  });

  await check('[new] Admin → Analytics runs the integrity check once and passes it to the alerts', () => {
    const security = lib('security.js'), A = lib('analytics.js'), AH = lib('analyticshtml.js');
    let calls = 0;
    const real = security.integrityCheck;
    withPatched(security, 'integrityCheck', (...x) => { calls++; return real(...x); }, () => AH.overviewPage(db, admin, A.range({ range: '30d' })));
    assert.equal(calls, 1, 'integrityCheck ran ' + calls + ' times');
    const fake = [{ key: 'unfunded_credit:x', severity: 'critical', text: 'Fake issue.' }];
    assert.ok(A.alerts(db, undefined, fake).some((x) => x.title === 'Ledger or journal inconsistency' && /Fake issue/.test(x.text)), 'the given result is used');
    assert.deepEqual(A.alerts(db), A.alerts(db, Date.now(), real(db)), 'without it the check runs as before');
    assert.equal(A.overview(db, A.range({}), fake).reconciliationIssues, 1);
    assert.equal(A.overview(db, A.range({})).reconciliationIssues, real(db).length);
  });

  await check('[new] Match Disputes list: no reload in a hidden tab, one reload when it is shown again', () => {
    const html = lib('disputeshtml.js').listPage(db, admin);
    const src = [...html.matchAll(/<script[^>]*data-soft>([\s\S]*?)<\/script>/g)].map((x) => x[1]).find((s) => /30000/.test(s) && /location\.reload/.test(s));
    assert.ok(src, 'the reload script is on the page');
    const run = ({ hidden = false, form = false } = {}) => {
      const listeners = {}, timers = [];
      const doc = { hidden, activeElement: form ? { closest: (s) => (s === 'form' ? {} : null) } : { closest: () => null },
        addEventListener: (t, f, o) => { (listeners[t] = listeners[t] || []).push({ f, once: o && o.once }); },
        removeEventListener: (t, f) => { listeners[t] = (listeners[t] || []).filter((x) => x.f !== f); } };
      const env = { reloads: 0, doc, fire: (t) => { for (const l of [...(listeners[t] || [])]) { if (l.once) doc.removeEventListener(t, l.f); l.f(); } }, tick: () => { const due = timers.splice(0); for (const t of due) if (!t.cleared) t.fn(); } };
      const ctx = { document: doc, location: { reload: () => env.reloads++ }, setTimeout: (fn, ms) => { assert.equal(ms, 30000); const t = { fn, cleared: false }; timers.push(t); return t; }, clearTimeout: (t) => { if (t) t.cleared = true; } };
      vm.runInNewContext(src, ctx);
      return env;
    };
    let e = run(); e.tick(); assert.equal(e.reloads, 1, 'a visible tab reloads after 30 s');
    e = run({ form: true }); e.tick(); assert.equal(e.reloads, 0, 'not while typing in a form');
    e = run({ hidden: true }); e.tick(); assert.equal(e.reloads, 0, 'a hidden tab does not reload');
    e.fire('visibilitychange'); assert.equal(e.reloads, 0, 'still hidden: no reload');
    e.doc.hidden = false; e.fire('visibilitychange'); assert.equal(e.reloads, 1, 'shown again: one reload');
    e.doc.hidden = true; e.fire('visibilitychange'); e.doc.hidden = false; e.fire('visibilitychange'); assert.equal(e.reloads, 1, 'only once');
    e = run({ hidden: true, form: true }); e.tick(); e.doc.hidden = false; e.fire('visibilitychange'); assert.equal(e.reloads, 0, 'shown again while typing in a form: no reload');
    e = run(); e.fire('pf:leave'); e.tick(); assert.equal(e.reloads, 0, 'leaving the page stops the timer');
    e = run({ hidden: true }); e.tick(); e.fire('pf:leave'); e.doc.hidden = false; e.fire('visibilitychange'); assert.equal(e.reloads, 0, 'leaving the page while waiting stops the reload');
  });

  await check('[new] Admin → Analytics "All time" with 200,000 ledger entries starts at the oldest entry (no call-stack overflow)', () => {
    const analytics = lib('analytics.js');
    const big = store.normalizeDb(store.defaultDb()), t0 = Date.parse('2025-01-01T00:00:00Z');
    for (let i = 0; i < 200000; i++) big.ledger.push({ id: 'l' + i, userId: 'u1', type: 'adjustment', amountCents: 1, createdAt: new Date(t0 + i * 60000).toISOString() });
    const s = analytics.series(big, { from: 0, to: Date.now() });
    assert.equal(s.keys[0], '2025-01');
  });

  await check('[new] feed windows cut events and chat at the same moment: pages of "Load earlier" join up with no gap and in time order', () => {
    const { feedWindow } = lib('feedWindow.js');
    const iso = (ms) => new Date(Date.parse('2026-01-01T00:00:00Z') + ms * 1000).toISOString();
    for (const [name, events, chat] of [
      // A long chat after a few early events: the early events must not sit next to message 100.
      ['few early events', Array.from({ length: 5 }, (_, i) => ({ id: 'e' + i, createdAt: iso(i) })), Array.from({ length: 1300 }, (_, i) => ({ id: 'c' + i, createdAt: iso(10 + i) }))],
      // Events and chat interleaved, both long.
      ['interleaved', Array.from({ length: 900 }, (_, i) => ({ id: 'e' + i, createdAt: iso(3 * i) })), Array.from({ length: 1700 }, (_, i) => ({ id: 'c' + i, createdAt: iso(1 + 2 * i) }))]
    ]) {
      const seen = [];
      let w = feedWindow(events, chat), endEv = events.length, endCh = chat.length, rounds = 0;
      const take = (from) => [...events.slice(from.evFrom, endEv), ...chat.slice(from.chFrom, endCh)].sort((x, y) => x.createdAt.localeCompare(y.createdAt));
      for (;;) {
        const page = take(w);
        assert.ok(page.length > 0 || (!endEv && !endCh), name + ': every round brings something');
        if (seen.length && page.length) assert.ok(page[page.length - 1].createdAt <= seen[0].createdAt, name + ': an older page ends before the newer one starts');
        seen.unshift(...page);
        endEv = w.evFrom; endCh = w.chFrom;
        if (!endEv && !endCh) break;
        w = feedWindow(events, chat, { endEv, endCh, limit: 200 });
        assert.ok(++rounds < 100, name + ': ends');
      }
      assert.equal(seen.length, events.length + chat.length, name + ': nothing missing, nothing twice');
      assert.equal(new Set(seen.map((x) => x.id)).size, seen.length, name + ': no duplicates');
      for (let i = 1; i < seen.length; i++) assert.ok(seen[i - 1].createdAt <= seen[i].createdAt, name + ': in time order at ' + i);
    }
    // The newest window of the first case shows no early events next to later chat.
    const ev5 = Array.from({ length: 5 }, (_, i) => ({ createdAt: iso(i) })), ch600 = Array.from({ length: 600 }, (_, i) => ({ createdAt: iso(10 + i) }));
    assert.deepEqual(feedWindow(ev5, ch600), { evFrom: 5, chFrom: 100 });
  });

  // The rest asks the running server (same data).
  const port = H.randomPort();
  const server = await H.startServer(box.dir, port, { TOKENBLOX_SANDBOX: '1', PF_TEST_NO_COOLDOWNS: '1', LEDGER_SECRET: process.env.LEDGER_SECRET });
  const req = H.client(port);
  const bot = { authorization: 'Bearer perf-test-bot-key-0123456789abcdef0123' };
  try {
    await check('bot leaderboard and profile give what full scans give', async () => {
      const ranked = db.users.filter((u) => !u.isAdmin && !u.leaderboardHiddenAt && !u.profileHiddenAt && !u.bannedAt).map((u) => ({ u, s: store.userStats(db, u.id) }));
      for (const metric of ['earned', 'profit', 'wins']) {
        const key = metric === 'wins' ? 'wins' : metric === 'profit' ? 'profitCents' : 'earnedCents';
        const rows = [...ranked].sort((x, y) => y.s[key] - x.s[key]);
        const r = await req('GET', '/api/bot/leaderboard?metric=' + metric, null, null, bot);
        assert.equal(r.status, 200);
        assert.deepEqual(JSON.parse(r.body), { players: rows.slice(0, 25).map(({ u, s }) => ({ username: u.username, wins: s.wins, losses: s.losses, earnedCents: s.earnedCents, profitCents: s.profitCents, streak: s.streak })) }, metric);
      }
      const byEarned = [...ranked].sort((x, y) => y.s.earnedCents - x.s.earnedCents);
      for (const u of [byId(a.id), byEarned[0].u, byEarned[3].u, vortex]) {
        const s = store.userStats(db, u.id), rank = byEarned.findIndex((row) => row.u.id === u.id);
        const r = await req('GET', '/api/bot/profile?discordId=' + u.discordId, null, null, bot);
        assert.deepEqual(JSON.parse(r.body), { username: u.username, wins: s.wins, losses: s.losses, streak: s.streak, earnedCents: s.earnedCents, profitCents: s.profitCents, rank: rank >= 0 ? rank + 1 : null, profileUrl: '/players/' + encodeURIComponent(u.username) }, u.username);
      }
    });

    await check('[new] bot leaderboard and profile with ' + USERS + ' players answer quickly (one index, not a scan per player)', async () => {
      const t = [];
      for (let i = 0; i < 3; i++) { t.push((await req('GET', '/api/bot/leaderboard?metric=earned', null, null, bot)).ms); t.push((await req('GET', '/api/bot/profile?discordId=' + a.discordId, null, null, bot)).ms); }
      t.sort((x, y) => x - y);
      // Before: about 2 s each at this size (it grows with players squared); after: tens of ms.
      assert.ok(t[Math.floor(t.length / 2)] < 500, 'median ' + t[Math.floor(t.length / 2)].toFixed(0) + ' ms');
    });

    await check('live poll: chat names, staff roles and masking are unchanged', async () => {
      const roles = lib('roles.js');
      const r1 = JSON.parse((await req('GET', '/matches/' + m1.id + '/live', tokens[USERS - 1])).body);
      assert.equal(r1.chat.length, 60);
      for (const [i, x] of r1.chat.entries()) {
        const author = i === 9 ? undefined : i % 2 ? a : b;
        assert.equal(x.username, author ? author.username : 'Player', 'message ' + i);
        assert.equal(x.role, i === 7 ? roles.roleOf(byId(a.id)) : i === 9 ? roles.roleOf(undefined) : null, 'role ' + i);
        assert.equal(x.content, 'gg @' + (i % 2 ? b : a).username + ' ' + i);
      }
      const r2 = JSON.parse((await req('GET', '/matches/' + m2.id + '/live', tokens[USERS - 3])).body);
      const hm = db.matches.find((x) => x.id === m2.id), viewer = byId(c.id);
      assert.deepEqual(r2.chat.map((x) => [x.username, x.hidden, x.content]), hm.chat.map((x) => [x.userId === d.id ? 'Opponent' : c.username, x.userId === d.id, oldMaskText(identity, db, hm, viewer, x.content)]));
      assert.deepEqual(r2.events.map((x) => x.text), hm.events.map((x) => oldMaskText(identity, db, hm, viewer, x.text)));
      assert.ok(r2.chat.every((x) => !x.content.includes(d.username)), 'the hidden opponent stays hidden');
    });

    await check('[new] live poll cursors: only what is new, "Load earlier", and a full reset when the lists do not match', async () => {
      const live = async (q) => JSON.parse((await req('GET', '/matches/' + m1.id + '/live' + q, tokens[USERS - 1])).body);
      const all = await live('');
      assert.equal(all.chTotal, 60); assert.equal(all.chFrom, 0); assert.equal(all.evTotal, all.events.length); assert.equal(all.evFrom, 0);
      const none = await live('?ev=' + all.evTotal + '&ch=60');
      assert.deepEqual([none.events, none.chat, none.reset], [[], [], undefined], 'nothing new: empty lists');
      assert.deepEqual(none.controls, all.controls); assert.equal(none.view, all.view);
      const tail = await live('?ev=' + all.evTotal + '&ch=50');
      assert.deepEqual(tail.chat, all.chat.slice(50)); assert.equal(tail.chFrom, 50);
      for (const bad of ['?ch=61', '?ch=abc', '?ch=-1', '?ev=' + (all.evTotal + 1) + '&ch=0']) {
        const r = await live(bad);
        assert.equal(r.reset, true, bad); assert.deepEqual(r.chat, all.chat, bad); assert.deepEqual(r.events, all.events, bad);
      }
      const older = await live('?before_ch=60&limit=20');
      assert.deepEqual(older.chat, all.chat.slice(40)); assert.equal(older.chFrom, 40); assert.deepEqual(older.events, []); assert.equal(older.controls, undefined);
      const first = await live('?before_ch=10&limit=20');
      assert.deepEqual(first.chat, all.chat.slice(0, 10)); assert.equal(first.chFrom, 0);
    });
  } finally { await H.stopServer(server); }

  console.log('TokenBlox perf server checks passed (' + checks + ' checks)');
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
