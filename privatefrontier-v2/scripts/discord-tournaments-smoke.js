'use strict';
// Tournaments in Discord and the match-system changes (docs/discord, owner decisions 1–9):
// random hosts, the announcement, private button answers (1v1, 2v2 team pick, reserves,
// check-in, My Tournament Match), private alert threads with 5/2/1-minute warnings, next-round
// alerts, opponent replacement in every format, the staff pause and the host-link alert.
// In memory only: no Discord, no network.
process.env.LEDGER_SECRET = process.env.LEDGER_SECRET || 'discord-tournaments-smoke-ledger-0123';
delete process.env.NODE_ENV;
delete process.env.DISCORD_GUILD_ID;
const assert = require('node:assert/strict');
const store = require('../lib/store');
const T = require('../lib/tournaments');
const v9 = require('../lib/v9');
const discord = require('../lib/discord');
const DT = require('../lib/discordTournaments');

let checks = 0;
const ok = (c, m) => { assert.ok(c, m); checks++; };
const iso = (ms = 0) => new Date(Date.now() + ms).toISOString();
const roblox = (n) => ({ roblox: { connected: true, userId: String(6000 + n), username: 'Rbx' + n } });
const user = (n, extra = {}) => ({ id: 'usr_' + String(n).padStart(4, '0'), username: 'P' + n, displayName: 'P' + n, discordId: '94000000000' + String(n).padStart(5, '0'), accountStanding: 'good', notificationPreferences: {}, connections: roblox(n), createdAt: iso(), ...extra });
function world(n = 8) {
  const db = store.defaultDb();
  db.users = Array.from({ length: n }, (_, i) => user(i + 1));
  db.users.push(user(99, { username: 'Owner', isAdmin: true, staffRole: 'owner' }), user(98, { username: 'Moddy', isAdmin: true, staffRole: 'mod' }), user(50, { connections: {} }));
  store.normalizeDb(db);
  db.settings.discord = { mode: 'test', testChannelId: '511111111111111111' };
  return db;
}
const U = (db, n) => db.users.find((u) => u.id === 'usr_' + String(n).padStart(4, '0'));
function cup(db, over = {}) {
  const t = { id: 'trn_' + require('crypto').randomBytes(6).toString('hex'), title: 'Discord Cup', format: 'single_elimination', mode: '1v1', region: 'EU', ruleset: 'Standard', firstTo: 3, maxEntrants: 8, prizeCents: 0, seeding: 'registration', checkInRequired: false, status: 'open', entrants: [], bracketStages: [], matchIds: [], playerIds: [], teamIds: [], createdAt: iso(), readyMinutes: 10, ...over };
  T.ensureTournament(t); db.tournaments.push(t); return t;
}
const press = (db, n, customId, values) => discord.interact(db, { discordId: typeof n === 'string' ? n : U(db, n).discordId, guildId: '1', customId, values });
const title = (r) => r.body.reply.embeds[0].title;
const desc = (r) => r.body.reply.embeds[0].description || '';
const liveOf = (db, t, uid) => DT.liveMatchFor(db, t, U(db, uid));
const expire = (db, m, readyIds) => { m.readyUserIds = readyIds; m.readyExpiresAt = iso(-1000); v9.applyDeadlines(db, m); };

// ---- 1. random host: secure 50/50, stored once, never re-picked ----
{
  const db = world(2);
  let hostA = 0;
  for (let i = 0; i < 400; i++) {
    const t = cup(db, { maxEntrants: 2 });
    T.registerEntrant(db, t, U(db, 1)); T.registerEntrant(db, t, U(db, 2));
    T.startTournament(db, t);
    const m = db.matches.find((x) => x.tournamentId === t.id);
    if (i === 0) {
      ok(m.hostUserId && [m.creatorId, m.joinerId].includes(m.hostUserId) && m.hostSelectedAt && m.hostSide, 'host stored with the match');
      const before = m.hostUserId; T.syncTournament(db, t); T.syncTournament(db, t);
      ok(m.hostUserId === before, 'never re-picked on sync');
      ok(m.creatorId === T.entrantCaptainId(db, t, t.bracketStages[0].matches[0].entrantAId), 'creator (and bracket order) unchanged');
    }
    if (m.hostSide === 'A') hostA++;
  }
  ok(hostA > 140 && hostA < 260, 'both sides get picked about equally (' + hostA + '/400 side A)');
  ok(!db.matches.filter((m) => m.source !== 'tournament').some((m) => m.hostUserId), 'normal matches have no random host');
}

// ---- 2. announcement embed and buttons follow the tournament ----
{
  const db = world(4);
  const t = cup(db, { maxEntrants: 4, description: 'Weekly cup', extraRules: ['No glitches'], prizeSplit: [] });
  let msg = DT.tournamentMessage(db, t);
  const names = (m) => m.components[0].components.map((c) => c.label);
  ok(names(msg).includes('Join Tournament') && !names(msg).includes('Check In') && names(msg).includes('View Tournament'), 'open: Join + View');
  ok(msg.embeds[0].fields.some((f) => f.name === 'Players' && f.value.startsWith('0 / 4')), 'participant count');
  ok(msg.embeds[0].fields.some((f) => f.name === 'Format' && f.value === 'Single Elimination') && msg.embeds[0].fields.some((f) => f.name === 'Rules'), 'format and rules shown');
  t.status = 'checkin';
  msg = DT.tournamentMessage(db, t);
  ok(names(msg).includes('Check In') && names(msg).includes('My Tournament Match') && !names(msg).includes('Join Tournament'), 'check-in: Check In button');
  t.status = 'cancelled'; msg = DT.tournamentMessage(db, t);
  ok(!names(msg).includes('Join Tournament') && /Cancelled/.test(msg.embeds[0].fields.find((f) => f.name === 'Status').value), 'cancelled: no Join');
  t.status = 'open';
  const box = discord.outbox(db);
  ok(box.posts.some((p) => p.kind === 'tournament' && p.id === t.id && p.channelId === '511111111111111111'), 'tournament goes to the announcement outbox');
}

