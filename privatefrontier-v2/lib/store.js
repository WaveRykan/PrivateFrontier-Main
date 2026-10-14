const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA_DIR = path.join(__dirname, '..', 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');

function defaultDb() {
  return {
    schemaVersion: 9,
    users: [],
    inviteCodes: [],
    matches: [],
    matchmakingQueue: [],
    matchOffers: [],
    tournaments: [],
    tournamentTemplates: [],
    teams: [],
    teamInvites: [],
    supportRequests: [],
    tokenPurchaseRequests: [],
    giftCards: [],
    ledger: [],
    sessions: [],
    adminActions: [],
    auditLog: [],
    notifications: [],
    referrals: [],
    playerMarkers: [],
    announcements: [],
    bannedIps: [],
    giveaways: [],
    banAppealCases: [],
    settings: {
      platformFeePercent: 10,
      // No free Tokens at sign-up (owner decision): every new account starts at 0.
      startingTestBalanceCents: 0,
      regions: ['EU', 'NA', 'ME'],
      modes: ['1v1', '2v2'],
      allowedFirstTo: [3, 5, 7],
      // First-to choices for new matches. "3+2" is first to 3, win by 2.
      firstToOptions: ['3', '5', '7', '3+2', '5+2'],
      rulesets: ['Standard', 'Competitive'],
      allowedEntriesCents: [50, 100, 200, 500, 1000],
      minimumEntryCents: 50,
      maximumEntryCents: 100000,
      referralRewardCents: 0,
      supportUploadMaxBytes: 15 * 1024 * 1024,
      resultDelaySeconds: 120,
      resultSubmissionTimeoutSeconds: 600,
      readyTimeoutSeconds: 240,
      disputeEvidenceSeconds: 300,
      teamInviteExpiryHours: 72,
      privateMatchExpiryMinutes: 60,
      openMatchExpiryMinutes: 20,
      games: [{ id: 'frontier', name: 'Frontier', platform: 'Roblox', enabled: true }],
      requireRobloxForMatches: false,
      blockSameNetworkMatches: true,
      // Piece 11 protections, editable on Admin -> Security.
      security: {
        minDiscordAgeDays: 3,
        maxNewAccountsPerIpPerDay: 3,
        staffIdleHours: 12,
        playerIdleDays: 7,
        gainAlertCents: 50000,
        staffDailyMintCents: 500000,
        autoPauseOnTamper: true
      },
      maintenance: {
        enabled: false,
        message: '',
        matchCreate: false,
        matchJoin: false,
        transactions: false,
        support: false,
        giftCards: false,
        tokenRequests: false,
        tournaments: false,
        teams: false,
        profileEdits: false,
        shop: false,
        tips: false
      }
    }
  };
}

// Per-request values server.js requireUser() puts on the signed-in player for the page layout.
// They are never part of the stored player record.
const REQUEST_ONLY_USER_FIELDS = ['balanceCents', 'unreadNotificationsCount', 'unreadMatchCount', 'unreadSupportCount', 'unreadTeamCount', 'platformMaintenance'];
function normalizeDb(db) {
  const base = defaultDb();
  const oldSchema = Number(db.schemaVersion || 0);
  for (const key of ['users','inviteCodes','matches','matchmakingQueue','matchOffers','tournaments','tournamentTemplates','teams','teamInvites','supportRequests','tokenPurchaseRequests','giftCards','ledger','sessions','adminActions','auditLog','notifications','referrals','playerMarkers','announcements','bannedIps','giveaways','banAppealCases']) {
    if (!Array.isArray(db[key])) db[key] = [];
  }
  db.settings = { ...base.settings, ...(db.settings || {}) };
  db.settings.platformFeePercent = 10;
  db.settings.security = { ...base.settings.security, ...(db.settings.security || {}) };
  // Piece 11: sessions keep only a hash of the cookie value.
  for (const s of db.sessions) {
    if (s && s.token) { s.tokenHash = crypto.createHash('sha256').update(String(s.token)).digest('hex'); delete s.token; }
  }
  // Piece 11: seal the Token ledger once; from then on every new entry is sealed as it is written.
  // If TokenBlox has saved a sealed ledger before (data/ledger.head) the marker cannot just be
  // deleted to get hand edits sealed: they stay unsealed and the integrity check flags them.
  // Only with the permanent key: without it the marker is not set, so sealing happens on the
  // first load that has the key instead of with a key that cannot be checked later.
  if (!db.ledgerSeal && require('./security').hasPermanentKey()) {
    const security = require('./security');
    if (!security.ledgerHeadExists()) { security.sealLedger(db); require('./journal').sealFirstTime(db); }
    db.ledgerSeal = { version: 1, sealedAt: new Date().toISOString(), entriesAtStart: db.ledger.length };
  }
  if (!Array.isArray(db.securityEvents)) db.securityEvents = [];
  // Piece 11: the starting balance is recorded per player (starterCreditAt), so an account made
  // by TokenBlox Bot gets it only at its first website sign-in. Everyone before this had it.
  // Mandatory account setup (lib/onboarding.js) holds back new players only: everyone who
  // already had an account when it arrived keeps using TokenBlox as before.
  if (!db.settings.setupGateV1) {
    const at = new Date().toISOString();
    for (const u of db.users) if (!u.onboarding?.completedAt) u.onboarding = { ...(u.onboarding && typeof u.onboarding === 'object' ? u.onboarding : {}), grandfatheredAt: at };
    db.settings.setupGateV1 = true;
  }
  // The Roblox unlink fee moved from 2 to 3 Tokens. A saved price still on the old default
  // follows; a price staff chose themselves (Admin → Platform → Shop & VIP) is kept.
  if (!db.settings.unlinkFee3) {
    if (db.settings.shop && Number(db.settings.shop.unlinkCents) === 200) db.settings.shop.unlinkCents = 300;
    db.settings.unlinkFee3 = true;
  }
  // Owner request (October 2026): Admins and Mods can open the Shop settings. Added once to role
  // permissions the owner already saved; the owner can still take it away on the Roles page.
  if (!db.settings.shopPermissionAdded) {
    for (const role of ['admin', 'mod']) {
      const saved = db.settings.rolePermissions?.[role];
      if (Array.isArray(saved) && !saved.includes('shop')) saved.push('shop');
    }
    db.settings.shopPermissionAdded = true;
  }
  // Owner request (October 2026): a two-step code keeps finance changes open for 30 minutes
  // instead of 10. A window still on the old default moves once; another value the owner
  // chose in Admin → Finance is kept.
  if (!db.settings.mfaWindow30) {
    if (db.settings.finance && Number(db.settings.finance.mfaWindowMinutes) === 10) db.settings.finance.mfaWindowMinutes = 30;
    db.settings.mfaWindow30 = true;
  }
  // Owner decision: new accounts start with 0 Tokens and $0. The old 100-Token starting credit
  // is switched off for good; balances players already have are not touched.
  db.settings.startingTestBalanceCents = 0;
  if (!db.settings.starterCreditTracked) {
    for (const u of db.users) if (!u.starterCreditAt) u.starterCreditAt = u.createdAt || new Date().toISOString();
    db.settings.starterCreditTracked = true;
  }
  db.settings.maintenance = { ...base.settings.maintenance, ...(db.settings.maintenance || {}) };
  // Piece 8: open matches expire after 20 minutes instead of 60. Moved once; staff can still
  // pick another value in Admin -> Platform.
  if (!db.settings.openExpiry20) {
    if (Number(db.settings.openMatchExpiryMinutes) === 60) db.settings.openMatchExpiryMinutes = 20;
    db.settings.openExpiry20 = true;
  }

  {
    const { parseLabel } = require('./score');
    const seen = new Set();
    db.settings.firstToOptions = (Array.isArray(db.settings.firstToOptions) ? db.settings.firstToOptions : [])
      .map((x) => parseLabel(x)?.label).filter((x) => x && !seen.has(x) && seen.add(x)).slice(0, 8);
    if (!db.settings.firstToOptions.length) db.settings.firstToOptions = base.settings.firstToOptions.slice();
  }

  if (oldSchema < 9) {
    db.settings.allowedEntriesCents = [50, 100, 200, 500, 1000];
    db.settings.minimumEntryCents = 50;
    db.settings.maximumEntryCents = 100000;
  }

  // Uploaded profile backgrounds join the Shop catalog (lib/shop.js).
  require('./shop').registerCustomBackgrounds(db);
  // Gift card store (lib/giftshop.js): adds the starter catalog once.
  require('./giftshop').state(db);
  // Staff roles (Admin < Mod < Owner). Keeps user.isAdmin as "is any kind of staff".
  require('./roles').normalizeRoles(db);

  for (const user of db.users) {
    // Copies saved by older versions (they were written on every page visit) are removed. The
    // request's own non-enumerable values (server.js requestOnly) are left alone.
    for (const key of REQUEST_ONLY_USER_FIELDS) if (Object.prototype.propertyIsEnumerable.call(user, key)) delete user[key];
    if (user.displayName === undefined) user.displayName = (user.discordGlobalName && !require('./badwords').badName(user.discordGlobalName) ? user.discordGlobalName : '') || user.username || 'Player';
    require('./connections').useRobloxName(db, user); // shown by Roblox username once linked
    if (!user.accountStanding) user.accountStanding = user.bannedAt ? 'suspended' : 'good';
    if (!user.platformPreference) user.platformPreference = 'both';
    if (user.maxEntryCents === undefined) user.maxEntryCents = null;
    if (!user.mainRegion) user.mainRegion = null;
    if (!Array.isArray(user.acceptableRegions)) user.acceptableRegions = [];
    if (!Array.isArray(user.savedMatchPresets)) user.savedMatchPresets = [];
    if (!Number.isInteger(user.favoritePresetIndex) || user.favoritePresetIndex < 0 || user.favoritePresetIndex >= user.savedMatchPresets.length) user.favoritePresetIndex = null;
    if (!user.lastMatchSettings) user.lastMatchSettings = null;
    if (user.displayNameChangedAt === undefined) user.displayNameChangedAt = null;
    if (!user.connections || typeof user.connections !== 'object') user.connections = {};
    user.connections.discord = {
      connected: Boolean(user.discordId),
      username: user.discordUsername || null,
      id: user.discordId || null
    };
    if (!user.connections.roblox) user.connections.roblox = { connected: false, username: null, userId: null, connectedAt: null, placeholder: true };
    if (!user.connections.twitch) user.connections.twitch = { connected: false, username: null, connectedAt: null, placeholder: true };
    if (!user.connections.x) user.connections.x = { connected: false, username: null, connectedAt: null, placeholder: true };
    user.streamerMode = {
      enabled: false,
      hideBalance: true,
      hideEarnings: true,
      hideUsername: false,
      hideMatchDetails: false,
      ...(user.streamerMode || {})
    };
    user.notificationPreferences = {
      matches: true,
      support: true,
      teams: true,
      referrals: true,
      tournaments: true,
      announcements: true,
      discordDms: true,
      ...(user.notificationPreferences || {})
    };
    if (!user.onboarding || typeof user.onboarding !== 'object') {
      user.onboarding = { completedAt: null, platform: user.platformPreference || null, region: user.mainRegion || null };
    }
    // Profile locker. Everyone starts with the "Newbie" title and no borders; more titles and
    // borders come from the Shop, from achievements, or from staff. ("No border" is simply not
    // wearing one, so it is never stored as an item.)
    if (!Array.isArray(user.ownedAvatars)) user.ownedAvatars = [];
    if (!Array.isArray(user.ownedTitles)) user.ownedTitles = ['newbie'];
    if (!Array.isArray(user.ownedBorders)) user.ownedBorders = [];
    if (!Array.isArray(user.ownedBackgrounds)) user.ownedBackgrounds = []; // nobody gets a free background
    user.ownedTitles = user.ownedTitles.filter((item) => item !== 'competitor');
    if (!user.ownedTitles.includes('newbie')) user.ownedTitles.unshift('newbie');
    user.ownedBorders = user.ownedBorders.filter((item) => item && item !== 'none');
    // The owner account owns every avatar, title and border, including everything in the Shop.
    // Everyone gets one free starter avatar at random (common), worn straight away if they
    // still wear the plain default.
    if (!user.starterAvatar) {
      const shop = require('./shop');
      user.starterAvatar = shop.randomStarterAvatar();
      if (!user.ownedAvatars.includes(user.starterAvatar)) user.ownedAvatars.push(user.starterAvatar);
      if (!user.profileCosmetics || !user.profileCosmetics.avatar || user.profileCosmetics.avatar === 'default') user.profileCosmetics = { ...(user.profileCosmetics || {}), avatar: user.starterAvatar };
    }
    if (user.staffRole === 'owner') {
      const all = require('./shop').allCosmetics();
      for (const [item] of all.avatar) if (!user.ownedAvatars.includes(item)) user.ownedAvatars.push(item);
      for (const [item] of all.title) if (!user.ownedTitles.includes(item)) user.ownedTitles.push(item);
      for (const [item] of all.border) if (!user.ownedBorders.includes(item)) user.ownedBorders.push(item);
      for (const [item] of all.background) if (!user.ownedBackgrounds.includes(item)) user.ownedBackgrounds.push(item);
    }
    if (!user.profileCosmetics || typeof user.profileCosmetics !== 'object') user.profileCosmetics = {};
    // The old plain avatars (Default, Cyan/Scarlet/Violet Core) are gone from every locker;
    // whoever wore one now wears their starter avatar.
    const legacyAvatars = require('./shop').LEGACY_AVATARS;
    user.ownedAvatars = user.ownedAvatars.filter((item) => !legacyAvatars.includes(item));
    if (user.starterAvatar && !user.ownedAvatars.includes(user.starterAvatar)) user.ownedAvatars.unshift(user.starterAvatar);
    user.profileCosmetics.avatar = user.ownedAvatars.includes(user.profileCosmetics.avatar) ? user.profileCosmetics.avatar : (user.starterAvatar || user.ownedAvatars[0] || 'default');
    user.profileCosmetics.title = user.ownedTitles.includes(user.profileCosmetics.title) ? user.profileCosmetics.title : 'newbie';
    user.profileCosmetics.border = user.ownedBorders.includes(user.profileCosmetics.border) ? user.profileCosmetics.border : 'none';
    user.profileCosmetics.background = user.ownedBackgrounds.includes(user.profileCosmetics.background) ? user.profileCosmetics.background : 'none';
    if (user.tokenPurchaseBlocked === undefined) user.tokenPurchaseBlocked = false;
    if (!user.referralCode) user.referralCode = ('TB' + String(user.id || '').replace(/[^a-z0-9]/gi,'').slice(-6) + crypto.createHash('sha1').update(String(user.id || '')).digest('hex').slice(0,4)).toUpperCase();
  }

  let usersByDiscordId = null;
  for (const request of db.supportRequests) {
    if (!Array.isArray(request.messages)) request.messages = [];
    // Every ticket is synced with the website now (owner decision, October 2026): the old
    // Discord-only marker is dropped, and a ticket opened in Discord by a player who has a
    // website account belongs to that account (lib/support.js attachTicketsToAccount).
    if ('discordOnly' in request) delete request.discordOnly;
    if (!request.userId && request.discordUserId) {
      if (!usersByDiscordId) { usersByDiscordId = new Map(); for (const u of db.users) if (u.discordId) usersByDiscordId.set(String(u.discordId), u); }
      const owner = usersByDiscordId.get(String(request.discordUserId));
      if (owner) {
        request.userId = owner.id;
        for (const message of request.messages) if (!message.authorUserId && message.authorRole === 'user' && String(message.authorDiscordId || '') === String(owner.discordId)) message.authorUserId = owner.id;
      }
    }
    // A reopen request decided on its Discord card before the website could decide them (only
    // website decisions carry reviewedByUserId): the bot already updated that card, so it is
    // never queued for a "decided on the website" card update.
    const rr = request.reopenRequest;
    if (rr && rr.status !== 'pending' && rr.discordReviewMessageId && !rr.discordReviewClosedAt && !rr.reviewedByUserId) rr.discordReviewClosedAt = rr.reviewedAt || new Date(0).toISOString();
    if (!request.status) request.status = 'open';
    if (request.status === 'closed') request.status = 'resolved';
    if (!request.discordChannelId && request.discordThreadId) request.discordChannelId = request.discordThreadId;
    if (request.claimedByDiscordId === undefined) request.claimedByDiscordId = null;
    if (request.claimedAt === undefined) request.claimedAt = null;
    if (request.resolvedAt === undefined) request.resolvedAt = null;
    if (request.resolvedByDiscordId === undefined) request.resolvedByDiscordId = null;
    if (request.resolutionCategory === undefined) request.resolutionCategory = null;
    if (request.resolutionReason === undefined) request.resolutionReason = null;
    if (request.emergencyEscalatedAt === undefined) request.emergencyEscalatedAt = null;
    if (request.emergencyEscalatedByDiscordId === undefined) request.emergencyEscalatedByDiscordId = null;
    if (request.emergencyMisuseWarningAt === undefined) request.emergencyMisuseWarningAt = null;
    if (request.emergencyMisuseWarningByDiscordId === undefined) request.emergencyMisuseWarningByDiscordId = null;
    if (request.reopenRequest === undefined) request.reopenRequest = null;
    if (!Number.isInteger(request.discordStateVersion)) request.discordStateVersion = 0;
    if (!Number.isInteger(request.discordStateDeliveredVersion)) request.discordStateDeliveredVersion = 0;
    for (const message of request.messages) {
      if (!Array.isArray(message.attachments)) message.attachments = [];
    }
    if (!request.feedback) request.feedback = null;
    if (!Array.isArray(request.transcriptSnapshots)) request.transcriptSnapshots = [];
  }

  for (const team of db.teams) {
    if (!Array.isArray(team.memberIds)) team.memberIds = team.ownerId ? [team.ownerId] : [];
    if (team.ownerId && !team.memberIds.includes(team.ownerId)) team.memberIds.unshift(team.ownerId);
    team.memberIds = [...new Set(team.memberIds.filter(Boolean))];
    // TokenBlox teams are the persistent roster used for 2v2: owner + one teammate.
    // Do not silently delete legacy members; mark every team as 2-player capacity and
    // require owners to remove any legacy extras before using the roster competitively.
    team.maxMembers = 2;
    if (!team.roles || typeof team.roles !== 'object') team.roles = {};
    if (team.ownerId) team.roles[team.ownerId] = 'owner';
    for (const memberId of team.memberIds) if (!team.roles[memberId]) team.roles[memberId] = 'member';
    if (!Array.isArray(team.activity)) team.activity = [];
  }

  for (const invite of db.teamInvites) {
    if (!invite.expiresAt && invite.createdAt) {
      invite.expiresAt = new Date(new Date(invite.createdAt).getTime() + Number(db.settings.teamInviteExpiryHours || 72) * 3600000).toISOString();
    }
    if (invite.status === 'pending' && invite.expiresAt && new Date(invite.expiresAt).getTime() <= Date.now()) invite.status = 'expired';
    const inviteTeam = db.teams.find((team) => team.id === invite.teamId);
    if (invite.status === 'pending' && inviteTeam && (inviteTeam.memberIds || []).length >= 2 && !(inviteTeam.memberIds || []).includes(invite.invitedUserId)) {
      invite.status = 'expired';
      invite.respondedAt = invite.respondedAt || new Date().toISOString();
    }
  }

  for (const tournament of db.tournaments) {
    if (!tournament.format) tournament.format = 'single_elimination';
    if (!['single_elimination','double_elimination','round_robin','swiss','most_wins','points_race','groups_bracket'].includes(tournament.format)) tournament.format = 'single_elimination';
    if (!['registration','random','ranked','manual'].includes(tournament.seeding)) tournament.seeding = 'registration';
    if (!Array.isArray(tournament.entrants)) tournament.entrants = [];
    if (!Array.isArray(tournament.bracketStages)) tournament.bracketStages = [];
    if (!Array.isArray(tournament.playerIds)) tournament.playerIds = [];
    if (!Array.isArray(tournament.teamIds)) tournament.teamIds = [];
    if (!Array.isArray(tournament.matchIds)) tournament.matchIds = [];
    if (!Array.isArray(tournament.prizeTransactionIds)) tournament.prizeTransactionIds = [];
    tournament.maxEntrants = Math.max(2, Math.min(128, Number(tournament.maxEntrants || tournament.maxPlayers || 16)));
    tournament.maxPlayers = tournament.maxEntrants;
    if (!tournament.ruleset) tournament.ruleset = 'Standard';
    if (!Number.isInteger(Number(tournament.firstTo))) tournament.firstTo = 5;
    if (tournament.checkInRequired === undefined) tournament.checkInRequired = false;
    if (tournament.spectatorVisible === undefined) tournament.spectatorVisible = true;
    if (tournament.needsAdmin === undefined) tournament.needsAdmin = false;
    if (!tournament.phase) tournament.phase = ['most_wins','points_race'].includes(tournament.format) ? 'ladder' : tournament.format === 'groups_bracket' ? 'groups' : 'competition';
    if (!Array.isArray(tournament.ladderQueue)) tournament.ladderQueue = [];
    if (!Array.isArray(tournament.ladderMatches)) tournament.ladderMatches = [];
    if (!Array.isArray(tournament.opponentHistory)) tournament.opponentHistory = [];
    if (!Array.isArray(tournament.roundSchedule)) tournament.roundSchedule = [];
    if (!Array.isArray(tournament.groups)) tournament.groups = [];
    if (!Array.isArray(tournament.groupRoundSchedule)) tournament.groupRoundSchedule = [];
    if (!Number.isInteger(Number(tournament.swissRounds))) tournament.swissRounds = Math.max(3, Math.min(8, Math.ceil(Math.log2(Math.max(2, tournament.maxEntrants))) + 1));
    if (!Number.isInteger(Number(tournament.openDurationMinutes))) tournament.openDurationMinutes = 60;
    tournament.openDurationMinutes = Math.max(0, Math.min(1440, Number(tournament.openDurationMinutes || 0)));
    if (!Number.isInteger(Number(tournament.maxOpponentRepeats))) tournament.maxOpponentRepeats = 2;
    tournament.maxOpponentRepeats = Math.max(1, Math.min(20, Number(tournament.maxOpponentRepeats || 2)));
    if (!Number.isInteger(Number(tournament.repeatCooldownMinutes))) tournament.repeatCooldownMinutes = 10;
    tournament.repeatCooldownMinutes = Math.max(0, Math.min(1440, Number(tournament.repeatCooldownMinutes || 0)));
    if (!Number.isInteger(Number(tournament.pointsPerWin))) tournament.pointsPerWin = 3;
    if (!Number.isInteger(Number(tournament.pointsPerLoss))) tournament.pointsPerLoss = 0;
    if (!Number.isInteger(Number(tournament.groupSize))) tournament.groupSize = 4;
    tournament.groupSize = Math.max(3, Math.min(8, Number(tournament.groupSize || 4)));
    if (!Number.isInteger(Number(tournament.advancePerGroup))) tournament.advancePerGroup = 2;
    tournament.advancePerGroup = Math.max(1, Math.min(tournament.groupSize - 1, Number(tournament.advancePerGroup || 2)));
    if (tournament.pausedAt === undefined) tournament.pausedAt = null;
    if (tournament.endsAt === undefined) tournament.endsAt = null;
    if (tournament.finalizingAt === undefined) tournament.finalizingAt = null;
    if (!tournament.entrants.length && tournament.mode !== '2v2' && tournament.playerIds.length) {
      tournament.entrants = tournament.playerIds.map((userId,index)=>({
        id:userId,type:'user',registeredAt:tournament.createdAt||now(),registrationIndex:index,
        checkedInUserIds:[],checkedInAt:null,seed:null,losses:0,wins:0,status:'registered',
        eliminatedAt:null,eliminatedStage:null
      }));
    }
    for (let index = 0; index < tournament.entrants.length; index++) {
      const entrant = tournament.entrants[index];
      if (!entrant.type) entrant.type = tournament.mode === '2v2' ? 'team' : 'user';
      if (!entrant.registeredAt) entrant.registeredAt = tournament.createdAt || now();
      if (!Number.isInteger(entrant.registrationIndex)) entrant.registrationIndex = index;
      if (!Array.isArray(entrant.checkedInUserIds)) entrant.checkedInUserIds = [];
      if (entrant.checkedInAt === undefined) entrant.checkedInAt = null;
      if (entrant.seed === undefined) entrant.seed = null;
      if (!Number.isInteger(Number(entrant.losses))) entrant.losses = 0;
      if (!Number.isInteger(Number(entrant.wins))) entrant.wins = 0;
      if (!Number.isInteger(Number(entrant.points))) entrant.points = 0;
      if (!Number.isInteger(Number(entrant.matchesPlayed))) entrant.matchesPlayed = Number(entrant.wins || 0) + Number(entrant.losses || 0);
      if (!Number.isInteger(Number(entrant.groupWins))) entrant.groupWins = 0;
      if (!Number.isInteger(Number(entrant.groupLosses))) entrant.groupLosses = 0;
      if (!Number.isInteger(Number(entrant.groupPoints))) entrant.groupPoints = 0;
      if (entrant.groupId === undefined) entrant.groupId = null;
      if (!entrant.status) entrant.status = 'registered';
      if (entrant.eliminatedAt === undefined) entrant.eliminatedAt = null;
      if (entrant.eliminatedStage === undefined) entrant.eliminatedStage = null;
    }
  }

  for (const match of db.matches) {
    if (!Array.isArray(match.creatorPlayerIds)) match.creatorPlayerIds = match.creatorId ? [match.creatorId] : [];
    if (!Array.isArray(match.joinerPlayerIds)) match.joinerPlayerIds = match.joinerId ? [match.joinerId] : [];
    match.creatorPlayerIds = [...new Set(match.creatorPlayerIds.filter(Boolean))];
    match.joinerPlayerIds = [...new Set(match.joinerPlayerIds.filter(Boolean))];
    if (match.creatorId && !match.creatorPlayerIds.includes(match.creatorId)) match.creatorPlayerIds.unshift(match.creatorId);
    if (match.joinerId && !match.joinerPlayerIds.includes(match.joinerId)) match.joinerPlayerIds.unshift(match.joinerId);
    if (match.creatorTeamId === undefined) match.creatorTeamId = null;
    if (match.joinerTeamId === undefined) match.joinerTeamId = null;
    if (!Array.isArray(match.winnerPlayerIds)) {
      match.winnerPlayerIds = match.winnerId
        ? (match.winnerId === match.creatorId ? [...match.creatorPlayerIds] : match.winnerId === match.joinerId ? [...match.joinerPlayerIds] : [match.winnerId])
        : [];
    }
    if (!Array.isArray(match.readyUserIds)) match.readyUserIds = [];
    if (!Array.isArray(match.reports)) match.reports = [];
    if (!Array.isArray(match.chat)) match.chat = [];
    if (!Array.isArray(match.events)) match.events = [];
    if (!Array.isArray(match.cancelVotes)) match.cancelVotes = [];
    if (!Array.isArray(match.evidence)) match.evidence = [];
    if (!Number.isInteger(match.evidenceRound)) match.evidenceRound = match.evidence.length ? 1 : 0;
    if (!match.platformPreference) match.platformPreference = 'both';
    if (match.strictPlatformLock === undefined) match.strictPlatformLock = false;
    if (!match.visibility) match.visibility = 'public';
    if (match.privateCode === undefined) match.privateCode = null;
    if (match.privateExpiresAt === undefined) match.privateExpiresAt = null;
    if (match.resultAvailableAt === undefined) match.resultAvailableAt = match.startedAt ? new Date(new Date(match.startedAt).getTime() + Number(db.settings.resultDelaySeconds || 120) * 1000).toISOString() : null;
    if (match.disputeDeadlineAt === undefined) match.disputeDeadlineAt = null;
    if (match.disputeReason === undefined) match.disputeReason = null;
    if (match.disputePausedAt === undefined) match.disputePausedAt = null;
    if (match.spectatorVisible === undefined) match.spectatorVisible = true;
    if (match.robloxServerRegion === undefined) match.robloxServerRegion = null;
    if (match.pingEvidenceMs === undefined) match.pingEvidenceMs = null;
    if (match.serverNote === undefined) match.serverNote = null;
  }

  // Every match and tournament belongs to a game; Frontier is the first and default one.
  if (!Array.isArray(db.settings.games) || !db.settings.games.length) db.settings.games = base.settings.games.map((g) => ({ ...g }));
  for (const g of db.settings.games) { g.id = String(g.id || '').toLowerCase().replace(/[^a-z0-9-]/g, '') || 'game'; g.name = String(g.name || g.id); g.platform = String(g.platform || 'Roblox'); g.enabled = g.enabled !== false; }
  // Rules lists still equal to an older shipped default follow the current defaults (lib/rules.js).
  require('./rules').upgradeStoredRules(db);
  // Discord announcement channels still equal to the old server's defaults move to the new ones.
  require('./discord').moveOldDefaults(db);
  // The ready timer is 4 minutes (owner decision, October 2026); a stored 10 minutes was the old
  // built-in default, so it moves to 4. Any other value staff chose stays.
  if (db.settings && Number(db.settings.readyTimeoutSeconds) === 600) db.settings.readyTimeoutSeconds = 240;
  const defaultGameId = (db.settings.games.find((g) => g.enabled) || db.settings.games[0]).id;
  for (const match of db.matches) if (!match.gameId) match.gameId = defaultGameId;
  for (const t of db.tournaments) if (!t.gameId) t.gameId = defaultGameId;

  db.schemaVersion = 9;
  return db;
}

// A missing or unreadable db.json is never silently replaced with an empty one while
// backups exist: the newest backup that parses is restored instead, and the owner is told
// (Admin -> Security). PF_ALLOW_FRESH_DB=1 skips this for a deliberate fresh start.
function restoreFromBackup(reason) {
  if (process.env.PF_ALLOW_FRESH_DB === '1') return null;
  const security = require('./security');
  for (const b of security.listBackups()) {
    try {
      const raw = require('zlib').gunzipSync(fs.readFileSync(path.join(security.backupDir(), b.name)));
      const parsed = JSON.parse(raw.toString('utf8'));
      if (!parsed || !Array.isArray(parsed.users)) continue;
      const restoredFrom = { backup: b.name, reason, at: now() };
      // The uploaded files of the same backup (missing or changed ones only; newer files stay).
      // Checked before anything is written: a file list naming a path outside the upload
      // folders is refused and the files are left as they are.
      let files = null;
      try {
        const list = security.backupManifestFor(path.join(security.backupDir(), b.name));
        files = list && fs.existsSync(list) ? security.readBackupManifest(list) : null;
      } catch (err) { restoredFrom.filesError = String(err.message || err).slice(0, 200); }
      parsed.securityState = { ...(parsed.securityState || {}), restoredFrom };
      if (fs.existsSync(DB_FILE)) fs.copyFileSync(DB_FILE, DB_FILE + '.broken-' + Date.now());
      // A deliberate reset (as scripts/restore-backup.js does): the older ledger in the backup is
      // expected, so the saved ledger head goes and the next save writes a fresh one. The owner is
      // told through db_restored (critical); there is no false "ledger looks edited" alert, so
      // Token actions are not paused automatically (the owner can pause them in Admin -> Platform).
      // Cleared before the restored file is written: a crash in between leaves the broken file
      // (restored again on the next start), never a restored ledger with the newer head.
      security.clearLedgerHead();
      if (files) {
        try {
          const r = security.restoreBackupFiles(path.join(security.backupDir(), b.name), { files });
          restoredFrom.files = { total: r.total, written: r.written, unchanged: r.unchanged, missing: r.missing.length, skipped: r.skipped.length };
        } catch (err) { restoredFrom.filesError = String(err.message || err).slice(0, 200); }
      }
      writeDbFile(JSON.stringify(parsed, null, 2));
      console.error('[store] db.json was ' + reason + '; restored from backup ' + b.name + (restoredFrom.files ? ' (' + restoredFrom.files.written + ' uploaded files written back)' : ''));
      return parsed;
    } catch (err) {
      console.error('[store] backup ' + b.name + ' could not be read:', err.message);
    }
  }
  return null;
}

function ensureDb() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (fs.existsSync(DB_FILE)) return;
  if (restoreFromBackup('missing')) return;
  fs.writeFileSync(DB_FILE, JSON.stringify(defaultDb(), null, 2), { mode: 0o600 });
}

