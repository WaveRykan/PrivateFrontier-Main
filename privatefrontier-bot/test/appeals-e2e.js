'use strict';
// Ban appeals and the staff rooms end to end: the REAL TokenBlox website (server.js in a throwaway
// folder, preview dummy data) and the REAL bot (src/index.js with a fake Discord client and server
// from test/mock-guild.js). Covers:
//   - /setup set reopen_channel and appeal_review_channel: saved, made staff only, a public
//     support channel is warned about; the chosen reopen room is used and no #reopen-requests is
//     ever created; ticket cards never fall back to a public support channel.
//   - /appealpanel and the #ban-appeal panel (account appeals from Discord).
//   - Website appeals (Discord bans): review card in the review room, the ban check, Approve /
//     Reject with a reason from the card (website staff permission decides, not the Discord role),
//     the unban, the logs channel, the DM, and no duplicate cards.
//   - /ban tells the member where to appeal before banning.
// Nothing reaches Discord or the live site.
//   node test/appeals-e2e.js   (from privatefrontier-bot)
const path = require('path');
const fs = require('fs');
const os = require('os');
const Module = require('module');
const assert = require('node:assert/strict');

let discordjs;
try { discordjs = require('discord.js'); } catch {
  if (/^(1|true|yes)$/i.test(String(process.env.CI || '')) || /^(1|true|yes)$/i.test(String(process.env.PF_REQUIRE_BROWSER || ''))) { console.error('appeals e2e FAILED: discord.js is not installed in privatefrontier-bot. Run npm install --ignore-scripts there first.'); process.exit(1); }
  console.log('appeals e2e skipped: discord.js is not installed in privatefrontier-bot (run npm install there first)');
  process.exit(0);
}

const WEB = path.join(__dirname, '..', '..', 'privatefrontier-v2');
const harness = require(path.join(WEB, 'scripts', 'perf', 'harness.js'));
const port = harness.randomPort();
process.env.LEDGER_SECRET = 'perf-ledger-secret-' + port; // the key the test server uses (signs appeal cookies)
delete process.env.NODE_ENV;
const KEY = 'perf-test-bot-key-0123456789abcdef0123'; // harness.startServer's BOT_API_KEY
const SITE = 'http://127.0.0.1:' + port;

// ---- the fake Discord server: the owner's new channels ----
const { createGuild, textOf, buttonsOf } = require('./mock-guild');
const GUILD = '600000000000000001';
const STAFF_ROLE = '800000000000000001';
const HIGHER_ROLE = '800000000000000002';
const STAFF_CAT = '709999999999999999', PUBLIC_CAT = '709999999999999998';
const ROOMS = { matchmaking: '710000000000000001', tournament: '710000000000000002', system: '710000000000000003' };
const REOPEN = '710000000000000004', REVIEW = '710000000000000005', CREATE = '710000000000000006', APPEAL = '710000000000000007', LOGS = '710000000000000008';
const OWNER_DISCORD = '900000000000000999';
const G = createGuild({ id: GUILD, ownerId: OWNER_DISCORD, roleIds: [STAFF_ROLE, HIGHER_ROLE] });
G.textRoom(ROOMS.matchmaking, { name: 'match-ticket', parentId: STAFF_CAT });
G.textRoom(ROOMS.tournament, { name: 'tournament-ticket', parentId: STAFF_CAT });
G.textRoom(ROOMS.system, { name: 'system-ticket', parentId: STAFF_CAT });
const reopenRoom = G.textRoom(REOPEN, { name: 'reopen-request', parentId: STAFF_CAT });
const reviewRoom = G.textRoom(REVIEW, { name: 'appeal-review', parentId: STAFF_CAT });
const createRoom = G.textRoom(CREATE, { name: 'create-ticket', parentId: PUBLIC_CAT });
const appealRoom = G.textRoom(APPEAL, { name: 'ban-appeal', parentId: PUBLIC_CAT });
G.textRoom(LOGS, { name: 'bot-logs', parentId: STAFF_CAT });