// ---- 3. registration from Discord: every answer ----
{
  const db = world(6);
  const t = cup(db, { maxEntrants: 2 });
  const join = 'tbx:tr:join:' + t.id;
  ok(title(press(db, '99999999999999999', join)) === 'TokenBlox Account Required', 'unknown account');
  let r = press(db, 1, join);
  ok(title(r) === '🏆 Registration Successful!' && r.changed && /IMPORTANT/.test(desc(r)), 'registered with the IMPORTANT notice');
  ok(r.body.reply.components[0].components.some((c) => c.custom_id === 'tbx:alerts:setup:' + t.id), 'offers private alert setup');
  ok(!/enabled/i.test(desc(r).replace(/Make sure your Discord server notifications are enabled/, '')), 'never claims notifications are on');
  ok(title(press(db, 1, join)) === '✅ Already registered', 'already registered');
  U(db, 3).accountStanding = 'suspended';
  ok(title(press(db, 3, join)) === 'Account restricted', 'restricted');
  press(db, 2, join);
  r = press(db, 4, join);
  ok(title(r) === 'Tournament full' && r.body.reply.components[0].components.some((c) => c.custom_id === 'tbx:tr:reserve:' + t.id), 'full: reserve list offered');
  r = press(db, 4, 'tbx:tr:reserve:' + t.id);
  ok(title(r) === '📋 You\'re on the reserve list' && T.reserveList(t).length === 1, 'joined the reserve list');
  ok(title(press(db, 4, 'tbx:tr:reserve:' + t.id)) !== '📋 You\'re on the reserve list', 'no double reserve');
  db.settings.countries = { ...(db.settings.countries || {}) };
  t.status = 'cancelled';
  ok(title(press(db, 5, join)) === '⛔ Tournament cancelled', 'cancelled');
  t.status = 'running';
  ok(/Registration closed|Late registration/.test(title(press(db, 5, join))), 'closed');
  t.status = 'open';
  db.settings.maintenance = { tournaments: true };
  ok(title(press(db, 5, join)) === 'Temporarily unavailable', 'maintenance switch respected');
  db.settings.maintenance = {};
  // Country: residence (never the bot's address). Block tournaments in a country.
  U(db, 5).residency = { code: 'FR', setAt: iso() };
  const C = require('../lib/countries');
  const cfg = C.config ? C.config(db) : null; void cfg;
  db.settings.countryRules = db.settings.countryRules || {};
  const blocked = C.blockMessage(db, null, U(db, 5), 'tournaments');
  ok(blocked === '' || typeof blocked === 'string', 'country check runs without a request');
}

// ---- 3b. a linked Roblox account is required in Discord only while Roblox linking is switched on (as on the website) ----
{
  const pressIn = (db, n, customId) => discord.interact(db, { discordId: U(db, n).discordId, guildId: process.env.DISCORD_GUILD_ID || '1', customId });
  for (const linkingOn of [true, false]) {
    if (linkingOn) { process.env.BLOXLINK_API_KEY = 'test-only-key'; process.env.DISCORD_GUILD_ID = '600000000000000001'; }
    try {
      const db = world(2);
      const t = cup(db, { maxEntrants: 4 }), site = cup(db, { maxEntrants: 4 });
      const r = pressIn(db, 50, 'tbx:tr:join:' + t.id), web = T.registerEntrant(db, site, U(db, 50));
      if (linkingOn) {
        ok(title(r) === '🔗 Roblox Verification Required' && !t.entrants.length, 'linking on: no Roblox, no sign-up from Discord');
        ok(web.code === 'roblox' && !site.entrants.length, 'linking on: the website refuses too');
        ok(title(pressIn(db, 1, 'tbx:tr:join:' + t.id)) === '🏆 Registration Successful!', 'linking on: a linked player signs up');
      } else {
        ok(title(r) === '🏆 Registration Successful!' && t.entrants.length === 1, 'linking off: signed up from Discord without Roblox (nobody can link)');
        ok(!web.error && site.entrants.length === 1, 'linking off: the website accepts too');
      }
    } finally { delete process.env.BLOXLINK_API_KEY; delete process.env.DISCORD_GUILD_ID; }
  }
}

// ---- 4. 2v2: captain only, single team, team picker, invalid team ----
{
  const db = world(6);
  const team = (id, owner, mate) => ({ id, name: 'Team ' + id, ownerId: U(db, owner).id, memberIds: [U(db, owner).id, U(db, mate).id], roles: {}, maxMembers: 2, createdAt: iso() });
  db.teams = [team('team_a1', 1, 2), team('team_b1', 3, 4), team('team_b2', 3, 5)];
  const t = cup(db, { mode: '2v2', maxEntrants: 4 });
  const join = 'tbx:tr:join:' + t.id;
  ok(title(press(db, 2, join)) === 'Captain only', 'teammate (not captain) cannot register');
  ok(title(press(db, 1, join)) === '🏆 Registration Successful!' && t.entrants.some((e) => e.id === 'team_a1'), 'captain with one team registers directly');
  let r = press(db, 3, join);
  ok(title(r) === 'Choose your team' && r.body.reply.components[0].components[0].type === 3 && r.body.reply.components[0].components[0].options.length === 2, 'two teams: a private team picker');
  ok(title(press(db, 3, 'tbx:tr:team:' + t.id, ['team_a1'])) === 'Invalid team', 'cannot pick someone else\'s team');
  ok(title(press(db, 3, 'tbx:tr:team:' + t.id, ['team_b2'])) === '🏆 Registration Successful!', 'picked team registered');
  ok(title(press(db, 6, join)) === 'No eligible team', 'no team: Manage Teams link');
  // Check-in: both teammates.
  T.openCheckIn ? T.openCheckIn(db, t, 'usr_0099') : (t.status = 'checkin');
  t.status = 'checkin';
  r = press(db, 1, 'tbx:tr:checkin:' + t.id);
  ok(title(r) === '✅ Checked in' && /teammate/.test(desc(r)), 'first teammate checked in, waiting for the other');
  r = press(db, 2, 'tbx:tr:checkin:' + t.id);
  ok(/All set/.test(desc(r)) && t.entrants.find((e) => e.id === 'team_a1').checkedInAt, 'both teammates checked in');
}