// Written with fsync before the rename, so a power cut cannot leave a half-written file.
function writeDbFile(json) {
  const temp = `${DB_FILE}.tmp`;
  const fd = fs.openSync(temp, 'w', 0o600);
  // writeFileSync on the descriptor keeps writing until every byte is out (a single writeSync
  // can stop short on a full disk); the size is checked before the old file is replaced.
  const bytes = Buffer.from(json, 'utf8');
  try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  if (fs.statSync(temp).size !== bytes.length) { try { fs.unlinkSync(temp); } catch {} throw new Error('The database write was incomplete (is the disk full?). The previous file was kept.'); }
  fs.renameSync(temp, DB_FILE);
  try { const dir = fs.openSync(DATA_DIR, 'r'); try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); } } catch {}
}

// Release B2-0 shadow mode (tests only; never in production, never on by default): the live data
// is wrapped by the app store's change tracker (lib/appStore/tracker.js), and every save checks
// that the records it marked as changed cover everything that really changed. Misses and shared
// objects (aliases) are appended to PF_APPSTORE_SHADOW_REPORT. Storage does not change: db.json is
// still written exactly as before. Run with `npm run test:appstore:shadow`.
const APPSTORE_SHADOW = process.env.NODE_ENV !== 'production' && process.env.PF_APPSTORE_SHADOW === '1';
let shadow = null;
function shadowAttach(data) {
  const T = require('./appStore/tracker');
  const tracker = T.createTracker(data);
  shadow = { tracker, before: T.snapshot(data), checks: 0, aliases: 0 };
  return tracker.db;
}
function shadowCheck() {
  if (!shadow) return;
  const T = require('./appStore/tracker');
  const after = T.snapshot(shadow.tracker.raw);
  const missed = T.verify(shadow.before, after, shadow.tracker.changes());
  const aliases = shadow.tracker.aliases().slice(shadow.aliases);
  shadow.aliases += aliases.length;
  shadow.before = after;
  shadow.tracker.clear();
  shadow.checks++;
  const file = process.env.PF_APPSTORE_SHADOW_REPORT;
  if (!file) { if (missed.length) console.error('[appstore shadow] missed changes: ' + JSON.stringify(missed).slice(0, 2000)); return; }
  try {
    if (missed.length || aliases.length) fs.appendFileSync(file, JSON.stringify({ at: new Date().toISOString(), missed, aliases }) + '\n');
    fs.writeFileSync(file + '.status', JSON.stringify({ checks: shadow.checks, pid: process.pid }));
  } catch {}
}