const BOT_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'tbx-bot-appeals-'));
Object.assign(process.env, {
  DISCORD_TOKEN: 'test-token-never-sent', DISCORD_CLIENT_ID: '700000000000000002', DISCORD_GUILD_ID: GUILD,
  PRIVATEFRONTIER_URL: SITE, PRIVATEFRONTIER_API_URL: SITE, BOT_API_KEY: KEY, TOKENBLOX_BOT_DATA_DIR: BOT_DATA,
  DISCORD_MESSAGE_CONTENT_INTENT: 'true',
  TICKET_ROOM_MATCHMAKING: ROOMS.matchmaking, TICKET_ROOM_TOURNAMENT: ROOMS.tournament, TICKET_ROOM_SYSTEM: ROOMS.system,
  // As on Railway: the reopen room is known from the start, so the bot never makes its own.
  TICKET_ROOM_REOPEN: REOPEN
});
delete process.env.BOT_OWNER_ID;
{
  const storage = require('../src/storage');
  const state = storage.loadState();
  Object.assign(storage.guildConfig(state, GUILD), { staffRoleId: STAFF_ROLE, higherUpsRoleId: HIGHER_ROLE, logsChannelId: LOGS });
  storage.saveState(state, { setupGuildId: GUILD });
}

const realFetch = global.fetch;
let inflight = 0, lastActivity = Date.now();
global.fetch = async (url, opts) => {
  const u = String(url);
  if (!u.startsWith(SITE + '/')) throw new Error('test refused a request outside the local test server: ' + u);
  lastActivity = Date.now();
  inflight++;
  try { return await realFetch(url, opts); } finally { inflight--; lastActivity = Date.now(); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function idle() { for (;;) { await sleep(40); if (inflight === 0 && Date.now() - lastActivity > 150) return; } }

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
  const loops = [];
  const realSetInterval = global.setInterval;
  global.setInterval = (fn, ms) => { loops.push({ fn, ms }); return { unref() {}, ref() {} }; };
  try { client.handlers.clientReady(client); } finally { global.setInterval = realSetInterval; }
  await idle();
  const supportLoop = loops.find((l) => l.ms === 3000).fn;
  const appealLoop = loops.find((l) => l.ms === 5000).fn;
  return {
    async poll() { await idle(); await supportLoop(); await idle(); await appealLoop(); await idle(); },
    async handle(interaction) { await client.handlers.interactionCreate(interaction); await idle(); return interaction; }
  };
}

// ---- website side ----
const box = harness.sandbox('pf-appeals-e2e-');
const lib = (name) => require(path.join(box.dir, 'lib', name));
const store = lib('store.js');
assert.ok(path.resolve(store.DB_FILE).startsWith(box.dir + path.sep), 'the website data file must be inside the sandbox');
const { db, sessions, ids } = require(path.join(WEB, 'preview', 'seed.js'))(box.dir);
const byName = (n) => db.users.find((u) => u.username === n);
const halcyon = byName('Halcyon'), talon = byName('Talon');
Object.assign(halcyon, { bannedAt: new Date().toISOString(), banReason: 'Alt accounts' });
// One resolved ticket with a reopen request waiting for its review card.
db.supportRequests = [{
  id: 'sup_ab000000000000000001', userId: talon.id, discordUserId: talon.discordId, guildId: null, category: 'general', categoryLabel: 'General Support',
  details: 'Old question', status: 'resolved', resolvedAt: new Date(Date.now() - 3600000).toISOString(), messages: [],
  reopenRequest: { status: 'pending', reason: 'The problem came back after the update.', whatChanged: 'It broke again today.', requestedAt: new Date().toISOString() },
  createdAt: new Date(Date.now() - 7200000).toISOString(), updatedAt: new Date().toISOString()
}];
fs.writeFileSync(box.dbFile, JSON.stringify(db));

const MOD = ids.mod, HELPER = ids.helper, OWNER = ids.admin; // Sentinel (Suspend and ban), Warden (no), PF_Admin
const BANNED = '300000000000000001'; // banned from the Discord server, no TokenBlox account
const STRANGER = '300000000000000888'; // an ordinary member
const IMPOSTER = '300000000000000777'; // has the Discord staff role, no TokenBlox staff account
G.member(MOD.discordId, { roles: [STAFF_ROLE, HIGHER_ROLE], name: 'sentinel' });
G.member(HELPER.discordId, { roles: [STAFF_ROLE], name: 'warden' });
G.member(OWNER.discordId, { roles: [], manageGuild: true, name: 'pf_admin' });
G.member(STRANGER, { name: 'stranger' });
G.member(IMPOSTER, { roles: [STAFF_ROLE], name: 'imposter' });
G.member(halcyon.discordId, { name: 'halcyon' });
G.member(talon.discordId, { name: 'talon' });
G.guild.banned.set(BANNED, 'Spamming invites');

const web = harness.client(port);
const readDb = () => JSON.parse(fs.readFileSync(box.dbFile, 'utf8'));
const appealsNow = () => readDb().banAppealCases || [];
const cardsIn = (roomId, appealId) => G.messagesIn(roomId).filter((m) => m.components.some((row) => row.components.some((c) => String(c.customId || '').endsWith(':' + appealId) && String(c.customId).startsWith('appealreview:'))));
const logsText = () => G.messagesIn(LOGS).map((m) => textOf(m.payload || m)).join('\n');
const stateFile = () => JSON.parse(fs.readFileSync(path.join(BOT_DATA, 'state.json'), 'utf8')).guilds[GUILD];

let checks = 0;
function check(label, fn) { checks++; try { fn(); } catch (err) { err.message = label + ': ' + err.message; throw err; } }

(async () => {
  let server = null;
  try {
    server = await harness.startServer(box.dir, port, { PF_TEST_NO_COOLDOWNS: '1', PUBLIC_URL: SITE, DISCORD_CLIENT_ID: '700000000000000002', DISCORD_CLIENT_SECRET: 'appeals-e2e-secret' });
    const bot = await loadBot();

    // ---- 1. /setup set and the staff rooms ----
    let ix = await bot.handle(G.interaction('command', 'setup', STRANGER, { sub: 'set', options: { reopen_channel: reopenRoom } }));
    check('1 /setup set needs Manage Server', () => { assert.match(ix.text(), /Manage Server/); assert.equal(stateFile().reopenChannelId ?? null, null); });
    check('1 on start the reopen room (TICKET_ROOM_REOPEN) is staff only; the review room is not chosen yet', () => { assert.equal(G.can(reopenRoom, STRANGER), false); assert.equal(G.can(reopenRoom, MOD.discordId), true); assert.equal(G.can(reviewRoom, STRANGER), true); });
    ix = await bot.handle(G.interaction('command', 'setup', OWNER.discordId, { sub: 'set', options: { support_channel: createRoom, reopen_channel: reopenRoom, appeal_review_channel: reviewRoom } }));
    check('1 setup saves the reopen and appeal review rooms', () => { const c = stateFile(); assert.equal(c.reopenChannelId, REOPEN); assert.equal(c.appealReviewChannelId, REVIEW); });
    check('1 the reopen and review rooms are now staff only', () => {
      for (const room of [reopenRoom, reviewRoom, G.channels.get(ROOMS.system)]) {
        assert.equal(G.can(room, STRANGER), false, room.name + ' hidden from members');
        assert.equal(G.can(room, MOD.discordId), true, room.name + ' open to staff');
        assert.equal(G.can(room, G.BOT_ID), true, room.name + ' open to the bot');
      }
    });
    check('1 a public support channel is warned about', () => assert.match(ix.text(), /Support channel.*visible to everyone/));
    check('1 public rooms stay public', () => { assert.equal(G.can(createRoom, STRANGER), true); assert.equal(G.can(appealRoom, STRANGER), true); });
    ix = await bot.handle(G.interaction('command', 'setup', OWNER.discordId, { sub: 'set', options: { support_channel: G.channels.get(ROOMS.system) } }));
    check('1 a staff-only support channel gets no warning', () => assert.doesNotMatch(ix.text(), /visible to everyone/));
    ix = await bot.handle(G.interaction('command', 'setup', OWNER.discordId, { sub: 'view' }));
    check('1 /setup view lists both rooms', () => { assert.match(ix.text(), new RegExp('Reopen review room:\\*\\* <#' + REOPEN + '>')); assert.match(ix.text(), new RegExp('Ban appeal review room:\\*\\* <#' + REVIEW + '>')); });

    // ---- 2. the reopen review card goes to #reopen-request, nothing is created ----
    await bot.poll();
    check('2 the reopen request is reviewed in the chosen room and no room is created', () => {
      assert.equal(G.messagesIn(REOPEN).filter((m) => m.components.some((r) => r.components.some((c) => c.customId === 'reopenreview:approve:sup_ab000000000000000001'))).length, 1);
      assert.ok(!G.log.some(([what]) => what === 'create-channel'), 'no channel was created');
    });

    // ---- 3. /appealpanel and an account appeal from Discord ----
    ix = await bot.handle(G.interaction('command', 'appealpanel', OWNER.discordId, { channel: appealRoom, options: { channel: appealRoom } }));
    const panel = G.messagesIn(APPEAL).at(-1);
    check('3 the appeal panel is posted in #ban-appeal', () => { assert.match(ix.text(), /panel posted/); assert.ok(buttonsOf(panel.payload).some((b) => b.customId === 'appeal:new')); assert.match(textOf(panel.payload), /\/appeal/); });
    ix = await bot.handle(G.interaction('button', 'appeal:new', halcyon.discordId, { channel: appealRoom }));
    check('3 the button opens the appeal form', () => assert.equal(ix.modal?.custom_id, 'appeal:submit'));
    const statement = 'That alt account is my brother, we share a house. Please check the match history.';
    ix = await bot.handle(G.interaction('modal', 'appeal:submit', halcyon.discordId, { channel: appealRoom, fields: { statement, extra: '' } }));
    const halcAppeal = appealsNow().find((a) => a.discordUserId === halcyon.discordId);
    check('3 the account appeal is stored on the website', () => { assert.match(ix.text(), /Appeal sent/); assert.equal(halcAppeal.kind, 'website'); assert.equal(halcAppeal.source, 'discord'); });
    ix = await bot.handle(G.interaction('modal', 'appeal:submit', STRANGER, { channel: appealRoom, fields: { statement, extra: '' } }));
    check('3 a member in good standing is told there is nothing to appeal', () => { assert.match(ix.text(), /nothing to appeal/); assert.ok(!appealsNow().some((a) => a.discordUserId === STRANGER)); });

    // ---- 4. a Discord ban appeal from the website ----
    const appeals = lib('banAppeals.js'), security = lib('security.js');
    const cookie = 'pf_appeal=' + appeals.signIdentity(security.derivedKey('ban-appeal-identity-v1'), { discordUserId: BANNED, discordUsername: 'banned_one' });
    const sent = await web('POST', '/appeal', null, { kind: 'discord', statement: 'I posted an invite link by mistake and I am sorry, it will not happen again.', requestKey: 'w1' }, { cookie });
    const banAppeal = appealsNow().find((a) => a.discordUserId === BANNED);
    check('4 the banned person appeals on the website', () => { assert.equal(sent.status, 303); assert.equal(banAppeal.kind, 'discord'); });

    await bot.poll(); await bot.poll();
    check('4 one review card per appeal, in the review room only', () => {
      assert.equal(cardsIn(REVIEW, halcAppeal.id).length, 1); assert.equal(cardsIn(REVIEW, banAppeal.id).length, 1);
      for (const r of [APPEAL, CREATE, ...Object.values(ROOMS)]) assert.equal(cardsIn(r, banAppeal.id).length, 0);
    });
    check('4 the bot confirmed the Discord ban with its reason', () => {
      const a = appealsNow().find((x) => x.id === banAppeal.id);
      assert.equal(a.discordBan.banned, true); assert.equal(a.discordBan.reason, 'Spamming invites');
      assert.match(textOf(cardsIn(REVIEW, banAppeal.id)[0].payload), /Banned · Spamming invites/);
    });
    check('4 the log channel got the submissions', () => { assert.match(logsText(), new RegExp('Ban appeal submitted[\\s\\S]*' + banAppeal.id)); });
    await bot.poll();
    check('4 nothing is posted twice', () => { assert.equal(cardsIn(REVIEW, banAppeal.id).length, 1); assert.equal((logsText().match(new RegExp('Ban appeal submitted\\n\\*\\*' + banAppeal.id, 'g')) || []).length, 1); });

    // ---- 5. decisions from the review card ----
    const card = () => cardsIn(REVIEW, banAppeal.id)[0];
    ix = await bot.handle(G.interaction('button', 'appealreview:approve:' + banAppeal.id, STRANGER, { channel: reviewRoom, message: card() }));
    check('5 members cannot use the review buttons', () => assert.match(ix.text(), /staff access required/i));
    ix = await bot.handle(G.interaction('modal', 'appealreview:submit:approved:' + banAppeal.id, IMPOSTER, { channel: reviewRoom, fields: { reason: 'Looks fine to me.' } }));
    check('5 a Discord staff role alone cannot decide', () => { assert.match(ix.text(), /Suspend and ban/); assert.equal(appealsNow().find((a) => a.id === banAppeal.id).status, 'pending'); });
    ix = await bot.handle(G.interaction('modal', 'appealreview:submit:approved:' + banAppeal.id, HELPER.discordId, { channel: reviewRoom, fields: { reason: 'Looks fine to me.' } }));
    check('5 website staff without Suspend and ban cannot decide', () => assert.equal(appealsNow().find((a) => a.id === banAppeal.id).status, 'pending'));
    ix = await bot.handle(G.interaction('button', 'appealreview:approve:' + banAppeal.id, MOD.discordId, { channel: reviewRoom, message: card() }));
    check('5 Approve asks for a reason', () => { assert.equal(ix.modal.custom_id, 'appealreview:submit:approved:' + banAppeal.id); assert.equal(ix.modal.components[0].components[0].required, true); });
    ix = await bot.handle(G.interaction('modal', 'appealreview:submit:approved:' + banAppeal.id, MOD.discordId, { channel: reviewRoom, fields: { reason: 'First offence, apologised.' } }));
    await bot.poll(); await bot.poll();
    check('5 approval unbans the person, updates the card and logs it', () => {
      const a = appealsNow().find((x) => x.id === banAppeal.id);
      assert.equal(a.status, 'approved'); assert.equal(a.decision.via, 'discord'); assert.equal(a.unban.state, 'done');
      assert.equal(G.guild.banned.has(BANNED), false);
      assert.ok(buttonsOf(card().payload).every((b) => b.disabled), 'buttons disabled');
      assert.match(textOf(card().payload), /APPROVED by Sentinel[\s\S]*First offence, apologised\./);
      assert.match(logsText(), /Ban appeal approved[\s\S]*First offence/); assert.match(logsText(), /user unbanned/);
      assert.ok(a.notifiedAt);
    });
    ix = await bot.handle(G.interaction('modal', 'appealreview:submit:rejected:' + halcAppeal.id, MOD.discordId, { channel: reviewRoom, fields: { reason: 'The accounts played each other for Tokens.' } }));
    await bot.poll(); await bot.poll();
    check('5 a rejection keeps the block and the player gets the reason by DM', () => {
      assert.equal(readDb().users.find((u) => u.id === halcyon.id).bannedAt !== null, true);
      const dm = G.dms.filter((d) => d.to === halcyon.discordId).map((d) => textOf(d.payload)).join('\n');
      assert.match(dm, /rejected[\s\S]*The accounts played each other for Tokens\./);
    });

    // ---- 6. safety: no public fallbacks, /ban points to the appeal page ----
    G.guild.botLacksBanMembers = true;
    await web('POST', '/appeal', null, { kind: 'discord', statement: 'Another appeal while the bot lacks Ban Members permission here.', requestKey: 'w2' }, { cookie: 'pf_appeal=' + appeals.signIdentity(security.derivedKey('ban-appeal-identity-v1'), { discordUserId: '300000000000000003', discordUsername: 'third' }) });
    await bot.poll();
    check('6 without Ban Members the appeal waits (not closed as "not banned")', () => {
      const a = appealsNow().find((x) => x.discordUserId === '300000000000000003');
      assert.equal(a.status, 'pending'); assert.match(a.discordBan.error, /Missing Permissions/);
    });
    G.guild.botLacksBanMembers = false;
    ix = await bot.handle(G.interaction('command', 'ban', OWNER.discordId, { options: { user: { id: STRANGER, tag: 'stranger', send: async (p) => G.dms.push({ to: STRANGER, payload: require('./mock-guild').plain(p) }) }, reason: 'Testing' } }));
    check('6 /ban sends the appeal link before banning', () => {
      assert.ok(G.guild.banned.has(STRANGER));
      assert.match(G.dms.filter((d) => d.to === STRANGER).map((d) => textOf(d.payload)).join('\n'), new RegExp(SITE.replace(/[.]/g, '\\.') + '/appeal'));
    });
    // The moderator who banned is taken from the bot's own /ban records, so they never decide it;
    // an unban after an approved appeal is recorded, so it never names an old moderator later.
    await web('POST', '/appeal', null, { kind: 'discord', statement: 'I was banned for a joke that went too far, I understand the rule now.', requestKey: 'w3' }, { cookie: 'pf_appeal=' + appeals.signIdentity(security.derivedKey('ban-appeal-identity-v1'), { discordUserId: STRANGER, discordUsername: 'stranger' }) });
    await bot.poll();
    check('6 the ban check names the moderator who used /ban', () => assert.equal(appealsNow().find((x) => x.discordUserId === STRANGER).discordBan.bannedByDiscordId, OWNER.discordId));
    check('6 an unban after an approved appeal is recorded in the bot\'s moderation history', () => {
      const actions = JSON.parse(fs.readFileSync(path.join(BOT_DATA, 'state.json'), 'utf8')).moderationActions || [];
      assert.ok(actions.some((x) => x.type === 'unban' && x.targetUserId === BANNED && x.moderatorId === MOD.discordId));
    });

    const errs = server.log().split('\n').filter((l) => /TypeError|ReferenceError/.test(l));
    check('the website logged no errors', () => assert.deepEqual(errs, []));
    console.log('appeals e2e passed (' + checks + ' checks: setup rooms, staff-only locks, reopen room, appeal panel, review cards, ban check, decisions, unban, logs, DMs)');
  } finally {
    await harness.stopServer(server).catch(() => {});
    box.cleanup();
    fs.rmSync(BOT_DATA, { recursive: true, force: true });
  }
})().then(() => process.exit(0), (err) => { console.error(err); process.exit(1); });