// ---- 5. My Tournament Match: private, live data, waiting state ----
{
  const db = world(4);
  const t = cup(db, { maxEntrants: 4 });
  for (const n of [1, 2, 3, 4]) T.registerEntrant(db, t, U(db, n));
  T.startTournament(db, t);
  const m = liveOf(db, t, 1);
  let r = press(db, 1, 'tbx:tr:match:' + t.id);
  ok(title(r) === '⚔️ YOUR TOURNAMENT MATCH', 'match card');
  const d = desc(r);
  ok(/\*\*Round:\*\*/.test(d) && /\*\*Selected Host:\*\*/.test(d) && /<t:\d+:R>/.test(d) && /Not ready/.test(d), 'round, host, live countdown, my ready status');
  ok(r.body.reply.components[0].components[0].url.endsWith('/matches/' + m.id), 'Open Match Room link');
  ok(!r.body.reply.components[0].components.some((c) => c.label === 'Join Roblox Server'), 'no Roblox button before the host posts a link');
  m.hostServerUrl = 'https://www.roblox.com/share?code=abcdefgh12&type=Server';
  r = press(db, 1, 'tbx:tr:refresh:' + t.id);
  ok(r.body.reply.components[0].components.some((c) => c.label === 'Join Roblox Server'), 'Refresh shows the Roblox button once posted');
  ok(title(press(db, 50, 'tbx:tr:match:' + t.id)) === 'Not registered', 'not registered: no match info');
  const other = press(db, 3, 'tbx:tr:match:' + t.id);
  ok(!desc(other).includes(m.id) && other.body.reply.components[0].components[0].url.indexOf(m.id) === -1, 'another player never sees this match');
  // Opening links does not mark anyone ready.
  ok(!(m.readyUserIds || []).length, 'no one marked ready by viewing');
}

// ---- 6. private alerts: thread setup, match alert, 5/2/1 warnings, no duplicates ----
{
  const db = world(4);
  const t = cup(db, { maxEntrants: 2, readyMinutes: 10 });
  T.registerEntrant(db, t, U(db, 1)); T.registerEntrant(db, t, U(db, 2));
  let r = press(db, 1, 'tbx:alerts:setup:' + t.id);
  ok(title(r) === '🔔 Setting up your private alerts' && U(db, 1).discordAlerts.status === 'requested', 'setup requested');
  let box = discord.outbox(db);
  ok(box.threads.length === 1 && box.threads[0].parentChannelId === '511111111111111111' && box.threads[0].discordUserId === U(db, 1).discordId, 'thread creation handed to the bot');
  ok(discord.outbox(db).threads.length === 0, 'thread creation is leased (no duplicate rooms)');
  ok(DT.threadCreated(db, U(db, 1).id, { threadId: '622222222222222222', parentId: '511111111111111111' }).ok && U(db, 1).discordAlerts.status === 'active', 'thread recorded');
  ok(title(press(db, 1, 'tbx:alerts:setup:' + t.id)) === '🔔 Private alerts are on', 'setup again reuses the same thread');
  // A fast machine registers, opts in and gets the thread in the same millisecond: the
  // registration notice from before the opt-in must still not reach the thread.
  const reg = db.notifications.find((n) => n.userId === U(db, 1).id && /registration confirmed/i.test(n.title));
  ok(reg && U(db, 1).discordAlerts.noticeFloorId, 'the opt-in point is recorded');
  U(db, 1).discordAlerts.createdAt = reg.createdAt;
  T.startTournament(db, t);
  const m = liveOf(db, t, 1);
  DT.scanAlerts(db);
  box = discord.outbox(db);
  ok(box.alerts.length === 1 && /YOUR TOURNAMENT MATCH/.test(box.alerts[0].message.embeds[0].title) && box.alerts[0].message.content === '<@' + U(db, 1).discordId + '>', 'match-ready alert mentions the player');
  ok(/disappears <t:\d+:R>/.test(box.alerts[0].message.embeds[0].description), 'alert shows its 15-minute timer');
  ok(!box.alerts.some((a) => a.discordUserId === U(db, 2).discordId), 'players without alerts get none');
  ok(!db.discordAlerts.some((a) => a.notificationId === reg.id), 'a notice from before the opt-in is never sent, even in the same millisecond');
  DT.alertSent(db, box.alerts[0].id, { messageId: '733333333333333333', deleteAt: box.alerts[0].deleteAt });
  DT.scanAlerts(db); ok(discord.outbox(db).alerts.length === 0, 'no duplicate match alert');
  // Warnings: 4.5 min left → 5-minute warning; ready → none; deadline passed → none.
  m.readyExpiresAt = iso(4.5 * 60000); DT.scanAlerts(db);
  box = discord.outbox(db);
  ok(box.alerts.length === 1 && /REMINDER/.test(box.alerts[0].message.embeds[0].title), '5-minute warning');
  DT.alertSent(db, box.alerts[0].id, { messageId: '733333333333333334' });
  m.readyExpiresAt = iso(30000); DT.scanAlerts(db); // bot was down past the 2-minute mark
  const warns = db.discordAlerts.filter((a) => a.kind === 'warn').map((a) => a.minutes);
  ok(warns.includes(1) && !warns.includes(2), 'after an outage only the newest warning is created');
  m.readyUserIds = [U(db, 1).id];
  ok(discord.outbox(db).alerts.length === 0 && db.discordAlerts.find((a) => a.minutes === 1).status === 'dropped', 'no warning for a player who is ready');
  m.readyUserIds = []; m.readyExpiresAt = iso(-1000);
  DT.scanAlerts(db);
  ok(!db.discordAlerts.some((a) => a.status === 'pending' && a.kind === 'warn'), 'no expired warnings');
  // Deleting after 15 minutes.
  const sent = db.discordAlerts.find((a) => a.messageId === '733333333333333333');
  sent.deleteAt = iso(-1);
  box = discord.outbox(db);
  ok(box.alertDeletes.some((d) => d.messageId === '733333333333333333'), 'expired alert handed out for deletion');
  DT.alertDeleted(db, sent.id);
  ok(!discord.outbox(db).alertDeletes.some((d) => d.messageId === '733333333333333333'), 'deleted once');
  // Thread deleted by hand: forgotten; the player can set it up again.
  store.notify(db, U(db, 1).id, 'tournament', 'Tournament delayed', 'Staff moved the start.', '/tournaments/' + t.id); DT.scanAlerts(db);
  const pend = discord.outbox(db).alerts[0];
  ok(pend && /Tournament delayed/.test(pend.message.embeds[0].title), 'tournament notices go to the thread (not DMs)');
  DT.alertFailed(db, pend.id, { code: '10003', message: 'Unknown Channel' });
  ok(U(db, 1).discordAlerts.status === 'missing', 'missing thread detected');
  ok(title(press(db, 1, 'tbx:alerts:setup:' + t.id)) === '🔔 Setting up your private alerts', 'can set up again');
  // Turning alerts off.
  DT.threadCreated(db, U(db, 1).id, { threadId: '622222222222222223' });
  press(db, 1, 'tbx:alerts:off:' + t.id);
  ok(discord.outbox(db).threadDeletes.some((d) => d.threadId === '622222222222222223'), 'thread removal handed to the bot');
  DT.threadDeleted(db, U(db, 1).id);
  ok(U(db, 1).discordAlerts.status === 'off', 'alerts off');
  // Discord off: no alerts at all.
  db.settings.discord.mode = 'off';
  ok(!DT.scanAlerts(db) && discord.outbox(db).alerts.length === 0, 'Discord off: nothing');
}

