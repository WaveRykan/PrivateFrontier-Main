'use strict';
// End to end: the real TokenBlox website (temporary folder, dummy data, Discord set to the
// test channel) and the real bot sync modules, with a mock Discord client. Covers giveaway
// announcements, direct participation, live edits, duplicates, restarts, outages, deleted
// messages and missing permissions. Nothing reaches Discord and no real data is touched.
//   node test/discord-e2e.js   (from privatefrontier-bot)
const path = require('path');
const fs = require('fs');
const assert = require('node:assert/strict');
const WEB = path.join(__dirname, '..', '..', 'privatefrontier-v2');
const harness = require(path.join(WEB, 'scripts', 'perf', 'harness.js'));
const port = harness.randomPort();
process.env.LEDGER_SECRET = 'perf-ledger-secret-' + port; // the same key the test server uses
delete process.env.NODE_ENV;
const store = require(path.join(WEB, 'lib', 'store.js'));
const G = require(path.join(WEB, 'lib', 'giveaways.js'));
const { fundBusiness } = require(path.join(WEB, 'scripts', 'helpers', 'fund.js'));
const { createAnnouncer } = require('../src/sync/announcements');
const { createInteractions, EPHEMERAL } = require('../src/sync/interactions');
const { createMockDiscord } = require('./mock-discord');

