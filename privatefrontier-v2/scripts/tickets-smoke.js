'use strict';
// Discord ticket rules (owner decisions, October 2026), tested on the real server.js with the
// preview dummy data inside a throwaway folder. The two kinds of ticket are tested separately:
//   A. Discord-only tickets (every type except matchmaking): any Discord member opens one from
//      Discord; the website never shows, lists, claims or notifies about them.
//   B. Synced match tickets (not_marking, cheating, match_issue, rules): need a link to a TokenBlox
//      match the Discord account's player played; they show on the website; once claimed only the
//      player, the claimer, the owner and staff with Take over tickets see them; evidence posted in
//      Discord is copied to the website.
//   C. lib/supportFiles.js on its own (file checks, retries, the Discord-only skip).
// It needs no network (Discord's file host is a local stand-in) and never touches data/db.json.
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');

const APP = path.join(__dirname, '..');
const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-tickets-smoke-'));
const PORT = 3900 + Math.floor(Math.random() * 900);
const BOT_KEY = 'tickets-smoke-bot-key';
let child = null;

function cleanup() {
  if (child && !child.killed) child.kill();
  const link = path.join(SANDBOX, 'node_modules');
  try { fs.unlinkSync(link); } catch { try { fs.rmdirSync(link); } catch {} }
  try { fs.rmSync(SANDBOX, { recursive: true, force: true }); } catch {}
}
process.on('exit', cleanup);

for (const item of ['server.js', 'package.json', 'lib', 'public']) fs.cpSync(path.join(APP, item), path.join(SANDBOX, item), { recursive: true });
fs.mkdirSync(path.join(SANDBOX, 'data'), { recursive: true });
fs.symlinkSync(path.join(APP, 'node_modules'), path.join(SANDBOX, 'node_modules'), 'junction');

const lib = (name) => require(path.join(SANDBOX, 'lib', name));
const store = lib('store.js');
const dbFile = path.resolve(store.DB_FILE);
assert.ok(dbFile.startsWith(SANDBOX + path.sep), 'the test must only ever write inside its sandbox');
const { db, sessions, ids } = require(path.join(APP, 'preview', 'seed.js'))(SANDBOX);
const { createSession } = lib('auth.js');
const byName = (name) => db.users.find((u) => u.username === name);

// Staff: PF_Admin is the owner, Sentinel (mod) was given Take over tickets, Warden (admin) has
// Support only, and Keeper is a second admin with Support only.
const roles = lib('roles.js');
db.settings.rolePermissions = { ...(db.settings.rolePermissions || {}), mod: [...roles.DEFAULT_ROLE_PERMISSIONS.mod, 'ticket_takeover'], admin: roles.DEFAULT_ROLE_PERMISSIONS.admin.slice() };
const keeper = { ...db.users.find((u) => u.id === ids.helper.id), id: 'usr_f0000000000000000004', username: 'Keeper', displayName: 'Keeper', discordId: '900000000000000994', discordUsername: 'keeper', discordGlobalName: 'Keeper' };
db.users.push(keeper);
sessions.keeper = createSession(db, keeper.id, {});
// Players: Kaiju is Vortex's teammate in the 2v2 waiting for Ready, Halcyon and Orbit did not
// play in it. None of them has a ticket yet.
const kaiju = byName('Kaiju'), halcyon = byName('Halcyon'), orbit = byName('Orbit');
for (const [who, u] of [['kaiju', kaiju], ['halcyon', halcyon], ['orbit', orbit]]) sessions[who] = createSession(db, u.id, {});
const ready2v2 = db.matches.find((m) => m.id === ids.ready2v2);
const players2v2 = lib('v9.js')._test.matchPlayerIds(ready2v2);
assert.ok(players2v2.includes(kaiju.id) && ready2v2.creatorId !== kaiju.id, 'Kaiju is a teammate (not the captain) in the 2v2');
assert.ok(!players2v2.includes(halcyon.id) && !players2v2.includes(orbit.id), 'Halcyon and Orbit are not in the 2v2');
for (const u of [kaiju, halcyon, orbit]) assert.ok(!db.supportRequests.some((r) => r.userId === u.id), u.username + ' has no ticket yet');
// A player of the settled match with no ticket, for the website form.
const settledPlayer = db.users.find((u) => lib('v9.js')._test.matchPlayerIds(db.matches.find((m) => m.id === ids.settled)).includes(u.id) && ![kaiju.id, halcyon.id, orbit.id].includes(u.id) && !db.supportRequests.some((r) => r.userId === u.id));
assert.ok(settledPlayer, 'a player of the settled match without a ticket');
sessions.settledPlayer = createSession(db, settledPlayer.id, {});
const halcyonMatch = db.matches.find((m) => lib('v9.js')._test.matchPlayerIds(m).includes(halcyon.id));
assert.ok(halcyonMatch, 'a match Halcyon played');