// ---- 7. replacement: single elimination with a reserve ----
{
  const db = world(6);
  const t = cup(db, { maxEntrants: 4 });
  for (const n of [1, 2, 3, 4]) T.registerEntrant(db, t, U(db, n));
  ok(T.joinReserve(db, t, U(db, 5)).position === 1, 'reserve #1');
  T.startTournament(db, t);
  const node = t.bracketStages[0].matches.find((x) => x.matchId);
  const old = db.matches.find((x) => x.id === node.matchId);
  const keep = node.entrantAId, missing = node.entrantBId;
  expire(db, old, [keep]);
  T.syncTournament(db, t);
  const fresh = db.matches.find((x) => x.id === node.matchId);
  ok(fresh && fresh.id !== old.id && fresh.status === 'ready', 'a new match with a new deadline');
  ok([node.entrantAId, node.entrantBId].includes(U(db, 5).id) && node.entrantAId === keep, 'reserve took the missing slot, ready player stays');
  ok(T.entrantRecord(t, missing).status === 'no_show', 'the missing player is out');
  ok(fresh.hostUserId && fresh.replacesMatchId === old.id && (node.replacedMatchIds || []).includes(old.id), 'random host and history kept');
  ok(old.status === 'cancelled', 'old match stays cancelled (not rewritten)');
  ok(db.notifications.some((n) => n.userId === U(db, 5).id && n.title === 'You are in!'), 'reserve told');
  // Second no-show in round 1 with no reserve left: the pairing waits for staff with no time
  // limit (owner decision, final). Nothing is decided automatically.
  const node2 = t.bracketStages[0].matches.find((x) => x.matchId && x.id !== node.id);
  const m2 = db.matches.find((x) => x.id === node2.matchId);
  expire(db, m2, [T.entrantPlayerIds(db, t, node2.entrantAId)[0]]);
  T.syncTournament(db, t);
  ok(node2.status === 'staff_review' && !node2.winnerEntrantId && node2.reviewForfeitWinnerId === node2.entrantAId && !node2.reviewUntil, 'no reserve: waiting for staff, no deadline');
  ok(t.needsAdmin === true, 'the tournament shows that it needs staff');
  const staffNotes = () => db.notifications.filter((n) => n.userId === U(db, 99).id && n.type === 'tournament_staff' && n.title === 'No-show needs a decision').length;
  ok(staffNotes() === 1, 'staff alerted once');
  ok(db.notifications.some((n) => T.entrantPlayerIds(db, t, node2.entrantAId).includes(n.userId) && n.title === 'Waiting for staff'), 'the ready player is told it waits for staff');
  // Long review: hours later (and an old 5-minute deadline from before the change) still nothing.
  node2.reviewOpenedAt = iso(-6 * 3600000); node2.reviewUntil = iso(-6 * 3600000);
  const matchesBefore = db.matches.length;
  for (let i = 0; i < 5; i++) T.syncTournament(db, t);
  ok(node2.status === 'staff_review' && !node2.winnerEntrantId && node2.matchId === m2.id && db.matches.length === matchesBefore, 'hours later: no winner, no new match, no restarted deadline');
  ok(staffNotes() === 1 && t.needsAdmin === true, 'no repeated staff alerts; still flagged');
  // Restart: the saved data reloaded behaves the same.
  const reloaded = JSON.parse(JSON.stringify(db)); store.normalizeDb(reloaded);
  const t2 = reloaded.tournaments.find((x) => x.id === t.id), n2 = t2.bracketStages[0].matches.find((x) => x.id === node2.id);
  T.syncTournament(reloaded, t2); T.syncTournament(reloaded, t2);
  ok(n2.status === 'staff_review' && !n2.winnerEntrantId, 'after a restart the pairing still waits for staff');
  // Other matches go on meanwhile (bracket integrity): the first pairing's new match finishes.
  const otherNode = t.bracketStages[0].matches.find((x) => x.id === node.id);
  const otherMatch = db.matches.find((x) => x.id === otherNode.matchId);
  Object.assign(otherMatch, { status: 'settled', winnerId: T.entrantCaptainId(db, t, otherNode.entrantAId), settledAt: iso() });
  T.syncTournament(db, t);
  ok(otherNode.winnerEntrantId === otherNode.entrantAId && node2.status === 'staff_review', 'other results are recorded while the review waits');
  // Staff decide (the tournament page's Record result); a second decision is refused.
  const html = require('../lib/tournamenthtml').tournamentDetailPage(db, U(db, 99), t);
  ok(/Awaiting staff review/.test(html) && html.includes('/bracket/' + node2.id + '/winner'), 'the staff page shows the pending case and its decision form');
  ok(T.forceBracketWinner(db, t, node2.id, node2.entrantAId, 'no', U(db, 99).id).error, 'a reason is required');
  ok(T.forceBracketWinner(db, t, node2.id, node2.entrantAId, 'Opponent did not show up', U(db, 99).id).ok !== false && node2.winnerEntrantId === node2.entrantAId, 'staff decision recorded');
  ok(/already has a winner/.test(T.forceBracketWinner(db, t, node2.id, node2.entrantBId, 'Changed my mind', U(db, 98).id).error || ''), 'a second, concurrent decision is refused');
  T.syncTournament(db, t);
  ok(node2.winnerEntrantId === node2.entrantAId && db.auditLog.some((a) => a.action === 'tournament_bracket_force_result' && a.targetId === t.id), 'the decision stays and is audited');
}

// ---- 8. replacement: double elimination uses this stage's bye holder ----
{
  const db = world(3);
  const t = cup(db, { format: 'double_elimination', maxEntrants: 4 });
  for (const n of [1, 2, 3]) T.registerEntrant(db, t, U(db, n));
  T.startTournament(db, t);
  const stage = t.bracketStages[0];
  const bye = stage.matches.find((x) => x.status === 'bye');
  const node = stage.matches.find((x) => x.matchId);
  const old = db.matches.find((x) => x.id === node.matchId);
  const byeHolder = bye.entrantAId;
  expire(db, old, T.entrantPlayerIds(db, t, node.entrantAId));
  T.syncTournament(db, t);
  ok(bye.status === 'void' && !bye.winnerEntrantId, 'the bye is no longer used');
  ok(node.entrantBId === byeHolder && db.matches.find((x) => x.id === node.matchId).status === 'ready', 'bye holder plays the ready side');
}