// One live copy of the data per process. Every request and the background tick share it, so
// a slow request (for example a large support upload) can no longer save its old copy over
// changes made in the meantime. That used to silently erase payouts, refunds and gift card
// redemptions. The file stays the source of truth: it is read on start-up and read again
// whenever something outside this process rewrites it.
let liveDb = null;
let liveDbMtimeMs = 0;

// An action cut off by the one-at-a-time lock (security.serialize) may not touch the database
// again: its changes were dropped and the next action is already running.
function refuseAbandoned() {
  const task = require('./security').currentTask();
  if (task && task.abandoned) throw Object.assign(new Error('This action took too long and was stopped. Nothing it changed was saved; please try again.'), { code: 'ACTION_ABANDONED', status: 503 });
}
// Preview as role (lib/rolePreview.js) is strictly read-only. The owner's GET requests during a
// preview run inside runReadOnly: loadDb() hands them a private copy of the data and saveDb() /
// saveSoon() do nothing, so a page that would normally update something as a side effect (match
// deadlines, read marks, last-seen times) changes nothing at all. The server's own timers keep
// running on the real data, so the site behaves normally for everyone else.
const readOnlyScope = new (require('async_hooks').AsyncLocalStorage)();
function runReadOnly(fn) { return readOnlyScope.run({ db: null, blockedSaves: 0 }, fn); }
function readOnlyState() { return readOnlyScope.getStore() || null; }
function loadDb() {
  const scope = readOnlyScope.getStore();
  if (scope) return scope.db || (scope.db = JSON.parse(JSON.stringify(loadLiveDb())));
  return loadLiveDb();
}
function loadLiveDb() {
  refuseAbandoned();
  ensureDb();
  const mtimeMs = fs.statSync(DB_FILE).mtimeMs;
  if (liveDb && mtimeMs === liveDbMtimeMs) return liveDb;
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
  } catch (err) {
    parsed = restoreFromBackup('unreadable (' + err.message.slice(0, 80) + ')');
    if (!parsed) throw err;
  }
  liveDb = normalizeDb(parsed);
  if (APPSTORE_SHADOW) liveDb = shadowAttach(liveDb);
  dataVersion++;
  // PostgreSQL is the authority for money records: add anything it has that the file lacks.
  try { require('./financeStore').reconcileLoaded(liveDb); } catch {}
  liveDbMtimeMs = fs.statSync(DB_FILE).mtimeMs;
  return liveDb;
}

