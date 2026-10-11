const assert = require('node:assert/strict');
const { defaultDb, normalizeDb, appendLedger, featurePaused } = require('../lib/store');
const support = require('../lib/support');
const moderation = require('../lib/moderation');
const runtime = require('../lib/runtime');
const adminhtml = require('../lib/adminhtml');

function user(id, username, extra = {}) {
  return {
    id, username, displayName: username, discordId: '30000000000000' + id.replace(/\D/g,'').padStart(4,'0'),
    accountStanding: 'good', platformPreference: 'both', mainRegion: 'EU', acceptableRegions: [],
    connections: {}, streamerMode: {}, notificationPreferences: {}, createdAt: new Date().toISOString(), ...extra
  };
}
function msg(role, minutesAgo, extra = {}) {
  return { id: 'smsg_' + Math.random().toString(16).slice(2), authorRole: role, source: 'website', kind: 'message', content: 'x', createdAt: new Date(Date.now() - minutesAgo * 60000).toISOString(), discordDeliveredAt: null, ...extra };
}
function seed() {
  const db = defaultDb();
  db.users = [user('usr_1', 'Alpha'), user('usr_2', 'Bravo'), user('usr_9', 'Owner', { isAdmin: true })];
  for (const u of db.users) appendLedger(db, { legacySeed: true, userId: u.id, amountCents: 1000, type: 'test_credit', note: 'Seed' });
  return normalizeDb(db);
}

(function testTicketStages() {
  const r = { id: 'sup_1', status: 'open', createdAt: new Date(Date.now() - 30 * 60000).toISOString(), claimedByDiscordId: null, messages: [msg('user', 30, { kind: 'initial' })] };
  assert.equal(support.ticketStage(r), 'new');
  assert.ok(support.isOverdue(r), 'unclaimed for 30 minutes is overdue');
  r.claimedByDiscordId = '1234567890123';
  assert.equal(support.ticketStage(r), 'waiting_staff', 'claimed but the player spoke last');
  r.messages.push(msg('staff', 5));
  assert.equal(support.ticketStage(r), 'waiting_player');
  assert.equal(support.isOverdue(r), false, 'waiting on the player is never overdue for staff');
  r.messages.push(msg('staff', 1, { kind: 'system' }));
  assert.equal(support.ticketStage(r), 'waiting_player', 'system lines do not change whose turn it is');
  r.status = 'escalated';
  assert.equal(support.ticketStage(r), 'escalated');
  r.status = 'resolved';
  assert.equal(support.ticketStage(r), 'resolved');
  assert.equal(support.isOpenTicket(r), false);
})();

(function testDiscordDeliveryState() {
  const r = { status: 'open', discordChannelId: null, messages: [] };
  const m = msg('user', 5);
  assert.equal(support.deliveryState(r, m), 'room_pending', 'no room yet');
  r.discordChannelId = '123456789012345';
  assert.equal(support.deliveryState(r, m), 'sending');
  r.messages.push(m);
  assert.equal(support.pendingDiscordMessages(r, Date.now(), support.DISCORD_STUCK_MS).length, 1, 'five minutes undelivered counts as stuck');
  m.discordDeliveredAt = new Date().toISOString();
  assert.equal(support.deliveryState(r, m), 'delivered');
  assert.equal(support.pendingDiscordMessages(r).length, 0);
  assert.equal(support.deliveryState(r, msg('staff', 1, { source: 'discord' })), null, 'Discord messages need no marker');
})();