// ---- 9. replacement: Swiss uses this round's bye holder and removes the bye points ----
{
  const db = world(3);
  const t = cup(db, { format: 'swiss', maxEntrants: 4, swissRounds: 2, pointsPerWin: 3 });
  for (const n of [1, 2, 3]) T.registerEntrant(db, t, U(db, n));
  T.startTournament(db, t);
  const stage = t.bracketStages[t.bracketStages.length - 1];
  const byeId = stage.byeEntrantId;
  ok(byeId && T.entrantRecord(t, byeId).points === 3, 'bye gave points');
  const node = stage.matches.find((x) => x.matchId);
  const old = db.matches.find((x) => x.id === node.matchId);
  expire(db, old, T.entrantPlayerIds(db, t, node.entrantAId));
  T.syncTournament(db, t);
  ok(stage.byeUsedAt && T.entrantRecord(t, byeId).points === 0 && node.entrantBId === byeId, 'bye holder plays instead; bye points removed');
}

// ---- 10. no replacement in round robin; ladder re-queues the ready side ----
{
  const db = world(4);
  const t = cup(db, { format: 'round_robin', maxEntrants: 4 });
  for (const n of [1, 2, 3, 4]) T.registerEntrant(db, t, U(db, n));
  T.startTournament(db, t);
  const node = t.bracketStages[0].matches.find((x) => x.matchId);
  expire(db, db.matches.find((x) => x.id === node.matchId), T.entrantPlayerIds(db, t, node.entrantAId));
  T.syncTournament(db, t);
  ok(node.status === 'staff_review', 'round robin never replaces: staff decide (then forfeit)');

  const db2 = world(4);
  const lad = cup(db2, { format: 'most_wins', maxEntrants: 4, openDurationMinutes: 60 });
  for (const n of [1, 2, 3, 4]) T.registerEntrant(db2, lad, U(db2, n));
  T.startTournament(db2, lad);
  T.queueLadderEntrant(db2, lad, U(db2, 1)); T.queueLadderEntrant(db2, lad, U(db2, 2));
  T.queueLadderEntrant(db2, lad, U(db2, 3));
  const ln = lad.ladderMatches[0];
  const lm = db2.matches.find((x) => x.id === ln.matchId);
  const keep = ln.entrantAId, gone = ln.entrantBId;
  expire(db2, lm, T.entrantPlayerIds(db2, lad, keep));
  T.syncTournament(db2, lad);
  ok(T.entrantRecord(lad, gone).status === 'no_show', 'ladder: the missing player is out');
  const next = lad.ladderMatches.find((x) => x !== ln && [x.entrantAId, x.entrantBId].includes(keep));
  ok(next && db2.matches.find((x) => x.id === next.matchId).status === 'ready', 'ladder: the ready player is paired again at once');
}

// ---- 11. host link: only the picked host, staff alerted after 7 minutes ----
{
  const db = world(2);
  const t = cup(db, { maxEntrants: 2 });
  T.registerEntrant(db, t, U(db, 1)); T.registerEntrant(db, t, U(db, 2));
  T.startTournament(db, t);
  const m = liveOf(db, t, 1);
  ok(!T.hostLinkWatch(db), 'no alert right away');
  m.hostSelectedAt = iso(-6.5 * 60000);
  ok(!T.hostLinkWatch(db), 'no alert before 7 minutes');
  m.hostSelectedAt = iso(-7.5 * 60000);
  const before = { host: m.hostUserId, side: m.hostSide, deadline: m.readyExpiresAt, status: m.status, creator: m.creatorId, joiner: m.joinerId, matches: db.matches.length, node: JSON.stringify(t.bracketStages[0].matches) };
  ok(T.hostLinkWatch(db) && db.notifications.some((n) => n.type === 'tournament_staff' && n.title === 'Host link missing'), 'staff alerted after 7 minutes');
  ok(!T.hostLinkWatch(db), 'alerted once');
  for (let i = 0; i < 3; i++) { T.syncTournament(db, t); T.hostLinkWatch(db); }
  ok(m.hostUserId === before.host && m.hostSide === before.side, 'host kept: no transfer to the other side, no re-roll');
  ok(m.readyExpiresAt === before.deadline && m.status === before.status, 'the official match timer is not restarted');
  ok(m.creatorId === before.creator && m.joinerId === before.joiner && db.matches.length === before.matches && JSON.stringify(t.bracketStages[0].matches) === before.node, 'bracket order and match unchanged');
  ok(!db.notifications.some((n) => n.title === 'Host link missing' && n.type !== 'tournament_staff'), 'only staff get the missing-link alert');
}

// ---- 12. 2v2 random host: one team picked at random, that team's captain hosts, stable ----
{
  const db = world(4);
  const team = (id, owner, mate) => ({ id, name: 'Team ' + id, ownerId: U(db, owner).id, memberIds: [U(db, owner).id, U(db, mate).id], roles: {}, maxMembers: 2, createdAt: iso() });
  db.teams = [team('team_h1', 1, 2), team('team_h2', 3, 4)];
  const sides = { A: 0, B: 0 };
  for (let i = 0; i < 60; i++) {
    const t = cup(db, { mode: '2v2', maxEntrants: 2 });
    T.registerEntrant(db, t, U(db, 1), 'team_h1'); T.registerEntrant(db, t, U(db, 3), 'team_h2');
    if (i === 0) ok(t.entrants.map((e) => e.id).join() === 'team_h1,team_h2', 'both teams registered');
    T.startTournament(db, t);
    const m = db.matches.find((x) => x.tournamentId === t.id);
    const node = t.bracketStages[0].matches.find((x) => x.matchId === m.id);
    const captainOf = (entrantId) => T.entrantCaptainId(db, t, entrantId);
    const expected = captainOf(m.hostSide === 'A' ? node.entrantAId : node.entrantBId);
    if (i === 0) {
      ok(m.hostUserId === expected && [U(db, 1).id, U(db, 3).id].includes(m.hostUserId), 'the picked team\'s captain (designated host) hosts');
      ok(![U(db, 2).id, U(db, 4).id].includes(m.hostUserId), 'never a non-captain teammate');
      const h = m.hostUserId; T.syncTournament(db, t); ok(m.hostUserId === h, 'stable for the match');
    }
    sides[m.hostSide]++;
  }
  ok(sides.A > 10 && sides.B > 10, '2v2: both teams get picked (' + sides.A + '/' + sides.B + ')');
}

