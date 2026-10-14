'use strict';
// End to end for tournaments: the real website (temporary folder, dummy data, Discord set to a
// test channel) with the real bot modules and a mock Discord client. Announcement, Join from
// Discord, reserve offer, private alert thread setup, match alert + reminder in the thread with
// an @mention, the 15-minute self-delete (shortened here), My Tournament Match, no tournament
// DMs, and bot restarts. Nothing reaches Discord and no real data is touched.
const path = require('path');
const fs = require('fs');
const assert = require('node:assert/strict');
const WEB = path.join(__dirname, '..', '..', 'privatefrontier-v2');
const harness = require(path.join(WEB, 'scripts', 'perf', 'harness.js'));
const port = harness.randomPort();
process.env.LEDGER_SECRET = 'perf-ledger-secret-' + port;
delete process.env.NODE_ENV;
const store = require(path.join(WEB, 'lib', 'store.js'));
const T = require(path.join(WEB, 'lib', 'tournaments.js'));
const { createAnnouncer } = require('../src/sync/announcements');
const { createInteractions } = require('../src/sync/interactions');
const { createAlertSender, PRIVATE_THREAD } = require('../src/sync/alerts');
const { createMockDiscord } = require('./mock-discord');

const KEY = 'perf-test-bot-key-0123456789abcdef0123';
const CH = '511111111111111111';
const quiet = { error() {}, log() {} };
let checks = 0;
const ok = (c, m) => { assert.ok(c, m); checks++; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const api = {
  enabled: true,
  async request(p, o = {}) {
    const res = await fetch('http://127.0.0.1:' + port + p, { ...o, headers: { 'content-type': 'application/json', authorization: 'Bearer ' + KEY, ...(o.headers || {}) } });
    const text = await res.text(); let body = {}; try { body = text ? JSON.parse(text) : {}; } catch { body = { message: text }; }
    if (!res.ok) { const e = new Error(body.message || 'HTTP ' + res.status); e.status = res.status; throw e; }
    return body;
  }
};

(async () => {
  const box = harness.sandbox('pf-discord-trn-');
  let server;
  try {
    const db = store.defaultDb();
    const u = (n, extra = {}) => ({ id: 'usr_' + String(n).padStart(4, '0'), username: 'Player' + n, displayName: 'Player' + n, discordId: '93000000000' + String(n).padStart(5, '0'), createdAt: new Date().toISOString(), accountStanding: 'good', notificationPreferences: {}, connections: { roblox: { connected: true, userId: String(8100 + n), username: 'Rbx' + n } }, ...extra });
    db.users = [u(1), u(2), u(3), u(9, { username: 'Boss', isAdmin: true, staffRole: 'owner' })];
    store.normalizeDb(db);
    const t = { id: 'trn_00e2e0000001', title: 'E2E Cup', format: 'single_elimination', mode: '1v1', region: db.settings.regions[0], ruleset: 'Standard', firstTo: 3, maxEntrants: 2, prizeCents: 0, seeding: 'registration', checkInRequired: false, status: 'open', entrants: [], bracketStages: [], matchIds: [], playerIds: [], teamIds: [], createdAt: new Date().toISOString(), readyMinutes: 2, startsAt: new Date(Date.now() + 12000).toISOString() };
    T.ensureTournament(t);
    db.tournaments.push(t);
    db.settings.discord = { mode: 'test', testChannelId: CH };
    fs.writeFileSync(box.dbFile, JSON.stringify(db));
    const env = { PF_TEST_DISCORD_EDIT_GAP_MS: '0', PF_TEST_DISCORD_LEASE_MS: '1000', PF_TEST_DISCORD_ALERT_TTL_MS: '3000', PF_TEST_NO_COOLDOWNS: '1' };
    server = await harness.startServer(box.dir, port, env);

    const discord = createMockDiscord();
    const channel = discord.addChannel(CH);
    let announcer = createAnnouncer({ client: discord.client, api, log: quiet });
    let alerts = createAlertSender({ client: discord.client, api, log: quiet });
    const buttons = createInteractions({ api, log: quiet });
    const poll = async () => { const out = await api.request('/api/bot/support/outbox'); const a = await announcer.run(out.discord); const b = await alerts.run(out.discord); return { ...a, ...b, raw: out.discord }; };
    const click = async (customId, n, values) => { const i = discord.press(customId, '93000000000' + String(n).padStart(5, '0'), { channelId: CH }); if (values) i.values = values; await buttons.handle(i); return i; };
    const titleOf = (i) => i.reply.embeds[0].title;
    const announcement = () => discord.messagesIn(CH).find((m) => m.components.some((r) => r.components.some((c) => (c.customId || '').endsWith(':' + t.id))));
    const labels = (m) => m.components[0].components.map((c) => c.label);

    // 1. announcement with Join + alerts.
    let r = await poll();
    ok(r.posted === 1 && announcement() && labels(announcement()).includes('Join Tournament'), 'tournament announced with Join');
    // 2. registration through Discord.
    let i = await click('tbx:tr:join:' + t.id, 1);
    ok(titleOf(i) === '🏆 Registration Successful!', 'player 1 registered from Discord');
    i = await click('tbx:tr:join:' + t.id, 2);
    ok(titleOf(i) === '🏆 Registration Successful!', 'player 2 registered');
    i = await click('tbx:tr:join:' + t.id, 3);
    ok(titleOf(i) === 'Tournament full' && i.reply.components[0].components.some((c) => c.custom_id === 'tbx:tr:reserve:' + t.id), 'full: reserve offered');
    await poll();
    ok(/2 \/ 2/.test(announcement().payload.embeds[0].fields.find((f) => f.name === 'Players').value), 'announcement shows 2 / 2');
    // 3. private alerts setup → thread.
    i = await click('tbx:alerts:setup:' + t.id, 1);
    ok(titleOf(i) === '🔔 Setting up your private alerts', 'setup requested');
    r = await poll();
    ok(r.threads === 1, 'thread created');
    const thread = [...discord.channels.values()].find((c) => c.parentId === CH);
    ok(thread && thread.type === PRIVATE_THREAD && thread.invitable === false && thread.memberIds.has('9300000000000001') && thread.memberIds.size === 1, 'private, non-invitable thread with only the player');
    ok((await poll()).threads === 0, 'no duplicate thread');
    i = await click('tbx:alerts:setup:' + t.id, 1);
    ok(titleOf(i) === '🔔 Private alerts are on' && i.reply.components[0].components[0].url.endsWith('/' + thread.id), 'setup again links to the same thread');
    // 4. the tournament starts by itself; match alert + 2-minute reminder in the thread.
    await wait(Math.max(0, Date.parse(t.startsAt) - Date.now()) + 6000);
    // The first delivery posts the alerts but every "sent" answer is lost (website restart, 502):
    // the retry after the lease must find the bot's own copies, never post a second one.
    let loseSent = true;
    const flaky = { enabled: true, async request(p, o) { if (loseSent && /\/alerts\/[^/]+\/sent$/.test(p)) { const e = new Error('lost answer'); e.status = 502; throw e; } return api.request(p, o); } };
    const firstTry = await createAlertSender({ client: discord.client, api: flaky, log: quiet }).run((await api.request('/api/bot/support/outbox')).discord);
    ok(firstTry.alerts === 0 && thread.msgs.size >= 2, 'alerts posted but not confirmed');
    loseSent = false;
    await wait(1200); // the alert lease (1 s in this test) runs out
    r = await poll();
    const footers = [...thread.msgs.values()].map((m) => m.payload.embeds?.[0]?.footer?.text).filter(Boolean);
    ok(footers.length >= 1 && new Set(footers).size === footers.length, 'after a lost confirmation: each alert is in the thread exactly once');
    const box2 = await api.request('/api/bot/discord/outbox');
    ok(!box2.alerts.length, 'and every alert is now confirmed');
    const msgs = [...thread.msgs.values()];
    const matchAlert = msgs.find((m) => /YOUR TOURNAMENT MATCH/.test(m.payload.embeds?.[0]?.title || ''));
    ok(matchAlert && matchAlert.payload.content === '<@9300000000000001>', 'match alert in the private thread, mentioning the player');
    ok(msgs.some((m) => /REMINDER/.test(m.payload.embeds?.[0]?.title || '')), 'ready reminder (2 minutes left) in the thread');
    ok(labels(announcement()).includes('My Tournament Match') && !labels(announcement()).includes('Join Tournament'), 'announcement switched to My Tournament Match');
    // 5. My Tournament Match is private and live.
    i = await click('tbx:tr:match:' + t.id, 1);
    ok(titleOf(i) === '⚔️ YOUR TOURNAMENT MATCH' && /Selected Host/.test(i.reply.embeds[0].description) && i.deferred.flags === 64, 'private match card');
    i = await click('tbx:tr:match:' + t.id, 3);
    ok(titleOf(i) === 'Not registered', 'a non-player sees nothing private');
    // 6. no tournament DMs at all.
    const dms = await api.request('/api/bot/notifications/outbox');
    ok(!dms.notifications.some((n) => /tournament/i.test(n.title + n.message) || /\/matches\//.test(n.href)), 'no tournament notices in the DM outbox');
    // 7. alerts disappear after their lifetime (3 s in this test, 15 minutes for real).
    await wait(3500);
    r = await poll();
    ok(r.deleted >= 1 && ![...thread.msgs.values()].some((m) => m.id === matchAlert.id), 'expired alert deleted from the thread');
    // 8. bot restart: nothing is sent twice.
    announcer = createAnnouncer({ client: discord.client, api, log: quiet });
    alerts = createAlertSender({ client: discord.client, api, log: quiet });
    const before = discord.log.filter((x) => x[0] === 'send').length;
    r = await poll();
    ok(r.posted === 0 && r.alerts === 0 && discord.log.filter((x) => x[0] === 'send').length === before, 'restart: no duplicate posts or alerts');
    // 9. Test → Live. Player 2 also has alerts in the test channel; the owner switches to Live
    // while the website is down (restart in the middle), Discord first refuses the new threads,
    // then a "thread created" answer is lost; in the end each player has exactly one private
    // thread in the live tournament channel, without setting anything up again.
    const LIVE = '1559462753742102618'; // the website's default tournaments channel (lib/discord.js DEFAULT_CHANNELS)
    i = await click('tbx:alerts:setup:' + t.id, 2);
    await poll();
    const oldThreads = [...discord.channels.values()].filter((c) => c.parentId === CH && !c.deleted);
    ok(oldThreads.length === 2, 'two private threads in the test channel');
    const testThreadsMade = discord.log.filter((x) => x[0] === 'thread' && x[1] === CH).length;
    await harness.stopServer(server);
    const saved = JSON.parse(fs.readFileSync(box.dbFile, 'utf8'));
    saved.settings.discord = { ...saved.settings.discord, mode: 'live' };
    fs.writeFileSync(box.dbFile, JSON.stringify(saved));
    server = await harness.startServer(box.dir, port, { ...env, PF_TEST_DISCORD_MOVE_RETRY_MS: '300' });
    const live = discord.addChannel(LIVE);
    live.failThreads = discord.apiError(50013, 'Missing Permissions');
    r = await poll();
    ok(r.threads === 0 && r.removed === 2 && oldThreads.every((c) => c.deleted), 'Discord refused the new threads; the old test threads are removed (not left open)');

    live.failThreads = null;
    await wait(1500); // the retry wait (0.3 s) and the request lease (1 s) pass
    let lose = true;
    const lossy = { enabled: true, async request(p, o) { if (lose && /\/threads\/[^/]+\/created$/.test(p)) { const e = new Error('lost answer'); e.status = 502; throw e; } return api.request(p, o); } };
    const crashy = await createAlertSender({ client: discord.client, api: lossy, log: quiet }).run((await api.request('/api/bot/support/outbox')).discord);
    ok(crashy.threads === 0 && [...discord.channels.values()].filter((c) => c.parentId === LIVE && !c.deleted).length === 0, 'unconfirmed threads are removed, never left behind');
    lose = false;
    await wait(1200);
    alerts = createAlertSender({ client: discord.client, api, log: quiet }); // bot restart
    r = await poll();
    const liveThreads = [...discord.channels.values()].filter((c) => c.parentId === LIVE && !c.deleted);
    ok(r.threads === 2 && liveThreads.length === 2, 'one new thread per player in the live tournament channel');
    for (const th of liveThreads) {
      ok(th.type === PRIVATE_THREAD && th.invitable === false && th.memberIds.size === 1, 'live thread is private, non-invitable, with only the player');
      const welcome = [...th.msgs.values()];
      ok(welcome.length === 1 && /moved to the official tournament channel/.test(welcome[0].payload.embeds[0].description) && (welcome[0].payload.content.match(/<@/g) || []).length === 1, 'one welcome message, one mention, saying the alerts moved');
    }
    ok(new Set(liveThreads.map((c) => [...c.memberIds][0])).size === 2, 'each player has their own thread');
    ok(discord.log.filter((x) => x[0] === 'thread' && x[1] === CH).length === testThreadsMade, 'no thread made in the test channel after the switch');
    for (let k = 0; k < 3; k++) { await wait(1100); r = await poll(); ok(r.threads === 0 && r.removed === 0, 'later polls change nothing (' + (k + 1) + ')'); }
    ok(discord.messagesIn(LIVE).filter((m) => m.components.some((row) => row.components.some((c) => (c.customId || '').endsWith(':' + t.id)))).length === 1, 'the open tournament is announced once in the live channel');
    const after = JSON.parse(fs.readFileSync(box.dbFile, 'utf8'));
    const states = after.users.filter((x) => x.discordAlerts && x.discordAlerts.status === 'active');
    ok(states.length === 2 && states.every((x) => x.discordAlerts.parentId === LIVE && liveThreads.some((c) => c.id === x.discordAlerts.threadId) && !x.discordAlertsRetired), 'stored references point at the live threads; nothing left to retire');
    i = await click('tbx:alerts:setup:' + t.id, 1);
    ok(titleOf(i) === '🔔 Private alerts are on' && liveThreads.some((c) => i.reply.components[0].components[0].url.endsWith('/' + c.id)), 'the player\'s alerts button links to the new live thread');
    console.log('discord tournament e2e passed (' + checks + ' checks)');
  } finally {
    await harness.stopServer(server).catch(() => {});
    box.cleanup();
  }
})().catch((err) => { console.error(err); process.exit(1); });