(function testStandingWithTimeLimitAndHistory() {
  const db = seed(), admin = db.users[2], alpha = db.users[0];
  assert.match(moderation.setStanding(db, admin, alpha, { standing: 'suspended', reason: '' }).error, /reason/i, 'non-good standings need a reason');
  assert.match(moderation.setStanding(db, admin, alpha, { standing: 'banished', reason: 'whatever' }).error, /valid account standing/i);
  assert.match(moderation.setStanding(db, admin, alpha, { standing: 'restricted', reason: 'Spam reports', durationHours: 5 }).error, /duration/i);
  db.sessions.push({ id: 'ses_a', token: 'a', userId: alpha.id });
  const t0 = Date.parse('2026-10-08T12:00:00Z');
  assert.ok(moderation.setStanding(db, admin, alpha, { standing: 'suspended', reason: 'Repeated false reports', durationHours: 24 }, t0).target);
  assert.equal(alpha.accountStanding, 'suspended');
  assert.equal(alpha.standingExpiresAt, '2026-10-09T12:00:00.000Z');
  assert.equal(db.sessions.length, 0, 'suspension signs the player out');
  assert.ok(db.notifications.some((n) => n.userId === alpha.id && n.message.includes('Repeated false reports')), 'the player sees the reason');
  assert.equal(moderation.expireStandings(db, t0 + 3600000), false, 'not yet');
  assert.equal(moderation.expireStandings(db, Date.parse('2026-10-09T12:00:01Z')), true);
  assert.equal(alpha.accountStanding, 'good', 'time-limited suspension lifts itself');
  assert.equal(alpha.moderationHistory.length, 2, 'both the suspension and its end are in the history');
  assert.ok(moderation.setStanding(db, admin, alpha, { standing: 'warning', reason: 'Toxic chat', durationHours: 24 }).target);
  assert.equal(alpha.standingExpiresAt, null, 'warnings never expire on their own');
})();

(function testPlayerSearchAndSafeReturn() {
  const db = seed();
  db.users[1].bannedAt = new Date().toISOString();
  db.users[0].lastIp = '10.1.2.3';
  assert.deepEqual(moderation.searchPlayers(db, { filter: 'blocked' }).map((u) => u.username), ['Bravo']);
  assert.deepEqual(moderation.searchPlayers(db, { q: '10.1.2' }).map((u) => u.username), ['Alpha'], 'search covers IPs');
  assert.deepEqual(moderation.searchPlayers(db, { q: '@alp' }).map((u) => u.username), ['Alpha'], 'leading @ is ignored');
  assert.equal(moderation.searchPlayers(db, {}).some((u) => u.isAdmin), false, 'admins are not listed');
  assert.equal(moderation.adminReturn({ returnTo: '/admin/players?q=al&open=usr_1' }), '/admin/players?q=al&open=usr_1');
  assert.equal(moderation.adminReturn({ returnTo: 'https://evil.example/admin' }), '/admin/players', 'never redirects off-site');
  assert.equal(moderation.adminReturn({ returnTo: '//evil.example' }), '/admin/players');
  assert.equal(moderation.adminReturn({ returnTo: '/admin/players?msg=fake' }), '/admin/players', 'a forged message is dropped');
  assert.equal(moderation.withMsg('/admin/players?q=al', 'Saved.'), '/admin/players?q=al&msg=Saved.');
})();

(function testBotStatusAndAttention() {
  assert.equal(runtime.botStatus().online, false, 'no poll yet');
  runtime.markBotPoll();
  assert.equal(runtime.botStatus().online, true);
  assert.equal(runtime.botStatus(Date.now() + 60000).online, false, 'a minute without polls is offline');

  const db = seed();
  db.matches.push({ id: 'mat_d', status: 'disputed', mode: '1v1', region: 'EU', entryCents: 100, creatorId: 'usr_1', joinerId: 'usr_2', creatorPlayerIds: ['usr_1'], joinerPlayerIds: ['usr_2'] });
  db.supportRequests.push({ id: 'sup_e', userId: 'usr_1', status: 'escalated', categoryLabel: 'Bug', createdAt: new Date().toISOString(), messages: [] });
  db.supportRequests.push({ id: 'sup_s', userId: 'usr_2', status: 'open', claimedByDiscordId: 'x', discordChannelId: '123456789012345', createdAt: new Date().toISOString(), messages: [msg('user', 10)] });
  db.tournaments.push({ id: 'trn_m', title: 'Missed Cup', status: 'open', scheduleMissedAt: new Date().toISOString(), scheduleIssue: 'Too few players.', entrants: [], startsAt: new Date().toISOString() });
  db.settings.maintenance.giftCards = true;
  const items = adminhtml.attentionItems(db);
  const titles = items.map((i) => i.title).join(' | ');
  assert.match(titles, /Match dispute/);
  assert.match(titles, /Escalated ticket/);
  assert.match(titles, /not reached Discord/);
  assert.match(titles, /missed its start time/);
  assert.match(titles, /Paused features/);
  assert.ok(featurePaused(db, 'giftCards'));
  db.settings.maintenance.enabled = true;
  assert.ok(featurePaused(db, 'teams'), 'global maintenance pauses every feature');
})();

