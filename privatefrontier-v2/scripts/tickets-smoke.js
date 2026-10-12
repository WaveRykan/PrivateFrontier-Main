'use strict';
// Discord ticket rules (owner decisions, October 2026), tested on the real server.js with the
// preview dummy data inside a throwaway folder:
//   A. Every category is synced both ways: a Discord member (even without a website account)
//      opens any non-match ticket without a match link; it shows in the website staff queue;
//      replies, files, claims, closing and reopening go both ways once each; other players never
//      see it; it joins the player's account when they sign in with the same Discord ID.
//   B. Match tickets (not_marking, cheating, match_issue, rules): need a link to a TokenBlox match
//      the Discord account's player played; once claimed only the player, the claimer, the owner
//      and staff with Take over tickets see them; evidence posted in Discord is copied.
//   C. lib/supportFiles.js on its own (file checks, retries, the per-run limit).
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

// Tickets saved by the previous version, opened from Discord: a General one it had marked
// Discord-only (and detached from the account) and a Match Issue one.
const oldDiscordTicket = (n, user, category, label, status) => {
  const at = new Date(Date.now() - 3 * 3600000).toISOString();
  const r = { id: 'sup_abc0000' + n, userId: user.id, discordUserId: user.discordId, category, categoryLabel: label, matchId: category === 'match_issue' ? ids.settled : null, details: 'Old ticket ' + n, status, claimedByDiscordId: null, messages: [{ id: 'smsg_abc0000' + n, authorUserId: user.id, authorDiscordId: user.discordId, authorName: user.username, authorRole: 'user', source: 'discord', kind: 'initial', content: 'Old ticket ' + n, attachments: [], createdAt: at }], createdAt: at, updatedAt: at, ...(status === 'resolved' ? { resolvedAt: at } : {}) };
  db.supportRequests.push(r); return r;
};
const talon = byName('Talon');
const oldGeneral = oldDiscordTicket(1, talon, 'general', 'General Support', 'resolved');
oldGeneral.discordOnly = true; oldGeneral.userId = null; oldGeneral.messages[0].authorUserId = null;
oldDiscordTicket(2, talon, 'match_issue', 'Match Issue', 'resolved');
sessions.talon = createSession(db, talon.id, {});
fs.writeFileSync(dbFile, JSON.stringify(db, null, 2));