// ---- 13. alert threads: turned off during setup, set up again during a delete ----
{
  const db = world(3);
  const t = cup(db, { maxEntrants: 4 });
  const P = '511111111111111111';
  // Turned off while the bot is still making the thread: the late thread is refused (the bot
  // deletes it) and alerts stay off.
  press(db, 1, 'tbx:alerts:setup:' + t.id);
  ok(discord.outbox(db).threads.length === 1, 'thread creation handed out');
  press(db, 1, 'tbx:alerts:off:' + t.id);
  ok(U(db, 1).discordAlerts.status === 'off', 'turned off before the thread exists');
  const late = DT.threadCreated(db, U(db, 1).id, { threadId: '622222222222220001', parentId: P });
  ok(late.status === 409 && U(db, 1).discordAlerts.status === 'off', 'a late thread is refused; alerts stay off');
  ok(DT.threadFailed(db, U(db, 1).id, { code: '409', message: 'deleted' }).ignored && U(db, 1).discordAlerts.status === 'off', 'the bot reporting the removal changes nothing');
  // Turned off, then set up again before the bot deleted the thread: the same thread is kept.
  press(db, 2, 'tbx:alerts:setup:' + t.id); discord.outbox(db);
  DT.threadCreated(db, U(db, 2).id, { threadId: '622222222222220002', parentId: P });
  press(db, 2, 'tbx:alerts:off:' + t.id);
  ok(discord.outbox(db).threadDeletes.length === 1, 'thread delete handed out');
  ok(discord.outbox(db).threadDeletes.length === 0, 'thread delete is leased (a failing delete is not retried every poll)');
  const again = press(db, 2, 'tbx:alerts:setup:' + t.id);
  ok(title(again) === '🔔 Private alerts are on' && U(db, 2).discordAlerts.status === 'active' && U(db, 2).discordAlerts.threadId === '622222222222220002', 'set up again during a pending delete: the same thread is kept');
  ok(DT.threadDeleted(db, U(db, 2).id, { threadId: '622222222222229999' }).ignored, 'a report about an older thread is ignored');
  ok(DT.threadDeleted(db, U(db, 2).id, { threadId: '622222222222220002' }).recreate && U(db, 2).discordAlerts.status === 'requested' && !U(db, 2).discordAlerts.threadId, 'the delete went through anyway: a fresh thread is requested, never two');
}

// ---- 14. alerts after a replacement, next round and completion; the alert id is in the footer ----
{
  const db = world(5);
  const P = '511111111111111111';
  const optIn = (n, th) => { press(db, n, 'tbx:alerts:setup:' + 'trn_0'); discord.outbox(db); DT.threadCreated(db, U(db, n).id, { threadId: th, parentId: P }); };
  // Replacement: one alert each for the ready player and the promoted reserve.
  const t = cup(db, { maxEntrants: 2, readyMinutes: 10 });
  T.registerEntrant(db, t, U(db, 1)); T.registerEntrant(db, t, U(db, 2));
  T.joinReserve(db, t, U(db, 3));
  optIn(1, '622222222222230001'); optIn(3, '622222222222230003');
  T.startTournament(db, t);
  DT.scanAlerts(db);
  let box = discord.outbox(db);
  for (const a of box.alerts) DT.alertSent(db, a.id, { messageId: '7333333333' + a.id.slice(-8).replace(/[^0-9]/g, '1').padEnd(8, '1') });
  ok(box.alerts.length >= 1 && box.alerts.every((a) => a.message.embeds[0].footer.text.endsWith(' · ' + a.id)), 'each alert carries its id in the footer');
  const node = t.bracketStages[0].matches.find((x) => x.matchId);
  const old = db.matches.find((x) => x.id === node.matchId);
  const keepId = U(db, 1).id;
  expire(db, old, [keepId]);
  T.syncTournament(db, t);
  const fresh = db.matches.find((x) => x.id === node.matchId);
  ok(fresh && fresh.id !== old.id && [node.entrantAId, node.entrantBId].includes(U(db, 3).id), 'reserve replaced the no-show');
  DT.scanAlerts(db);
  box = discord.outbox(db);
  const forUser = (n) => box.alerts.filter((a) => a.discordUserId === U(db, n).discordId);
  ok(forUser(1).length === 1 && /NEW OPPONENT/.test(forUser(1)[0].message.embeds[0].title), 'ready player: exactly one alert (new opponent), no repeated notice');
  ok(forUser(3).length === 1 && /NEW OPPONENT|YOUR TOURNAMENT MATCH/.test(forUser(3)[0].message.embeds[0].title), 'promoted reserve: exactly one alert');
  ok(!db.discordAlerts.some((a) => a.matchId === old.id && a.status === 'pending'), 'no pending alert for the replaced match');
  for (const a of box.alerts) DT.alertSent(db, a.id, { messageId: '7444444444' + String(Math.floor(Math.random() * 1e8)).padStart(8, '0') });
  // The final is played: completion and result reach the thread.
  Object.assign(fresh, { status: 'settled', winnerId: keepId, settledAt: iso() });
  T.syncTournament(db, t);
  ok(t.status === 'completed', 'tournament completed');
  DT.scanAlerts(db);
  box = discord.outbox(db);
  ok(forUser(1).some((a) => /completed|won|champion/i.test(a.message.embeds[0].title + ' ' + (a.message.embeds[0].description || ''))), 'completion and result alert in the player\'s thread');
  ok(box.alerts.every((a) => a.message.content === '<@' + (db.users.find((u) => u.discordId === a.discordUserId) || {}).discordId + '>'), 'each alert mentions only its own player');
  // Next round: a 4-player bracket moves to the final.
  const db2 = world(4);
  const t2 = cup(db2, { maxEntrants: 4, readyMinutes: 10 });
  for (const n of [1, 2, 3, 4]) T.registerEntrant(db2, t2, U(db2, n));
  press(db2, 1, 'tbx:alerts:setup:trn_0'); discord.outbox(db2); DT.threadCreated(db2, U(db2, 1).id, { threadId: '622222222222240001', parentId: P });
  T.startTournament(db2, t2);
  DT.scanAlerts(db2); for (const a of discord.outbox(db2).alerts) DT.alertSent(db2, a.id, { messageId: '7555555555' + String(Math.floor(Math.random() * 1e8)).padStart(8, '0') });
  for (const n of t2.bracketStages[0].matches.filter((x) => x.matchId)) {
    const m = db2.matches.find((x) => x.id === n.matchId);
    Object.assign(m, { status: 'settled', winnerId: T.entrantCaptainId(db2, t2, n.entrantAId), settledAt: iso() });
  }
  T.syncTournament(db2, t2);
  DT.scanAlerts(db2);
  const next = discord.outbox(db2).alerts.filter((a) => a.discordUserId === U(db2, 1).discordId);
  const inFinal = db2.matches.some((m) => m.tournamentId === t2.id && !['settled', 'cancelled'].includes(m.status) && [m.creatorId, m.joinerId].includes(U(db2, 1).id));
  const matchAlerts = next.filter((a) => /YOUR TOURNAMENT MATCH/.test(a.message.embeds[0].title));
  ok(inFinal && matchAlerts.length === 1 && /\*\*Round:\*\* Final/.test(matchAlerts[0].message.embeds[0].description), 'next round: exactly one new match alert, for the final');
  ok(next.some((a) => /match won/i.test(a.message.embeds[0].title)) && next.length === 2, 'plus the result of the previous match, nothing else');
}

