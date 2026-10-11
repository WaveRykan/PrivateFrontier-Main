'use strict';
// Support sync end to end (PR #80, owner review of PR #88): the REAL TokenBlox website (server.js
// in a throwaway folder, preview dummy data, bot API with BOT_API_KEY) and the REAL bot
// (src/index.js, loaded with discord.js' own builders but a fake Discord client and server from
// test/mock-guild.js). Covers, for all nine ticket categories, tickets opened on either side,
// queue cards per support.ticketGroup, claims and private rooms, messages and files both ways,
// resolving, reopen requests approved and denied on the website and in Discord, queue tools,
// takeovers, staff permissions, privacy and duplicate prevention.
// Nothing reaches Discord or the live site: every fetch outside the local test server is refused,
// discord.js' REST client is replaced, and the bot's data folder is temporary.
//   node test/support-sync-e2e.js   (from privatefrontier-bot)
const path = require('path');
const fs = require('fs');
const os = require('os');
const http = require('http');
const Module = require('module');
const assert = require('node:assert/strict');

let discordjs;
try { discordjs = require('discord.js'); } catch {
  // In CI (or with PF_REQUIRE_BROWSER=1, the "required checks may not skip" switch) a missing
  // install fails instead of skipping, so the test can never pass by not running.
  if (/^(1|true|yes)$/i.test(String(process.env.CI || '')) || /^(1|true|yes)$/i.test(String(process.env.PF_REQUIRE_BROWSER || ''))) { console.error('support sync e2e FAILED: discord.js is not installed in privatefrontier-bot. Run npm install --ignore-scripts there first.'); process.exit(1); }
  console.log('support sync e2e skipped: discord.js is not installed in privatefrontier-bot (run npm install there first)');
  process.exit(0);
}

const WEB = path.join(__dirname, '..', '..', 'privatefrontier-v2');
const harness = require(path.join(WEB, 'scripts', 'perf', 'harness.js'));
const port = harness.randomPort();
process.env.LEDGER_SECRET = 'perf-ledger-secret-' + port; // the key the test server uses
delete process.env.NODE_ENV;
const KEY = 'perf-test-bot-key-0123456789abcdef0123'; // harness.startServer's BOT_API_KEY
const SITE = 'http://127.0.0.1:' + port;

// ---- the fake Discord server ----
const { createGuild, textOf, buttonsOf } = require('./mock-guild');
const GUILD = '600000000000000001';
const STAFF_ROLE = '800000000000000001';
const HIGHER_ROLE = '800000000000000002';
const ROOMS = { matchmaking: '710000000000000001', tournament: '710000000000000002', system: '710000000000000003' };
const HUB = '710000000000000009', GENERAL = '710000000000000010', PANEL = '710000000000000011', PARENT = '709999999999999999';
const OWNER_DISCORD = '900000000000000999'; // PF_Admin, the website owner, owns the Discord server too
const G = createGuild({ id: GUILD, ownerId: OWNER_DISCORD, roleIds: [STAFF_ROLE, HIGHER_ROLE] });
for (const id of Object.values(ROOMS)) G.textRoom(id, { name: 'support-queue-' + Object.keys(ROOMS).find((k) => ROOMS[k] === id), parentId: PARENT });
G.textRoom(HUB, { name: 'support', parentId: PARENT });
const general = G.textRoom(GENERAL, { name: 'general' });
const panel = G.textRoom(PANEL, { name: 'open-a-ticket' });

// ---- bot environment: temporary data folder, local website only ----
const BOT_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'tbx-bot-support-sync-'));
Object.assign(process.env, {
  DISCORD_TOKEN: 'test-token-never-sent', DISCORD_CLIENT_ID: '700000000000000002', DISCORD_GUILD_ID: GUILD,
  PRIVATEFRONTIER_URL: SITE, PRIVATEFRONTIER_API_URL: SITE, BOT_API_KEY: KEY, TOKENBLOX_BOT_DATA_DIR: BOT_DATA,
  DISCORD_MESSAGE_CONTENT_INTENT: 'true',
  TICKET_ROOM_MATCHMAKING: ROOMS.matchmaking, TICKET_ROOM_TOURNAMENT: ROOMS.tournament, TICKET_ROOM_SYSTEM: ROOMS.system
});
delete process.env.BOT_OWNER_ID;
{
  const storage = require('../src/storage');
  const state = storage.loadState();
  Object.assign(storage.guildConfig(state, GUILD), { supportChannelId: HUB, staffRoleId: STAFF_ROLE, higherUpsRoleId: HIGHER_ROLE });
  storage.saveState(state);
}

// Every request the bot makes must go to the local test server; failures can be injected.
const realFetch = global.fetch;
let inflight = 0, lastActivity = Date.now();
const fetchFaults = [];
global.fetch = async (url, opts) => {
  const u = String(url);
  if (!u.startsWith(SITE + '/')) throw new Error('test refused a request outside the local test server: ' + u);
  lastActivity = Date.now();
  const i = fetchFaults.findIndex((f) => f(u, opts));
  if (i >= 0) { fetchFaults.splice(i, 1); throw new TypeError('fetch failed (test fault)'); }
  inflight++;
  try { return await realFetch(url, opts); } finally { inflight--; lastActivity = Date.now(); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// The bot works through fetch and the fake Discord only, so it is idle once no request ran for a moment.
async function idle() { for (;;) { await sleep(40); if (inflight === 0 && Date.now() - lastActivity > 150) return; } }

// The real index.js, with discord.js' Client and REST replaced and dotenv switched off.
let currentClient = null;
class FakeClient {
  constructor() {
    this.handlers = {};
    this.user = { id: G.BOT_ID, tag: 'TokenBlox Test#0000', setPresence() {} };
    this.guilds = { cache: new Map([[GUILD, G.guild]]), fetch: async (id) => { if (id === GUILD) return G.guild; throw G.apiError(10004, 'Unknown Guild'); } };
    this.channels = G.discord.client.channels;
    this.users = G.users;
    currentClient = this;
  }
  on(event, fn) { this.handlers[event] = fn; return this; }
  once(event, fn) { this.handlers[event] = fn; return this; }
  async login() { return 'test'; }
  destroy() {}
}
class FakeREST { setToken() { return this; } async put() { return []; } }
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'discord.js') return { ...discordjs, Client: FakeClient, REST: FakeREST };
  if (request === 'dotenv') return { config: () => ({ parsed: {} }) };
  return originalLoad.call(this, request, parent, isMain);
};
async function loadBot() {
  const file = require.resolve('../src/index.js');
  delete require.cache[file];
  require(file);
  const client = currentClient;
  // clientReady starts the polling loops; keep their functions so the test runs each poll itself.
  const loops = [];
  const realSetInterval = global.setInterval;
  global.setInterval = (fn, ms) => { loops.push({ fn, ms }); return { unref() {}, ref() {} }; };
  try { client.handlers.clientReady(client); } finally { global.setInterval = realSetInterval; }
  await idle();
  const supportLoop = loops.find((l) => l.ms === 3000).fn;
  return {
    client,
    async poll() { await idle(); await supportLoop(); await idle(); },
    async handle(interaction) { await client.handlers.interactionCreate(interaction); await idle(); return interaction; },
    async message(msg) { await client.handlers.messageCreate(msg); await idle(); }
  };
}