// How long saves take (whole-file writes grow with the data): read by the server's health job.
const saveTimes = [];
function saveStats() {
  const list = saveTimes;
  const avg = list.length ? list.reduce((s, x) => s + x, 0) / list.length : 0;
  return { recent: list.length, avgMs: Math.round(avg), maxMs: Math.round(list.length ? Math.max(...list) : 0) };
}

// ===== Group commit (owner decision, October 2026; switch PF_GROUP_COMMIT=1, off by default) =====
// Low-risk player actions (chat, stickers, Ready, creating or joining a free match, read marks,
// profile looks; server.js GROUP_COMMIT_ROUTES) no longer each write the whole file. Their save
// is recorded as "in memory" (pendingGen) and ONE write is queued behind the actions already
// waiting; that write covers all of them. Each player's answer is held until the write that
// covers everything their action could have seen is on disk (server.js holdAnswer), so nobody is
// told "done" for something a crash could still undo. If that write fails, every held player gets
// "try again" (503), never a success.
// Everything else saves exactly as before, at once and durably, before anyone is answered: every
// action that is not on the list, and any listed action that moved Tokens, money, a match result,
// a ban or anything staff decide (markCritical below, plus a cheap check of the money and staff
// lists in case a new code path forgets to mark itself). Such a save also writes whatever low-risk
// changes were waiting. Ticks, payout jobs, provider syncs, the bot API, webhooks and page side
// effects never defer.
// Not with the finance PostgreSQL store (FINANCE_DATABASE_URL): it commits money per action,
// before the batch, and the two would have to commit in one transaction first (owner decision 3).
const GROUP_REQUESTED = process.env.PF_GROUP_COMMIT === '1';
const GROUP = GROUP_REQUESTED && !process.env.FINANCE_DATABASE_URL;
if (GROUP_REQUESTED && !GROUP) console.error('[group commit] PF_GROUP_COMMIT=1 is ignored while FINANCE_DATABASE_URL is set: every action saves at once.');
// Generations count deferred saves and are never reused. A generation is durable once a write
// covered it, or lost when an action failure or a failed write dropped it before that.
let pendingGen = 0, durableGen = 0, settledGen = 0, flushQueued = false, batchActions = 0;
const waiters = []; // { gen, resolve, reject }
const lost = []; // [from, to] generations dropped before they were written (rare; capped)
const gcStats = { writes: 0, flushes: 0, actions: 0, maxBatch: 0, dropped: 0, critical: 0 };
function groupCommitOn() { return GROUP; }
// What a held answer must wait for: everything changed in memory so far.
function pendingGeneration() { return pendingGen; }
function lostError() { return Object.assign(new Error('This action could not be saved. Please try again.'), { code: 'BATCH_DROPPED' }); }
function whenDurable(gen) {
  if (lost.some(([a, b]) => gen >= a && gen <= b)) return Promise.reject(lostError());
  if (gen <= durableGen) return Promise.resolve();
  return new Promise((resolve, reject) => waiters.push({ gen, resolve, reject }));
}
// Drops the low-risk changes that were only in memory (the caller drops the data itself); their
// players, and everyone whose answer depended on them, are told to try again.
function dropPending(reason) {
  if (pendingGen <= settledGen) return;
  gcStats.dropped += batchActions;
  console.error('[group commit] ' + batchActions + ' unsaved low-risk action(s) dropped (' + reason + '); their players are told to try again');
  lost.push([settledGen + 1, pendingGen]);
  if (lost.length > 200) lost.shift();
  // A fresh generation for what remains: the data is read again from disk, so it is durable.
  // (Without it, every answer and bot read would keep waiting on the lost generation until the
  // next low-risk action, and a critical action saved durably meanwhile would be told "try again".)
  pendingGen++;
  durableGen = settledGen = pendingGen; batchActions = 0;
  for (const w of waiters.splice(0)) w.reject(lostError());
}
// Called by code that moves Tokens or money, decides a match or changes what staff control: the
// running action then saves at once, durably, like every action did before group commit.
function markCritical(reason = 'critical') {
  const task = require('./security').currentTask();
  if (task && !task.critical) task.critical = reason;
}
// Lengths of the lists only money, results and staff decisions add to. A listed action that
// changes any of them saves at once even if the code path forgot markCritical. (Not the audit log:
// creating and joining a match write ordinary audit rows too; staff actions are never listed.)
// It only sees new entries: changes in place to critical records (a withdrawal's state, a ban, a
// role) are kept out of group commit by the route list in server.js (GROUP_COMMIT_ROUTES), so
// any route added there must be checked for them.
function criticalPrint(db) {
  let s = (db.ledger || []).length + '|' + (db.promoLedger || []).length + '|' + (db.adminActions || []).length + '|' + (db.bannedIps || []).length + '|' + (db.tokenPurchaseRequests || []).length + '|' + (db.giftCards || []).length + '|' + (db.banAppealCases || []).length + '|' + ((db.giftShop && db.giftShop.deliveries) || []).length;
  const f = db.finance;
  if (f && typeof f === 'object') for (const k of Object.keys(f)) if (Array.isArray(f[k])) s += '|' + k + ':' + f[k].length;
  return s;
}
// server.js calls this when a listed action starts.
function beginDeferrable(task, db) { task.deferrable = true; task.criticalPrint = criticalPrint(db); }
function gcState() { return { on: GROUP, pending: pendingGen > settledGen, pendingGen, durableGen, waiting: waiters.length, batch: batchActions, ...gcStats }; }