// Discord's file host, played by a local server: the server is started with
// DISCORD_CDN_TEST_BASE pointing here (honoured outside production only).
const PNG = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.from('tickets-smoke-proof')]);
const cdnHits = [];
const fakeCdn = http.createServer((req, res) => {
  cdnHits.push(req.url);
  if (req.url === '/attachments/1/2/proof.png' || req.url === '/attachments/1/9/outsider.png') { res.writeHead(200, { 'content-type': 'image/png', 'content-length': PNG.length }); return res.end(PNG); }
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
  // A. Every ticket category is synced between Discord and the website
  // =========================================================================================
  const staffNotesBefore = readDb().notifications.length;
  const supportStaff = readDb().users.filter((u) => roles.can(readDb(), u, 'support'));

  // A1. A Discord member who never signed in to TokenBlox opens a General ticket (no match link).
  const a1 = await bot('POST', '/api/bot/support/create', { discordId: OUTSIDER, discordUsername: 'outsider_one', category: 'general', details: 'How do tournaments work?', requestKey: 'discord:ix00000001' });
  const outsiderId = a1.data && a1.data.request && a1.data.request.id;
  check('A1 a Discord member without a website account opens a General ticket; no account is made', () => {
    assert.equal(a1.status, 201, a1.body);
    assert.equal(a1.data.request.discordOnly, undefined);
    const r = ticketIn(outsiderId);
    assert.equal(r.userId, null); assert.equal(r.discordOnly, undefined); assert.equal(r.discordUsername, 'outsider_one'); assert.equal(r.discordUserId, OUTSIDER); assert.equal(r.matchId, null);
    assert.ok(!readDb().users.some((u) => u.discordId === OUTSIDER), 'no website account is created');
  });
  check('A1 every staff member with Support is told once on the website', () => {
    const notes = readDb().notifications.slice(staffNotesBefore).filter((n) => n.type === 'ticket_new' && n.href === '/support/' + outsiderId);
    assert.equal(notes.length, supportStaff.length, JSON.stringify(notes.map((n) => n.userId)));
    assert.equal(new Set(notes.map((n) => n.userId)).size, notes.length, 'nobody is told twice');
    assert.match(notes[0].message, /outsider_one/);
  });

  // A2. The same Discord interaction sent again (a retry) returns the same ticket.
  const a2 = await bot('POST', '/api/bot/support/create', { discordId: OUTSIDER, discordUsername: 'outsider_one', category: 'general', details: 'How do tournaments work?', requestKey: 'discord:ix00000001' });
  check('A2 a retried create returns the same ticket, never a second one (and no second notification)', () => {
    assert.equal(a2.status, 200); assert.equal(a2.data.repeated, true); assert.equal(a2.data.request.id, outsiderId);
    assert.equal(readDb().supportRequests.filter((r) => r.requestKey === 'discord:ix00000001').length, 1);
    assert.equal(readDb().notifications.filter((n) => n.type === 'ticket_new' && n.href === '/support/' + outsiderId).length, supportStaff.length);
  });

  // A3. One open ticket per person.
  const a3 = await bot('POST', '/api/bot/support/create', { discordId: OUTSIDER, discordUsername: 'outsider_one', category: 'bugs', details: 'Another one', requestKey: 'discord:ix00000002' });
  check('A3 a second open ticket is refused', () => assert.equal(a3.status, 429));

  // A4. Every other non-match category opens from Discord without a match link and is synced.
  const otherIds = [];
  for (const [n, category] of ['bugs', 'payment', 'tournament', 'account'].entries()) {
    const discordId = '30000000000000010' + n;
    const r = await bot('POST', '/api/bot/support/create', { discordId, discordUsername: 'member' + n, category, details: 'Type check ' + category });
    if (r.data && r.data.request) otherIds.push(r.data.request.id);
    const queue = r.data && r.data.request ? await request('GET', '/admin/support', { who: 'admin' }) : { body: '' };
    check('A4 a ' + category + ' ticket from Discord needs no match link and is in the website staff queue', () => {
      assert.equal(r.status, 201, r.body); assert.equal(ticketIn(r.data.request.id).userId, null);
      assert.ok(queue.body.includes('/support/' + r.data.request.id), 'in the staff queue');
    });
  }

  // A5. Discord gets its queue card: the ticket is in the bot's queue list, under the Discord name.
  const outbox1 = await bot('GET', '/api/bot/support/outbox');
  check('A5 the bot gets the ticket for its System queue room', () => {
    const card = outbox1.data.queue.find((q) => q.id === outsiderId);
    assert.ok(card, 'in the queue list'); assert.equal(card.username, 'outsider_one'); assert.equal(card.group, 'system'); assert.equal(card.discordUserId, OUTSIDER);
  });

  // A6. The website shows it to staff (queue, page, search); other players never see it.
  for (const who of ['admin', 'mod', 'helper', 'keeper']) {
    const page = await request('GET', '/support/' + outsiderId, { who });
    const queue = await request('GET', '/admin/support?q=' + outsiderId, { who });
    const byName = await request('GET', '/admin/support?q=outsider_one', { who });
    const search = await request('GET', '/admin/search?q=' + outsiderId, { who });
    check('A6 ' + who + ' sees the Discord ticket on the website', () => {
      assert.equal(page.status, 200); assert.match(page.body, /outsider_one/); assert.match(page.body, /no website account/);
      assert.ok(queue.body.includes('/support/' + outsiderId), 'in the support queue search');
      assert.ok(byName.body.includes('/support/' + outsiderId), 'found by the Discord name');
      assert.ok(search.body.includes('/support/' + outsiderId), 'in staff search');
    });
  }
  for (const who of ['orbit', 'player', 'halcyon']) {
    const page = await request('GET', '/support/' + outsiderId, { who });
    const messages = await request('GET', '/support/' + outsiderId + '/messages', { who, headers: { accept: 'application/json' } });
    const transcript = await request('GET', '/support/' + outsiderId + '/transcript', { who });
    const mine = await request('GET', '/support', { who });
    check('A6 ' + who + ' (another player) never sees it', () => {
      assert.equal(page.status, 404); assert.equal(messages.status, 404); assert.equal(transcript.status, 404);
      assert.ok(!mine.body.includes(outsiderId));
    });
  }

  // A7. Website staff claim it: the claim reaches Discord (private room) and the ticket becomes
  // private to the claimer, the owner and Take over staff.
  {
    const claim = await request('POST', '/support/' + outsiderId + '/claim', { who: 'helper', form: {} });
    const outbox = await bot('GET', '/api/bot/support/outbox');
    const keeperPage = await request('GET', '/support/' + outsiderId, { who: 'keeper' });
    check('A7 Warden claims it on the website; Discord gets the private room; Keeper loses access', () => {
      assert.equal(claim.status, 303); assert.equal(ticketIn(outsiderId).claimedByDiscordId, ids.helper.discordId);
      const t = outbox.data.tickets.find((x) => x.id === outsiderId); assert.ok(t, 'in the private-room list'); assert.equal(t.claimedByDiscordId, ids.helper.discordId);
      assert.ok((outbox.data.queueUpdates || []).some((u) => u.request.id === outsiderId && u.remove) || !ticketIn(outsiderId).discordQueueMessageId, 'the queue card is removed');
      assert.equal(keeperPage.status, 404);
    });
  }

  // A8. Website → Discord: a staff reply with a file, delivered once into the Discord room.
  {
    await bot('POST', '/api/bot/support/' + outsiderId + '/link', { channelId: '700000000000000001' });
    const boundary = '----tickets' + Date.now();
    const body = Buffer.concat([
      Buffer.from('--' + boundary + '\r\nContent-Disposition: form-data; name="message"\r\n\r\nTournaments start when the bracket fills. Screenshot attached.\r\n'),
      Buffer.from('--' + boundary + '\r\nContent-Disposition: form-data; name="attachments"; filename="bracket.png"\r\nContent-Type: image/png\r\n\r\n'), PNG, Buffer.from('\r\n--' + boundary + '--\r\n')
    ]);
    const reply = await new Promise((resolve, reject) => {
      const q = http.request({ host: '127.0.0.1', port: PORT, method: 'POST', path: '/support/' + outsiderId + '/reply', headers: { cookie: 'pf_session=' + sessions.helper, origin: 'http://127.0.0.1:' + PORT, 'content-type': 'multipart/form-data; boundary=' + boundary, 'content-length': body.length } }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
      q.on('error', reject); q.end(body);
    });
    const outbox = await bot('GET', '/api/bot/support/outbox');
    const mine = outbox.data.messages.filter((m) => m.requestId === outsiderId);
    const staffReply = mine.find((m) => /bracket fills/.test(m.message.content));
    check('A8 a website staff reply with a file is queued for the Discord room, once', () => {
      assert.equal(reply, 303); assert.ok(staffReply, JSON.stringify(mine.map((m) => m.message.content)));
      assert.equal(staffReply.channelId, '700000000000000001'); assert.equal(staffReply.message.authorRole, 'staff');
      assert.equal(staffReply.message.attachments.length, 1); assert.match(staffReply.message.attachments[0].url, /^\/support-files\/att_/);
      assert.equal(mine.filter((m) => /bracket fills/.test(m.message.content)).length, 1);
    });
    const file = await request('GET', '/api/bot/support-attachments/' + staffReply.message.attachments[0].id, { bot: true });
    check('A8 TokenBlox Bot downloads the file to post it in Discord', () => { assert.equal(file.status, 200); assert.ok(file.raw.equals(PNG)); });
    for (const m of mine) await bot('POST', '/api/bot/support/messages/' + m.message.id + '/delivered', {});
    const after = await bot('GET', '/api/bot/support/outbox');
    check('A8 once delivered it is never sent again', () => assert.ok(!after.data.messages.some((m) => m.requestId === outsiderId)));
  }

  // A9. Discord → website: the player's reply and file arrive once, staff are told, the file is copied.
  {
    const notesBefore = readDb().notifications.length;
    const msg = { discordMessageId: '800000000000000001', authorDiscordId: OUTSIDER, authorName: 'outsider_one', content: 'Thanks! Here is my screen.', attachments: [{ id: '9001', name: 'outsider.png', mime: 'image/png', size: PNG.length, url: 'https://cdn.discordapp.com/attachments/1/9/outsider.png' }] };
    const first = await bot('POST', '/api/bot/support/' + outsiderId + '/messages', msg);
    const again = await bot('POST', '/api/bot/support/' + outsiderId + '/messages', msg);
    check('A9 the Discord reply is stored once, as the player\'s, and staff are told once', () => {
      assert.equal(first.status, 201, first.body); assert.equal(again.data.duplicate, true);
      const stored = ticketIn(outsiderId).messages.filter((m) => m.discordMessageId === '800000000000000001');
      assert.equal(stored.length, 1); assert.equal(stored[0].authorRole, 'user'); assert.equal(stored[0].source, 'discord');
      const told = readDb().notifications.slice(notesBefore).filter((n) => n.type === 'ticket_reply' && n.href === '/support/' + outsiderId);
      assert.equal(told.length, supportStaff.length); assert.equal(new Set(told.map((n) => n.userId)).size, told.length);
    });
    let saved = null;
    for (let i = 0; i < 40 && !saved; i++) { await sleep(250); saved = ticketIn(outsiderId).messages.find((x) => x.discordMessageId === '800000000000000001').attachments.find((a) => a.storageName); }
    check('A9 the Discord file is copied to the website (the evidence copier skips no ticket)', () => { assert.ok(saved, 'copied'); assert.ok(cdnHits.includes('/attachments/1/9/outsider.png')); });
    for (const [who, expected] of [['helper', 200], ['admin', 200], ['mod', 200], ['keeper', 404], ['orbit', 404]]) {
      const r = await request('GET', saved.url, { who });
      check('A9 ' + who + ' gets ' + expected + ' for the copied file', () => { assert.equal(r.status, expected); if (expected === 200) assert.ok(r.raw.equals(PNG)); });
    }
    const page = await request('GET', '/support/' + outsiderId, { who: 'helper' });
    check('A9 the website conversation shows both sides', () => { assert.match(page.body, /Here is my screen/); assert.match(page.body, /bracket fills/); assert.match(page.body, /via Discord/); });
  }

  // A10. Website → Discord status: resolved on the website closes the Discord room.
  {
    const r = await request('POST', '/support/' + outsiderId + '/resolve', { who: 'helper', form: { resolutionCategory: 'Solved', resolutionReason: 'Explained how tournaments work.' } });
    const outbox = await bot('GET', '/api/bot/support/outbox');
    const upd = (outbox.data.updates || []).find((u) => u.request.id === outsiderId);
    check('A10 resolving on the website sends the closed state to the Discord room', () => {
      assert.equal(r.status, 303); assert.equal(ticketIn(outsiderId).status, 'resolved');
      assert.ok(upd, 'a state update'); assert.equal(upd.request.status, 'resolved');
    });
    await bot('POST', '/api/bot/support/' + outsiderId + '/state-delivered', { version: upd.version });
  }

  // A11. Reopen: asked in Discord, decided on the website; the Discord review card is updated.
  {
    const ask = await bot('POST', '/api/bot/support/' + outsiderId + '/reopen-request', { requestedByDiscordId: OUTSIDER, reason: 'One more question about prizes please', whatChanged: 'I read the rules again' });
    let outbox = await bot('GET', '/api/bot/support/outbox');
    check('A11 a reopen request from Discord goes to the Discord review room', () => { assert.equal(ask.status, 201, ask.body); assert.ok(outbox.data.reopenRequests.some((x) => x.request.id === outsiderId)); });
    await bot('POST', '/api/bot/support/' + outsiderId + '/reopen-review-link', { channelId: '700000000000000009', messageId: '700000000000000010' });
    const staffPage = await request('GET', '/support/' + outsiderId, { who: 'helper' });
    check('A11 website staff see the reopen request with Approve and Deny', () => { assert.match(staffPage.body, /One more question about prizes/); assert.match(staffPage.body, /reopen-approve/); assert.match(staffPage.body, /reopen-deny/); });
    const noReason = await request('POST', '/support/' + outsiderId + '/reopen-deny', { who: 'helper', form: { note: 'no' } });
    const approve = await request('POST', '/support/' + outsiderId + '/reopen-approve', { who: 'helper', form: { note: 'Sure, ask away.' } });
    const r = ticketIn(outsiderId);
    outbox = await bot('GET', '/api/bot/support/outbox');
    check('A11 approving on the website reopens the ticket and tells Discord', () => {
      assert.match(decodeURIComponent(noReason.headers.location || ''), /short reason/);
      assert.equal(approve.status, 303); assert.equal(r.status, 'open'); assert.equal(r.reopenRequest.status, 'approved'); assert.equal(r.claimedByDiscordId, null);
      assert.ok(outbox.data.updates.some((u) => u.request.id === outsiderId && u.request.status === 'open'), 'the room is reopened');
      assert.ok(outbox.data.messages.some((m) => m.requestId === outsiderId && /Reopen request approved/.test(m.message.content)), 'the decision is posted in the room');
      const card = (outbox.data.reopenReviewUpdates || []).find((x) => x.request.id === outsiderId);
      assert.ok(card, 'the Discord review card is marked'); assert.equal(card.decision, 'approved');
    });
    const twice = await bot('POST', '/api/bot/support/' + outsiderId + '/reopen-decision', { decision: 'denied', reviewerDiscordId: ids.mod.discordId, note: 'Too late now' });
    await bot('POST', '/api/bot/support/' + outsiderId + '/reopen-review-done', {});
    outbox = await bot('GET', '/api/bot/support/outbox');
    check('A11 the request is decided once; the card is updated once', () => {
      assert.equal(twice.status, 404); assert.equal(ticketIn(outsiderId).reopenRequest.status, 'approved');
      assert.ok(!(outbox.data.reopenReviewUpdates || []).some((x) => x.request.id === outsiderId));
    });
  }

  // A12. Discord → website status: claimed and closed from Discord.
  {
    const claim = await bot('POST', '/api/bot/support/' + outsiderId + '/claim', { discordId: ids.mod.discordId });
    const close = await bot('POST', '/api/bot/support/' + outsiderId + '/status', { status: 'resolved', actorRole: 'staff', actorDiscordId: ids.mod.discordId, resolutionCategory: 'Solved', resolutionReason: 'Answered the prize question.' });
    const page = await request('GET', '/support/' + outsiderId, { who: 'mod' });
    check('A12 claiming and closing in Discord show on the website', () => {
      assert.equal(claim.status, 200, claim.body); assert.equal(close.status, 200, close.body);
      assert.equal(ticketIn(outsiderId).status, 'resolved'); assert.match(page.body, /Answered the prize question/);
    });
  }

  // A13. The Discord member signs in to TokenBlox later: their ticket appears on their Support page.
  {
    const live = readDb();
    const outsider = { ...live.users.find((u) => u.id === orbit.id), id: 'usr_f0000000000000000009', username: 'Outsider', displayName: 'Outsider', discordId: OUTSIDER, discordUsername: 'outsider_one', isAdmin: false, staffRole: null, createdAt: new Date().toISOString() };
    live.users.push(outsider);
    sessions.outsider = createSession(live, outsider.id, {});
    fs.writeFileSync(dbFile, JSON.stringify(live));
    await sleep(300);
    const mine = await request('GET', '/support', { who: 'outsider' });
    const page = await request('GET', '/support/' + outsiderId, { who: 'outsider' });
    const other = await request('GET', '/support/' + otherIds[0], { who: 'outsider' });
    check('A13 after signing in, the player sees their Discord ticket on the website, and no one else\'s', () => {
      assert.equal(mine.status, 200); assert.ok(mine.body.includes(outsiderId), 'on the Support page');
      assert.equal(page.status, 200); assert.equal(other.status, 404);
    });
  }

  // A14. A website player's Discord ticket: on their Support page, and their one open ticket.
  {
    const r = await bot('POST', '/api/bot/support/create', { discordId: halcyon.discordId, discordUsername: 'halcyon', category: 'account', details: 'Cannot change my name.' });
    const id = r.data && r.data.request.id;
    const mine = await request('GET', '/support', { who: 'halcyon' });
    const open = await request('GET', '/support/' + id, { who: 'halcyon' });
    const web = await request('POST', '/support', { who: 'halcyon', form: { category: 'match_issue', details: 'Opponent left before the end of the match.', matchLink: link(halcyonMatch.id) } });
    check('A14 a player\'s Discord ticket is theirs on the website and blocks a second ticket', () => {
      assert.equal(r.status, 201); assert.equal(ticketIn(id).userId, halcyon.id);
      assert.ok(mine.body.includes(id), 'on the Support page'); assert.equal(open.status, 200);
      assert.equal(web.status, 400); assert.match(flash(web.body), /already have an open ticket that you opened in Discord/);
    });
    const reply = await request('POST', '/support/' + id + '/reply', { who: 'halcyon', form: { message: 'Any news?' } });
    const cancel = await request('POST', '/support/' + id + '/cancel', { who: 'halcyon', form: {} });
    check('A14 the player replies and cancels on the website', () => {
      assert.equal(reply.status, 303); assert.ok(ticketIn(id).messages.some((m) => m.content === 'Any news?' && m.authorRole === 'user'));
      assert.equal(cancel.status, 303); assert.equal(ticketIn(id).status, 'resolved'); assert.equal(ticketIn(id).resolutionCategory, 'Cancelled by player');
    });
  }

  // A15. The website form offers every category; non-match ones need no match link.
  {
    const page = await request('GET', '/support', { who: 'orbit' });
    check('A15 the Support page offers every category again', () => {
      for (const v of ['not_marking', 'cheating', 'rules', 'bugs', 'payment', 'match_issue', 'tournament', 'account', 'general']) assert.match(page.body, new RegExp('name="category" value="' + v + '"'));
      assert.doesNotMatch(page.body, /sp-discord-only/);
    });
    const noLink = await request('POST', '/support', { who: 'orbit', form: { category: 'cheating', details: 'Opponent used a banned item.' } });
    check('A15 match categories still need a match link', () => { assert.equal(noLink.status, 400); assert.match(flash(noLink.body), /requires a TokenBlox match link/); });
    const general = await request('POST', '/support', { who: 'orbit', form: { category: 'general', details: 'A question that is not about a match.' } });
    const id = general.headers.location && general.headers.location.split('?')[0].split('/').pop();
    const outbox = await bot('GET', '/api/bot/support/outbox');
    check('A15 a General ticket opens on the website without a match link and goes to Discord', () => {
      assert.equal(general.status, 303, flash(general.body)); assert.equal(ticketIn(id).userId, orbit.id); assert.equal(ticketIn(id).matchId, null);
      const card = outbox.data.queue.find((q) => q.id === id); assert.ok(card, 'queue card'); assert.equal(card.group, 'system');
    });
  }

  // A16. Tickets marked Discord-only by the previous version are shown again after start-up.
  {
    const general = ticketIn(oldGeneral.id);
    const g = await request('GET', '/support/' + oldGeneral.id, { who: 'admin' });
    const own = await request('GET', '/support', { who: 'talon' });
    check('A16 an old Discord-only ticket is a normal synced ticket again', () => {
      assert.equal(general.discordOnly, undefined); assert.equal(general.userId, talon.id);
      assert.equal(g.status, 200); assert.ok(own.body.includes(oldGeneral.id));
    });
    check('A13 the signed-in Discord member\'s ticket is saved under their account', () => assert.equal(ticketIn(outsiderId).userId, 'usr_f0000000000000000009'));
  }

  // A17. Only ticket rooms sync: a Discord channel that is not a ticket room is unknown here.
  {
    const r = await bot('GET', '/api/bot/support/channel/123456789012345678');
    check('A17 a message from a channel that is not a ticket room has nowhere to go', () => assert.equal(r.status, 404));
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
    assert.equal(b3.status, 201, b3.body);
    const r = ticketIn(syncedId);
    assert.equal(r.userId, kaiju.id); assert.equal(r.matchId, ids.ready2v2);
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
      check('B9 a player of the match opens a website ticket', () => {
        assert.equal(ok.status, 303, ok.body.slice(0, 200)); assert.match(ok.headers.location, /^\/support\/sup_/);
        const r = ticketIn(ok.headers.location.split('?')[0].split('/').pop()); assert.equal(r.userId, settledPlayer.id);
      });
    }
  }

  // Reopen requests decided on the Discord card before the website could decide them keep their
  // card as it is: they are never queued as "decided on the website" (bot outbox).
  {
    const st = lib('store.js');
    const mk = (id, rr) => ({ id, status: 'open', messages: [], reopenRequest: { status: 'approved', discordReviewMessageId: '1234567890123', reviewedByDiscordId: '9876543210123', reviewedAt: '2026-10-01T10:00:00.000Z', ...rr } });
    const d = st.defaultDb();
    d.supportRequests.push(mk('sup_old', {}), mk('sup_site', { reviewedByUserId: 'usr_x' }), mk('sup_pend', { status: 'pending', reviewedAt: null }));
    st.normalizeDb(d);
    const byId = (id) => d.supportRequests.find((r) => r.id === id).reopenRequest;
    assert.equal(byId('sup_old').discordReviewClosedAt, '2026-10-01T10:00:00.000Z', 'an old Discord-card decision is not sent to the bot again');
    assert.ok(!byId('sup_site').discordReviewClosedAt, 'a website decision still updates its Discord card');
    assert.ok(!byId('sup_pend').discordReviewClosedAt, 'a pending request is untouched');
    checks += 3;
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
    ] }] }, { id: 'sup_c2', status: 'open', userId: null, messages: [{ id: 'smsg_c2', source: 'discord', attachments: [{ id: 'att_c4', source: 'discord', mime: 'image/png', url: 'https://cdn.discordapp.com/attachments/7/4/d.png' }] }] }] };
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
    check('C links outside Discord are never fetched; every ticket\'s Discord files are (no ticket is skipped)', () => { assert.ok(!c.storageName); assert.ok(!asked.some((u) => u.includes('evil.example'))); assert.ok(mem.supportRequests[1].messages[0].attachments[0].storageName); });
    { const n = saves; await supportFiles.sync(() => mem, () => { saves++; }, opts); check('C nothing left to do means no save', () => assert.equal(saves, n)); }
    check('C pendingFiles takes at most 5 files a run', () => {
      const many = { supportRequests: [{ id: 'sup_c3', messages: [{ id: 'm', source: 'discord', attachments: Array.from({ length: 8 }, (_, i) => ({ id: 'att_d' + i, source: 'discord', mime: 'image/png', url: 'https://cdn.discordapp.com/attachments/8/' + i + '/x.png' })) }] }] };
      assert.equal(supportFiles.pendingFiles(many).length, 5);
    });
  }

  // The server stayed healthy throughout.
  const errs = serverErrors.split('\n').filter((l) => /Error|TypeError|ReferenceError/.test(l) && !/\[support files\]/.test(l));
  check('the server logged no errors', () => assert.deepEqual(errs, []));
  console.log('tickets smoke ok: ' + checks + ' checks (A every category synced both ways, B match tickets, C evidence copies)');
  fakeCdn.close();
  process.exit(0);
})().catch((err) => { console.error(err); fakeCdn.close(); process.exit(1); });
