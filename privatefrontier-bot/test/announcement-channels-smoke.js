'use strict';
// Discord Announcement Channels (owner, October 2026: #tournaments and #giveaways are announcement
// channels). Giveaway and tournament announcements post, link and edit there exactly as in a text
// channel (src/sync/announcements.js), and private tournament alert threads, which Discord does
// not allow in an announcement channel, fail with a message that names the fix
// (src/sync/alerts.js). No Discord, no website: both take a stand-in client and API.
const assert = require('node:assert/strict');
const { createAnnouncer } = require('../src/sync/announcements');
const { createAlertSender } = require('../src/sync/alerts');

const ANNOUNCEMENT = 5, TEXT = 0;
let checks = 0;
const ok = (c, m) => { assert.ok(c, m); checks++; };
const quiet = { error() {}, log() {} };

function channelOf(id, type) {
  const msgs = new Map();
  let seq = 0;
  const ch = {
    id, type, threadsMade: [],
    async send(payload) { const m = { id: id + '-' + (++seq), payload, author: { id: 'bot' }, components: [], async edit(p) { m.payload = p; m.edits = (m.edits || 0) + 1; return m; }, async delete() { msgs.delete(m.id); } }; msgs.set(m.id, m); return m; },
    messages: { async fetch(q) { if (typeof q === 'string') { const m = msgs.get(q); if (!m) throw Object.assign(new Error('Unknown Message'), { code: 10008 }); return m; } return new Map(msgs); } },
    msgs
  };
  if (type === TEXT) ch.threads = { async create(opts) { ch.threadsMade.push(opts); return { id: 'thr-' + ch.threadsMade.length, members: { async add() {} }, async send() { return { id: 'm' }; }, async delete() {} }; } };
  // discord.js gives announcement channels a thread manager too (for announcement threads only).
  if (type === ANNOUNCEMENT) ch.threads = { async create() { throw Object.assign(new Error('Cannot execute action on this channel type'), { code: 50024 }); } };
  return ch;
}

(async () => {
  const tournaments = channelOf('1559462753742102618', ANNOUNCEMENT);
  const giveaways = channelOf('1559509921131794512', ANNOUNCEMENT);
  const alerts = channelOf('1559999999999999901', TEXT);
  const channels = new Map([[tournaments.id, tournaments], [giveaways.id, giveaways], [alerts.id, alerts]]);
  const client = { user: { id: 'bot' }, channels: { async fetch(id) { const c = channels.get(id); if (!c) throw Object.assign(new Error('Unknown Channel'), { code: 10003 }); return c; } } };
  const calls = [];
  const api = { async request(path, opts) { calls.push({ path, body: JSON.parse(opts.body || '{}') }); return {}; } };

  // ---- announcements ----
  const announcer = createAnnouncer({ client, api, log: quiet });
  const embed = { embeds: [{ title: '🏆 Spring Cup', description: 'Registration open' }], components: [{ type: 1, components: [{ type: 2, style: 1, label: 'Join', custom_id: 'tbx:trn:join:trn_1' }] }] };
  let r = await announcer.post({ kind: 'tournament', id: 'trn_1', channelId: tournaments.id, token: 't1', hash: 'h1', message: embed });
  ok(r.ok && tournaments.msgs.size === 1, 'a tournament embed with buttons is posted in the announcement channel');
  ok(calls.some((c) => c.path.endsWith('/tournament/trn_1/link') && c.body.channelId === tournaments.id), 'and linked on the website');
  const results = { embeds: [{ title: '🏆 Spring Cup · Results', description: '1st: Vortex' }], components: [] };
  r = await announcer.edit({ kind: 'tournament', id: 'trn_1', channelId: tournaments.id, messageId: [...tournaments.msgs.keys()][0], hash: 'h2', final: true, message: results });
  ok(r.ok && [...tournaments.msgs.values()][0].payload.embeds[0].title.includes('Results'), 'results are edited into the same announcement');
  r = await announcer.post({ kind: 'giveaway', id: 'gw_1', channelId: giveaways.id, token: 't2', hash: 'h3', message: { embeds: [{ title: '🎁 Giveaway' }], components: [] } });
  ok(r.ok && giveaways.msgs.size === 1, 'a giveaway is posted in the giveaway announcement channel');
  r = await announcer.edit({ kind: 'giveaway', id: 'gw_1', channelId: giveaways.id, messageId: [...giveaways.msgs.keys()][0], hash: 'h4', final: false, message: { embeds: [{ title: '🎁 Giveaway · 12 entries' }], components: [] } });
  ok(r.ok, 'giveaway updates are edited in place');

  // ---- private alert threads ----
  const sender = createAlertSender({ client, api, log: quiet });
  calls.length = 0;
  r = await sender.createThread({ userId: 'usr_1', discordUserId: '900000000000000001', parentChannelId: tournaments.id, name: 'alerts-vortex' });
  const failed = calls.find((c) => c.path.endsWith('/threads/usr_1/failed'));
  ok(!r.ok && failed && failed.body.code === 'announcement_channel' && /Tournament alerts channel/.test(failed.body.message), 'an announcement channel is refused with the fix in the message');
  calls.length = 0;
  r = await sender.createThread({ userId: 'usr_1', discordUserId: '900000000000000001', parentChannelId: alerts.id, name: 'alerts-vortex' });
  ok(r.ok && alerts.threadsMade.length === 1 && alerts.threadsMade[0].type === 12 && alerts.threadsMade[0].invitable === false, 'a normal text alerts channel gets the private thread');

  console.log('announcement channels smoke passed (' + checks + ' checks)');
})().catch((err) => { console.error('announcement channels smoke FAILED:', err); process.exit(1); });