// Tickets saved before this change, opened from Discord: a General one (now Discord-only) and a
// Match Issue one (still a website ticket). They have no discordOnly mark yet.
const oldDiscordTicket = (n, user, category, label, status) => {
  const at = new Date(Date.now() - 3 * 3600000).toISOString();
  const r = { id: 'sup_abc0000' + n, userId: user.id, discordUserId: user.discordId, category, categoryLabel: label, matchId: category === 'match_issue' ? ids.settled : null, details: 'Old ticket ' + n, status, claimedByDiscordId: null, messages: [{ id: 'smsg_abc0000' + n, authorUserId: user.id, authorDiscordId: user.discordId, authorName: user.username, authorRole: 'user', source: 'discord', kind: 'initial', content: 'Old ticket ' + n, attachments: [], createdAt: at }], createdAt: at, updatedAt: at, ...(status === 'resolved' ? { resolvedAt: at } : {}) };
  db.supportRequests.push(r); return r;
};
const talon = byName('Talon');
const oldGeneral = oldDiscordTicket(1, talon, 'general', 'General Support', 'resolved');
const oldMatch = oldDiscordTicket(2, talon, 'match_issue', 'Match Issue', 'resolved');
assert.equal(oldGeneral.discordOnly, undefined);
fs.writeFileSync(dbFile, JSON.stringify(db, null, 2));

// Discord's file host, played by a local server: the server is started with
// DISCORD_CDN_TEST_BASE pointing here (honoured outside production only).
const PNG = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.from('tickets-smoke-proof')]);
const cdnHits = [];
const fakeCdn = http.createServer((req, res) => {
  cdnHits.push(req.url);
  if (req.url === '/attachments/1/2/proof.png' || req.url === '/attachments/1/9/discord-only.png') { res.writeHead(200, { 'content-type': 'image/png', 'content-length': PNG.length }); return res.end(PNG); }
  if (req.url === '/attachments/1/3/not-a-picture.png') { res.writeHead(200, { 'content-type': 'image/png' }); return res.end('MZ this is not a picture'); }
  res.writeHead(404); res.end();
});

function request(method, pathname, { who = null, form = null, json = null, bot = false, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const body = form ? new URLSearchParams(form).toString() : json ? JSON.stringify(json) : null;
    const req = http.request({
      host: '127.0.0.1', port: PORT, method, path: pathname,
      headers: {
        ...(who ? { cookie: 'pf_session=' + sessions[who] } : {}),
        ...(bot ? { authorization: 'Bearer ' + BOT_KEY } : {}),
        ...(form ? { 'content-type': 'application/x-www-form-urlencoded', origin: 'http://127.0.0.1:' + PORT } : {}),
        ...(json ? { 'content-type': 'application/json' } : {}),
        ...(body ? { 'content-length': Buffer.byteLength(body) } : {}),
        ...headers
      }
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks), text = raw.toString('utf8');
        let data = null; try { data = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, body: text, raw, data });
      });
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}
const bot = (method, pathname, json) => request(method, pathname, { bot: true, json: json || (method === 'POST' ? {} : null) });
const readDb = () => JSON.parse(fs.readFileSync(dbFile, 'utf8'));
const ticketIn = (id) => readDb().supportRequests.find((r) => r.id === id);
// The message a form page shows (`<div class="error">…`), so a failure prints that, not the page.
const flash = (body) => ((String(body).match(/<div class="(?:error|success)">([^<]*)<\/div>/) || [])[1] || '(no message)');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const link = (matchId, host = 'https://tokenblox.site') => host + '/matches/' + matchId;
const OUTSIDER = '300000000000000001'; // in the Discord server, never signed in to TokenBlox
const OUTSIDER2 = '300000000000000002';

let checks = 0;
function check(label, fn) { checks++; try { fn(); } catch (err) { err.message = label + ': ' + err.message; throw err; } }