(function testAdminPagesRender() {
  const db = seed(), admin = db.users[2];
  db.supportRequests.push({ id: 'sup_a', userId: 'usr_1', status: 'open', categoryLabel: 'Bug Report', details: 'Leaderboard stuck', createdAt: new Date().toISOString(), messages: [msg('user', 20, { kind: 'initial' })] });
  const overview = adminhtml.overviewPage(db, admin, '');
  assert.ok(overview.includes('id="adminLive"'), 'overview has the live region');
  assert.ok(overview.includes('Needs attention'));
  assert.ok(adminhtml.overviewLive(db, admin).includes('PLAYERS ONLINE'), 'live fragment renders on its own');
  const players = adminhtml.playersPage(db, admin, '', { q: 'alpha' });
  assert.ok(players.includes('@Alpha') && !players.includes('@Bravo'), 'search narrows the list');
  assert.ok(players.includes('name="returnTo"'), 'actions return to the same filtered list');
  assert.ok(players.includes('/admin/users/usr_1/standing'));
  const queue = adminhtml.supportQueuePage(db, admin, '', { stage: 'new' });
  assert.ok(queue.includes('Leaderboard stuck') && queue.includes('>Claim<'), 'new tickets can be claimed from the queue');
  assert.ok(adminhtml.supportQueuePage(db, admin, '', { stage: 'resolved' }).includes('No resolved tickets'));
  for (const page of [overview, players, queue, adminhtml.tournamentsAdminPage(db, admin, '')]) {
    assert.ok(page.includes('class="admin-nav admin-nav-grid"'), 'every admin page has the admin tab bar');
  }
})();

// Staff without view_balances / view_ips (off for Staff and Moderator by default) see no Token
// balances anywhere and cannot find players by IP address.
function staffWorld() {
  const db = defaultDb();
  db.users = [
    user('usr_1', 'Alpha', { lastIp: '203.0.113.77', knownIps: ['203.0.113.77', '10.0.0.5'], lastSeenAt: new Date().toISOString() }),
    user('usr_2', 'Bravo', { lastSeenAt: new Date(Date.now() - 86400000).toISOString() }),
    user('usr_7', 'Warden', { isAdmin: true, staffRole: 'admin' }),
    user('usr_8', 'Sentinel', { isAdmin: true, staffRole: 'mod' }),
    user('usr_9', 'Owner', { isAdmin: true, staffRole: 'owner' })
  ];
  appendLedger(db, { legacySeed: true, userId: 'usr_1', amountCents: 1000, type: 'test_credit', note: 'Seed' });
  appendLedger(db, { legacySeed: true, userId: 'usr_2', amountCents: 98765, type: 'test_credit', note: 'Seed' });
  return normalizeDb(db);
}