function saveDb(db) {
  const scope = readOnlyScope.getStore();
  if (scope) { scope.blockedSaves++; return; }
  refuseAbandoned();
  const task = GROUP ? require('./security').currentTask() : null;
  if (task && task.deferrable && !task.critical) {
    if (criticalPrint(db) === task.criticalPrint) return deferSave(db, task);
    task.critical = 'critical list changed';
  }
  if (task && task.critical && task.deferrable) gcStats.critical++;
  fullSave(db);
}
function deferSave(db, task) {
  liveDb = db; dataVersion++;
  pendingGen++;
  if (!task.needGen) batchActions++;
  task.needGen = pendingGen;
  if (!flushQueued) {
    flushQueued = true;
    require('./security').serialize(async () => { flushQueued = false; if (liveDb && pendingGen > settledGen) fullSave(liveDb); })
      .catch((err) => console.error('[group commit] write failed:', err.message));
  }
}
function fullSave(db) {
  const startedAt = process.hrtime.bigint();
  ensureDb();
  const data = normalizeDb(db);
  // A ledger that no longer continues the saved head (db.json swapped for an older copy) is
  // recorded as ledger_tampered in this save; writeLedgerHead below then moves the head to the
  // current end and keeps the departure until the owner accepts it (lib/security.js).
  try { require('./security').guardLedgerHead(data); } catch {}
  // With PostgreSQL switched on (FINANCE_DATABASE_URL), money changes are committed there
  // first; if the database refuses, nothing is written and the request's changes are dropped.
  try { require('./financeStore').commit(data); } catch (err) { discardUncommitted(); throw err; }
  const gen = pendingGen, batch = batchActions;
  // Written without indentation: the same JSON at about half the size and write time.
  // A failed write keeps the old file; held low-risk answers become "try again".
  try { writeDbFile(JSON.stringify(data)); } catch (err) { if (gen > settledGen) discardUncommitted(); throw err; }
  if (APPSTORE_SHADOW) shadowCheck();
  liveDb = db;
  dataVersion++;
  liveDbMtimeMs = fs.statSync(DB_FILE).mtimeMs;
  try { require('./security').writeLedgerHead(db); } catch {}
  // This save also wrote any small marks that were waiting (saveSoon).
  if (saveSoonTimer) { clearTimeout(saveSoonTimer); saveSoonTimer = null; }
  saveSoonKeep = false;
  gcStats.writes++;
  const ms = Number(process.hrtime.bigint() - startedAt) / 1e6;
  if (gen > settledGen) {
    durableGen = settledGen = gen; batchActions -= batch;
    gcStats.flushes++; gcStats.actions += batch; gcStats.maxBatch = Math.max(gcStats.maxBatch, batch);
    for (let i = waiters.length - 1; i >= 0; i--) if (waiters[i].gen <= durableGen) waiters.splice(i, 1)[0].resolve();
  }
  // Per action: the "busy" estimate (server.js) divides the wait by the actions one write covers.
  saveTimes.push(batch > 1 ? ms / batch : ms);
  if (saveTimes.length > 50) saveTimes.shift();
}