const KEY = 'perf-test-bot-key-0123456789abcdef0123';
const TEST_CHANNEL = '511111111111111111';
const quiet = { error() {}, log() {} };
let checks = 0;
const ok = (c, m) => { assert.ok(c, m); checks++; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function makeApi(p) {
  return {
    enabled: true,
    async request(pathname, options = {}) {
      const res = await fetch('http://127.0.0.1:' + p + pathname, { ...options, headers: { 'content-type': 'application/json', authorization: 'Bearer ' + KEY, ...(options.headers || {}) } });
      const text = await res.text(); let body = {}; try { body = text ? JSON.parse(text) : {}; } catch { body = { message: text }; }
      if (!res.ok) { const e = new Error(body.message || 'HTTP ' + res.status); e.status = res.status; throw e; }
      return body;
    }
  };
}

(async () => {
  const box = harness.sandbox('pf-discord-');
  let server;
  try {
    // ---- dummy data ----
    const db = store.defaultDb();
    const u = (n, extra = {}) => ({ id: 'usr_' + String(n).padStart(4, '0'), username: 'Player' + n, displayName: 'Player' + n, discordId: '92000000000' + String(n).padStart(5, '0'), createdAt: new Date().toISOString(), accountStanding: 'good', notificationPreferences: {}, connections: { roblox: { connected: true, userId: String(8000 + n), username: 'Rbx' + n } }, ...extra });
    db.users = [u(1), u(2), u(3, { connections: {} }), u(4), u(5), u(6), u(7), u(9, { username: 'Boss', isAdmin: true, staffRole: 'owner' })];
    store.normalizeDb(db);
    fundBusiness(db, 1000);
    const owner = db.users.find((x) => x.id === 'usr_0009');
    const g1 = G.create(db, owner, { title: 'Weekend drop', description: 'Three winners!', prizeTokens: 2, winners: 1, vipOnly: false, minutes: 60 }).giveaway;
    const g2 = G.create(db, owner, { title: 'Quick drop', prizeTokens: 1, winners: 1, vipOnly: false, minutes: 60 }).giveaway;
    g2.endsAt = new Date(Date.now() + 20000).toISOString(); // ends during the test
    db.settings.discord = { mode: 'test', testChannelId: TEST_CHANNEL, changedAt: new Date().toISOString(), changedBy: owner.id };
    // A US-only gift card giveaway (owner decision 3: direct Discord entry when the player's
    // location was verified on recent TokenBlox visits).
    const gs = require(path.join(WEB, 'lib', 'giftshop.js'));
    G.setPrizeTypes(db, owner, { tokens: '1', giftcard: '1' });
    const card = gs.state(db).cards[0];
    gs.confirmRegion(db, owner, card.id, 'US');
    gs.addCodes(db, owner, card.id, 'CODE-E2E-0001');
    const g3 = G.create(db, owner, { title: 'US card drop', prizeType: 'giftcard', giftCardId: card.id, winners: 1, vipOnly: false, minutes: 60 }).giveaway;
    const p5 = db.users.find((x) => x.id === 'usr_0005');
    p5.residency = { code: 'US', setAt: new Date().toISOString() };
    p5.location = { country: 'US', firstSeenAt: new Date(Date.now() - 30 * 86400000).toISOString(), lastSeenAt: new Date(Date.now() - 600000).toISOString(), robloxUserId: '8005', changes: [] };
    const session5 = require(path.join(WEB, 'lib', 'auth.js')).createSession(db, p5.id, { ip: '127.0.0.1' });
    fs.writeFileSync(box.dbFile, JSON.stringify(db));
    const env = { PF_TEST_DISCORD_EDIT_GAP_MS: '0', PF_TEST_DISCORD_LEASE_MS: '1000', PF_TEST_NO_COOLDOWNS: '1' };
    server = await harness.startServer(box.dir, port, env);
    const api = makeApi(port);
    const discord = createMockDiscord();
    const channel = discord.addChannel(TEST_CHANNEL);
    let announcer = createAnnouncer({ client: discord.client, api, log: quiet });
    const buttons = createInteractions({ api, log: quiet });
    // One bot poll: the support outbox carries the Discord block.
    const poll = async () => { const out = await api.request('/api/bot/support/outbox'); return announcer.run(out.discord); };
    const announcementOf = (gid) => discord.messagesIn(TEST_CHANNEL).filter((m) => m.components.some((r) => r.components.some((c) => c.customId === 'tbx:gw:enter:' + gid)));
    const field = (m, name) => (m.payload.embeds[0].fields.find((f) => f.name === name) || {}).value;
    const click = async (gid, userId) => { const i = discord.press('tbx:gw:enter:' + gid, userId, { channelId: TEST_CHANNEL }); await buttons.handle(i); return i; };

    // ---- 1. announcements appear once ----
    let r = await poll();
    ok(r.posted === 3, 'all three open giveaways are posted');
    ok(announcementOf(g1.id).length === 1 && announcementOf(g2.id).length === 1, 'one announcement each');
    r = await poll();
    ok(r.posted === 0 && r.edited === 0, 'a second poll posts nothing');
    const m1 = announcementOf(g1.id)[0];
    ok(field(m1, 'Participants') === '0' && /Weekend drop/.test(m1.payload.embeds[0].title), 'embed has the real data');

    // ---- 2. direct participation, privately ----
    let i = await click(g1.id, '9200000000000001');
    ok(i.deferred && i.deferred.flags === EPHEMERAL, 'replies are ephemeral');
    ok(i.reply.embeds[0].title === '🎉 You\'re entered!', 'verified player entered from Discord');
    i = await click(g1.id, '9200000000000001');
    ok(i.reply.embeds[0].title === '✅ Already participating', 'duplicate press: already participating');
    i = await click(g1.id, '9200000000000003');
    ok(i.reply.embeds[0].title === '🔗 Roblox Verification Required', 'no Roblox: verification required');
    i = await click(g1.id, '9999999999999999');
    ok(i.reply.embeds[0].title === 'TokenBlox Account Required', 'unknown Discord account');
    // Simultaneous presses by the same and another player.
    const burst = await Promise.all([1, 2, 2, 2, 2].map((n) => click(g1.id, '920000000000000' + n)));
    ok(burst.filter((x) => x.reply.embeds[0].title === '🎉 You\'re entered!').length === 1, 'concurrent presses enter player 2 exactly once');

    // ---- 2b. location-checked prize: direct entry, concurrent with the website, no duplicates ----
    const web = harness.client(port);
    const mixed = await Promise.all([
      ...[1, 2, 3, 4].map(() => click(g3.id, '9200000000000005')),
      ...[1, 2].map(() => web('POST', '/giveaways/' + g3.id + '/enter', session5, {}))
    ]);
    const live = JSON.parse(fs.readFileSync(box.dbFile, 'utf8'));
    ok(live.giveaways.find((x) => x.id === g3.id).entrantIds.filter((x) => x === 'usr_0005').length === 1, 'Discord presses and website posts at once: exactly one entry');
    ok(mixed.slice(0, 4).filter((x) => x.reply.embeds[0].title === '🎉 You\'re entered!').length <= 1, 'at most one "entered" answer');
    i = await click(g3.id, '9200000000000006');
    ok(i.reply.embeds[0].title === '📍 Complete your entry on TokenBlox' && i.reply.components[0].components[0].label === 'Complete Entry on TokenBlox', 'no verified location: private Complete Entry on TokenBlox');
    ok(!JSON.parse(fs.readFileSync(box.dbFile, 'utf8')).giveaways.find((x) => x.id === g3.id).entrantIds.includes('usr_0006'), 'and not entered');

    // ---- 3. the announcement follows the website ----
    r = await poll();
    ok(r.edited >= 1 && field(announcementOf(g1.id)[0], 'Participants') === '2', 'participant count edited');

    // ---- 4. deleted by hand: detected on the next edit and posted again ----
    await announcementOf(g1.id)[0].delete();
    await click(g1.id, '9200000000000004'); // a new entrant changes the announcement
    await poll(); // the edit finds the message gone and tells the website
    r = await poll(); // the open giveaway is posted again
    ok(r.posted === 1 && announcementOf(g1.id).length === 1 && field(announcementOf(g1.id)[0], 'Participants') === '3', 'reposted once with the live count');

    // ---- 5. two bot copies get the same post: only one announcement survives ----
    await announcementOf(g1.id)[0].delete();
    await click(g1.id, '9200000000000005');
    await poll(); // missing reported
    const out = await api.request('/api/bot/discord/outbox');
    ok(out.posts.length === 1, 'one post handed out');
    const other = createAnnouncer({ client: discord.client, api, log: quiet });
    await Promise.all([announcer.post(out.posts[0]), other.post(out.posts[0])]);
    ok(announcementOf(g1.id).length === 1, 'the duplicate copy was removed');
    ok((await api.request('/api/bot/discord/outbox')).posts.length === 0, 'nothing left to post');

    // ---- 6. crash between posting and linking: the next try finds the message ----
    await announcementOf(g1.id)[0].delete();
    await click(g1.id, '9200000000000006');
    await poll(); // missing reported
    const lost = (await api.request('/api/bot/discord/outbox')).posts[0];
    await channel.send(lost.message); // posted, then the bot "crashed" before linking
    await wait(1200); // lease expires (1 s in this test)
    r = await poll();
    ok(announcementOf(g1.id).length === 1 && r.posted === 1, 'recovered the crashed post without a duplicate');

    // ---- 7. restarts ----
    announcer = createAnnouncer({ client: discord.client, api, log: quiet }); // bot restart: no memory
    ok((await poll()).posted === 0, 'a restarted bot posts nothing new');
    await harness.stopServer(server);
    i = await click(g1.id, '9200000000000001');
    ok(i.reply.embeds[0].title === '⚠️ Temporary server error', 'website down: a clear temporary error');
    server = await harness.startServer(box.dir, port, env);
    i = await click(g1.id, '9200000000000001');
    ok(i.reply.embeds[0].title === '✅ Already participating', 'buttons keep working after both restarts');
    ok((await poll()).posted === 0 && announcementOf(g1.id).length === 1, 'no duplicate after a website restart');

    // ---- 8. missing permission: reported, backed off, then delivered ----
    await announcementOf(g1.id)[0].delete();
    await click(g1.id, '9200000000000007');
    await poll(); // missing reported
    channel.failSend = discord.apiError(50013, 'Missing Permissions');
    r = await poll();
    ok(r.posted === 0, 'post failed (no permission)');
    ok((await poll()).posted === 0, 'backing off: not retried at once');
    await wait(5600);
    ok((await poll()).posted === 1 && announcementOf(g1.id).length === 1, 'delivered after the backoff');

    // ---- 9. ended giveaway: final edit with the result ----
    const left = Date.parse(g2.endsAt) - Date.now();
    if (left > 0) await wait(left + 5500); // the server tick draws it
    await poll();
    const g2final = announcementOf(g2.id)[0];
    ok(g2final && g2final.components[0].components[0].disabled === true && /Nobody entered/.test(field(g2final, 'Winners') || ''), 'ended giveaway: button disabled, result shown');
    i = await click(g2.id, '9200000000000001');
    ok(i.reply.embeds[0].title === '⌛ Giveaway ended', 'pressing an ended giveaway explains it');
    // Private answers never contain other players' data.
    ok(!JSON.stringify(i.reply).includes('9200000000000002'), 'no other player ids in a reply');

    console.log('discord e2e passed (' + checks + ' checks)');
  } finally {
    await harness.stopServer(server).catch(() => {});
    box.cleanup();
  }
})().catch((err) => { console.error(err); process.exit(1); });