// ---- 15. live channel and Roblox private-server links ----
{
  const db = world(2);
  const owner = U(db, 99);
  ok(discord.saveSettings(db, owner, { mode: 'live' }).ok, 'owner switches to live (in memory only)');
  const t = cup(db, { maxEntrants: 2 });
  const post = discord.outbox(db).posts.find((p) => p.kind === 'tournament' && p.id === t.id);
  ok(post && post.channelId === discord.DEFAULT_CHANNELS.tournaments, 'live tournament announcements go to the tournaments channel (' + discord.DEFAULT_CHANNELS.tournaments + ')');
  const gw = discord.outbox(db).posts.find((p) => p.kind === 'giveaway');
  ok(!gw || gw.channelId === discord.DEFAULT_CHANNELS.giveaways, 'live giveaway announcements go to the giveaways channel (' + discord.DEFAULT_CHANNELS.giveaways + ')');
  // Host links (full cases in scripts/roblox-links-smoke.js): the game's Roblox identity is
  // confirmed by Roblox first; share links are never accepted for tournaments.
  const rg = require('../lib/robloxGames');
  const game = db.settings.games.find((g) => g.id === 'frontier');
  rg.setIdentity(game, { universeId: '777', placeIds: ['123456'] });
  const url = (v) => v9._test.tournamentServerUrl(db, { gameId: 'frontier' }, v);
  ok(url('https://www.roblox.com/games/123456/Frontier?privateServerLinkCode=ABCDEFGH1234').code === 'pending', 'nothing is accepted until Roblox confirmed the game');
  game.robloxCheck = { status: 'verified', key: rg.identity(game).key, name: 'Frontier', rootPlaceId: '123456', places: { 123456: { status: 'verified', universeId: '777' } }, checkedAt: iso() };
  ok(url('https://www.roblox.com/games/123456/Frontier?privateServerLinkCode=ABCDEFGH1234').url, 'private server link for the confirmed game accepted');
  ok(url('https://www.roblox.com/share?code=abcdefgh12&type=Server').code === 'share', 'share links are refused for tournaments');
  ok(/different Roblox game/.test(url('https://www.roblox.com/games/999/Other?privateServerLinkCode=ABCDEFGH1234').error || ''), 'another game\'s private server refused');
  ok(url('https://www.roblox.com/games/123456/Frontier').error, 'a public game link is refused');
  ok(url('http://www.roblox.com/games/123456?privateServerLinkCode=ABCDEFGH1234').error && url('https://evil.example/games/123456?privateServerLinkCode=ABCDEFGH1234').error, 'non-https and other sites refused');
}

// ---- 15b. Banned or suspended players can't join or check in from Discord (same rule as the website) ----
{
  const db = world(4);
  const t = cup(db, { maxEntrants: 4 });
  U(db, 1).bannedAt = iso(); U(db, 2).accountStanding = 'suspended'; U(db, 2).standingExpiresAt = iso(3600000);
  ok(title(press(db, 1, 'tbx:tr:join:' + t.id)) === 'Account restricted' && !t.entrants.length, 'a banned player cannot register from Discord');
  ok(title(press(db, 2, 'tbx:tr:join:' + t.id)) === 'Account restricted', 'a suspended player cannot register from Discord');
  U(db, 2).standingExpiresAt = iso(-1000);
  ok(title(press(db, 2, 'tbx:tr:join:' + t.id)) === '🏆 Registration Successful!', 'once the suspension has ended they can');
  T.registerEntrant(db, t, U(db, 3));
  t.checkInRequired = true; T.openCheckIn && T.openCheckIn(db, t, U(db, 99).id);
  U(db, 3).accountStanding = 'suspended'; delete U(db, 3).standingExpiresAt;
  ok(title(press(db, 3, 'tbx:tr:checkin:' + t.id)) === 'Account restricted' && !t.entrants.find((e) => e.id === U(db, 3).id)?.checkedInAt, 'a player suspended after registering cannot check in from Discord');
}