(async () => {
  await new Promise((resolve) => fakeCdn.listen(0, '127.0.0.1', resolve));
  const cdnBase = 'http://127.0.0.1:' + fakeCdn.address().port;
  child = spawn(process.execPath, ['server.js'], {
    cwd: SANDBOX,
    stdio: ['ignore', 'ignore', 'pipe'],
    env: { PATH: process.env.PATH, NODE_ENV: 'development', PORT: String(PORT), BOT_API_KEY: BOT_KEY, LEDGER_SECRET: 'tickets-smoke-ledger-' + Date.now(), PF_QUIET_SECURITY_LOG: '1', PF_TEST_NO_COOLDOWNS: '1', PUBLIC_URL: 'http://127.0.0.1:' + PORT, PAYOUT_TICK_MS: '1000', DISCORD_CDN_TEST_BASE: cdnBase, ROBLOX_API_BASE: cdnBase }
  });
  let serverErrors = '';
  child.stderr.on('data', (d) => { serverErrors += d; });
  for (let i = 0; i < 100; i++) { try { if ((await request('GET', '/login')).status === 200) break; } catch {} await sleep(200); }

  // =========================================================================================
  // A. Discord-only tickets
  // =========================================================================================
  const staffNotesBefore = readDb().notifications.length;

  // A1. A Discord member who never signed in to TokenBlox opens a General ticket.
  const a1 = await bot('POST', '/api/bot/support/create', { discordId: OUTSIDER, discordUsername: 'outsider_one', category: 'general', details: 'How do tournaments work?', requestKey: 'discord:ix00000001' });
  check('A1 a Discord member without a website account opens a Discord-only ticket', () => {
    assert.equal(a1.status, 201, a1.body);
    assert.equal(a1.data.request.discordOnly, true);
    const r = ticketIn(a1.data.request.id);
    assert.equal(r.userId, null); assert.equal(r.discordOnly, true); assert.equal(r.discordUsername, 'outsider_one'); assert.equal(r.discordUserId, OUTSIDER);
    assert.ok(!readDb().users.some((u) => u.discordId === OUTSIDER), 'no website account is created');
  });
  const onlyId = a1.data.request.id;

  // A2. The same Discord interaction sent again (a retry) returns the same ticket.
  const a2 = await bot('POST', '/api/bot/support/create', { discordId: OUTSIDER, discordUsername: 'outsider_one', category: 'general', details: 'How do tournaments work?', requestKey: 'discord:ix00000001' });
  check('A2 a retried create returns the same ticket, never a second one', () => {
    assert.equal(a2.status, 200); assert.equal(a2.data.repeated, true); assert.equal(a2.data.request.id, onlyId);
    assert.equal(readDb().supportRequests.filter((r) => r.requestKey === 'discord:ix00000001').length, 1);
  });

  // A3. One open ticket per person.
  const a3 = await bot('POST', '/api/bot/support/create', { discordId: OUTSIDER, discordUsername: 'outsider_one', category: 'bugs', details: 'Another one', requestKey: 'discord:ix00000002' });
  check('A3 a second open ticket is refused', () => assert.equal(a3.status, 429));

  // A4. Every non-matchmaking type is Discord-only.
  for (const [n, category] of ['bugs', 'payment', 'tournament', 'account'].entries()) {
    const discordId = '30000000000000010' + n;
    const r = await bot('POST', '/api/bot/support/create', { discordId, discordUsername: 'member' + n, category, details: 'Type check ' + category });
    check('A4 ' + category + ' tickets are Discord-only', () => { assert.equal(r.status, 201, r.body); assert.equal(r.data.request.discordOnly, true); assert.equal(ticketIn(r.data.request.id).userId, null); });
  }

  // A5. Discord gets its queue card: the ticket is in the bot's queue list, under the Discord name.
  const outbox1 = await bot('GET', '/api/bot/support/outbox');
  check('A5 the bot still gets Discord-only tickets for its queue room', () => {
    const card = outbox1.data.queue.find((q) => q.id === onlyId);
    assert.ok(card, 'in the queue list'); assert.equal(card.username, 'outsider_one'); assert.equal(card.group, 'system');
  });

  // A6. The website never shows it: not to staff (owner included), not in the queue, overview or search.
  for (const who of ['admin', 'mod', 'helper', 'keeper']) {
    const page = await request('GET', '/support/' + onlyId, { who });
    const queue = await request('GET', '/admin/support?q=' + onlyId, { who });
    const all = await request('GET', '/admin/support', { who });
    const overview = await request('GET', '/admin', { who });
    const search = await request('GET', '/admin/search?q=' + onlyId, { who });
    check('A6 ' + who + ' never sees a Discord-only ticket on the website', () => {
      assert.equal(page.status, 404);
      assert.equal(queue.status, 200); assert.ok(!queue.body.includes('/support/' + onlyId), 'not in the support queue search');
      assert.ok(!all.body.includes('/support/' + onlyId), 'not in the support queue');
      assert.ok(!overview.body.includes('/support/' + onlyId), 'not on the staff overview');
      assert.ok(!search.body.includes('/support/' + onlyId), 'not in staff search');
    });
  }

  // A7. The website cannot claim, reply, resolve, or show its transcript.
  {
    const claim = await request('POST', '/support/' + onlyId + '/claim', { who: 'admin', form: {} });
    const reply = await request('POST', '/support/' + onlyId + '/reply', { who: 'admin', form: { message: 'Hello from the website' } });
    const resolve = await request('POST', '/support/' + onlyId + '/resolve', { who: 'admin', form: { resolutionCategory: 'Solved', resolutionReason: 'Website should not be able to do this.' } });
    const transcript = await request('GET', '/support/' + onlyId + '/transcript', { who: 'admin' });
    const messages = await request('GET', '/support/' + onlyId + '/messages', { who: 'admin', headers: { accept: 'application/json' } });
    const r = ticketIn(onlyId);
    check('A7 website claim, reply, resolve and transcript refuse a Discord-only ticket', () => {
      assert.equal(claim.status, 303); assert.equal(claim.headers.location, '/admin/support');
      assert.equal(r.claimedByDiscordId, null); assert.equal(r.status, 'open'); assert.equal(r.messages.length, 1);
      assert.equal(reply.status, 404); assert.notEqual(resolve.headers.location, '/support/' + onlyId + '?msg=Ticket%20resolved%20with%20a%20recorded%20reason.');
      assert.notEqual(transcript.status, 200); assert.notEqual(messages.status, 200);
    });
  }

  // A8. Staff handle it in Discord: claim, messages and close all work through TokenBlox Bot.
  {
    const claim = await bot('POST', '/api/bot/support/' + onlyId + '/claim', { discordId: ids.mod.discordId });
    const outbox = await bot('GET', '/api/bot/support/outbox');
    check('A8 staff claim a Discord-only ticket in Discord; the bot makes its private room', () => {
      assert.equal(claim.status, 200, claim.body);
      assert.ok(outbox.data.tickets.some((t) => t.id === onlyId), 'in the private-room list');
    });
    await bot('POST', '/api/bot/support/' + onlyId + '/link', { channelId: '700000000000000001' });
    const msg = await bot('POST', '/api/bot/support/' + onlyId + '/messages', { discordMessageId: '800000000000000001', authorDiscordId: OUTSIDER, authorName: 'outsider_one', content: 'Thanks!', attachments: [{ id: '9001', name: 'discord-only.png', mime: 'image/png', size: PNG.length, url: 'https://cdn.discordapp.com/attachments/1/9/discord-only.png' }] });
    const close = await bot('POST', '/api/bot/support/' + onlyId + '/status', { status: 'resolved', actorRole: 'staff', actorDiscordId: ids.mod.discordId, resolutionCategory: 'Solved', resolutionReason: 'Explained how tournaments work.' });
    check('A8 messages and closing in Discord are recorded', () => {
      assert.ok([200, 201].includes(msg.status), msg.body);
      assert.equal(close.status, 200, close.body);
      assert.equal(ticketIn(onlyId).status, 'resolved');
    });
    const reopen = await bot('POST', '/api/bot/support/' + onlyId + '/reopen-request', { requestedByDiscordId: OUTSIDER, reason: 'One more question please', whatChanged: 'New info' });
    check('A8 a reopen request from Discord is recorded', () => assert.ok([200, 201].includes(reopen.status), reopen.body));
  }

  // A9. Nothing about Discord-only tickets reaches website notifications.
  check('A9 no website notification mentions a Discord-only ticket', () => {
    const onlyIds = readDb().supportRequests.filter((r) => r.discordOnly).map((r) => r.id);
    const notes = readDb().notifications.slice(staffNotesBefore);
    assert.ok(!notes.some((n) => onlyIds.some((id) => String(n.href || '').includes(id) || String(n.message || '').includes(id))), JSON.stringify(notes.filter((n) => /sup_/.test(n.href || '')).slice(0, 3)));
  });

  // A10. A website player's Discord-only ticket: not on their Support page, not openable, and it
  // still counts as their one open ticket.
  {
    const r = await bot('POST', '/api/bot/support/create', { discordId: halcyon.discordId, discordUsername: 'halcyon', category: 'account', details: 'Cannot change my name.' });
    const id = r.data && r.data.request.id;
    const mine = await request('GET', '/support', { who: 'halcyon' });
    const open = await request('GET', '/support/' + id, { who: 'halcyon' });
    const web = await request('POST', '/support', { who: 'halcyon', form: { category: 'match_issue', details: 'Opponent left before the end of the match.', matchLink: link(halcyonMatch.id) } });
    check('A10 a player\'s own Discord-only ticket stays in Discord and blocks a second ticket', () => {
      assert.equal(r.status, 201); assert.equal(ticketIn(id).userId, null); assert.equal(ticketIn(id).discordOnly, true);
      assert.ok(!mine.body.includes(id), 'not on the Support page'); assert.equal(open.status, 404);
      assert.equal(web.status, 400); assert.match(flash(web.body), /already have an open ticket in Discord/);
    });
    const closed = await bot('POST', '/api/bot/support/' + id + '/close-unclaimed', { discordId: ids.admin.discordId, reason: 'Answered in the general chat.' });
    check('A10 the owner closes it from Discord without claiming', () => { assert.equal(closed.status, 200, closed.body); assert.equal(ticketIn(id).status, 'resolved'); });
  }

  // A11. The website form opens match tickets only.
  for (const category of ['general', 'bugs', 'payment', 'tournament', 'account']) {
    const r = await request('POST', '/support', { who: 'orbit', form: { category, details: 'A question that is not about a match.' } });
    check('A11 the website refuses a ' + category + ' ticket and sends the player to Discord', () => { assert.equal(r.status, 400); assert.match(flash(r.body), /Open this kind of ticket in our Discord server/); });
  }
  {
    const page = await request('GET', '/support', { who: 'orbit' });
    check('A11 the Support page offers match types only, plus Open Discord', () => {
      assert.match(page.body, /value="match_issue"/); assert.match(page.body, /value="cheating"/);
      assert.doesNotMatch(page.body, /name="category" value="(general|bugs|payment|tournament|account)"/);
      assert.match(page.body, /class="sp-discord-only/); assert.match(page.body, /href="\/discord"/);
    });
  }

  // A12. Tickets saved before this change are sorted on start-up (normalizeDb).
  {
    const general = ticketIn(oldGeneral.id), match = ticketIn(oldMatch.id);
    const g = await request('GET', '/support/' + oldGeneral.id, { who: 'admin' });
    const m = await request('GET', '/support/' + oldMatch.id, { who: 'admin' });
    check('A12 an old General ticket from Discord becomes Discord-only; an old match ticket stays', () => {
      assert.equal(general.discordOnly, true); assert.equal(match.discordOnly, false);
      assert.equal(g.status, 404); assert.equal(m.status, 200);
    });
    check('A12 tickets opened on the website keep their place', () => {
      const seeded = readDb().supportRequests.find((r) => r.id === ids.supportResolved);
      assert.equal(seeded.discordOnly, false);
    });
  }

  // =========================================================================================
  // B. Synced match tickets
  // =========================================================================================
  const kaijuCreate = (extra) => bot('POST', '/api/bot/support/create', { discordId: kaiju.discordId, discordUsername: 'kaiju', category: 'match_issue', details: 'Opponent never joined our server.', ...extra });

  // B1. The link must be a TokenBlox match link on this site.
  for (const [label, matchLink] of [
    ['no link', ''],
    ['another site', link(ids.ready2v2, 'https://evil.example')],
    ['a look-alike host', link(ids.ready2v2, 'https://tokenblox.site.evil.example')],
    ['a profile link', 'https://tokenblox.site/players/Kaiju'],
    ['a bad match id', 'https://tokenblox.site/matches/mat_ZZZ'],
    ['a non-web scheme', 'javascript:alert(1)//tokenblox.site/matches/' + ids.ready2v2]
  ]) {
    const r = await kaijuCreate({ matchLink });
    check('B1 refused: ' + label, () => { assert.equal(r.status, 400, r.body); assert.match(r.data.message, /needs a TokenBlox match link/); assert.match(r.data.message, /tokenblox\.site\/matches/); });
  }
  {
    const r = await kaijuCreate({ matchLink: 'https://tokenblox.site/matches/mat_0123456789abcdef' });
    check('B1 refused: a match that does not exist', () => { assert.equal(r.status, 404); assert.match(r.data.message, /does not exist/); });
  }

  // B2. The Discord account must belong to a player of that match.
  {
    const stranger = await bot('POST', '/api/bot/support/create', { discordId: OUTSIDER2, discordUsername: 'stranger', category: 'cheating', details: 'They cheated.', matchLink: link(ids.ready2v2) });
    const notPlayer = await bot('POST', '/api/bot/support/create', { discordId: orbit.discordId, discordUsername: 'orbit', category: 'cheating', details: 'They cheated.', matchLink: link(ids.ready2v2) });
    check('B2 refused: a Discord account with no TokenBlox account, and a player not in the match', () => {
      assert.equal(stranger.status, 403); assert.match(stranger.data.message, /not linked to a TokenBlox account/);
      assert.ok(!readDb().users.some((u) => u.discordId === OUTSIDER2), 'no account is created');
      assert.equal(notPlayer.status, 403); assert.match(notPlayer.data.message, /did not play in that match/);
    });
  }

  // B3. A 2v2 teammate (not the captain) opens a synced ticket from Discord with the www address.
  const b3 = await kaijuCreate({ matchLink: link(ids.ready2v2, 'https://www.tokenblox.site') + '/', requestKey: 'discord:ix00000077' });
  const syncedId = b3.data && b3.data.request && b3.data.request.id;
  check('B3 a 2v2 teammate opens a synced match ticket from Discord', () => {
    assert.equal(b3.status, 201, b3.body); assert.equal(b3.data.request.discordOnly, false);
    const r = ticketIn(syncedId);
    assert.equal(r.userId, kaiju.id); assert.equal(r.discordOnly, false); assert.equal(r.matchId, ids.ready2v2);
    assert.ok(readDb().notifications.some((n) => n.type === 'ticket_new' && n.href === '/support/' + syncedId), 'staff are told on the website');
  });
  {
    const again = await kaijuCreate({ matchLink: link(ids.ready2v2), requestKey: 'discord:ix00000077' });
    const second = await kaijuCreate({ matchLink: link(ids.ready2v2), requestKey: 'discord:ix00000078' });
    const web = await request('POST', '/support', { who: 'kaiju', form: { category: 'cheating', details: 'Another problem in the same match.', matchLink: link(ids.ready2v2) } });
    check('B3 no duplicates: a retry returns the same ticket; a second ticket (Discord or website) is refused', () => {
      assert.equal(again.status, 200); assert.equal(again.data.request.id, syncedId);
      assert.equal(second.status, 429);
      assert.equal(web.status, 400); assert.match(flash(web.body), /already have an open ticket/);
      assert.equal(readDb().supportRequests.filter((r) => r.userId === kaiju.id).length, 1);
    });
  }

  // B4. It shows on the website for the player and, while unclaimed, for staff with Support.
  for (const who of ['kaiju', 'admin', 'mod', 'helper', 'keeper']) {
    const r = await request('GET', '/support/' + syncedId, { who });
    check('B4 ' + who + ' sees the unclaimed synced ticket', () => assert.equal(r.status, 200));
  }
  for (const who of ['orbit', 'halcyon', 'player']) {
    const r = await request('GET', '/support/' + syncedId, { who });
    check('B4 ' + who + ' (another player) cannot see it', () => assert.equal(r.status, 404));
  }
  {
    const outbox = await bot('GET', '/api/bot/support/outbox');
    check('B4 the bot puts it in the Matchmaking queue room', () => { const q = outbox.data.queue.find((t) => t.id === syncedId); assert.ok(q); assert.equal(q.group, 'matchmaking'); });
  }

  // B5. Claimed on the website by Warden: only Kaiju, Warden, the owner and Sentinel (Take over
  // tickets) still see it. Keeper (Support only) no longer does, anywhere.
  {
    const claim = await request('POST', '/support/' + syncedId + '/claim', { who: 'helper', form: {} });
    check('B5 Warden claims it on the website', () => { assert.equal(claim.status, 303); assert.equal(ticketIn(syncedId).claimedByDiscordId, ids.helper.discordId); });
    for (const who of ['kaiju', 'helper', 'admin', 'mod']) {
      const r = await request('GET', '/support/' + syncedId, { who });
      check('B5 ' + who + ' still sees the claimed ticket', () => assert.equal(r.status, 200));
    }
    const page = await request('GET', '/support/' + syncedId, { who: 'keeper' });
    const queue = await request('GET', '/admin/support?q=' + syncedId, { who: 'keeper' });
    const search = await request('GET', '/admin/search?q=' + syncedId, { who: 'keeper' });
    const reply = await request('POST', '/support/' + syncedId + '/reply', { who: 'keeper', form: { message: 'Let me help.' } });
    const resolve = await request('POST', '/support/' + syncedId + '/resolve', { who: 'keeper', form: { resolutionCategory: 'Solved', resolutionReason: 'Not my ticket to close.' } });
    const steal = await request('POST', '/support/' + syncedId + '/claim', { who: 'keeper', form: {} });
    check('B5 Keeper (no Take over tickets) cannot see, reply to, resolve or take the claimed ticket', () => {
      assert.equal(page.status, 404); assert.ok(!queue.body.includes('/support/' + syncedId)); assert.ok(!search.body.includes('/support/' + syncedId));
      assert.equal(reply.status, 404); assert.equal(resolve.headers.location, '/admin/support');
      assert.equal(ticketIn(syncedId).claimedByDiscordId, ids.helper.discordId); assert.equal(ticketIn(syncedId).status, 'open');
      assert.ok(!ticketIn(syncedId).messages.some((m) => m.content === 'Let me help.'));
      assert.equal(steal.status, 303);
    });
    const outbox = await bot('GET', '/api/bot/support/outbox');
    check('B5 the claim reaches Discord (private room for the player and the claimer)', () => { const t = outbox.data.tickets.find((x) => x.id === syncedId); assert.ok(t); assert.equal(t.claimedByDiscordId, ids.helper.discordId); });
  }

  // B6. Discord ↔ website: a room is linked, messages and evidence go both ways, once each.
  {
    await bot('POST', '/api/bot/support/' + syncedId + '/link', { channelId: '700000000000000002' });
    const web = await request('POST', '/support/' + syncedId + '/reply', { who: 'kaiju', form: { message: 'Here is what happened.' } });
    const outbox = await bot('GET', '/api/bot/support/outbox');
    const toDiscord = outbox.data.messages.filter((m) => m.requestId === syncedId);
    const reply = toDiscord.filter((m) => m.message.content === 'Here is what happened.');
    check('B6 a website reply (and the claim note) are queued for the Discord room once each', () => {
      assert.equal(web.status, 303); assert.equal(reply.length, 1);
      assert.ok(toDiscord.some((m) => /claimed by @Warden/.test(m.message.content)));
      assert.equal(new Set(toDiscord.map((m) => m.message.id)).size, toDiscord.length);
    });
    for (const m of toDiscord) await bot('POST', '/api/bot/support/messages/' + m.message.id + '/delivered', {});
    const after = await bot('GET', '/api/bot/support/outbox');
    check('B6 once delivered they are never sent again', () => assert.ok(!after.data.messages.some((m) => m.requestId === syncedId)));

    const evidence = { discordMessageId: '800000000000000002', authorDiscordId: kaiju.discordId, authorName: 'kaiju', content: 'Proof attached', attachments: [
      { id: '9002', name: 'proof.png', mime: 'image/png', size: PNG.length, url: 'https://cdn.discordapp.com/attachments/1/2/proof.png' },
      { id: '9003', name: 'not-a-picture.png', mime: 'image/png', size: 24, url: 'https://cdn.discordapp.com/attachments/1/3/not-a-picture.png' },
      { id: '9004', name: 'tool.exe', mime: 'application/x-msdownload', size: 10, url: 'https://cdn.discordapp.com/attachments/1/4/tool.exe' },
      { id: '9005', name: 'elsewhere.png', mime: 'image/png', size: 10, url: 'https://evil.example/x.png' }
    ] };
    const first = await bot('POST', '/api/bot/support/' + syncedId + '/messages', evidence);
    const repeat = await bot('POST', '/api/bot/support/' + syncedId + '/messages', evidence);
    check('B6 a Discord message is stored once, with Discord-hosted files only', () => {
      assert.ok([200, 201].includes(first.status), first.body); assert.equal(repeat.data.duplicate, true);
      const m = ticketIn(syncedId).messages.filter((x) => x.discordMessageId === '800000000000000002');
      assert.equal(m.length, 1); assert.equal(m[0].attachments.length, 3);
      for (const a of m[0].attachments) { assert.match(a.id, /^att_[a-f0-9]+$/); assert.match(a.discordRef, /^900[2-4]$/); }
    });

    // The server tick (every second here) copies the evidence from Discord's file host.
    let saved = null;
    for (let i = 0; i < 40 && !saved; i++) { await sleep(250); saved = ticketIn(syncedId).messages.find((x) => x.discordMessageId === '800000000000000002').attachments.find((a) => a.storageName); }
    await sleep(1500);
    const files = ticketIn(syncedId).messages.find((x) => x.discordMessageId === '800000000000000002').attachments;
    const proof = files.find((a) => a.discordRef === '9002'), fake = files.find((a) => a.discordRef === '9003'), exe = files.find((a) => a.discordRef === '9004');
    check('B6 Discord evidence is copied to the website with the upload checks', () => {
      assert.ok(proof.storageName, 'the picture is saved'); assert.equal(proof.url, '/support-files/' + proof.id); assert.equal(proof.kind, 'image');
      assert.ok(!fake.storageName && fake.saveFailed && fake.saveError === 'content', 'a file that is not what it says is refused: ' + JSON.stringify(fake));
      assert.ok(!exe.storageName && exe.saveFailed && exe.saveError === 'type', 'a program is never downloaded');
      assert.ok(!cdnHits.includes('/attachments/1/4/tool.exe'));
    });
    for (const [who, expected] of [['kaiju', 200], ['helper', 200], ['admin', 200], ['mod', 200], ['keeper', 404], ['orbit', 404]]) {
      const r = await request('GET', proof.url, { who });
      check('B6 ' + who + ' gets ' + expected + ' for the copied evidence', () => { assert.equal(r.status, expected); if (expected === 200) assert.ok(r.raw.equals(PNG)); });
    }
    check('B6 Discord-only tickets\' files are never copied', () => {
      assert.ok(!cdnHits.includes('/attachments/1/9/discord-only.png'));
      const m = ticketIn(onlyId).messages.find((x) => x.discordMessageId === '800000000000000001');
      assert.ok(m.attachments.every((a) => !a.storageName));
    });
  }

  // B7. Claims made in Discord: Sentinel takes it over from Discord, Warden then needs Take over.
  {
    const take = await bot('POST', '/api/bot/support/' + syncedId + '/claim', { discordId: ids.mod.discordId, takeover: true });
    const warden = await request('GET', '/support/' + syncedId, { who: 'helper' });
    const sentinel = await request('GET', '/support/' + syncedId, { who: 'mod' });
    const keeperTry = await bot('POST', '/api/bot/support/' + syncedId + '/claim', { discordId: keeper.discordId, takeover: true });
    check('B7 a Discord takeover moves who can see it on the website', () => {
      assert.equal(take.status, 200, take.body); assert.equal(sentinel.status, 200); assert.equal(warden.status, 404);
      assert.equal(keeperTry.status, 403);
    });
  }

  // B8. Status and close sync; after closing, the 15-second wait applies across Discord and website.
  {
    const close = await bot('POST', '/api/bot/support/' + syncedId + '/status', { status: 'resolved', actorRole: 'staff', actorDiscordId: ids.mod.discordId, resolutionCategory: 'Solved', resolutionReason: 'Opponent joined late; match replayed.' });
    const page = await request('GET', '/support/' + syncedId, { who: 'kaiju' });
    const quick = await request('POST', '/support', { who: 'kaiju', form: { category: 'match_issue', details: 'One more problem with this match.', matchLink: link(ids.ready2v2) } });
    const quickDiscord = await kaijuCreate({ matchLink: link(ids.ready2v2) });
    check('B8 closing in Discord closes it on the website, and the 15-second wait applies to both', () => {
      assert.equal(close.status, 200, close.body); assert.equal(ticketIn(syncedId).status, 'resolved');
      assert.equal(page.status, 200); assert.match(page.body, /Opponent joined late/);
      assert.equal(quick.status, 400); assert.match(flash(quick.body), /seconds after your last ticket closed/);
      assert.equal(quickDiscord.status, 429);
      assert.ok(readDb().notifications.some((n) => n.userId === kaiju.id && n.type === 'ticket_resolved' && n.href === '/support/' + syncedId));
    });
  }

  // B9. The website form: a match link must point to this site; a player of the match succeeds.
  {
    const foreign = await request('POST', '/support', { who: 'orbit', form: { category: 'cheating', details: 'Opponent used a banned item.', matchLink: link(ids.settled, 'https://evil.example') } });
    check('B9 the website refuses a match link to another site', () => { assert.equal(foreign.status, 400); assert.match(flash(foreign.body), /Match link must point to a TokenBlox match/); });
    {
      const ok = await request('POST', '/support', { who: 'settledPlayer', form: { category: 'match_issue', details: 'The result of this match looks wrong.', matchLink: link(ids.settled, 'http://127.0.0.1:' + PORT) } });
      check('B9 a player of the match opens a website ticket (synced, not Discord-only)', () => {
        assert.equal(ok.status, 303, ok.body.slice(0, 200)); assert.match(ok.headers.location, /^\/support\/sup_/);
        const r = ticketIn(ok.headers.location.split('?')[0].split('/').pop()); assert.equal(r.discordOnly, false); assert.equal(r.userId, settledPlayer.id);
      });
    }
  }

  // =========================================================================================
  // C. lib/supportFiles.js on its own: retries and the per-run limit.
  // =========================================================================================
  {
    const supportFiles = lib('supportFiles.js');
    const mem = { supportRequests: [{ id: 'sup_c1', status: 'open', messages: [{ id: 'smsg_c1', source: 'discord', attachments: [
      { id: 'att_c1', source: 'discord', mime: 'image/png', url: 'https://cdn.discordapp.com/attachments/7/1/a.png' },
      { id: 'att_c2', source: 'discord', mime: 'image/png', url: 'https://media.discordapp.net/attachments/7/2/b.png' },
      { id: 'att_c3', source: 'discord', mime: 'image/png', url: 'https://evil.example/c.png' }
    ] }] }, { id: 'sup_c2', status: 'open', discordOnly: true, messages: [{ id: 'smsg_c2', source: 'discord', attachments: [{ id: 'att_c4', source: 'discord', mime: 'image/png', url: 'https://cdn.discordapp.com/attachments/7/4/d.png' }] }] }] };
    const asked = [];
    const flaky = async (url) => { asked.push(url); if (url.includes('/7/1/')) throw new Error('network down'); return { ok: true, headers: new Map([['content-length', String(PNG.length)]]), arrayBuffer: async () => PNG }; };
    const opts = { fetchImpl: flaky, serialize: (fn) => fn() };
    const prevBase = process.env.DISCORD_CDN_TEST_BASE; delete process.env.DISCORD_CDN_TEST_BASE;
    let saves = 0;
    for (let i = 0; i < 3; i++) await supportFiles.sync(() => mem, () => { saves++; }, opts);
    if (prevBase !== undefined) process.env.DISCORD_CDN_TEST_BASE = prevBase;
    const [a, b, c] = mem.supportRequests[0].messages[0].attachments;
    check('C network failures are retried 3 times, then left as Discord links', () => { assert.equal(a.saveTries, 3); assert.equal(a.saveFailed, true); assert.equal(asked.filter((u) => u.includes('/7/1/')).length, 3); });
    check('C a Discord media link is saved once, never fetched again', () => { assert.ok(b.storageName); assert.equal(asked.filter((u) => u.includes('/7/2/')).length, 1); assert.ok(fs.existsSync(path.join(store.DATA_DIR, 'uploads', b.storageName))); });
    check('C links outside Discord and Discord-only tickets are never fetched', () => { assert.ok(!c.storageName); assert.ok(!asked.some((u) => u.includes('evil.example') || u.includes('/7/4/'))); });
    { const n = saves; await supportFiles.sync(() => mem, () => { saves++; }, opts); check('C nothing left to do means no save', () => assert.equal(saves, n)); }
    check('C pendingFiles takes at most 5 files a run', () => {
      const many = { supportRequests: [{ id: 'sup_c3', messages: [{ id: 'm', source: 'discord', attachments: Array.from({ length: 8 }, (_, i) => ({ id: 'att_d' + i, source: 'discord', mime: 'image/png', url: 'https://cdn.discordapp.com/attachments/8/' + i + '/x.png' })) }] }] };
      assert.equal(supportFiles.pendingFiles(many).length, 5);
    });
  }

  // The server stayed healthy throughout.
  const errs = serverErrors.split('\n').filter((l) => /Error|TypeError|ReferenceError/.test(l) && !/\[support files\]/.test(l));
  check('the server logged no errors', () => assert.deepEqual(errs, []));
  console.log('tickets smoke ok: ' + checks + ' checks (A Discord-only, B synced match tickets, C evidence copies)');
  fakeCdn.close();
  process.exit(0);
})().catch((err) => { console.error(err); fakeCdn.close(); process.exit(1); });
