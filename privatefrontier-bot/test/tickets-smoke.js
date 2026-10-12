'use strict';
// TokenBlox Bot ticket helpers (src/tickets.js): the TokenBlox match link check, the staff-only
// permissions of the three queue rooms, and the log that stops a restart from posting the same
// website reply or queue card twice. Runs in a temporary folder; nothing in data/ is touched.
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('node:assert/strict');
const { siteHosts, validMatchLink, isTicketConversation, queueRoomOverwrites, sentLog } = require('../src/tickets');

let checks = 0;
const ok = (c, m) => { assert.ok(c, m); checks++; };
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tbx-bot-tickets-'));
try {
  // ---- Which messages sync to the website: ticket conversations only, never ordinary channels.
  for (const room of [{ isText: true, name: 'ticket-sup_abc123' }, { isText: true, name: 'resolved-sup_abc123' }, { isText: true, name: 'emergency-sup_abc123' }, { isThread: true, name: 'old ticket thread' }])
    ok(isTicketConversation(room), 'syncs: ' + JSON.stringify(room));
  for (const room of [{ isText: true, name: 'general' }, { isText: true, name: 'announcements' }, { isText: true, name: 'support-queue-system' }, { isText: true, name: 'closed-sup_abc123' }, { isText: true, name: 'my-ticket-room' }, { isText: false, name: 'ticket-voice' }, {}])
    ok(!isTicketConversation(room), 'never syncs: ' + JSON.stringify(room));

  // ---- Match links: only this site's own address and /matches/mat_…
  const SITE = 'https://tokenblox.site';
  for (const good of [
    'https://tokenblox.site/matches/mat_0123456789abcdef',
    'https://www.tokenblox.site/matches/mat_0123456789abcdef/',
    'https://TOKENBLOX.site/matches/mat_abcdef',
    '  https://tokenblox.site/matches/mat_0123456789abcdef  '
  ]) ok(validMatchLink(good, SITE), 'accepted: ' + good);
  for (const bad of [
    '', 'mat_0123456789abcdef', 'tokenblox.site/matches/mat_0123456789abcdef',
    'https://evil.example/matches/mat_0123456789abcdef',
    'https://tokenblox.site.evil.example/matches/mat_0123456789abcdef',
    'https://evil.example/?u=https://tokenblox.site/matches/mat_0123456789abcdef',
    'https://tokenblox.site/players/Vortex',
    'https://tokenblox.site/matches/mat_XYZ',
    'https://tokenblox.site/matches/mat_0123456789abcdef/report',
    'ftp://tokenblox.site/matches/mat_0123456789abcdef',
    'javascript:alert(1)//tokenblox.site/matches/mat_0123456789abcdef'
  ]) ok(!validMatchLink(bad, SITE), 'refused: ' + bad);
  // A different website address (WEBSITE_URL) is added to the accepted hosts, with and without www.
  ok(validMatchLink('https://staging.example.com/matches/mat_abcdef12', 'https://staging.example.com'), 'the configured website address counts');
  ok(validMatchLink('http://127.0.0.1:3000/matches/mat_abcdef12', 'http://127.0.0.1:3000'), 'a local website address counts');
  ok(!validMatchLink('https://staging.example.com/matches/mat_abcdef12', SITE), 'another address does not count by default');
  ok(siteHosts('https://www.example.org').has('example.org') && siteHosts('not a url').has('tokenblox.site'), 'site hosts');

  // ---- Queue rooms: @everyone cannot see them; staff, higher-ups and the bot can.
  const everyoneId = '600000000000000001', staffRoleId = '800000000000000001', higherUpsRoleId = '800000000000000002', botId = '500000000000000001';
  const list = queueRoomOverwrites({ everyoneId, staffRoleId, higherUpsRoleId, botId });
  const of = (id) => (list.find(([x]) => x === id) || [])[1];
  ok(of(everyoneId) && of(everyoneId).ViewChannel === false && Object.keys(of(everyoneId)).length === 1, '@everyone loses View Channel only');
  ok(of(staffRoleId).ViewChannel === true && of(staffRoleId).ReadMessageHistory === true, 'staff see the room');
  ok(of(higherUpsRoleId).ViewChannel === true, 'higher-ups see the room');
  ok(of(botId).ViewChannel && of(botId).SendMessages && of(botId).EmbedLinks && of(botId).ReadMessageHistory, 'the bot can post its cards');
  ok(!list.some(([, p]) => 'SendMessages' in p && p !== of(botId)), 'only the bot gets Send Messages');
  ok(list[0][0] === botId && list[list.length - 1][0] === everyoneId, 'the bot is set first and @everyone last, so the bot never locks itself out');
  ok(list.every(([id, , kind]) => kind === (id === botId ? 'member' : 'role')), 'each entry says whether it is a role or a member');
  ok(queueRoomOverwrites({ everyoneId, staffRoleId, higherUpsRoleId: staffRoleId, botId }).length === 3, 'one staff entry when both roles are the same');
  ok(queueRoomOverwrites({ everyoneId, staffRoleId: 'abc', higherUpsRoleId: null, botId }).length === 2, 'a bad role id is skipped');

  // ---- Sent log: kept across restarts, forgotten when the website acknowledged it.
  const log = sentLog(dir);
  ok(log.get('messages', 'smsg_a1') === null, 'empty at first');
  log.remember('messages', 'smsg_a1', { channelId: '700000000000000001', discordMessageId: '900000000000000001' });
  log.remember('cards', 'sup_a1', { channelId: '700000000000000002', messageId: '900000000000000002' });
  const again = sentLog(dir); // a new process after a restart
  ok(again.get('messages', 'smsg_a1').discordMessageId === '900000000000000001', 'a posted reply is remembered after a restart');
  ok(again.get('cards', 'sup_a1').messageId === '900000000000000002', 'a posted queue card is remembered after a restart');
  again.forget('messages', 'smsg_a1');
  ok(sentLog(dir).get('messages', 'smsg_a1') === null && sentLog(dir).get('cards', 'sup_a1'), 'forget removes one entry only');
  ok(!fs.existsSync(path.join(dir, 'sent.json.tmp')), 'written atomically (no temp file left)');
  // Old entries and the size limit keep the file small.
  const small = sentLog(dir, { limit: 3, maxAgeMs: 60000 });
  for (let i = 0; i < 5; i++) small.remember('messages', 'smsg_n' + i, {});
  const kept = Object.keys(JSON.parse(fs.readFileSync(path.join(dir, 'sent.json'), 'utf8')).messages);
  ok(kept.length === 3 && kept.includes('smsg_n4') && !kept.includes('smsg_n0'), 'only the newest entries are kept: ' + kept.join(','));
  const raw = JSON.parse(fs.readFileSync(path.join(dir, 'sent.json'), 'utf8'));
  raw.cards.sup_old = { at: Date.now() - 120000 }; fs.writeFileSync(path.join(dir, 'sent.json'), JSON.stringify(raw));
  small.remember('cards', 'sup_new', {});
  ok(!sentLog(dir).get('cards', 'sup_old') && sentLog(dir).get('cards', 'sup_new'), 'entries older than the limit are dropped');
  // A damaged file never stops the bot: it starts again from an empty log.
  fs.writeFileSync(path.join(dir, 'sent.json'), '{broken');
  ok(sentLog(dir).get('messages', 'x') === null, 'a damaged file reads as empty');
  sentLog(dir).remember('messages', 'smsg_after', {});
  ok(sentLog(dir).get('messages', 'smsg_after'), 'and is written again cleanly');
  console.log('bot tickets smoke ok: ' + checks + ' checks');
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