// ---- website side ----
const box = harness.sandbox('pf-support-sync-');
const lib = (name) => require(path.join(box.dir, 'lib', name));
const store = lib('store.js');
assert.ok(path.resolve(store.DB_FILE).startsWith(box.dir + path.sep), 'the website data file must be inside the sandbox');
const { db, sessions, ids } = require(path.join(WEB, 'preview', 'seed.js'))(box.dir);
const { createSession } = lib('auth.js');
const roles = lib('roles.js');
const v9 = lib('v9.js');
const supportLib = lib('support.js');
// Staff: PF_Admin owner, Sentinel (mod) with Take over tickets and Ticket queue tools, Warden and
// Keeper (admins) with Support only.
db.settings.rolePermissions = { ...(db.settings.rolePermissions || {}), mod: [...roles.DEFAULT_ROLE_PERMISSIONS.mod, 'ticket_takeover', 'ticket_tools'], admin: roles.DEFAULT_ROLE_PERMISSIONS.admin.slice() };
const keeper = { ...db.users.find((u) => u.id === ids.helper.id), id: 'usr_f0000000000000000004', username: 'Keeper', displayName: 'Keeper', discordId: '900000000000000994', discordUsername: 'keeper', discordGlobalName: 'Keeper' };
db.users.push(keeper);
sessions.keeper = createSession(db, keeper.id, {});
const byName = (n) => db.users.find((u) => u.username === n);
const orbit = byName('Orbit');
const clone = (n, username) => {
  const u = { ...JSON.parse(JSON.stringify(orbit)), id: 'usr_c' + String(n).padStart(15, '0'), username, displayName: username, discordId: '91000000000000000' + n, discordUsername: username.toLowerCase(), discordGlobalName: username, createdAt: new Date().toISOString() };
  db.users.push(u); return u;
};
const C = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => clone(n, 'Member' + n));
for (const u of db.users) if (!sessions[u.username]) sessions[u.username] = createSession(db, u.id, {});
// The preview's own tickets are left out, so every card and room in this test belongs to a ticket it made.
db.supportRequests = [];
const OUTSIDER1 = '300000000000000001', OUTSIDER2 = '300000000000000002'; // in Discord, never signed in to TokenBlox
const IMPOSTER = '300000000000000777'; // has the Discord staff role but no TokenBlox staff account
const STRANGER = '300000000000000888'; // an ordinary Discord member
fs.writeFileSync(box.dbFile, JSON.stringify(db));

const W = { owner: ids.admin, mod: ids.mod, helper: ids.helper, keeper };
for (const [u, r] of [[ids.helper, [STAFF_ROLE]], [keeper, [STAFF_ROLE]], [ids.mod, [STAFF_ROLE, HIGHER_ROLE]], [ids.admin, []]]) G.member(u.discordId, { roles: r, name: u.username });
G.member(IMPOSTER, { roles: [STAFF_ROLE], name: 'imposter' });
G.member(STRANGER, { name: 'stranger' });
G.member(OUTSIDER1, { name: 'outsider_one' }); G.member(OUTSIDER2, { name: 'outsider_two' });
for (const u of db.users.filter((x) => !x.staffRole)) G.member(u.discordId, { name: u.discordUsername || u.username.toLowerCase() });

// Discord's file host, played by a local server (the website honours DISCORD_CDN_TEST_BASE outside production).
const PNG = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.from('support-sync-proof')]);
const cdnHits = [];
const cdn = http.createServer((req, res) => {
  cdnHits.push(req.url);
  if (req.url === '/attachments/5/1/proof.png') { res.writeHead(200, { 'content-type': 'image/png', 'content-length': PNG.length }); return res.end(PNG); }
  res.writeHead(404); res.end();
});

const web = harness.client(port);
const readDb = () => JSON.parse(fs.readFileSync(box.dbFile, 'utf8'));
const ticket = (id) => readDb().supportRequests.find((r) => r.id === id);
const botApi = async (method, pathname, json) => {
  const res = await realFetch(SITE + pathname, { method, headers: { authorization: 'Bearer ' + KEY, 'content-type': 'application/json' }, body: json ? JSON.stringify(json) : undefined });
  const text = await res.text(); let data = null; try { data = JSON.parse(text); } catch {}
  return { status: res.status, data, text };
};
const msgOf = (r) => decodeURIComponent((String(r.location || '').match(/[?&]msg=([^&]*)/) || [])[1] || '');
function upload(token, pathname, fields, file) {
  const boundary = '----supportsync' + Date.now();
  const parts = Object.entries(fields).map(([k, v]) => Buffer.from('--' + boundary + '\r\nContent-Disposition: form-data; name="' + k + '"\r\n\r\n' + v + '\r\n'));
  if (file) parts.push(Buffer.from('--' + boundary + '\r\nContent-Disposition: form-data; name="attachments"; filename="' + file.name + '"\r\nContent-Type: image/png\r\n\r\n'), file.data, Buffer.from('\r\n'));
  parts.push(Buffer.from('--' + boundary + '--\r\n'));
  const body = Buffer.concat(parts);
  return new Promise((resolve, reject) => {
    const q = http.request({ host: '127.0.0.1', port, method: 'POST', path: pathname, headers: { cookie: 'pf_session=' + token, origin: SITE, 'content-type': 'multipart/form-data; boundary=' + boundary, 'content-length': body.length } }, (res) => { res.resume(); res.on('end', () => resolve({ status: res.statusCode, location: res.headers.location || '' })); });
    q.on('error', reject); q.end(body);
  });
}

let checks = 0;
function check(label, fn) { checks++; try { fn(); } catch (err) { err.message = label + ': ' + err.message; throw err; } }

// ---- Discord helpers ----
const queueRoomOf = (group) => G.channels.get(ROOMS[group]);
const allMessages = () => [...G.channels.values()].flatMap((ch) => [...ch.msgs.values()]);
const cardsFor = (id) => Object.values(ROOMS).flatMap((r) => G.messagesIn(r)).filter((m) => m.components.some((row) => row.components.some((c) => c.customId === 'ticketq:claim:' + id)));
const roomOf = (id) => { const t = ticket(id); return t && t.discordChannelId ? G.channels.get(t.discordChannelId) : null; };
const staffCardOf = (room) => [...room.msgs.values()].find((m) => (m.payload.embeds || []).some((e) => (e.fields || []).some((f) => f.name === 'Website chat')));
const roomTexts = (room) => [...room.msgs.values()].map((m) => textOf(m.payload));
const labelsOf = (m) => m.components.flatMap((r) => r.components.map((c) => (c.disabled ? '[x]' : '') + c.label));
const reviewRoom = () => [...G.channels.values()].find((c) => c.name === 'reopen-requests');
const reviewCardOf = (id) => { const r = reviewRoom(); return r && [...r.msgs.values()].reverse().find((m) => m.components.some((row) => row.components.some((c) => c.customId === 'reopenreview:approve:' + id))); };