// Marks the player's notifications that pass `test` as read. Read marks are written with the
// next save (saveSoon): opening a page or polling the match room never costs a whole-file save.
function markNotificationsRead(db, userId, test = () => true) {
  let changed = false;
  for (const n of notificationsOf(db, userId)) if (!n.readAt && test(n)) { n.readAt = now(); changed = true; }
  if (changed) saveSoon();
  return changed;
}

// Small changes nobody waits for (notification read marks, "last seen", the list of addresses a
// player signed in from, security events from refused requests) are not worth a whole-file save
// each: they go out with the next save, or after delayMs in one save through the same
// one-at-a-time queue as player actions. A crash in that window can only lose such marks, never
// a match, result, ticket or Token change.
// `keep` marks (security events of refused requests) must also survive a background job that
// fails for the first time (server.js runTickJobs saves them before the jobs run); the others
// (last seen, presence, read marks, session renewals) simply wait for their own save.
const SAVE_SOON_MS = 10000;
// "Last seen" and presence marks (owner decision, October 2026: up to 30–60 s may be lost in a
// crash, never anything else).
const PRESENCE_SAVE_MS = 45000;
let saveSoonTimer = null, saveSoonDue = 0, saveSoonKeep = false;
function saveSoon(delayMs = SAVE_SOON_MS, { keep = false } = {}) {
  const scope = readOnlyScope.getStore();
  if (scope) { scope.blockedSaves++; return; }
  if (keep) saveSoonKeep = true;
  const due = Date.now() + delayMs;
  if (saveSoonTimer && saveSoonDue <= due) return;
  if (saveSoonTimer) clearTimeout(saveSoonTimer);
  saveSoonDue = due;
  saveSoonTimer = setTimeout(flushSaveSoon, delayMs);
  if (saveSoonTimer.unref) saveSoonTimer.unref();
}
function saveSoonPending() { return Boolean(saveSoonTimer); }
function saveSoonMustKeep() { return Boolean(saveSoonTimer) && saveSoonKeep; }
function flushSaveSoon() {
  if (!saveSoonTimer) return Promise.resolve();
  clearTimeout(saveSoonTimer);
  saveSoonTimer = null;
  return require('./security').serialize(async () => {
    if (!liveDb) return; // dropped after a failed request: the marks are gone too, which is fine
    try { saveDb(liveDb); } catch (err) { console.error('[store] delayed save failed:', err.message); }
  });
}

// A request that failed half way must not leave its half-made changes in memory for the next
// save to write out: the next loadDb() reads the last saved file again. Safe because every
// state-changing request runs on its own (lib/security.js serialize).
function discardUncommitted() {
  const scope = readOnlyScope.getStore();
  if (scope) { scope.db = null; return; } // a preview request only had its own copy to drop
  dataVersion++;
  shadow = null;
  dropPending('an action failed and its changes were dropped');
  liveDb = null;
  liveDbMtimeMs = 0;
}

function id(prefix = 'id') { return `${prefix}_${crypto.randomBytes(8).toString('hex')}`; }
function now() { return new Date().toISOString(); }
function money(cents) {
  const value = Number(cents || 0) / 100;
  const digits = Number.isInteger(value) ? 0 : Math.abs(value * 10 - Math.round(value * 10)) < 1e-9 ? 1 : 2;
  return `${value.toFixed(digits)} Token${Math.abs(value) === 1 ? '' : 's'}`;
}
function userBalance(db, userId) { return db.ledger.filter((e) => e.userId === userId).reduce((s, e) => s + Number(e.amountCents || 0), 0); }
function matchPlayerIds(match) {
  const creator = Array.isArray(match.creatorPlayerIds) && match.creatorPlayerIds.length ? match.creatorPlayerIds : (match.creatorId ? [match.creatorId] : []);
  const joiner = Array.isArray(match.joinerPlayerIds) && match.joinerPlayerIds.length ? match.joinerPlayerIds : (match.joinerId ? [match.joinerId] : []);
  return [...new Set([...creator, ...joiner].filter(Boolean))];
}
function userLockedBalance(db, userId) {
  const active = new Set(db.matches.filter(m => matchPlayerIds(m).includes(userId) && !['settled','cancelled','no_contest'].includes(m.status)).map(m => m.id));
  let locked = 0;
  for (const entry of db.ledger) {
    if (entry.userId !== userId || !active.has(entry.matchId)) continue;
    if (entry.type === 'match_lock') locked += Math.abs(Number(entry.amountCents || 0));
    if (entry.type === 'match_refund' || entry.type === 'match_prize') locked = Math.max(0, locked - Math.abs(Number(entry.amountCents || 0)));
  }
  return locked;
}
// Every Token movement goes through here. Amounts must be whole cents within a sane range
// (no NaN, Infinity or fractions that could create Tokens out of rounding), and each entry is
// sealed into an HMAC chain so a hand edit of db.json is detected (lib/security.js).
const LEDGER_LIMIT_CENTS = 1e10;
// Funding classes (lib/finance.js). Entries written before them have no pool and count as promo.
const LEDGER_POOLS = ['promo', 'funded_pending', 'funded'];
// Legacy (unbacked) Tokens can never be created again: a positive legacy entry is only allowed
// when it gives back legacy Tokens a player already had (a refund, a legacy match prize paid
// out of legacy stakes, a transfer, a restored removal). `legacySeed` exists for the preview's
// dummy data and the tests and is refused in production.
const LEGACY_RETURN_TYPES = new Set(['match_refund', 'match_prize', 'transfer_in', 'tip_received', 'shop_refund', 'legacy_restore', 'decision_reversal']);
function appendLedger(db, { userId, amountCents, type, matchId = null, tournamentId = null, referralId = null, supportId = null, note = '', actorUserId = null, tipId = null, giveawayId = null, pool = 'promo', groupId = null, fundingRef = null, returnOf = null, idemKey = null, legacySeed = false }) {
  markCritical('tokens');
  const amount = amountCents === undefined || amountCents === null ? 0 : Number(amountCents);
  if (!Number.isSafeInteger(amount) || Math.abs(amount) > LEDGER_LIMIT_CENTS) throw new Error('Ledger refused an invalid amount: ' + String(amountCents));
  if (!type || typeof type !== 'string') throw new Error('Ledger refused an entry without a type.');
  if (userId && !(db.users || []).some((u) => u.id === userId)) throw new Error('Ledger refused an entry for an unknown player.');
  if (!LEDGER_POOLS.includes(pool)) throw new Error('Ledger refused an unknown funding class: ' + String(pool));
  // Paid (funded) Tokens can only appear with a funding reference or as the return of the
  // player's own locked Tokens; lib/finance.js is the only caller that sets these.
  if (pool !== 'promo' && amount > 0 && !fundingRef && !returnOf) throw new Error('Ledger refused ' + pool + ' Tokens without a funding reference.');
  if (pool === 'promo' && amount > 0 && !(userId === null && type === 'platform_fee') && !LEGACY_RETURN_TYPES.has(type)) {
    if (!legacySeed || process.env.NODE_ENV === 'production') throw Object.assign(new Error('Ledger refused unbacked Tokens (' + type + '): every new Token needs real financial backing.'), { code: 'UNBACKED' });
  }
  // An idempotency key can be used once: a retried request can never move Tokens twice.
  if (idemKey && (db.ledger || []).some((e) => e.idemKey === idemKey)) {
    const err = new Error('Ledger refused a duplicate operation: ' + idemKey);
    err.code = 'DUPLICATE';
    throw err;
  }
  const balanceBeforeCents = userBalance(db, userId);
  // sealV 2: the seal covers every field of the entry, including the funding class, so it
  // cannot be changed without the integrity check noticing. Older entries keep seal v1.
  const entry = {
    id: id('txn'), userId, amountCents: amount, type, matchId, tournamentId, referralId, supportId, ...(tipId ? { tipId } : {}), ...(giveawayId ? { giveawayId } : {}),
    note, actorUserId, currency: 'TOKEN', pool, ...(groupId ? { groupId } : {}), ...(fundingRef ? { fundingRef: String(fundingRef) } : {}), ...(returnOf ? { returnOf: String(returnOf) } : {}), ...(idemKey ? { idemKey: String(idemKey) } : {}),
    balanceBeforeCents, balanceAfterCents: balanceBeforeCents + amount, createdAt: now(), sealV: 2
  };
  const prev = db.ledger[db.ledger.length - 1];
  const seal = require('./security').entrySeal(prev?.seal || '', entry);
  if (seal) entry.seal = seal;
  db.ledger.push(entry);
  return entry;
}
function audit(db, { actorUserId = null, actorDiscordId = null, action, targetType = null, targetId = null, before = null, after = null, meta = null, reason = null }) {
  const actor = actorUserId ? (db.users || []).find((u) => u.id === actorUserId) : null;
  // before/after/meta are stored as copies: an audit row is a permanent snapshot and must not
  // change later when the live record it was taken from changes (several callers pass a live
  // list such as match.joinerPlayerIds; found by the Release B2-0 shadow test).
  const copy = (v) => (v === null || v === undefined ? v : JSON.parse(JSON.stringify(v)));
  const event = { id: id('aud'), actorUserId, actorDiscordId, actorRole: actor?.staffRole || null, action: String(action || ''), targetType, targetId, before: copy(before), after: copy(after), meta: copy(meta), ...(reason ? { reason: String(reason).slice(0, 500) } : {}), createdAt: now() };
  db.auditLog.push(event);
  return event;
}
// Notifications are deleted for good 24 hours after they were sent (owner decision). Run from the
// server tick, at most once a minute. Discord DMs only go out for the last 30 minutes, so this
// never drops one that is still waiting.
const NOTIFICATION_KEEP_MS = 24 * 3600000;
let lastNotificationPrune = 0;
function pruneNotifications(db, nowMs = Date.now()) {
  if (nowMs - lastNotificationPrune < 60000) return false;
  lastNotificationPrune = nowMs;
  const list = db.notifications || [], cut = nowMs - NOTIFICATION_KEEP_MS;
  const kept = list.filter((n) => Date.parse(n.createdAt || 0) >= cut);
  if (kept.length === list.length) return false;
  db.notifications = kept;
  return true;
}
function notify(db, userId, type, title, message = '', href = '') {
  if (!userId) return null;
  const user = userById(db, userId);
  const prefs = user?.notificationPreferences || {};
  const value = String(type || '');
  let category = null;
  if (value.startsWith('match') || value === 'rematch') category = 'matches';
  else if (value.startsWith('ticket')) category = 'support';
  else if (value.startsWith('team')) category = 'teams';
  else if (value === 'referral') category = 'referrals';
  else if (value === 'tournament') category = 'tournaments';
  else if (value === 'announcement') category = 'announcements';
  if (category && prefs[category] === false) return null;
  const item = { id: id('ntf'), userId, type, title: String(title || '').slice(0,120), message: String(message || '').slice(0,500), href: String(href || '').slice(0,500), createdAt: now(), readAt: null };
  db.notifications.push(item);
  return item;
}
function snapshotSupportTranscript(db, request) {
  request.transcriptSnapshots = Array.isArray(request.transcriptSnapshots) ? request.transcriptSnapshots : [];
  const snapshot = {
    id: id('transcript'),
    ticketId: request.id,
    createdAt: now(),
    status: request.status || 'resolved',
    resolvedAt: request.resolvedAt || null,
    resolvedByDiscordId: request.resolvedByDiscordId || null,
    resolutionCategory: request.resolutionCategory || null,
    resolutionReason: request.resolutionReason || null,
    matchId: request.matchId || null,
    messages: (request.messages || []).map((m) => ({
      id: m.id,
      authorUserId: m.authorUserId || null,
      authorDiscordId: m.authorDiscordId || null,
      authorName: m.authorName || null,
      authorRole: m.authorRole || null,
      source: m.source || null,
      kind: m.kind || 'message',
      content: m.content || '',
      attachments: (m.attachments || []).map((a) => ({
        id: a.id || null,
        name: a.name || 'Attachment',
        mime: a.mime || '',
        size: Number(a.size || 0),
        url: a.url || ''
      })),
      createdAt: m.createdAt || null
    })),
    actions: (db.auditLog || []).filter((x) => x.targetType === 'support' && x.targetId === request.id).map((x) => ({
      id: x.id,
      actorUserId: x.actorUserId || null,
      actorDiscordId: x.actorDiscordId || null,
      action: x.action,
      // Copies: a transcript is a frozen record and must not share objects with the audit rows.
      before: x.before == null ? null : JSON.parse(JSON.stringify(x.before)),
      after: x.after == null ? null : JSON.parse(JSON.stringify(x.after)),
      meta: x.meta == null ? null : JSON.parse(JSON.stringify(x.meta)),
      createdAt: x.createdAt
    }))
  };
  request.transcriptSnapshots.push(snapshot);
  return snapshot;
}