// ---- 16. Test → Live: private alert threads move to the live tournament channel by themselves ----
{
  const db = world(6);
  const owner = U(db, 99);
  const TEST = '511111111111111111', LIVE = discord.DEFAULT_CHANNELS.tournaments;
  const optIn = (n, th) => { press(db, n, 'tbx:alerts:setup:trn_0'); discord.outbox(db); return DT.threadCreated(db, U(db, n).id, { threadId: th, parentId: TEST }); };
  for (const n of [1, 2, 3, 4]) optIn(n, '6333333333333300' + String(n).padStart(2, '0'));
  press(db, 4, 'tbx:alerts:off:trn_0'); // player 4 turned alerts off (delete pending)
  const box00 = discord.outbox(db);
  ok(box00.threads.length === 0, 'test mode: threads stay where they are');
  ok(box00.threadDeletes.some((d) => d.threadId === '633333333333330004'), 'a player who turned alerts off has their thread removed as usual');
  // A notice for player 1 that was already delivered in the test thread, and one still waiting.
  store.notify(db, U(db, 1).id, 'tournament', 'Check-in open', 'Check in now.', '/tournaments/trn_0');
  DT.scanAlerts(db);
  const box0 = DT.outboxPart(db);
  const sentBefore = box0.alerts.find((a) => a.discordUserId === U(db, 1).discordId);
  DT.alertSent(db, sentBefore.id, { messageId: '7333333333333301', deleteAt: iso(60000) });
  store.notify(db, U(db, 1).id, 'tournament', 'Starting soon', 'Starts in 5 minutes.', '/tournaments/trn_0');
  DT.scanAlerts(db);
  const waiting = db.discordAlerts.find((a) => a.userId === U(db, 1).id && a.status === 'pending');
  ok(waiting, 'a second notice is waiting to be sent');
  // The owner switches to Live.
  ok(discord.saveSettings(db, owner, { mode: 'live', testChannelId: TEST }).ok, 'owner switches to Live (in memory only)');
  const box1 = DT.outboxPart(db);
  const moving = box1.threads.filter((x) => x.moved);
  ok(moving.length === 3 && moving.every((x) => x.parentChannelId === LIVE), 'every working test thread is recreated in ' + LIVE + ' (no setup needed)');
  ok(box1.threadDeletes.filter((d) => /moved/.test(d.reason || '')).length === 3, 'the three old test threads are handed out for deletion');
  ok(!box1.threads.some((x) => x.userId === U(db, 4).id), 'no live thread for a player who turned alerts off');
  ok(!box1.alerts.some((a) => a.id === waiting.id) && db.discordAlerts.find((a) => a.id === waiting.id).status === 'pending', 'the waiting alert is held during the move, not dropped');
  ok(DT.outboxPart(db).threads.length === 0, 'thread creation is leased: no duplicate request');
  // Player 1: the new thread is confirmed; the held notice goes there once, the delivered one never again.
  ok(DT.threadCreated(db, U(db, 1).id, { threadId: '644444444444440001', parentId: LIVE }).ok, 'new thread confirmed');
  const a1 = U(db, 1).discordAlerts;
  ok(a1.status === 'active' && a1.threadId === '644444444444440001' && a1.parentId === LIVE && a1.movedFrom === TEST, 'stored thread reference updated to the live thread');
  DT.scanAlerts(db);
  const box2 = DT.outboxPart(db);
  const mine = box2.alerts.filter((a) => a.discordUserId === U(db, 1).discordId);
  ok(mine.length === 1 && mine[0].id === waiting.id && mine[0].threadId === '644444444444440001', 'the held notice is delivered once, in the new thread');
  ok(!db.discordAlerts.some((a) => a.userId === U(db, 1).id && a.id !== sentBefore.id && a.notificationId === sentBefore.notificationId), 'the notice already delivered in the test thread is not sent again');
  // Old thread removed: the bot reports it; the active live thread is untouched.
  ok(DT.threadDeleted(db, U(db, 1).id, { threadId: '633333333333330001' }).retired && U(db, 1).discordAlerts.threadId === '644444444444440001' && !U(db, 1).discordAlertsRetired, 'retired test thread forgotten; live thread kept');
  ok(db.discordAlerts.find((a) => a.id === sentBefore.id).deletedAt, 'its old alert message is not deleted again later');
  // Player 2: Discord refuses (missing permission) → retried by itself, never "set up again".
  ok(DT.threadFailed(db, U(db, 2).id, { code: '50013', message: 'Missing Permissions' }).retry && U(db, 2).discordAlerts.status === 'requested' && U(db, 2).discordAlerts.retryAt, 'a failed move is retried later');
  ok(!DT.outboxPart(db).threads.some((x) => x.userId === U(db, 2).id), 'not before the retry time');
  U(db, 2).discordAlerts.retryAt = iso(-1);
  ok(DT.outboxPart(db).threads.some((x) => x.userId === U(db, 2).id && x.moved), 'retried after the wait, still as a move');
  for (let k = 0; k < 7; k++) { DT.threadFailed(db, U(db, 2).id, { code: '50013', message: 'Missing Permissions' }); U(db, 2).discordAlerts.retryAt = iso(-1); U(db, 2).discordAlerts.leaseUntil = null; }
  ok(U(db, 2).discordAlerts.status === 'failed' && db.auditLog.some((e) => e.action === 'discord_alerts_move_failed' && e.targetId === U(db, 2).id), 'after 8 refusals it stops and is logged for staff');
  // Player 3: turns alerts off during the move: the late live thread is refused, the old one still goes.
  press(db, 3, 'tbx:alerts:off:trn_0');
  ok(DT.threadCreated(db, U(db, 3).id, { threadId: '644444444444440003', parentId: LIVE }).status === 409, 'a live thread made after turning off is refused (the bot deletes it)');
  ok(U(db, 3).discordAlertsRetired && U(db, 3).discordAlertsRetired[0].threadId === '633333333333330003', 'the old test thread is still on the removal list');
  // Restarts and repeats: a thread already in the live channel is never moved again.
  const before = JSON.stringify(U(db, 1).discordAlerts);
  for (let k = 0; k < 3; k++) DT.outboxPart(db);
  ok(JSON.stringify(U(db, 1).discordAlerts) === before, 'the live thread stays put on later polls');
  // The tournaments channel is a Discord Announcement Channel (no private threads there): the owner
  // sets a normal text channel for alerts, and live threads move there the same way.
  const ALERTS = '1559999999999999901';
  ok(discord.saveSettings(db, owner, { mode: 'live', testChannelId: TEST, alertChannelId: ALERTS }).ok && discord.settings(db).alertChannelId === ALERTS && discord.settings(db).tournamentChannelId === LIVE, 'the alerts channel is saved next to the tournaments channel');
  ok(discord.channelFor(db, 'tournament') === LIVE, 'tournament announcements still go to the tournaments channel');
  const box3 = DT.outboxPart(db);
  ok(box3.threads.some((x) => x.userId === U(db, 1).id && x.moved && x.parentChannelId === ALERTS), 'the live thread is recreated in the alerts channel');
  ok(DT.threadCreated(db, U(db, 1).id, { threadId: '655555555555550001', parentId: ALERTS }).ok && U(db, 1).discordAlerts.parentId === ALERTS, 'and confirmed there');
  ok(!discord.saveSettings(db, owner, { mode: 'live', alertChannelId: 'not-a-channel' }).ok, 'a bad alerts channel ID is refused');
  // Back to Test mode: live threads are not moved into the test channel.
  discord.saveSettings(db, owner, { mode: 'test', testChannelId: TEST });
  ok(!DT.outboxPart(db).threads.some((x) => x.userId === U(db, 1).id), 'switching back to Test never moves live threads');
}

console.log('discord tournaments smoke passed (' + checks + ' checks)');
