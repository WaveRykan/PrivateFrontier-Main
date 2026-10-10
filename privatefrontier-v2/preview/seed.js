'use strict';
// Preview-only dummy data. Built in memory on every preview start from the
// sandbox copy of lib/ — it never reads or writes the real data/db.json.
const path = require('path');

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

module.exports = function buildPreviewDb(appDir) {
  const store = require(path.join(appDir, 'lib', 'store.js'));
  const { _test } = require(path.join(appDir, 'lib', 'v9.js'));
  const { createSession } = require(path.join(appDir, 'lib', 'auth.js'));
  const { defaultDb, appendLedger, notify, audit, addMatchEvent } = store;

  const db = defaultDb();
  const iso = (msAgo) => new Date(Date.now() - msAgo).toISOString();
  const hexId = (prefix, group, n) => `${prefix}_${group}${String(n).padStart(15, '0')}`;

  const isoPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/;
  function shiftDates(value, ms) {
    if (Array.isArray(value)) return value.forEach((v, i) => {
      if (typeof v === 'string' && isoPattern.test(v)) value[i] = new Date(new Date(v).getTime() - ms).toISOString();
      else if (v && typeof v === 'object') shiftDates(v, ms);
    });
    for (const key of Object.keys(value)) {
      const v = value[key];
      if (typeof v === 'string' && isoPattern.test(v)) value[key] = new Date(new Date(v).getTime() - ms).toISOString();
      else if (v && typeof v === 'object') shiftDates(v, ms);
    }
  }

  // ---------- Users ----------
  const profiles = [
    ['Vortex', 'pc', 'EU', 'Main preview persona. Grinding the 2v2 ladder with Frontier Five.'],
    ['Kaiju', 'both', 'EU', 'Frontier Five co-captain.'],
    ['Nyx', 'mobile', 'EU', 'Night Shift captain.'],
    ['Riptide', 'pc', 'NA', 'Night Shift. Late-night EU/NA crossover.'],
    ['Halcyon', 'both', 'EU', 'Consistent 1v1 player.'],
    ['StaticBloom', 'pc', 'ME', 'Static Bloom captain.'],
    ['Ember', 'both', 'NA', 'Static Bloom.'],
    ['Wraith', 'pc', 'EU', ''],
    ['Solace', 'mobile', 'ME', ''],
    ['Talon', 'both', 'NA', ''],
    ['Jinx', 'pc', 'EU', ''],
    ['Orbit', 'both', 'EU', '']
  ];
  const U = {};
  profiles.forEach(([username, platform, region, bio], i) => {
    const user = {
      id: hexId('usr', 'a', i + 1),
      username,
      displayName: username,
      discordId: String(900000000000000000n + BigInt(i + 1)),
      discordUsername: username.toLowerCase(),
      discordGlobalName: username,
      bio,
      platformPreference: platform,
      mainRegion: region,
      acceptableRegions: region === 'EU' ? ['EU', 'ME'] : [region],
      accountStanding: 'good',
      connections: {},
      streamerMode: {},
      notificationPreferences: {},
      onboarding: { completedAt: iso(40 * DAY - i * DAY), platform, region },
      createdAt: iso(40 * DAY - i * DAY),
      lastSeenAt: iso(i * 7 * MIN)
    };
    db.users.push(user);
    U[username] = user;
  });
  U.Vortex.connections.roblox = { connected: true, username: 'VortexRBX', userId: '4412093381', connectedAt: iso(30 * DAY) };
  U.Vortex.savedMatchPresets = [
    { name: 'EU ranked', mode: '1v1', region: 'EU', ruleset: 'Competitive', firstTo: 5, entryCents: 200, platformPreference: 'both', strictPlatformLock: false, visibility: 'public', spectatorVisible: true, rosterChoice: null },
    { name: 'Squad night', mode: '2v2', region: 'EU', ruleset: 'Standard', firstTo: 5, entryCents: 100, platformPreference: 'both', strictPlatformLock: false, visibility: 'public', spectatorVisible: true, rosterChoice: null }
  ];
  U.Vortex.favoritePresetIndex = 0;
  U.Jinx.accountStanding = 'warned';

  const admin = {
    id: hexId('usr', 'f', 1),
    username: 'PF_Admin',
    displayName: 'PF Admin',
    isAdmin: true,
    discordId: '900000000000000999',
    discordUsername: 'pf_admin',
    discordGlobalName: 'PF Admin',
    platformPreference: 'pc',
    mainRegion: 'EU',
    acceptableRegions: [],
    accountStanding: 'good',
    connections: {},
    streamerMode: {},
    notificationPreferences: {},
    onboarding: { completedAt: iso(60 * DAY), platform: 'pc', region: 'EU' },
    createdAt: iso(60 * DAY)
  };
  admin.staffRole = 'owner';
  db.users.push(admin);
  // Two more staff for reviewing roles: a Mod and an Admin (ranked below the Mod).
  const staffMember = (n, username, role) => ({ ...admin, id: hexId('usr', 'f', n), username, displayName: username, staffRole: role, discordId: '90000000000000099' + n, discordUsername: username.toLowerCase(), discordGlobalName: username, createdAt: iso((60 - n) * DAY), onboarding: { ...admin.onboarding } });
  const mod = staffMember(2, 'Sentinel', 'mod'), helper = staffMember(3, 'Warden', 'admin');
  db.users.push(mod, helper);

  for (const user of db.users) {
    const entry = appendLedger(db, { legacySeed: true, userId: user.id, amountCents: 10000, type: 'test_credit', note: 'Preview dummy balance' }); // preview data only; real accounts start at 0
    entry.createdAt = user.createdAt;
  }
  appendLedger(db, { legacySeed: true, userId: U.Vortex.id, amountCents: 2500, type: 'admin_credit', note: 'Tournament host bonus', actorUserId: admin.id }).createdAt = iso(12 * DAY);

  // ---------- Teams ----------
  function team(n, name, owner, member, wins, losses) {
    const t = {
      id: hexId('team', 'b', n), name, ownerId: owner.id, memberIds: [owner.id, member.id],
      roles: { [owner.id]: 'owner', [member.id]: 'member' },
      activity: [
        { id: hexId('tact', 'b', n * 10 + 1), type: 'created', actorUserId: owner.id, text: 'Team created', createdAt: iso(30 * DAY) },
        { id: hexId('tact', 'b', n * 10 + 2), type: 'joined', actorUserId: member.id, text: '@' + member.username + ' joined the team', createdAt: iso(29 * DAY) }
      ],
      maxMembers: 2, wins, losses, createdAt: iso(30 * DAY)
    };
    db.teams.push(t);
    return t;
  }
  // Teams are fixed 2-player rosters; a third member would make every 2v2 seed match fail.
  const T = {
    frontier: team(1, 'Frontier Five', U.Vortex, U.Kaiju, 7, 3),
    night: team(2, 'Night Shift', U.Nyx, U.Riptide, 5, 5),
    bloom: team(3, 'Static Bloom', U.StaticBloom, U.Ember, 6, 2)
  };
  db.teamInvites.push({
    id: hexId('tinv', 'b', 1), teamId: T.bloom.id, invitedUserId: U.Vortex.id, invitedByUserId: U.StaticBloom.id,
    status: 'pending', createdAt: iso(5 * HOUR), expiresAt: new Date(Date.now() + 60 * HOUR).toISOString()
  });

  // ---------- Matches ----------
  // The demo puts some players in several matches at once, which the one-match limit would
  // refuse; the limit is lifted while seeding and restored afterwards.
  const shopBeforeSeed = db.settings.shop;
  db.settings.shop = { ...(shopBeforeSeed || {}), normalMatchLimit: 99, vipMatchLimit: 99 };
  // The demo matches are old-style Token matches (dummy legacy Tokens). Legacy Tokens are frozen
  // by default, so they are unfrozen only while seeding; new matches in the preview are backed.
  const financeBeforeSeed = db.settings.finance;
  db.settings.finance = { ...(financeBeforeSeed || {}), legacyTokensUsable: true };
  let matchSeq = 0;
  function create(captain, opts) {
    const result = _test.createMatch(db, captain, {
      mode: opts.mode || '1v1', region: opts.region || 'EU', ruleset: opts.ruleset || 'Standard',
      firstTo: opts.firstTo || 5, entryCents: opts.entry || 100, platformPreference: 'both', prizeType: 'legacy',
      visibility: 'public', spectatorVisible: '1', rosterChoice: opts.roster
    });
    if (result.error) throw new Error('[preview seed] createMatch failed: ' + result.error);
    const m = result.match;
    const oldId = m.id;
    m.id = hexId('mat', 'c', ++matchSeq);
    for (const e of db.ledger) if (e.matchId === oldId) e.matchId = m.id;
    for (const e of db.auditLog) if (e.targetId === oldId) e.targetId = m.id;
    return m;
  }
  function join(m, captain, mates = [], teamId = null) {
    m.joinerId = captain.id;
    m.joinerPlayerIds = [captain.id, ...mates.map((u) => u.id)];
    m.joinerTeamId = teamId;
    m.status = 'ready';
    appendLedger(db, { legacySeed: true, userId: captain.id, amountCents: -m.entryCents, type: 'match_lock', matchId: m.id, note: 'Entry locked' });
    addMatchEvent(m, 'joined', '@' + captain.username + ' joined the match.', captain.id);
  }
  function ready(m, users) {
    for (const u of users) {
      const isCaptain = u.id === m.creatorId || u.id === m.joinerId;
      if (!isCaptain) appendLedger(db, { legacySeed: true, userId: u.id, amountCents: -m.entryCents, type: 'match_lock', matchId: m.id, note: 'Entry locked on Ready' });
      m.readyUserIds.push(u.id);
      addMatchEvent(m, 'ready', '@' + u.username + ' is ready.', u.id);
    }
  }
  function goLive(m) {
    m.status = 'active';
    m.startedAt = new Date().toISOString();
    addMatchEvent(m, 'active', 'All players ready. Match is live.');
  }
  function chat(m, user, content, minsAgo) {
    m.chat.push({ id: hexId('mmsg', 'c', m.chat.length + matchSeq * 100), userId: user.id, content, createdAt: iso(minsAgo * MIN) });
  }
  function backdate(m, ms) {
    shiftDates(m, ms);
    for (const e of db.ledger) if (e.matchId === m.id) shiftDates(e, ms);
    for (const e of db.auditLog) if (e.targetId === m.id) shiftDates(e, ms);
  }
  const ids = (...users) => users.map((u) => u.id);
  const userList = (idList) => idList.map((uid) => db.users.find((u) => u.id === uid));

  function played(creator, joiner, opts, winnerSide, daysAgo) {
    const m = create(creator, opts);
    const joinerMates = opts.joinerMates || [];
    join(m, joiner, joinerMates, opts.joinerTeam || null);
    ready(m, userList([...m.creatorPlayerIds, ...m.joinerPlayerIds]));
    goLive(m);
    _test.settle(db, m, winnerSide === 'creator' ? m.creatorId : m.joinerId, 'players', 'Both captains confirmed the result');
    backdate(m, daysAgo * DAY);
    return m;
  }

  const history = [
    played(U.Vortex, U.Nyx, { entry: 200, ruleset: 'Competitive' }, 'creator', 9),
    played(U.Halcyon, U.Vortex, { entry: 100 }, 'creator', 8),
    played(U.Vortex, U.Wraith, { entry: 500, firstTo: 7 }, 'creator', 7),
    played(U.Vortex, U.Nyx, { mode: '2v2', entry: 200, roster: T.frontier.id + '|' + U.Kaiju.id, joinerMates: [U.Riptide], joinerTeam: T.night.id }, 'creator', 6),
    played(U.Kaiju, U.Talon, { entry: 200, region: 'NA' }, 'joiner', 6),
    played(U.Nyx, U.Orbit, { entry: 100 }, 'creator', 5),
    played(U.Ember, U.Solace, { entry: 50, region: 'ME' }, 'creator', 5),
    played(U.StaticBloom, U.Nyx, { mode: '2v2', entry: 500, roster: T.bloom.id + '|' + U.Ember.id, joinerMates: [U.Riptide], joinerTeam: T.night.id }, 'joiner', 4),
    played(U.Vortex, U.Jinx, { entry: 100 }, 'creator', 3),
    played(U.Halcyon, U.Wraith, { entry: 200 }, 'creator', 3),
    played(U.Riptide, U.Talon, { entry: 100, region: 'NA' }, 'creator', 2),
    played(U.StaticBloom, U.Vortex, { mode: '2v2', entry: 100, roster: T.bloom.id + '|' + U.Ember.id, joinerMates: [U.Kaiju], joinerTeam: T.frontier.id }, 'joiner', 2),
    played(U.Orbit, U.Halcyon, { entry: 200 }, 'joiner', 1),
    played(U.Vortex, U.Talon, { entry: 200, ruleset: 'Competitive' }, 'joiner', 1)
  ];

  const cancelled = create(U.Vortex, { entry: 100 });
  _test.refund(db, cancelled, 'Creator cancelled before anyone joined');
  backdate(cancelled, 10 * DAY);

  // Live 1v1 room — both ready, match in progress, result window open.
  const live1v1 = create(U.Vortex, { entry: 500, ruleset: 'Competitive', firstTo: 5 });
  join(live1v1, U.Riptide);
  ready(live1v1, [U.Vortex, U.Riptide]);
  goLive(live1v1);
  live1v1.resultAvailableAt = iso(2 * MIN);
  live1v1.resultSubmissionDeadlineAt = new Date(Date.now() + 2 * HOUR).toISOString();
  backdate(live1v1, 14 * MIN);
  chat(live1v1, U.Riptide, 'GLHF. Server is EU-West, lobby code sent in Discord.', 13);
  chat(live1v1, U.Vortex, 'Got it, joining now.', 12);
  chat(live1v1, U.Riptide, 'Standard loadouts, no restricted items, FT5.', 11);
  chat(live1v1, U.Vortex, '2-1 so far, close one.', 3);

  // Live 2v2 room — ready check in progress, one player still pending.
  const ready2v2 = create(U.Vortex, { mode: '2v2', entry: 200, roster: T.frontier.id + '|' + U.Kaiju.id });
  join(ready2v2, U.StaticBloom, [U.Ember], T.bloom.id);
  ready(ready2v2, [U.Vortex, U.StaticBloom, U.Ember]);
  ready2v2.readyExpiresAt = new Date(Date.now() + DAY).toISOString();
  backdate(ready2v2, 4 * MIN);
  chat(ready2v2, U.StaticBloom, 'We are set. Waiting on Kaiju.', 3);
  chat(ready2v2, U.Vortex, '@Kaiju ready up when you are in.', 2);

  // Disputed 1v1 (paused by staff so it stays open for review).
  const disputed = create(U.Halcyon, { entry: 200 });
  join(disputed, U.Jinx);
  ready(disputed, [U.Halcyon, U.Jinx]);
  goLive(disputed);
  disputed.status = 'disputed';
  disputed.reports = [
    { reporterId: U.Halcyon.id, winnerId: U.Halcyon.id, disputeReason: '', createdAt: iso(20 * MIN) },
    { reporterId: U.Jinx.id, winnerId: U.Jinx.id, disputeReason: 'Opponent disconnected on the final round.', createdAt: iso(18 * MIN) }
  ];
  disputed.evidenceRound = 1;
  disputed.evidence = [{ id: hexId('evd', 'c', 1), userId: U.Halcyon.id, round: 1, url: 'https://streamable.com/preview01', note: 'Full final round clip.', createdAt: iso(16 * MIN) }];
  disputed.disputeDeadlineAt = new Date(Date.now() + HOUR).toISOString();
  disputed.disputePausedAt = iso(10 * MIN);
  addMatchEvent(disputed, 'disputed', 'Captains submitted conflicting results. Evidence window opened.');
  addMatchEvent(disputed, 'dispute_paused', 'Staff paused the evidence timer for review.', admin.id);
  backdate(disputed, 25 * MIN);

  // Staff review 1v1 for admin queue.
  const review = create(U.Wraith, { entry: 100 });
  join(review, U.Solace);
  ready(review, [U.Wraith, U.Solace]);
  goLive(review);
  review.status = 'staff_review';
  addMatchEvent(review, 'staff_review', 'Neither player submitted proof. Staff review required.');
  backdate(review, 50 * MIN);

  // Open lobbies for the matches list.
  const open1 = create(U.Talon, { entry: 100, region: 'NA' }); backdate(open1, 3 * MIN);
  const open2 = create(U.Orbit, { entry: 200, ruleset: 'Competitive' }); backdate(open2, 6 * MIN);
  const open3 = create(U.Jinx, { entry: 1000, firstTo: 7 }); backdate(open3, 9 * MIN);
  const open4 = create(U.Nyx, { mode: '2v2', entry: 500, roster: T.night.id + '|' + U.Riptide.id }); backdate(open4, 12 * MIN);
  const open5 = create(U.Solace, { entry: 50, region: 'ME' }); backdate(open5, 15 * MIN);

  // ---------- Tournaments ----------
  db.tournaments.push(
    { id: hexId('trn', 'd', 1), title: 'Frontier Friday Cup', mode: '1v1', region: 'EU', maxPlayers: 16, prizeCents: 5000, status: 'open', playerIds: ids(U.Vortex, U.Nyx, U.Halcyon, U.Wraith, U.Jinx, U.Orbit, U.Kaiju), createdAt: iso(2 * DAY), createdByUserId: admin.id, checkInRequired: true, checkInLeadMinutes: 30, startsAt: new Date(Date.now() + 3 * HOUR).toISOString() },
    { id: hexId('trn', 'd', 2), title: 'Duos Showdown — Season 1', mode: '2v2', region: 'EU', maxPlayers: 8, prizeCents: 10000, status: 'full', playerIds: ids(U.Vortex, U.Kaiju, U.Nyx, U.Riptide, U.StaticBloom, U.Ember, U.Halcyon, U.Orbit), createdAt: iso(4 * DAY), createdByUserId: admin.id },
    { id: hexId('trn', 'd', 3), title: 'NA Night Brawl', mode: '1v1', region: 'NA', maxPlayers: 8, prizeCents: 2500, status: 'open', playerIds: ids(U.Talon, U.Riptide, U.Ember), createdAt: iso(1 * DAY), createdByUserId: admin.id },
    { id: hexId('trn', 'd', 4), title: 'Launch Week Invitational', mode: '1v1', region: 'EU', maxPlayers: 8, prizeCents: 7500, status: 'completed', playerIds: ids(U.Vortex, U.Nyx, U.Halcyon, U.Wraith, U.Talon, U.Jinx), createdAt: iso(14 * DAY), createdByUserId: admin.id, winnerId: U.Halcyon.id, completedAt: iso(12 * DAY), completedByUserId: admin.id, resultReason: 'Won the grand final 5-3 on stream.', prizeTransactionId: null }
  );
  const trnPrize = appendLedger(db, { legacySeed: true, userId: U.Halcyon.id, amountCents: 7500, type: 'tournament_prize', tournamentId: hexId('trn', 'd', 4), note: 'Tournament prize: Launch Week Invitational', actorUserId: admin.id });
  trnPrize.createdAt = iso(12 * DAY);
  db.tournaments[3].prizeTransactionId = trnPrize.id;

  // A live Groups → Bracket event (12 players, 3 groups, top 2 advance) with the playoffs
  // under way, and a finished 8-player bracket with a prize split, for the tournament tabs.
  const engine = require(path.join(appDir, 'lib', 'tournaments.js'));
  const settleTournamentMatches = (t, limit = Infinity, pick = (m) => m.creatorId) => {
    let done = 0;
    for (const matchId of t.matchIds) {
      const m = db.matches.find((x) => x.id === matchId);
      if (!m || m.status === 'settled' || done >= limit) continue;
      const winner = pick(m);
      m.status = 'settled'; m.winnerId = winner; m.winnerPlayerIds = winner === m.creatorId ? [...m.creatorPlayerIds] : [...m.joinerPlayerIds];
      m.readyUserIds = [...m.creatorPlayerIds, ...m.joinerPlayerIds]; m.startedAt = m.startedAt || m.createdAt; m.settledAt = new Date().toISOString(); m.winnerPayouts = []; m.prizeCents = 0;
      done++;
    }
    return done;
  };
  const allPlayers = Object.values(U);
  const groupsCup = {
    id: hexId('trn', 'd', 5), title: '1v1 Realistic Group Knockout', format: 'groups_bracket', mode: '1v1', region: 'EU', maxEntrants: 16, maxPlayers: 16,
    prizeCents: 3000, prizeSplit: engine.presetSplit('top8', 3000), gameMode: 'Realistic', specification: 'Pump (Tactical Pistol)',
    description: 'Weekly EU knockout. Groups play first to 3+2, the bracket first to 5+2.', extraRules: ['Only the Pump (Tactical Pistol) is allowed.', 'Realistic mode, no ability perks.'],
    firstTo: 5, firstToLabel: '5+2', firstToGroups: 3, firstToGroupsLabel: '3+2', groupSize: 4, advancePerGroup: 2, seeding: 'registration', checkInRequired: false,
    status: 'open', playerIds: [], teamIds: [], entrants: [], bracketStages: [], matchIds: [], prizeTransactionIds: [], createdAt: iso(3 * HOUR), createdByUserId: admin.id
  };
  db.tournaments.push(groupsCup);
  for (const u of allPlayers) engine.registerEntrant(db, groupsCup, u);
  engine.startTournament(db, groupsCup, admin.id);
  for (let guard = 0; guard < 20 && groupsCup.phase !== 'bracket'; guard++) {
    settleTournamentMatches(groupsCup, Infinity, (m) => (m.id.charCodeAt(m.id.length - 1) % 3 ? m.creatorId : m.joinerId));
    engine.syncTournament(db, groupsCup);
  }
  settleTournamentMatches(groupsCup, 1);
  engine.syncTournament(db, groupsCup);

  const showdown = {
    id: hexId('trn', 'd', 6), title: 'Frontier Showdown', format: 'single_elimination', mode: '1v1', region: 'EU', maxEntrants: 8, maxPlayers: 8,
    prizeCents: 2000, prizeSplit: engine.presetSplit('top4', 2000), gameMode: 'Classic', seeding: 'ranked', firstTo: 5, firstToLabel: '5',
    status: 'open', playerIds: [], teamIds: [], entrants: [], bracketStages: [], matchIds: [], prizeTransactionIds: [], createdAt: iso(5 * DAY), createdByUserId: admin.id
  };
  db.tournaments.push(showdown);
  for (const u of allPlayers.slice(0, 7)) engine.registerEntrant(db, showdown, u);
  engine.startTournament(db, showdown, admin.id);
  for (let guard = 0; guard < 10 && showdown.status !== 'completed'; guard++) { settleTournamentMatches(showdown); engine.syncTournament(db, showdown); }

  // ---------- Support ----------
  function msg(n, author, role, content, msAgo, kind = 'message') {
    return { id: hexId('smsg', 'e', n), authorUserId: author?.id || null, authorDiscordId: author?.discordId || null, authorName: author?.username || 'TokenBlox', authorRole: role, source: role === 'staff' ? 'discord' : 'website', kind, content, attachments: [], createdAt: iso(msAgo), discordDeliveredAt: iso(msAgo) };
  }
  function ticket(n, user, category, label, status, matchId, details, messages, extra = {}) {
    const request = {
      id: hexId('sup', 'e', n), userId: user.id, discordUserId: user.discordId, guildId: null, category, categoryLabel: label,
      matchId, evidenceUrl: null, details, status, claimedByDiscordId: null, claimedAt: null, resolvedAt: null, resolvedByDiscordId: null,
      emergencyEscalatedAt: null, emergencyEscalatedByDiscordId: null, emergencyMisuseWarningAt: null, emergencyMisuseWarningByDiscordId: null,
      reopenRequest: null, discordStateVersion: 0, discordStateDeliveredVersion: 0, discordChannelId: null, discordThreadId: null,
      discordStaffMessageId: null, messages, transcriptSnapshots: [], createdAt: messages[0].createdAt, updatedAt: messages[messages.length - 1].createdAt,
      ...extra
    };
    db.supportRequests.push(request);
    return request;
  }
  const supOpen = ticket(1, U.Vortex, 'bugs', 'Bug Report', 'open', null,
    'Leaderboard did not update after my 2v2 win against Night Shift.',
    [
      msg(1, U.Vortex, 'user', 'Leaderboard did not update after my 2v2 win against Night Shift.', 6 * HOUR, 'initial'),
      msg(2, admin, 'staff', 'Thanks for the report. Rankings refresh every few minutes — can you confirm it still shows the old record?', 5 * HOUR),
      msg(3, U.Vortex, 'user', 'Yes, still showing 6W instead of 7W.', 4 * HOUR)
    ],
    { claimedByDiscordId: admin.discordId, claimedAt: iso(5 * HOUR) });
  const supResolved = ticket(2, U.Vortex, 'match_issue', 'Match Issue', 'resolved', history[2].id,
    'Opponent left mid-match, need the result confirmed.',
    [
      msg(4, U.Vortex, 'user', 'Opponent left mid-match, need the result confirmed.', 7 * DAY, 'initial'),
      msg(5, admin, 'staff', 'Reviewed the clip. Result confirmed in your favour and the prize has been paid.', 7 * DAY - 2 * HOUR)
    ],
    { resolvedAt: iso(7 * DAY - 2 * HOUR), resolvedByDiscordId: admin.discordId, resolutionCategory: 'Solved', resolutionReason: 'Evidence reviewed; result confirmed.' });
  store.snapshotSupportTranscript(db, supResolved);
  ticket(3, U.Vortex, 'payment', 'Payment / Withdrawal', 'escalated', null,
    'Tokens from the host bonus show as pending in my wallet.',
    [msg(6, U.Vortex, 'user', 'Tokens from the host bonus show as pending in my wallet.', 2 * DAY, 'initial')],
    { emergencyEscalatedAt: iso(2 * DAY - HOUR), emergencyEscalatedByDiscordId: admin.discordId });
  ticket(4, U.Jinx, 'cheating', 'Opponent Cheating', 'open', disputed.id,
    'Opponent used a restricted item in the last round.',
    [msg(7, U.Jinx, 'user', 'Opponent used a restricted item in the last round.', 15 * MIN, 'initial')]);
  ticket(5, U.Solace, 'account', 'Account Issue', 'open', null,
    'Cannot change my display name.',
    [msg(8, U.Solace, 'user', 'Cannot change my display name, the button is greyed out.', 3 * HOUR, 'initial')]);

  // ---------- Notifications ----------
  const n = (user, type, title, message, href, msAgo, read) => {
    const item = notify(db, user.id, type, title, message, href);
    if (!item) return;
    item.createdAt = iso(msAgo);
    item.readAt = read ? iso(msAgo - MIN) : null;
  };
  n(U.Vortex, 'match_ready', 'Ready check', '@StaticBloom joined your 2v2. Ready up.', '/matches/' + ready2v2.id, 4 * MIN, false);
  n(U.Vortex, 'match_active', 'Match live', 'Your 1v1 vs @Riptide is live.', '/matches/' + live1v1.id, 14 * MIN, false);
  n(U.Vortex, 'team_invite', 'Team invite', '@StaticBloom invited you to Static Bloom.', '/teams', 5 * HOUR, false);
  n(U.Vortex, 'ticket_reply', 'Support reply', 'Staff replied to your bug report.', '/support/' + supOpen.id, 5 * HOUR, true);
  n(U.Vortex, 'tournament', 'Tournament registration', 'You are registered for Frontier Friday Cup.', '/tournaments', 2 * DAY, true);
  n(U.Vortex, 'match_settled', 'Match settled', 'You lost to @Talon. Better luck next time.', '/matches/' + history[13].id, DAY, true);
  n(U.Vortex, 'referral', 'Referral joined', '@Orbit joined with your referral code.', '/referrals', 3 * DAY, true);
  n(U.Vortex, 'security', 'New sign-in', 'New sign-in from Chrome on Windows.', '/settings', 6 * DAY, true);

  db.announcements.push(
    { id: hexId('ann', 'f', 1), title: 'Duos Showdown brackets are live', message: 'Check your bracket and ready up 10 minutes before your slot.', href: '/tournaments', createdByUserId: admin.id, createdAt: iso(8 * HOUR) },
    { id: hexId('ann', 'f', 2), title: 'Scheduled maintenance', message: 'Matchmaking pauses Sunday 03:00–03:30 UTC.', href: '', createdByUserId: admin.id, createdAt: iso(3 * DAY) }
  );

  // ---------- Referrals ----------
  db.referrals.push(
    { id: hexId('ref', 'a', 1), referrerUserId: U.Vortex.id, referredUserId: U.Orbit.id, status: 'qualified', rewardCents: 0, createdAt: iso(29 * DAY), qualifiedAt: iso(20 * DAY) },
    { id: hexId('ref', 'a', 2), referrerUserId: U.Vortex.id, referredUserId: U.Solace.id, status: 'pending', rewardCents: 0, createdAt: iso(10 * DAY), qualifiedAt: null }
  );

  db.playerMarkers.push({ id: hexId('mark', 'a', 1), ownerUserId: U.Vortex.id, targetUserId: U.Riptide.id, note: 'Strong on close range, plays fast', createdAt: iso(6 * DAY), updatedAt: iso(6 * DAY) });

  audit(db, { actorUserId: admin.id, action: 'tournament_created', targetType: 'tournament', targetId: hexId('trn', 'd', 1) });
  audit(db, { actorUserId: admin.id, action: 'user_warned', targetType: 'user', targetId: U.Jinx.id, meta: { reason: 'Repeated unsupported disputes' } });
  audit(db, { actorUserId: admin.id, action: 'match_dispute_paused', targetType: 'match', targetId: disputed.id });
  db.inviteCodes.push({ id: hexId('inv', 'a', 1), code: 'FRONTIER-PREVIEW', createdByUserId: admin.id, maxUses: 25, uses: 4, createdAt: iso(20 * DAY) });

  // ---------- Gift cards ----------
  const giftCards = require(path.join(appDir, 'lib', 'giftcards.js'));
  // Preview only: dummy settled business money, so the dummy staff cards below are funded the
  // way real ones must be (1 Token = $1 of backing). Real money only comes from verified payments.
  require(path.join(appDir, 'lib', 'journal.js')).post(db, { kind: 'preview_dummy_capital', note: 'Preview dummy business money', lines: [{ account: 'provider:preview:settled', currency: 'USD', amount: 500000 }, { account: 'equity:owner_capital', currency: 'USD', amount: -500000 }] });
  const promo = giftCards.createGiftCards(db, admin, { amountTokens: 5, maxRedemptions: 50, label: 'Launch week promo', customCode: 'LAUNCH2026' }).cards[0];
  giftCards.createGiftCards(db, admin, { amountTokens: 25, quantity: 3, label: 'Friday Cup prizes' });
  giftCards.redeemGiftCard(db, U.Nyx, promo.code);
  giftCards.redeemGiftCard(db, U.Kaiju, promo.code);
  const leaked = giftCards.createGiftCards(db, admin, { amountTokens: 50, label: 'Leaked test code' }).cards[0];
  giftCards.setGiftCardDisabled(db, admin, leaked.id, true, 'Posted publicly');

  // ---------- Gift card store (preview only: dummy codes and dummy backed Tokens) ----------
  // Codes are stored encrypted, so the seed uses the sandbox's own key file (data/ledger.key), the
  // same one the sandbox server loads.
  require(path.join(appDir, 'lib', 'security.js')).useKeyFile();
  const giftshop = require(path.join(appDir, 'lib', 'giftshop.js'));
  // Preview only: the dummy codes "work" where listed here (real cards: wherever the supplier says).
  const previewWhere = { 'Steam Wallet ($20)': 'GLOBAL', 'Discord Nitro (1 month)': 'GLOBAL', 'Netflix ($25)': 'US', 'Binance USDT ($25)': 'R:eu', 'Amazon.com ($25)': 'US', 'Uber Eats ($25)': 'US', 'Apple Gift Card ($25)': 'US', 'Airbnb ($50)': 'US' };
  for (const [name, n] of [['Steam Wallet ($20)', 3], ['Discord Nitro (1 month)', 5], ['Netflix ($25)', 2], ['Binance USDT ($25)', 2], ['Amazon.com ($25)', 2], ['Uber Eats ($25)', 1], ['Apple Gift Card ($25)', 1], ['Airbnb ($50)', 1]]) {
    const card = giftshop.state(db).cards.find((c) => c.name === name);
    giftshop.confirmRegion(db, admin, card.id, previewWhere[name]);
    giftshop.addCodes(db, admin, card.id, Array.from({ length: n }, (_, i) => 'PREVIEW-' + card.brand.replace(/\W/g, '').toUpperCase() + '-' + String(i + 1).padStart(4, '0')).join('\n'));
  }
  require(path.join(appDir, 'lib', 'finance.js')).creditBacked(db, { userId: U.Vortex.id, amountCents: 6000, type: 'funded_grant', fromAccount: 'provider:preview:settled', fundingRef: 'preview_dummy_backed', note: 'Preview dummy backed Tokens' });
  giftshop.buy(db, U.Vortex, giftshop.state(db).cards.find((c) => c.name === 'Discord Nitro (1 month)').id, { requestKey: 'preview-seed-nitro' });

  db.settings.shop = shopBeforeSeed;
  db.settings.finance = financeBeforeSeed;
  // The owner's Token packages (October 2026), so the Buy Tokens page shows the real shop.
  db.settings.finance = { ...(db.settings.finance || {}), packages: [[5, 599], [10, 1299], [20, 2399], [50, 5699], [100, 11099]].map(([n, cents]) => ({ id: 'pkg_' + n, tokens: n * 100, priceCents: cents, bonusTokens: 0, active: true, xsollaSku: 'tokenblox_' + n })) };
  if (db.settings.shop === undefined) delete db.settings.shop;

  // The seed moves dates and match ids after writing ledger entries, so their seals no longer
  // match. Drop them: the server seals the whole dummy ledger on its first load.
  for (const e of db.ledger) delete e.seal;
  delete db.ledgerSeal;
  // Journal entries written after the gift card store's key was loaded are sealed; drop those
  // too, so the server seals the whole dummy journal in one chain on its first load.
  for (const e of db.finance?.journal || []) delete e.seal;

  // ---------- Sessions (preview personas only) ----------
  const meta = { ip: '127.0.0.1', userAgent: 'TokenBlox preview' };
  const sessions = {
    player: createSession(db, U.Vortex.id, meta),
    rival: createSession(db, U.Jinx.id, meta),
    admin: createSession(db, admin.id, meta),
    mod: createSession(db, mod.id, meta),
    helper: createSession(db, helper.id, meta)
  };

  return {
    db,
    sessions,
    ids: {
      vortex: U.Vortex, admin, mod, helper, jinx: U.Jinx,
      live1v1: live1v1.id, ready2v2: ready2v2.id, disputed: disputed.id, settled: history[3].id,
      team: T.frontier.id, tournament: hexId('trn', 'd', 1), tournamentGroups: hexId('trn', 'd', 5), tournamentDone: hexId('trn', 'd', 6), supportOpen: supOpen.id, supportResolved: supResolved.id
    }
  };
};