(function testBalancesAndIpsNeedTheirPermissions() {
  const db = staffWorld();
  const [, , staff, mod, owner] = db.users;
  const staffhtml = require('../lib/staffhtml');
  const bravoBalance = require('../lib/store').money(98765);
  const playersFor = (viewer, filters) => adminhtml.playersPage(db, viewer, '', filters);
  const searchText = (viewer) => JSON.stringify(staffhtml.searchResults(db, viewer, 'bravo').groups);
  // A Moderator has `tokens` (the Grant Tokens card) but not view_balances.
  const asMod = playersFor(mod, { q: 'bravo', open: 'usr_2' });
  assert.ok(asMod.includes('Grant Tokens') && asMod.includes('Balance hidden'));
  assert.ok(!asMod.includes(bravoBalance) && !asMod.includes('Backed '), 'no balance in the row or on the Grant Tokens card');
  assert.ok(!asMod.includes('Highest balance'), 'no sort by balance');
  assert.ok(!searchText(mod).includes('Tokens') && searchText(mod).includes('@Bravo'), 'staff search finds the player without the balance');
  assert.deepEqual(moderation.searchPlayers(db, { sort: 'balance', actor: staff }).map((u) => u.username), ['Alpha', 'Bravo'], 'sort=balance falls back to recently active');
  // The owner (and anyone given view_balances) still sees them.
  const asOwner = playersFor(owner, { q: 'bravo', open: 'usr_2' });
  assert.ok(asOwner.includes(bravoBalance) && asOwner.includes('Backed ') && asOwner.includes('Highest balance'));
  assert.ok(searchText(owner).includes(bravoBalance));
  assert.deepEqual(moderation.searchPlayers(db, { sort: 'balance', actor: owner }).map((u) => u.username), ['Bravo', 'Alpha']);
  mod.permissionOverrides.grant = ['view_balances'];
  assert.ok(playersFor(mod, { q: 'bravo', open: 'usr_2' }).includes(bravoBalance) && searchText(mod).includes(bravoBalance));
  // IP search: only with view_ips (and only for players the searcher outranks).
  assert.deepEqual(moderation.searchPlayers(db, { q: '203.0.113.77', actor: staff }).map((u) => u.username), [], 'no IP matches without view_ips');
  assert.deepEqual(moderation.searchPlayers(db, { q: '203.0.113.77', actor: mod }).map((u) => u.username), []);
  staff.permissionOverrides.grant = ['view_ips'];
  assert.deepEqual(moderation.searchPlayers(db, { q: '203.0.113.77', actor: staff }).map((u) => u.username), ['Alpha'], 'with view_ips the address matches');
  assert.deepEqual(moderation.searchPlayers(db, { q: '203.0.113.77', actor: owner }).map((u) => u.username), ['Alpha']);
})();

// Admin → Audit: the address of an "ip blocked" / "ip unblocked" row is shown and searchable only
// with view_ips, the same as on Admin → Players.
(function testAuditHidesIpsWithoutViewIps() {
  const db = staffWorld();
  const [, , staff, mod, owner] = db.users;
  const v9html = require('../lib/v9html');
  const IP = '198.51.100.23';
  db.auditLog = [
    { id: 'aud_ipb', action: 'ip_blocked', targetType: 'ip', targetId: IP, actorUserId: owner.id, after: { minutes: 60 }, createdAt: new Date().toISOString() },
    { id: 'aud_ipu', action: 'ip_unblocked', targetType: 'ip', targetId: IP, actorUserId: owner.id, createdAt: new Date().toISOString() }
  ];
  for (const viewer of [staff, mod]) {
    const page = v9html.auditPage(db, viewer, {});
    assert.ok(!page.includes(IP), 'no IP on the audit log without view_ips (' + viewer.username + ')');
    assert.ok(page.includes('ip blocked') && page.includes('<b>hidden</b>'), 'the rows stay, with the address hidden');
    assert.match(v9html.auditPage(db, viewer, { q: IP }), /Showing 0 of 0 entries/, 'searching by the address finds nothing');
    assert.match(v9html.auditPage(db, viewer, { q: 'ip_blocked' }), /Showing 1 of 1 entry/, 'the row itself is still searchable');
  }
  const asOwner = v9html.auditPage(db, owner, { q: IP });
  assert.ok(asOwner.includes(IP) && /Showing 2 of 2 entries/.test(asOwner), 'the owner sees and finds the address');
  mod.permissionOverrides.grant = ['view_ips'];
  assert.ok(v9html.auditPage(db, mod, {}).includes(IP), 'anyone given view_ips sees it');
})();