function addMatchEvent(match, type, text, actorUserId = null, meta = null) {
  match.events = Array.isArray(match.events) ? match.events : [];
  const event = { id: id('mev'), type, text: String(text || '').slice(0,500), actorUserId, meta, createdAt: now() };
  match.events.push(event);
  return event;
}
function userMatches(db, userId, idx = null) { return idx ? (idx.matchesByUser.get(userId) || []) : db.matches.filter((m) => matchPlayerIds(m).includes(userId)); }

// Bumped by every save, reload and dropped request; the caches below are keyed on it.
let dataVersion = 0;
// Per database object (tests and tools keep several) and per data version.
const memoStore = new WeakMap();
function memo(db, key, build) {
  if (!db || typeof db !== 'object') return build();
  let store = memoStore.get(db);
  if (!store || store.version !== dataVersion) { store = { version: dataVersion, values: new Map() }; memoStore.set(db, store); }
  if (store.values.has(key)) return store.values.get(key);
  if (store.values.size > 200) store.values.clear();
  const value = build();
  store.values.set(key, value);
  return value;
}
// ---------- Fast lookups for every request (Release B) ----------
// Each page used to scan the whole ledger (balance), notification list (bell), session list
// (sign-in check), match list and player list once or more per request, which made every request
// slower as the site grew. These lookups give the same answers. Two kinds:
//  - growingIndex: for lists that only grow (ledger, notifications, players). New items are added
//    on the next call; if the list was replaced or shortened, it is rebuilt.
//  - savedIndex: for lists whose items change in place (players joining a match, a session's
//    token being hashed during a save). Rebuilt after every save and whenever an item was added.
// Either way an addition made earlier in the same request is seen.
const listMark = (list) => (list.length ? list[list.length - 1] : null);
const pushTo = (map, key, item) => { const list = map.get(key); if (list) list.push(item); else map.set(key, [item]); };
function growingIndex(cache, list, init, add) {
  let st = cache.get(list);
  if (!st || st.n > list.length || (st.n && list[st.n - 1] !== st.last)) { st = { n: 0, last: null, value: init() }; cache.set(list, st); }
  for (let i = st.n; i < list.length; i++) if (list[i]) add(st.value, list[i]);
  st.n = list.length;
  st.last = listMark(list);
  return st.value;
}
function savedIndex(cache, list, build) {
  let st = cache.get(list);
  if (!st || st.version !== dataVersion || st.n !== list.length || st.last !== listMark(list)) {
    st = { version: dataVersion, n: list.length, last: listMark(list), value: build(list) };
    cache.set(list, st);
  }
  return st.value;
}

// A player's matches (same order as db.matches).
const matchIndexes = new WeakMap();
function matchesByUser(db) {
  return savedIndex(matchIndexes, db.matches || [], (list) => {
    const map = new Map();
    for (const m of list) for (const uid of matchPlayerIds(m)) pushTo(map, uid, m);
    return map;
  });
}
function matchesOf(db, userId) { return matchesByUser(db).get(userId) || []; }
// A tournament's matches (same order as db.matches). A match never changes tournament.
const tournamentMatchIndexes = new WeakMap();
function matchesOfTournament(db, tournamentId) {
  return savedIndex(tournamentMatchIndexes, db.matches || [], (list) => {
    const map = new Map();
    for (const m of list) if (m && m.tournamentId) pushTo(map, m.tournamentId, m);
    return map;
  }).get(tournamentId) || [];
}

// A player's ledger entries (same order as db.ledger). The ledger is append-only and sealed.
const ledgerIndexes = new WeakMap();
function ledgerByUser(db) { return growingIndex(ledgerIndexes, db.ledger || [], () => new Map(), (map, e) => { if (e.userId) pushTo(map, e.userId, e); }); }

// Read-only pages that show many players at once (leaderboard, dashboard, player search) use
// one index of every player's matches and ledger entries instead of scanning everything once
// per player.
function statsIndex(db) { return { matchesByUser: matchesByUser(db), ledgerByUser: ledgerByUser(db) }; }

// Player by id. Players are only ever added.
const userIndexes = new WeakMap();
function userById(db, userId) {
  const u = growingIndex(userIndexes, db.users || [], () => new Map(), (map, x) => { if (x.id && !map.has(x.id)) map.set(x.id, x); }).get(userId);
  return u && u.id === userId ? u : null;
}

// Token balance for showing it (header, wallet, shop, staff lists, the integrity check). A running
// total per player equals userBalance(), because ledger entries are never edited. Money
// operations themselves keep using userBalance() and lib/finance.js.
const balanceIndexes = new WeakMap();
function balanceOf(db, userId) {
  return growingIndex(balanceIndexes, db.ledger || [], () => new Map(), (map, e) => { if (e.userId) map.set(e.userId, (map.get(e.userId) || 0) + Number(e.amountCents || 0)); }).get(userId) || 0;
}

// A player's notifications, oldest first (same order as db.notifications). Read marks are set on
// the same objects, so they show at once.
const notificationIndexes = new WeakMap();
function notificationsOf(db, userId) {
  return growingIndex(notificationIndexes, db.notifications || [], () => new Map(), (map, n) => { if (n.userId) pushTo(map, n.userId, n); }).get(userId) || [];
}