(async () => {
  let server = null;
  try {
    await new Promise((resolve) => cdn.listen(0, '127.0.0.1', resolve));
    server = await harness.startServer(box.dir, port, { PF_TEST_NO_COOLDOWNS: '1', PUBLIC_URL: SITE, DISCORD_CDN_TEST_BASE: 'http://127.0.0.1:' + cdn.address().port, PAYOUT_TICK_MS: '1000' });
    const bot = await loadBot();

    // =========================================================================================
    // 0. The nine categories are the same everywhere; the queue rooms are staff only.
    // =========================================================================================
    const CATS = ['not_marking', 'cheating', 'rules', 'match_issue', 'tournament', 'bugs', 'payment', 'general', 'account'];
    const MATCH_CATS = ['not_marking', 'cheating', 'rules', 'match_issue'];
    const keysOf = (src, start) => { const from = src.indexOf(start); const body = src.slice(from, src.indexOf('\n};', from)); return [...body.matchAll(/^ {2}([a-z_]+): \{/gm)].map((m) => m[1]).sort(); };
    const botCats = keysOf(fs.readFileSync(path.join(__dirname, '..', 'src', 'index.js'), 'utf8'), 'const TICKET_CATEGORIES = {');
    const webCats = keysOf(fs.readFileSync(path.join(WEB, 'server.js'), 'utf8'), 'const SUPPORT_CATEGORIES = {');
    const groupCats = Object.values(supportLib.QUEUE_GROUPS).flatMap((g) => g.categories).sort();
    check('0 nine ticket categories, identical in the bot, the website form and the queue groups', () => {
      assert.deepEqual(botCats, CATS.slice().sort()); assert.deepEqual(webCats, CATS.slice().sort()); assert.deepEqual(groupCats, CATS.slice().sort());
      assert.deepEqual(supportLib.MATCH_CATEGORIES.slice().sort(), MATCH_CATS.slice().sort());
    });
    check('0 on start the bot locks the three queue rooms: staff and higher-ups see them, players do not', () => {
      for (const room of Object.values(ROOMS).map((r) => G.channels.get(r))) {
        assert.equal(G.can(room, ids.helper.discordId), true); assert.equal(G.can(room, ids.mod.discordId), true);
        assert.equal(G.can(room, byName('Kaiju').discordId), false); assert.equal(G.can(room, STRANGER), false);
        assert.equal(G.can(room, G.BOT_ID, 'SendMessages'), true);
        assert.ok(!room.permissionOverwrites.cache.get(STAFF_ROLE).allow.has('SendMessages'), 'staff only read the queue');
      }
    });

    // =========================================================================================
    // 1. Every category: opened on the website → queue card in Discord; opened in Discord →
    //    ticket on the website (and its queue card).
    // =========================================================================================
    const matchOf = (u) => db.matches.find((m) => v9._test.matchPlayerIds(m).includes(u.id) && m.status === 'settled') || db.matches.find((m) => v9._test.matchPlayerIds(m).includes(u.id));
    const link = (u) => 'https://tokenblox.site/matches/' + matchOf(u).id;
    const webOwner = { not_marking: byName('Kaiju'), cheating: byName('Nyx'), rules: byName('Riptide'), match_issue: byName('Halcyon'), tournament: C[0], bugs: C[1], payment: C[2], general: orbit, account: C[3] };
    const dcOwner = { not_marking: byName('StaticBloom'), cheating: byName('Ember'), rules: byName('Wraith'), match_issue: byName('Talon'), tournament: C[4], bugs: C[5], payment: { discordId: OUTSIDER1, username: 'outsider_one', outsider: true }, general: { discordId: OUTSIDER2, username: 'outsider_two', outsider: true }, account: C[6] };
    const T = { web: {}, dc: {} };
    const openedAt = {}; // the bot itself spaces ticket opens 15 s apart per Discord member
    const discordOpen = async (userId, cat, details, matchLink = '') => {
      const sel = await bot.handle(G.interaction('select', 'ticket:new', userId, { channel: panel, values: [cat] }));
      const inputs = (sel.modal?.components || []).flatMap((r) => r.components.map((c) => c.custom_id));
      const fields = { details };
      if (inputs.includes('match_link')) fields.match_link = matchLink;
      if (inputs.includes('evidence_link')) fields.evidence_link = '';
      const sub = await bot.handle(G.interaction('modal', 'ticket:submit:' + cat, userId, { channel: panel, fields }));
      const yes = buttonsOf(sub.last()).find((b) => String(b.customId).startsWith('ticketopen:yes:'));
      if (yes) openedAt[userId] = Date.now();
      const press = yes ? await bot.handle(G.interaction('button', yes.customId, userId, { channel: panel })) : null;
      return { sel, sub, press, inputs, yes, id: press ? (press.text().match(/\bsup_[a-f0-9]+/) || [])[0] || null : null };
    };

    for (const cat of CATS) {
      const group = supportLib.ticketGroup(cat);
      // Website → Discord.
      const owner = webOwner[cat];
      const form = { category: cat, details: 'Website ticket for ' + cat + ' — please check.' };
      if (MATCH_CATS.includes(cat)) form.matchLink = link(owner);
      const created = await web('POST', '/support', sessions[owner.username], form);
      const webId = (created.location.match(/\/support\/(sup_[a-f0-9]+)/) || [])[1];
      T.web[cat] = webId;
      await bot.poll();
      const cards = cardsFor(webId);
      check('1 [' + cat + '] a website ticket gets one queue card in the ' + group + ' room', () => {
        assert.equal(created.status, 303, msgOf(created)); assert.ok(webId, created.location);
        assert.equal(cards.length, 1); assert.equal(cards[0].channelId, ROOMS[group]);
        assert.ok(textOf(cards[0].payload).includes(webId)); assert.ok(textOf(cards[0].payload).includes('<@' + owner.discordId + '>'));
        assert.deepEqual(labelsOf(cards[0]), ['Claim Ticket', 'On Hold', 'Close Without Claiming']);
        const t = ticket(webId); assert.equal(t.category, cat); assert.equal(t.discordQueueMessageId, cards[0].id); assert.equal(t.discordQueueChannelId, ROOMS[group]);
      });
      // Discord → website.
      const d = dcOwner[cat];
      const opened = await discordOpen(d.discordId, cat, 'Discord ticket for ' + cat + ' — please check.', MATCH_CATS.includes(cat) ? link(d) : '');
      T.dc[cat] = opened.id;
      const queue = await web('GET', '/admin/support?q=' + opened.id, sessions.PF_Admin);
      const dCards = cardsFor(opened.id);
      check('1 [' + cat + '] a Discord ticket (select → form → confirm) is on the website and gets its ' + group + ' queue card', () => {
        assert.equal(opened.inputs.includes('match_link'), cat !== 'payment' && cat !== 'tournament' && cat !== 'account', 'match link field: ' + opened.inputs);
        assert.ok(opened.yes, textOf(opened.sub.last())); assert.ok(opened.id, opened.press && opened.press.text());
        assert.match(opened.press.text(), /Ticket opened/);
        const t = ticket(opened.id); assert.ok(t); assert.equal(t.category, cat); assert.equal(t.discordUserId, d.discordId); assert.equal(t.status, 'open');
        assert.equal(t.userId, d.outsider ? null : d.id); assert.equal(t.matchId, MATCH_CATS.includes(cat) ? matchOf(d).id : null);
        assert.match(t.requestKey, /^discord:[a-f0-9]{12}$/);
        assert.ok(queue.body.includes('/support/' + opened.id), 'in the website staff queue');
        assert.equal(dCards.length, 1); assert.equal(dCards[0].channelId, ROOMS[group]);
      });
    }
    {
      const before = allMessages().length;
      await bot.poll(); await bot.poll();
      check('1 more polls post no duplicate cards (18 cards: 8 matchmaking, 2 tournament, 8 system)', () => {
        assert.equal(allMessages().length, before);
        assert.equal(G.messagesIn(ROOMS.matchmaking).length, 8); assert.equal(G.messagesIn(ROOMS.tournament).length, 2); assert.equal(G.messagesIn(ROOMS.system).length, 8);
      });
    }
    {
      // A Discord ticket for a match category needs a TokenBlox match link the player played.
      const noLink = await bot.handle(G.interaction('modal', 'ticket:submit:cheating', STRANGER, { channel: panel, fields: { match_link: '', evidence_link: '', details: 'They cheated against me.' } }));
      const foreign = await bot.handle(G.interaction('modal', 'ticket:submit:cheating', STRANGER, { channel: panel, fields: { match_link: 'https://evil.example/matches/mat_0123456789abcdef', evidence_link: '', details: 'They cheated against me.' } }));
      const notLinked = await discordOpen(STRANGER, 'rules', 'Settings issue in that match.', link(byName('Orbit')));
      check('1 Discord refuses match tickets without a TokenBlox match link, or from someone who did not play it', () => {
        assert.match(noLink.text(), /match link is required/); assert.match(foreign.text(), /not a TokenBlox match link/);
        assert.equal(notLinked.id, null); assert.match(notLinked.press.text(), /not linked to a TokenBlox account/);
        assert.ok(!readDb().supportRequests.some((r) => r.discordUserId === STRANGER));
      });
    }

    // =========================================================================================
    // 2. Lifecycle A: website ticket claimed in Discord, messages and files both ways, resolved in
    //    Discord, reopen asked in Discord and APPROVED ON THE WEBSITE.
    // =========================================================================================
    const A = T.web.not_marking, kaiju = webOwner.not_marking;
    {
      const card = cardsFor(A)[0];
      const byPlayer = await bot.handle(G.interaction('button', 'ticketq:claim:' + A, kaiju.discordId, { channel: queueRoomOf('matchmaking'), message: card }));
      const byImposter = await bot.handle(G.interaction('button', 'ticketq:claim:' + A, IMPOSTER, { channel: queueRoomOf('matchmaking'), message: card }));
      check('2 a player cannot claim from the queue card; a Discord "staff" role without a TokenBlox staff account is refused by the website', () => {
        assert.match(byPlayer.text(), /Only support staff/); assert.match(byImposter.text(), /TokenBlox staff account/);
        assert.equal(ticket(A).claimedByDiscordId, null); assert.equal(cardsFor(A).length, 1); assert.equal(ticket(A).discordChannelId || null, null);
      });
      const claim = await bot.handle(G.interaction('button', 'ticketq:claim:' + A, ids.helper.discordId, { channel: queueRoomOf('matchmaking'), message: card }));
      const room = roomOf(A);
      check('2 Warden claims from the card: card removed, private room with only the player and Warden', () => {
        assert.match(claim.text(), /You claimed/); const t = ticket(A);
        assert.equal(t.claimedByDiscordId, ids.helper.discordId); assert.ok(room, 'room linked on the website'); assert.equal(t.discordQueueMessageId, null);
        assert.equal(cardsFor(A).length, 0); assert.match(room.name, /^ticket-kaiju-/); assert.equal(room.parentId, PARENT);
        assert.equal(G.can(room, kaiju.discordId), true); assert.equal(G.can(room, kaiju.discordId, 'SendMessages'), true); assert.equal(G.can(room, ids.helper.discordId), true);
        for (const other of [keeper.discordId, ids.mod.discordId, IMPOSTER, STRANGER, byName('Nyx').discordId]) assert.equal(G.can(room, other), false, other + ' must not see the room');
        assert.ok(!room.permissionOverwrites.cache.has(STAFF_ROLE) && !room.permissionOverwrites.cache.has(HIGHER_ROLE), 'no staff role on the room');
        assert.deepEqual(labelsOf(staffCardOf(room)), ['Take Over', 'Resolve Ticket']);
      });
      const pages = {};
      for (const who of ['Kaiju', 'Warden', 'PF_Admin', 'Sentinel', 'Keeper', 'Nyx']) pages[who] = (await web('GET', '/support/' + A, sessions[who])).status;
      check('2 on the website the claimed ticket is visible to the player, the claimer, the owner and Take over staff only', () => assert.deepEqual(pages, { Kaiju: 200, Warden: 200, PF_Admin: 200, Sentinel: 200, Keeper: 404, Nyx: 404 }));
      const n = room.msgs.size; await bot.poll();
      check('2 the next poll changes nothing in the room (state already delivered)', () => assert.equal(room.msgs.size, n));
    }
    {
      const room = roomOf(A);
      const before = ticket(A).messages.length;
      const proof = { id: '950000000000000001', name: 'proof.png', contentType: 'image/png', size: PNG.length, url: 'https://cdn.discordapp.com/attachments/5/1/proof.png' };
      const m1 = G.userMessage(room, kaiju.discordId, 'Here is my proof from Discord.', [proof]);
      await bot.message(m1); await bot.message(m1); // the same Discord message delivered twice
      await bot.message(G.userMessage(room, ids.helper.discordId, 'Thanks, checking it now.'));
      await bot.message(G.userMessage(general, kaiju.discordId, 'hello everyone in general'));
      await bot.message({ ...G.userMessage(room, G.BOT_ID, 'bot echo'), author: { id: G.BOT_ID, bot: true } });
      let saved = null;
      for (let i = 0; i < 40 && !saved; i++) { await sleep(250); saved = (ticket(A).messages.find((m) => m.discordMessageId === m1.id) || { attachments: [] }).attachments.find((a) => a.storageName); }
      const t = ticket(A);
      const file = saved ? await web('GET', saved.url, sessions.Kaiju) : { status: 0 };
      const otherFile = saved ? await web('GET', saved.url, sessions.Keeper) : { status: 0 };
      check('2 Discord → website: the player\'s message and file are stored once, staff replies are staff, #general and bots never sync', () => {
        const mine = t.messages.filter((m) => m.discordMessageId === m1.id);
        assert.equal(mine.length, 1); assert.equal(mine[0].authorRole, 'user'); assert.equal(mine[0].source, 'discord'); assert.equal(mine[0].attachments.length, 1);
        assert.ok(t.messages.some((m) => m.content === 'Thanks, checking it now.' && m.authorRole === 'staff' && m.authorUserId === ids.helper.id));
        assert.ok(!t.messages.some((m) => /hello everyone|bot echo/.test(m.content)));
        assert.equal(t.messages.length, before + 2);
        assert.ok(saved, 'the Discord file is saved on the website'); assert.equal(cdnHits.filter((u) => u === '/attachments/5/1/proof.png').length, 1, 'downloaded once');
        assert.equal(file.status, 200); assert.equal(otherFile.status, 404);
      });
    }
    {
      const room = roomOf(A);
      const up = await upload(sessions.Kaiju, '/support/' + A + '/reply', { message: 'Website reply with my screenshot.' }, { name: 'screen.png', data: PNG });
      const staff = await web('POST', '/support/' + A + '/reply', sessions.Warden, { message: 'Staff answer written on the website.' });
      await bot.poll();
      const posted = [...room.msgs.values()].filter((m) => /Website reply with my screenshot|Staff answer written on the website/.test(textOf(m.payload)));
      const player = posted.find((m) => /screenshot/.test(textOf(m.payload)));
      await bot.poll(); await bot.poll();
      check('2 website → Discord: replies (and the file itself) are posted once into the private room and marked delivered', () => {
        assert.equal(up.status, 303); assert.equal(staff.status, 303); assert.equal(posted.length, 2);
        assert.match(textOf(player.payload), /Website player reply • Kaiju/); assert.equal(player.files.length, 1); assert.equal(player.files[0].name, 'screen.png'); assert.ok(player.files[0].data.equals(PNG));
        assert.match(textOf(posted.find((m) => m !== player).payload), /Website staff reply • Warden/);
        assert.equal([...room.msgs.values()].filter((m) => /Website reply with my screenshot|Staff answer written/.test(textOf(m.payload))).length, 2, 'no duplicates after more polls');
        assert.ok(!roomTexts(room).some((x) => /Website .* reply[\s\S]*Here is my proof from Discord/.test(x)), 'Discord messages are not echoed back');
        assert.ok(ticket(A).messages.filter((m) => m.source === 'website' && m.kind !== 'initial').every((m) => m.discordDeliveredAt));
      });
      // The bot posts a reply, the "delivered" answer is lost, then the bot restarts: the reply is
      // acknowledged from the bot's sent log, never posted twice.
      await web('POST', '/support/' + A + '/reply', sessions.Kaiju, { message: 'Reply whose acknowledgement gets lost.' });
      fetchFaults.push((u) => /\/api\/bot\/support\/messages\/smsg_[a-f0-9]+\/delivered$/.test(u));
      await bot.poll();
      const lost = () => [...room.msgs.values()].filter((m) => /acknowledgement gets lost/.test(textOf(m.payload))).length;
      const pending = ticket(A).messages.find((m) => /acknowledgement gets lost/.test(m.content));
      check('2 (lost acknowledgement) the reply was posted but not yet marked delivered', () => { assert.equal(lost(), 1); assert.ok(!pending.discordDeliveredAt); });
      const restarted = await loadBot();
      await restarted.poll(); await restarted.poll();
      check('2 after a bot restart the reply is only acknowledged, never posted twice', () => { assert.equal(lost(), 1); assert.ok(ticket(A).messages.find((m) => m.id === pending.id).discordDeliveredAt); });
      Object.assign(bot, restarted);
    }
    {
      const room = roomOf(A);
      const stranger = await bot.handle(G.interaction('button', 'syncticket:resolve:' + A, STRANGER, { channel: room }));
      const keeperClaim = await bot.handle(G.interaction('button', 'syncticket:claim:' + A, keeper.discordId, { channel: room }));
      const open = await bot.handle(G.interaction('button', 'syncticket:resolve:' + A, ids.helper.discordId, { channel: room }));
      const short = await bot.handle(G.interaction('modal', 'syncticket:resolveform:' + A, ids.helper.discordId, { channel: room, fields: { resolution_category: 'Solved', resolution_reason: 'short' } }));
      const done = await bot.handle(G.interaction('modal', 'syncticket:resolveform:' + A, ids.helper.discordId, { channel: room, fields: { resolution_category: 'Solved', resolution_reason: 'Opponent marked the result after review.' } }));
      const t = ticket(A);
      check('2 resolving in Discord: refused for others; staff give a category and reason; the website shows it resolved', () => {
        assert.match(stranger.text(), /Only the ticket owner or support staff/); assert.match(keeperClaim.text(), /Only higher-ups can take it over/);
        assert.equal(open.modal && open.modal.custom_id, 'syncticket:resolveform:' + A, JSON.stringify([open.modal, open.replies])); assert.match(short.text(), /clear reason/);
        assert.match(done.text(), /synced to the website/);
        assert.equal(t.status, 'resolved'); assert.equal(t.resolutionCategory, 'Solved'); assert.equal(t.resolutionReason, 'Opponent marked the result after review.');
        assert.match(room.name, /^closed-/); assert.equal(G.can(room, kaiju.discordId), true); assert.equal(G.can(room, kaiju.discordId, 'SendMessages'), false);
        assert.deepEqual(labelsOf(staffCardOf(room)).map((l) => l.replace(/^\[x\]/, '')).slice(1), ['Request Reopen']);
        assert.ok(roomTexts(room).some((x) => /Ticket resolved • Solved/.test(x)));
      });
      const n = ticket(A).messages.length;
      await bot.message(G.userMessage(room, kaiju.discordId, 'Message after it was closed.'));
      check('2 a message in the closed room is not added to the resolved ticket', () => assert.equal(ticket(A).messages.length, n));
    }
    {
      const room = roomOf(A);
      const notOwner = await bot.handle(G.interaction('button', 'syncticket:reopen:' + A, ids.helper.discordId, { channel: room }));
      const ask = await bot.handle(G.interaction('button', 'syncticket:reopen:' + A, kaiju.discordId, { channel: room }));
      const cont = await bot.handle(G.interaction('button', 'syncticket:reopencontinue:' + A, kaiju.discordId, { channel: room }));
      const submit = await bot.handle(G.interaction('modal', 'syncticket:reopensubmit:' + A, kaiju.discordId, { channel: room, fields: { reopen_reason: 'The opponent changed the result back to a loss.', reopen_changed: 'Result flipped again today', reopen_evidence: '' } }));
      const rr = reviewRoom(), card = reviewCardOf(A);
      check('2 reopen asked in Discord: a review card in the staff-only reopen-requests room; the room card shows it pending', () => {
        assert.match(notOwner.text(), /Only the ticket owner can request reopening/);
        assert.ok(buttonsOf(ask.last()).some((b) => b.customId === 'syncticket:reopencontinue:' + A)); assert.equal(cont.modal.custom_id, 'syncticket:reopensubmit:' + A);
        assert.match(submit.text(), /not reopened yet/);
        const t = ticket(A); assert.equal(t.reopenRequest.status, 'pending'); assert.equal(t.status, 'resolved');
        assert.ok(rr && card, 'review card posted'); assert.equal(t.reopenRequest.discordReviewMessageId, card.id); assert.equal(t.reopenRequest.discordReviewChannelId, rr.id);
        assert.equal(G.can(rr, kaiju.discordId), false); assert.equal(G.can(rr, STRANGER), false); assert.equal(G.can(rr, keeper.discordId), true); assert.equal(G.can(rr, ids.mod.discordId), true);
        assert.match(textOf(card.payload), /opponent changed the result back/); assert.deepEqual(labelsOf(card), ['Approve Reopen', 'Deny Reopen']);
        assert.ok(labelsOf(staffCardOf(room)).includes('[x]Reopen Request Pending'));
      });
      const staffPage = await web('GET', '/support/' + A, sessions.Warden);
      const byPlayer = await web('POST', '/support/' + A + '/reopen-approve', sessions.Kaiju, { note: '' });
      const byKeeper = await web('POST', '/support/' + A + '/reopen-approve', sessions.Keeper, { note: '' });
      check('2 the website shows the request with Approve / Deny; the player and staff without access cannot decide it', () => {
        assert.match(staffPage.body, /opponent changed the result back/); assert.match(staffPage.body, /reopen-approve/); assert.match(staffPage.body, /reopen-deny/);
        assert.notEqual(byPlayer.status, 200); assert.equal(byKeeper.location, '/admin/support'); assert.equal(ticket(A).reopenRequest.status, 'pending');
      });

      // APPROVE ON THE WEBSITE.
      const approve = await web('POST', '/support/' + A + '/reopen-approve', sessions.Sentinel, { note: 'Approved, we will look again.' });
      const tApproved = ticket(A);
      check('2 approve on the website: the ticket is open again and back in the queue, unclaimed', () => {
        assert.equal(approve.status, 303); assert.equal(tApproved.status, 'open'); assert.equal(tApproved.reopenRequest.status, 'approved'); assert.equal(tApproved.claimedByDiscordId, null);
        assert.ok(readDb().notifications.some((n) => n.userId === kaiju.id && n.type === 'ticket_reopen' && n.title === 'Reopen approved'));
      });
      await bot.poll();
      const card2 = reviewCardOf(A), t = ticket(A);
      check('2 approve on the website → Discord: room reopened (ticket-…, player can write), previous claimer removed, card back to Claim/Resolve', () => {
        assert.match(room.name, /^ticket-kaiju-/); assert.equal(G.can(room, kaiju.discordId, 'SendMessages'), true);
        assert.equal(G.can(room, ids.helper.discordId), false, 'Warden no longer holds the ticket');
        assert.deepEqual(labelsOf(staffCardOf(room)), ['Claim Ticket', 'Resolve Ticket']);
        assert.equal(t.discordStateDeliveredVersion, t.discordStateVersion);
      });
      check('2 approve on the website → Discord: the decision is posted in the room for the player, and the review card is closed', () => {
        assert.ok(roomTexts(room).some((x) => /Reopen request approved by @Sentinel: Approved, we will look again\. The ticket is open again\./.test(x)), roomTexts(room).slice(-3).join(' | '));
        assert.match(textOf(card2.payload), /Decision: ✅ APPROVED on the website by @Sentinel/); assert.deepEqual(labelsOf(card2), ['[x]Approve Reopen', '[x]Deny Reopen']);
        assert.ok(t.reopenRequest.discordReviewClosedAt);
      });
      check('2 the reopened ticket gets a new queue card', () => { assert.equal(cardsFor(A).length, 1); assert.equal(cardsFor(A)[0].channelId, ROOMS.matchmaking); });
      const count = allMessages().length; const edits = card2.edits;
      await bot.poll(); await bot.poll();
      check('2 more polls change nothing (no second card, message or edit)', () => { assert.equal(allMessages().length, count); assert.equal(reviewCardOf(A).edits, edits); });
      const decideAgain = await botApi('POST', '/api/bot/support/' + A + '/reopen-decision', { decision: 'denied', reviewerDiscordId: ids.mod.discordId, note: 'Too late now' });
      check('2 the request is decided once (a later Discord decision is refused)', () => { assert.equal(decideAgain.status, 404); assert.equal(ticket(A).status, 'open'); });
      await bot.message(G.userMessage(room, kaiju.discordId, 'Thanks for reopening!'));
      check('2 the player writes in the reopened room and it reaches the website', () => assert.ok(ticket(A).messages.some((m) => m.content === 'Thanks for reopening!' && m.source === 'discord')));
      // Keeper claims the reopened ticket from the new card: the same room, now with Keeper.
      const reclaim = await bot.handle(G.interaction('button', 'ticketq:claim:' + A, keeper.discordId, { channel: queueRoomOf('matchmaking'), message: cardsFor(A)[0] }));
      check('2 claimed again from the new card: the same room, with the player and the new claimer only', () => {
        assert.match(reclaim.text(), /You claimed/); assert.equal(roomOf(A), room); assert.equal(ticket(A).claimedByDiscordId, keeper.discordId);
        assert.equal(G.can(room, keeper.discordId), true); assert.equal(G.can(room, ids.helper.discordId), false); assert.equal(cardsFor(A).length, 0);
        assert.equal([...G.channels.values()].filter((c) => /^ticket-kaiju-/.test(c.name || '')).length, 1, 'no second room');
      });
    }

    // =========================================================================================
    // 3. Lifecycle B: Discord ticket claimed and resolved on the website, reopen asked on the
    //    website and DENIED ON THE WEBSITE.
    // =========================================================================================
    const B = T.dc.bugs, member6 = dcOwner.bugs;
    {
      const claim = await web('POST', '/support/' + B + '/claim', sessions.Warden, {});
      await bot.poll(); // queue card removed, room made
      await bot.poll(); // the claim note (written before the room existed) is delivered into it
      const room = roomOf(B);
      check('3 website claim → Discord: queue card removed, private room for the player and Warden, claim note posted', () => {
        assert.equal(claim.status, 303); assert.equal(cardsFor(B).length, 0); assert.ok(room);
        assert.equal(G.can(room, member6.discordId), true); assert.equal(G.can(room, ids.helper.discordId), true);
        for (const other of [keeper.discordId, ids.mod.discordId, STRANGER]) assert.equal(G.can(room, other), false);
        assert.ok(roomTexts(room).some((x) => /Ticket claimed by @Warden/.test(x)));
        assert.equal(ticket(B).discordQueueMessageId, null);
      });
      await bot.message(G.userMessage(room, member6.discordId, 'Bug happens on every login.'));
      const resolve = await web('POST', '/support/' + B + '/resolve', sessions.Warden, { resolutionCategory: 'Solved', resolutionReason: 'Fixed in the latest release.' });
      await bot.poll();
      check('3 website resolve → Discord: room closed (closed-…, player read-only), card offers Request Reopen, reason posted', () => {
        assert.equal(resolve.status, 303); assert.equal(ticket(B).status, 'resolved');
        assert.ok(ticket(B).messages.some((m) => m.content === 'Bug happens on every login.'));
        assert.match(room.name, /^closed-/); assert.equal(G.can(room, member6.discordId), true); assert.equal(G.can(room, member6.discordId, 'SendMessages'), false);
        assert.ok(labelsOf(staffCardOf(room)).includes('Request Reopen'));
        assert.ok(roomTexts(room).some((x) => /Ticket resolved — Solved: Fixed in the latest release/.test(x)));
      });
      const ask = await web('POST', '/support/' + B + '/reopen-request', sessions[member6.username], { reason: 'The bug came back after the update.', whatChanged: 'It crashes again' });
      await bot.poll();
      const card = reviewCardOf(B);
      check('3 reopen asked on the website → Discord review card (same reopen-requests room), room card shows pending', () => {
        assert.equal(ask.status, 303); assert.equal(ticket(B).reopenRequest.status, 'pending');
        assert.ok(card); assert.equal(card.channelId, reviewRoom().id); assert.equal([...G.channels.values()].filter((c) => c.name === 'reopen-requests').length, 1);
        assert.ok(labelsOf(staffCardOf(room)).includes('[x]Reopen Request Pending'));
      });
      const noReason = await web('POST', '/support/' + B + '/reopen-deny', sessions.Warden, { note: 'no' });
      const ownRequest = await web('POST', '/support/' + B + '/reopen-deny', sessions[member6.username], { note: 'deny it myself' });
      check('3 denying needs a reason, and only staff can decide', () => {
        assert.match(msgOf(noReason), /short reason/); assert.notEqual(ownRequest.status, 200); assert.equal(ticket(B).reopenRequest.status, 'pending');
      });

      // DENY ON THE WEBSITE.
      const deny = await web('POST', '/support/' + B + '/reopen-deny', sessions.Warden, { note: 'Please open a new ticket for the new crash.' });
      await bot.poll();
      const t = ticket(B), card2 = reviewCardOf(B);
      check('3 deny on the website: the ticket stays resolved and the player is told on the website', () => {
        assert.equal(deny.status, 303); assert.equal(t.status, 'resolved'); assert.equal(t.reopenRequest.status, 'denied'); assert.equal(t.reopenRequest.decisionNote, 'Please open a new ticket for the new crash.');
        assert.ok(readDb().notifications.some((n) => n.userId === member6.id && n.type === 'ticket_reopen' && n.title === 'Reopen denied'));
      });
      check('3 deny on the website → Discord: room stays closed, the player can ask again, the reason is posted, the review card is closed', () => {
        assert.match(room.name, /^closed-/); assert.equal(G.can(room, member6.discordId, 'SendMessages'), false); assert.equal(G.can(room, member6.discordId), true);
        assert.ok(labelsOf(staffCardOf(room)).includes('Request Reopen'), labelsOf(staffCardOf(room)).join(','));
        assert.ok(roomTexts(room).some((x) => /Reopen request denied by @Warden: Please open a new ticket for the new crash\./.test(x)));
        assert.match(textOf(card2.payload), /Decision: ❌ DENIED on the website by @Warden\nPlease open a new ticket/); assert.deepEqual(labelsOf(card2), ['[x]Approve Reopen', '[x]Deny Reopen']);
        assert.ok(t.reopenRequest.discordReviewClosedAt); assert.equal(t.discordStateDeliveredVersion, t.discordStateVersion);
        assert.equal(cardsFor(B).length, 0, 'a denied ticket is not queued again');
      });
      const count = allMessages().length;
      await bot.poll(); await bot.poll();
      check('3 more polls change nothing', () => assert.equal(allMessages().length, count));
    }

    // =========================================================================================
    // 4. Lifecycle C: reopen decided in DISCORD (deny, then approve), player resolve, emergency.
    // =========================================================================================
    const Ct = T.dc.tournament, member5 = dcOwner.tournament;
    {
      await bot.handle(G.interaction('button', 'ticketq:claim:' + Ct, ids.mod.discordId, { channel: queueRoomOf('tournament'), message: cardsFor(Ct)[0] }));
      const room = roomOf(Ct);
      const confirm = await bot.handle(G.interaction('button', 'syncticket:resolve:' + Ct, member5.discordId, { channel: room }));
      const yes = await bot.handle(G.interaction('button', 'syncticket:resolveyes:' + Ct, member5.discordId, { channel: room }));
      check('4 the player resolves their own ticket in Discord (confirmation first)', () => {
        assert.ok(buttonsOf(confirm.last()).some((b) => b.customId === 'syncticket:resolveyes:' + Ct));
        assert.match(yes.text(), /resolved and locked/); assert.equal(ticket(Ct).status, 'resolved'); assert.equal(ticket(Ct).resolutionCategory, 'Resolved by player');
        assert.match(room.name, /^resolved-/); assert.equal(G.can(room, member5.discordId, 'SendMessages'), false);
      });
      const ask = async (reason) => {
        await bot.handle(G.interaction('button', 'syncticket:reopencontinue:' + Ct, member5.discordId, { channel: room }));
        return bot.handle(G.interaction('modal', 'syncticket:reopensubmit:' + Ct, member5.discordId, { channel: room, fields: { reopen_reason: reason, reopen_changed: 'New information', reopen_evidence: '' } }));
      };
      await ask('The bracket placed me wrong again.');
      const rr = reviewRoom();
      const notStaff = await bot.handle(G.interaction('button', 'reopenreview:deny:' + Ct, STRANGER, { channel: rr, message: reviewCardOf(Ct) }));
      const form = await bot.handle(G.interaction('button', 'reopenreview:deny:' + Ct, keeper.discordId, { channel: rr, message: reviewCardOf(Ct) }));
      const imposter = await bot.handle(G.interaction('modal', 'reopenreview:submit:approved:' + Ct, IMPOSTER, { channel: rr, fields: { review_note: '' } }));
      const deny = await bot.handle(G.interaction('modal', 'reopenreview:submit:denied:' + Ct, keeper.discordId, { channel: rr, fields: { review_note: 'Bracket is correct, see rules.' } }));
      await bot.poll();
      check('4 deny in Discord: staff only (website-checked), ticket stays resolved, the player is told in the room, the card is closed', () => {
        assert.match(notStaff.text(), /Support staff access required/); assert.equal(form.modal.custom_id, 'reopenreview:submit:denied:' + Ct);
        assert.match(imposter.text(), /TokenBlox staff account/);
        assert.match(deny.text(), /remains resolved/); const t = ticket(Ct);
        assert.equal(t.status, 'resolved'); assert.equal(t.reopenRequest.status, 'denied'); assert.equal(t.reopenRequest.reviewedByDiscordId, keeper.discordId);
        assert.ok(roomTexts(room).some((x) => /Reopen request denied[\s\S]*Bracket is correct/.test(x)));
        assert.match(textOf(reviewCardOf(Ct).payload), /❌ DENIED by <@900000000000000994>/); assert.deepEqual(labelsOf(reviewCardOf(Ct)), ['[x]Approve Reopen', '[x]Deny Reopen']);
        assert.equal(G.can(room, member5.discordId, 'SendMessages'), false);
      });
      await ask('Second try: the bracket is still wrong.');
      const approve = await bot.handle(G.interaction('modal', 'reopenreview:submit:approved:' + Ct, ids.helper.discordId, { channel: rr, fields: { review_note: 'Looking again.' } }));
      await bot.poll();
      check('4 approve in Discord: the website reopens it, the room opens for the player, the decision is posted, the card is closed', () => {
        assert.match(approve.text(), /open again/); const t = ticket(Ct);
        assert.equal(t.status, 'open'); assert.equal(t.reopenRequest.status, 'approved'); assert.equal(t.claimedByDiscordId, null);
        assert.match(room.name, /^ticket-/); assert.equal(G.can(room, member5.discordId, 'SendMessages'), true);
        // Regression: approving in Discord unclaims the ticket, so the previous claimer leaves the
        // room, exactly as when it is approved on the website (only the player and the claimer).
        assert.equal(G.can(room, ids.mod.discordId), false, 'Sentinel (previous claimer) must leave the room');
        assert.ok(roomTexts(room).some((x) => /Reopen request approved/.test(x)));
        assert.match(textOf(reviewCardOf(Ct).payload), /✅ APPROVED by <@900000000000000993>/);
        assert.equal(cardsFor(Ct).length, 1, 'back in the tournament queue');
      });
    }

    // =========================================================================================
    // 5. Takeover and emergency escalation (ticket F, a Discord cheating ticket).
    // =========================================================================================
    const F = T.dc.cheating, ember = dcOwner.cheating;
    {
      await bot.handle(G.interaction('button', 'ticketq:claim:' + F, ids.helper.discordId, { channel: queueRoomOf('matchmaking'), message: cardsFor(F)[0] }));
      const room = roomOf(F);
      const keeperTry = await bot.handle(G.interaction('button', 'syncticket:claim:' + F, keeper.discordId, { channel: room }));
      const webTry = await web('POST', '/support/' + F + '/claim', sessions.Keeper, {});
      const take = await bot.handle(G.interaction('button', 'syncticket:claim:' + F, ids.mod.discordId, { channel: room }));
      const warden = await web('GET', '/support/' + F, sessions.Warden);
      check('5 takeover: refused without higher-ups / Take over tickets; Sentinel takes over and Warden loses the room and the website page', () => {
        assert.match(keeperTry.text(), /Only higher-ups can take it over/); assert.equal(webTry.location, '/admin/support');
        assert.match(take.text(), /You took over/); assert.equal(ticket(F).claimedByDiscordId, ids.mod.discordId);
        assert.equal(G.can(room, ids.mod.discordId), true); assert.equal(G.can(room, ids.helper.discordId), false); assert.equal(G.can(room, ember.discordId), true);
        assert.equal(warden.status, 404);
      });
      await bot.handle(G.interaction('button', 'syncticket:resolveyes:' + F, ember.discordId, { channel: room }));
      const warn = await bot.handle(G.interaction('button', 'syncticket:emergency:' + F, ember.discordId, { channel: room }));
      const notOwner = await bot.handle(G.interaction('button', 'syncticket:emergencyyes:' + F, ids.helper.discordId, { channel: room }));
      const esc = await bot.handle(G.interaction('button', 'syncticket:emergencyyes:' + F, ember.discordId, { channel: room }));
      check('5 emergency escalation (owner only, within 30 s): the website marks it escalated, higher-ups join the room', () => {
        assert.match(warn.text(), /read carefully/); assert.match(notOwner.text(), /reserved for the ticket owner/);
        assert.match(esc.text(), /Escalated to higher-ups/); assert.equal(ticket(F).status, 'escalated');
        assert.match(room.name, /^emergency-/); assert.ok(room.permissionOverwrites.cache.get(HIGHER_ROLE)?.allow.has('ViewChannel'));
      });
    }

    // =========================================================================================
    // 6. Queue tools: hold and close without claiming, in Discord and on the website.
    // =========================================================================================
    const D = T.web.payment, Downer = webOwner.payment;
    {
      const card = cardsFor(D)[0];
      await sleep(2100); // Warden pressed a queue card a moment ago (the bot spaces presses 2 s apart)
      const warden = await bot.handle(G.interaction('button', 'ticketq:hold:' + D, ids.helper.discordId, { channel: queueRoomOf('system'), message: card }));
      const hold = await bot.handle(G.interaction('button', 'ticketq:hold:' + D, ids.mod.discordId, { channel: queueRoomOf('system'), message: card }));
      check('6 hold in Discord needs Ticket queue tools on TokenBlox; the card shows the hold', () => {
        assert.match(warden.text(), /Ticket queue tools permission/); assert.match(hold.text(), /on hold/);
        assert.ok(ticket(D).onHoldAt); assert.ok(labelsOf(cardsFor(D)[0]).includes('Remove Hold')); assert.match(textOf(cardsFor(D)[0].payload), /ON HOLD/);
      });
      const unhold = await web('POST', '/support/' + D + '/unhold', sessions.PF_Admin, {});
      await bot.poll();
      check('6 hold removed on the website → the Discord card is edited back', () => {
        assert.equal(unhold.status, 303); assert.equal(ticket(D).onHoldAt, null); assert.ok(labelsOf(cardsFor(D)[0]).includes('On Hold'));
      });
      await sleep(2100); // the bot spaces one staff member's queue-card presses 2 s apart
      const form = await bot.handle(G.interaction('button', 'ticketq:close:' + D, ids.mod.discordId, { channel: queueRoomOf('system'), message: cardsFor(D)[0] }));
      const short = await bot.handle(G.interaction('modal', 'ticketq:closeform:' + D, ids.mod.discordId, { channel: queueRoomOf('system'), message: cardsFor(D)[0], fields: { close_reason: 'dup' } }));
      const close = await bot.handle(G.interaction('modal', 'ticketq:closeform:' + D, ids.mod.discordId, { channel: queueRoomOf('system'), message: cardsFor(D)[0], fields: { close_reason: 'Payments are not live yet; see the FAQ.' } }));
      check('6 close without claiming in Discord: a reason is required, the website closes it and the card goes', () => {
        assert.equal(form.modal.custom_id, 'ticketq:closeform:' + D); assert.match(short.text(), /at least 8 characters/);
        assert.match(close.text(), /Closed/); assert.equal(ticket(D).status, 'resolved'); assert.equal(ticket(D).resolutionCategory, 'Closed without claim'); assert.equal(cardsFor(D).length, 0);
      });
      // The 15-second wait after a close applies on both sides.
      const again = await discordOpen(Downer.discordId, 'general', 'One more question right away.');
      const againWeb = await web('POST', '/support', sessions[Downer.username], { category: 'general', details: 'One more question right away.' });
      check('6 within 15 s of a close a new ticket is refused, in Discord and on the website', () => {
        assert.equal(again.id, null); assert.match(again.press.text(), /seconds after your last ticket closed/);
        assert.equal(againWeb.status, 400); assert.match(againWeb.body, /seconds after your last ticket closed/);
      });
      const E = T.web.account;
      const webClose = await web('POST', '/support/' + E + '/close-unclaimed', sessions.PF_Admin, { reason: 'Account fixed automatically overnight.' });
      await bot.poll();
      check('6 closed without claiming on the website → the Discord card is removed', () => { assert.equal(webClose.status, 303); assert.equal(ticket(E).status, 'resolved'); assert.equal(cardsFor(E).length, 0); });
    }

    // =========================================================================================
    // 7. Privacy, duplicates and one open ticket per person.
    // =========================================================================================
    {
      const O = T.dc.general;
      const pages = {};
      for (const who of ['PF_Admin', 'Warden', 'Keeper', 'Sentinel', 'Kaiju', 'Orbit']) pages[who] = (await web('GET', '/support/' + O, sessions[who])).status;
      const mine = await web('GET', '/support', sessions.Orbit);
      check('7 a Discord ticket from someone without a website account: staff see it, other players never do', () => {
        assert.equal(ticket(O).userId, null);
        assert.deepEqual(pages, { PF_Admin: 200, Warden: 200, Keeper: 200, Sentinel: 200, Kaiju: 404, Orbit: 404 });
        assert.ok(!mine.body.includes(O));
      });
      // A double press on "Yes, Open Ticket" opens one ticket.
      const u = C[7];
      await bot.handle(G.interaction('select', 'ticket:new', u.discordId, { channel: panel, values: ['general'] }));
      const sub = await bot.handle(G.interaction('modal', 'ticket:submit:general', u.discordId, { channel: panel, fields: { match_link: '', evidence_link: '', details: 'Double press test ticket.' } }));
      const yes = buttonsOf(sub.last()).find((b) => String(b.customId).startsWith('ticketopen:yes:'));
      const presses = await Promise.all([1, 2].map(() => bot.handle(G.interaction('button', yes.customId, u.discordId, { channel: panel }))));
      check('7 a double press on "Yes, Open Ticket" opens exactly one ticket and one card', () => {
        const mineNow = readDb().supportRequests.filter((r) => r.discordUserId === u.discordId);
        assert.equal(mineNow.length, 1); assert.equal(presses.filter((p) => /Ticket opened/.test(p.text())).length, 1);
        assert.equal(cardsFor(mineNow[0].id).length, 1);
      });
      // A second open ticket is refused (Discord, after the bot's own 15 s spacing, and website).
      const accountOwner = dcOwner.account;
      await sleep(Math.max(0, 15500 - (Date.now() - openedAt[accountOwner.discordId])));
      const second = await discordOpen(accountOwner.discordId, 'general', 'A second ticket while one is open.');
      const secondWeb = await web('POST', '/support', sessions[webOwner.cheating.username], { category: 'general', details: 'A second ticket while one is open.' });
      check('7 one open ticket per person: a second one is refused in Discord and on the website', () => {
        assert.equal(second.id, null); assert.match(second.press.text(), /already have an open ticket/);
        assert.equal(secondWeb.status, 400); assert.match(secondWeb.body, /already have an open ticket/);
        assert.equal(readDb().supportRequests.filter((r) => r.discordUserId === accountOwner.discordId && ['open', 'escalated'].includes(r.status)).length, 1);
      });
    }

    const errs = server.log().split('\n').filter((l) => /Error|TypeError|ReferenceError/.test(l) && !/\[support files\]/.test(l));
    check('the website logged no errors', () => assert.deepEqual(errs, []));
    console.log('support sync e2e passed (' + checks + ' checks: 9 categories both ways, claims, messages, files, resolve, reopen approve/deny on both sides, permissions, privacy, duplicates)');
  } finally {
    await harness.stopServer(server).catch(() => {});
    cdn.close();
    box.cleanup();
    fs.rmSync(BOT_DATA, { recursive: true, force: true });
  }
})().then(() => process.exit(0), (err) => { console.error(err); process.exit(1); });