// Owner window: changing back an older standing or chat decision never wipes a newer one, and
// changing back an unblock puts the IP bans back too.
(function testOwnerWindowKeepsNewerDecisions() {
  const db = staffWorld();
  const [alpha, , staff, mod, owner] = db.users;
  const { reverseStaffAction } = require('../lib/v9');
  const lastEvent = (action) => db.auditLog.filter((e) => e.action === action && e.targetId === alpha.id).pop();
  assert.ok(moderation.setStanding(db, staff, alpha, { standing: 'warning', reason: 'Rude in match chat' }).target);
  const warned = lastEvent('account_standing_changed');
  assert.ok(moderation.setStanding(db, mod, alpha, { standing: 'suspended', reason: 'Match fixing evidence', durationHours: 168 }).target);
  const suspended = lastEvent('account_standing_changed');
  const until = alpha.standingExpiresAt;
  assert.match(reverseStaffAction(db, owner, warned, 'The warning was unfair').error, /changed after this decision/);
  assert.equal(alpha.accountStanding, 'suspended', 'the newer suspension stays');
  assert.equal(alpha.standingExpiresAt, until);
  assert.ok(reverseStaffAction(db, owner, suspended, 'Not proven').ok, 'the newest decision can be changed back');
  assert.equal(alpha.accountStanding, 'warning');
  assert.ok(reverseStaffAction(db, owner, warned, 'The warning was unfair').ok, 'then the older one too');
  assert.equal(alpha.accountStanding, 'good');
  // Chat restrictions (as the chat-restrict route records them).
  const restrict = (actor, hours) => {
    const before = alpha.chatRestrictedUntil || null;
    alpha.chatRestrictedUntil = new Date(Date.now() + hours * 3600000).toISOString();
    return { id: 'aud_chat' + hours, action: 'chat_restricted', targetType: 'user', targetId: alpha.id, actorUserId: actor.id, before, after: alpha.chatRestrictedUntil, createdAt: new Date().toISOString() };
  };
  const day = restrict(staff, 24), month = restrict(mod, 720);
  assert.match(reverseStaffAction(db, owner, day, 'The 24 hours were unfair').error, /newer decision/);
  assert.equal(alpha.chatRestrictedUntil, month.after, 'the newer 30-day restriction stays');
  assert.ok(reverseStaffAction(db, owner, month, 'Too long').ok);
  assert.equal(alpha.chatRestrictedUntil, day.after);
  assert.ok(reverseStaffAction(db, owner, day, 'The 24 hours were unfair').ok);
  assert.equal(alpha.chatRestrictedUntil, null);
  // Unblock changed back: the account block and its IP bans (public addresses only) return.
  alpha.bannedAt = null;
  db.bannedIps = [];
  const unban = { id: 'aud_unban', action: 'admin_user_unban', targetType: 'user', targetId: alpha.id, actorUserId: mod.id, before: { bannedAt: '2026-10-01T00:00:00.000Z', profileHiddenAt: null, leaderboardHiddenAt: null }, after: { bannedAt: null, profileHiddenAt: null, leaderboardHiddenAt: null }, createdAt: new Date().toISOString() };
  assert.ok(reverseStaffAction(db, owner, unban, 'The unblock was a mistake').ok);
  assert.equal(alpha.bannedAt, '2026-10-01T00:00:00.000Z');
  assert.deepEqual(db.bannedIps.map((b) => [b.ip, b.userId]), [['203.0.113.77', alpha.id]], 'the IP ban is back (private addresses are never banned)');
})();

console.log('TokenBlox admin + support smoke tests passed');