// Site-wide figures (leaderboards, the home page totals). Exact while the data stays the same;
// after a change they are rebuilt, but while the site is busy at most once every maxAgeMs, so a
// stream of saves cannot make every visitor rebuild them over all players and matches. A change
// of `stamp` (for example the current minute) always rebuilds.
const snapshots = new WeakMap();
function snapshot(db, key, maxAgeMs, build, stamp = null) {
  if (!db || typeof db !== 'object') return build();
  let byKey = snapshots.get(db);
  if (!byKey) { byKey = new Map(); snapshots.set(db, byKey); }
  const hit = byKey.get(key), nowMs = Date.now();
  if (hit && hit.stamp === stamp && (hit.version === dataVersion || nowMs - hit.at < maxAgeMs)) return hit.value;
  const value = build();
  if (byKey.size > 200) byKey.clear();
  byKey.set(key, { version: dataVersion, at: nowMs, stamp, value });
  return value;
}

// Matches that are not finished, in db.matches order, without scanning every finished match. New
// matches are added at once; each call checks every candidate's current status, so one that
// started or finished is never shown wrongly. Rebuilt after saves (at most every 15 s while busy)
// to drop finished ones.
const OPEN_STATUSES = new Set(['waiting', 'ready', 'active', 'confirming', 'disputed', 'staff_review']);
const openIndexes = new WeakMap();
function openMatches(db) {
  const list = db.matches || [];
  let st = openIndexes.get(list), nowMs = Date.now();
  if (st && st.n <= list.length && (!st.n || list[st.n - 1] === st.last) && (st.version === dataVersion || nowMs - st.at < 15000)) {
    for (let i = st.n; i < list.length; i++) st.candidates.push(list[i]);
  } else {
    st = { version: dataVersion, at: nowMs, candidates: list.filter((m) => m && OPEN_STATUSES.has(m.status)) };
    openIndexes.set(list, st);
  }
  st.n = list.length;
  st.last = listMark(list);
  return st.candidates.filter((m) => m && OPEN_STATUSES.has(m.status));
}

// Session by the hash of its cookie (or an old plain token). Old plain-token sessions are hashed
// in place during a save, so this is rebuilt after every save.
const sessionIndexes = new WeakMap();
function sessionByHash(db, hash, token) {
  const map = savedIndex(sessionIndexes, db.sessions || [], (list) => {
    const m = new Map();
    for (const s of list) { if (!s) continue; if (s.tokenHash) pushTo(m, 'h:' + s.tokenHash, s); if (s.token) pushTo(m, 't:' + s.token, s); }
    return m;
  });
  const list = db.sessions || [];
  const candidates = [...(map.get('h:' + hash) || []), ...(token ? map.get('t:' + token) || [] : [])];
  // Same order as the list, so the first match is the one Array.find would return.
  if (candidates.length > 1) candidates.sort((a, b) => list.indexOf(a) - list.indexOf(b));
  return candidates;
}

// One win streak across every kind of match (1v1, 2v2 and tournament matches): each win adds
// one, a loss resets it, refunds and no contests do not count. A loss covered by a Streak
// Shield (user.streakProtectedMatchIds) neither adds nor resets. "Reset stats" in the Shop
// starts the count again from user.statsResetAt.
function streakOf(db, userId, idx = null) {
  const user = userById(db, userId);
  const protectedIds = new Set(user?.streakProtectedMatchIds || []);
  const since = Date.parse(user?.statsResetAt || 0) || 0;
  const settled = userMatches(db, userId, idx)
    .filter((m) => m.status === 'settled' && Date.parse(m.settledAt || m.createdAt || 0) >= since)
    .sort((a, b) => Date.parse(a.settledAt || a.createdAt || 0) - Date.parse(b.settledAt || b.createdAt || 0));
  let current = 0, best = 0;
  for (const m of settled) {
    const won = (Array.isArray(m.winnerPlayerIds) && m.winnerPlayerIds.includes(userId)) || m.winnerId === userId;
    if (won) { current++; best = Math.max(best, current); }
    else if (!protectedIds.has(m.id)) current = 0;
  }
  return { current, best };
}
function userStats(db, userId, idx = null) {
  const user = userById(db, userId);
  const statsSince = Date.parse(user?.statsResetAt || 0) || 0;
  const earningsSince = Date.parse(user?.earningsResetAt || 0) || 0;
  const settled = userMatches(db, userId, idx).filter((m) => m.status === 'settled' && Date.parse(m.settledAt || m.createdAt || 0) >= statsSince);
  const wins = settled.filter((m) => (Array.isArray(m.winnerPlayerIds) && m.winnerPlayerIds.includes(userId)) || m.winnerId === userId).length;
  const losses = settled.length - wins;
  const ledger = (idx ? (idx.ledgerByUser.get(userId) || []) : db.ledger).filter((e) => e.userId === userId && Date.parse(e.createdAt || 0) >= earningsSince);
  const earnedCents = ledger.filter((e) => ['match_prize','decision_reversal'].includes(e.type)).reduce((s,e)=>s+Number(e.amountCents||0),0);
  const feesPaidEntryCents = settled.reduce((sum, m) => sum + Number(m.entryCents || 0), 0);
  const profitCents = ledger.filter((e) => ['match_lock','match_prize','match_refund','decision_reversal'].includes(e.type)).reduce((s,e)=>s+Number(e.amountCents||0),0);
  const { current: streak, best: bestStreak } = streakOf(db, userId, idx);
  return { matches: settled.length, wins, losses, earnedCents, profitCents, streak, bestStreak, feesPaidEntryCents };
}

// Feature switches on Admin → Platform. Global maintenance pauses every one of them.
const MAINTENANCE_FEATURES = {
  matchCreate: { label: 'Match creation', help: 'Create match and Quick Match.' },
  matchJoin: { label: 'Match joining', help: 'Joining open or private matches.' },
  tournaments: { label: 'Tournament registration', help: 'Registering, checking in and queueing in tournaments. Running brackets keep going.' },
  teams: { label: 'Team changes', help: 'Creating teams, inviting and accepting invites.' },
  support: { label: 'New support tickets', help: 'Existing ticket conversations stay open.' },
  transactions: { label: 'Token transactions', help: 'Sensitive account changes such as connection fees, Token requests and gift cards.' },
  tokenRequests: { label: 'Token requests', help: 'The Purchase Tokens request form only.' },
  giftCards: { label: 'Gift card redemption', help: 'Players keep their codes and can redeem later.' },
  giftStore: { label: 'Gift card store', help: 'Buying gift cards from the store. Bought codes stay visible.' },
  profileEdits: { label: 'Profile edits', help: 'Display name, bio and identity changes.' },
  shop: { label: 'Shop & VIP', help: 'Buying profile items and VIP. Owned items keep working.' },
  tips: { label: 'Tips', help: 'Sending Tokens to other players.' }
};
function enabledGames(db) {
  const games = (db?.settings?.games || []).filter((g) => g.enabled !== false);
  return games.length ? games : [{ id: 'frontier', name: 'Frontier', platform: 'Roblox', enabled: true }];
}
function gameName(db, gameId) {
  const g = (db?.settings?.games || []).find((x) => x.id === gameId);
  return g ? g.name : 'Frontier';
}
// What players see (owner decision, October 2026): no game name while only one game is on.
function playerGameName(db, gameId) { return enabledGames(db).length > 1 ? gameName(db, gameId) : ''; }
// The wind-down (lib/financeAdmin.js) also pauses what creates new claims or moves claims between
// players: new tournament sign-ups ('tournamentJoin'; check-in and play in existing tournaments go on),
// Shop & VIP, tips and Token requests (finance review, Oct 2026).
const WIND_DOWN_PAUSES = ['tournamentJoin', 'shop', 'tips', 'tokenRequests'];
function featurePaused(db, key) {
  const m = db?.settings?.maintenance || {};
  if (db?.settings?.finance?.windDown === true && WIND_DOWN_PAUSES.includes(key)) return true;
  return Boolean(m.enabled || m[key]);
}

module.exports = { PRESENCE_SAVE_MS, groupCommitOn, pendingGeneration, whenDurable, markCritical, beginDeferrable, gcState, runReadOnly, readOnlyState, REQUEST_ONLY_USER_FIELDS, NOTIFICATION_KEEP_MS, pruneNotifications, markNotificationsRead, OPEN_STATUSES, saveSoon, saveSoonPending, saveSoonMustKeep, flushSaveSoon, saveStats, memo, snapshot, openMatches, statsIndex, userById, balanceOf, notificationsOf, sessionByHash, matchesOf, matchesOfTournament, LEGACY_RETURN_TYPES, discardUncommitted, DB_FILE, DATA_DIR, MAINTENANCE_FEATURES, featurePaused, enabledGames, gameName, playerGameName, defaultDb, normalizeDb, loadDb, saveDb, id, now, money, userBalance, userLockedBalance, appendLedger, audit, notify, snapshotSupportTranscript, addMatchEvent, matchPlayerIds, userMatches, userStats, streakOf };
