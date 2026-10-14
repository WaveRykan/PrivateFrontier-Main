// Tournaments in Discord (docs/discord/DESIGN.md §4–6 and the owner's decisions in PROGRESS.md):
// the announcement, the private (ephemeral) button answers, and private match alerts.
//
// Private alerts never use DMs. A player who opts in gets one private thread in the tournament
// channel that only they (and staff with Manage Threads) can see; it is reused for every
// tournament. Alerts @mention the player and delete themselves 15 minutes after they are sent
// (owner decision 6), showing a live "disappears" timer. Alerts are records in db.discordAlerts,
// created by the server tick from the live match state (never a per-player timer), checked
// again just before delivery, and keyed so the same alert can never be sent twice.
const { id, now, audit } = require('./store');

// An alert message lives 15 minutes in Discord (tests may shorten it outside production).
const ALERT_TTL_MS = process.env.NODE_ENV !== 'production' && /^\d+$/.test(process.env.PF_TEST_DISCORD_ALERT_TTL_MS || '') ? Number(process.env.PF_TEST_DISCORD_ALERT_TTL_MS) : 15 * 60000;
const THREAD_LEASE_MS = process.env.NODE_ENV !== 'production' && /^\d+$/.test(process.env.PF_TEST_DISCORD_LEASE_MS || '') ? Number(process.env.PF_TEST_DISCORD_LEASE_MS) : 60000; // thread create / delete requests
const MOVE_RETRY_MS = process.env.NODE_ENV !== 'production' && /^\d+$/.test(process.env.PF_TEST_DISCORD_MOVE_RETRY_MS || '') ? Number(process.env.PF_TEST_DISCORD_MOVE_RETRY_MS) : 60000; // first retry of a thread move (doubles, at most 30×)
const ALERT_LEASE_MS = process.env.NODE_ENV !== 'production' && /^\d+$/.test(process.env.PF_TEST_DISCORD_LEASE_MS || '') ? Number(process.env.PF_TEST_DISCORD_LEASE_MS) : 30000; // a handed-out alert waits 30 s for the bot's answer
const WARN_AT = [5, 2, 1];                // minutes before the ready deadline
const LIVE = new Set(['ready', 'active', 'confirming', 'disputed', 'staff_review']);
const NOTICE_WINDOW_MS = 10 * 60000;      // tournament notices older than this are not sent
const CHANNELS_URL = (guild, ch) => 'https://discord.com/channels/' + (guild || '@me') + '/' + ch;

const D = () => require('./discord');
const T = () => require('./tournaments');
const ts = (iso, style = 'R') => { const t = Math.floor(Date.parse(iso || '') / 1000); return Number.isFinite(t) ? '<t:' + t + ':' + style + '>' : '—'; };
const clip = (text, max) => { const t = String(text || ''); return t.length > max ? t.slice(0, max - 1) + '…' : t; };
const money = (c) => (Number(c || 0) / 100).toLocaleString('en-US', { maximumFractionDigits: 2 }) + ' Tokens';
// A prize amount of this tournament: Bonus Token prizes say "Bonus Tokens".
const prizeMoney = (t, c) => (t.prizeType === 'bonus' ? money(c).replace(/ Tokens$/, ' Bonus Tokens') : money(c));
const button = (label, customId, { style = 1, emoji = null, disabled = false } = {}) => ({ type: 2, style, label, custom_id: customId, ...(emoji ? { emoji: { name: emoji } } : {}), disabled: Boolean(disabled) });
const linkButton = (label, url, emoji = null) => ({ type: 2, style: 5, label, url, ...(emoji ? { emoji: { name: emoji } } : {}) });
const row = (...components) => ({ type: 1, components: components.filter(Boolean) });
const userOf = (db, uid) => (db.users || []).find((u) => u.id === uid) || null;
const guildId = () => process.env.DISCORD_GUILD_ID || '';

// ---------------- announcement ----------------
function statusLine(t) {
  if (t.status === 'completed') return '🏁 Completed';
  if (t.status === 'cancelled') return '⛔ Cancelled';
  if (t.status === 'running') return t.pausedAt ? '⏸️ Paused' : '🟢 Live';
  if (t.status === 'checkin') return '✅ Check-in open';
  return t.status === 'full' || t.entrants.length >= t.maxEntrants ? '🔒 Registration full' : '📝 Registration open';
}
function registrationLine(t) {
  const engine = T();
  if (['open'].includes(t.status) && t.entrants.length < t.maxEntrants) return 'Open';
  if (['open', 'full'].includes(t.status)) return engine.reservesAllowed(t) ? 'Full · reserve list open' : 'Full';
  if (t.status === 'running' && engine.lateJoinOpen(t)) return 'Late registration open';
  return 'Closed';
}
function tournamentMessage(db, t) {
  const engine = T();
  engine.ensureTournament(t);
  const game = ((db.settings && db.settings.games) || []).find((g) => g.id === (t.gameId || 'frontier'));
  const registered = t.entrants.filter((e) => !['withdrawn'].includes(String(e.status))).length;
  const unit = t.mode === '2v2' ? 'teams' : 'players';
  const rows = engine.prizeRows(t);
  const split = rows.length ? rows.map((r) => r.label + ': ' + prizeMoney(t, r.amountCents) + (r.places > 1 ? ' each' : '')).join(' · ') : '—';
  const rules = [...(t.extraRules || [])].slice(0, 4).map((r) => '• ' + r).join('\n');
  const fields = [
    { name: 'Game', value: clip((game && require('./store').playerGameName(db, game.id)) || (game && game.platform) || 'Roblox', 100), inline: true },
    { name: 'Mode', value: t.mode || '1v1', inline: true },
    { name: 'Format', value: engine.formatLabel(t.format), inline: true },
    { name: 'Region', value: String(t.region || '—'), inline: true },
    { name: 'Prize pool', value: t.prizeType === 'bonus' ? money(t.prizeCents).replace('Tokens', 'Bonus Tokens') + ' (promotional)' : money(t.prizeCents) + ' · Real Tokens', inline: true },
    { name: (t.mode === '2v2' ? 'Teams' : 'Players'), value: registered + ' / ' + t.maxEntrants + ' ' + unit, inline: true },
    { name: 'Prize distribution', value: clip(split, 1024), inline: false },
    { name: 'Start', value: t.startedAt ? 'Started ' + ts(t.startedAt, 'R') : t.startsAt ? ts(t.startsAt, 'F') + ' (' + ts(t.startsAt, 'R') + ')' : 'Set by staff', inline: true },
    { name: 'Registration', value: registrationLine(t), inline: true },
    { name: 'Check-in', value: t.checkInRequired ? 'Required · opens ' + Number(t.checkInLeadMinutes || 15) + ' min before the start' : 'Not required', inline: true },
    { name: 'Status', value: statusLine(t), inline: true }
  ];
  if (rules) fields.push({ name: 'Rules', value: clip(rules + '\nFull rules on TokenBlox.', 1024), inline: false });
  if (t.status === 'completed') {
    const placed = t.entrants.filter((e) => Number.isInteger(e.placement) && e.placement <= 3).sort((a, b) => a.placement - b.placement);
    if (placed.length) fields.push({ name: 'Winners', value: clip(placed.map((e) => engine.placeLabel(e.placement, e.placementTo || e.placement) + ': ' + engine.entrantName(db, t, e.id) + (Number(e.prizeCents) > 0 ? ' (' + prizeMoney(t, e.prizeCents) + ')' : '')).join('\n'), 1024), inline: false });
  }
  const buttons = [];
  const joinable = ['open', 'full'].includes(t.status) || (t.status === 'running' && engine.lateJoinOpen(t));
  if (joinable) buttons.push(button('Join Tournament', 'tbx:tr:join:' + t.id, { style: 3, emoji: '🏆' }));
  if (t.status === 'checkin') buttons.push(button('Check In', 'tbx:tr:checkin:' + t.id, { style: 3, emoji: '✅' }));
  if (['running', 'checkin'].includes(t.status)) buttons.push(button('My Tournament Match', 'tbx:tr:match:' + t.id, { style: 1, emoji: '⚔️' }));
  if (!['completed', 'cancelled'].includes(t.status)) buttons.push(button('Private alerts', 'tbx:alerts:setup:' + t.id, { style: 2, emoji: '🔔' }));
  buttons.push(linkButton('View Tournament', D().siteUrl('/tournaments/' + t.id)));
  return {
    embeds: [{ title: clip('🏆 ' + t.title, 256), description: clip(t.description || '', 1500) || undefined, color: t.status === 'cancelled' ? 0x8a8f98 : t.status === 'completed' ? 0x26c281 : 0xf5a524, fields, footer: { text: 'TokenBlox tournament · ' + t.id } }],
    components: [row(...buttons.slice(0, 5))]
  };
}

// ---------------- private answers ----------------
const reply = (...a) => D().reply(...a);
const COLORS = { ok: 0x26c281, warn: 0xf5a524, info: 0x2f7bff, error: 0xe5484d };
const viewBtn = (t) => linkButton('View Tournament', D().siteUrl('/tournaments/' + t.id));
function noAccount() {
  return reply('TokenBlox Account Required', ['We couldn\'t find your TokenBlox account.', 'Sign in with Discord on TokenBlox, link Roblox, then return here.'], { color: COLORS.warn, buttons: [linkButton('Go to TokenBlox', D().siteUrl('/'))] });
}
function needsRoblox(extra) {
  return reply('🔗 Roblox Verification Required', [extra || 'Your TokenBlox account was found, but your Roblox account isn\'t verified yet.', 'Link Roblox on TokenBlox, then return here and try again.'], { color: COLORS.warn, buttons: [linkButton('Link Roblox Account', D().siteUrl('/connections/roblox'), '🔗')] });
}
function alertsButton(user, t) {
  const a = user.discordAlerts || {};
  if (a.status === 'active' && a.threadId) return linkButton('Open my private alerts', CHANNELS_URL(guildId(), a.threadId), '🔔');
  return button('Set up private alerts', 'tbx:alerts:setup:' + t.id, { style: 2, emoji: '🔔' });
}
const IMPORTANT = ['', '🔔 **IMPORTANT — MATCH NOTIFICATIONS**', 'Tournament matches have deadlines.', 'When your opponent is assigned, TokenBlox will provide your match information and countdown through the tournament\'s private Discord interaction system.', 'Make sure your Discord server notifications are enabled and that you can access your private tournament alerts.', 'You must join your match and complete the required actions before the official deadline.'];

function registrationReply(db, user, t, result, { reserve = false } = {}) {
  if (reserve) return reply('📋 You\'re on the reserve list', ['You are reserve **#' + result.position + '** for **' + t.title + '**.', 'If a player misses their round 1 match, a checked-in reserve takes their place. Check in when check-in opens.', ...IMPORTANT], { color: COLORS.info, buttons: [alertsButton(user, t), viewBtn(t)] });
  const late = t.status === 'running';
  return reply('🏆 Registration Successful!', ['You\'ve successfully joined **' + t.title + '**!', late ? 'You joined late: your match starts right away. Press ⚔️ My Tournament Match to see it.' : 'You\'re officially registered. Good luck!', ...IMPORTANT], { color: COLORS.ok, buttons: [alertsButton(user, t), viewBtn(t)] });
}
function errorReply(t, err, code) {
  const e = String(err || '');
  const map = [
    [/already registered\.$/i, '✅ Already registered', 'You\'re already registered for **' + t.title + '**.'],
    [/team is already registered/i, 'Team already registered', 'This team is already registered for **' + t.title + '**.'],
    [/already registered in this tournament/i, 'Player already registered', 'One of your teammates is already registered through another team.'],
    [/registration is full|reserve list is full/i, 'Tournament full', '**' + t.title + '** is full.'],
    [/Late joins are closed/i, 'Late registration unavailable', 'Nobody is waiting for an opponent any more, so late registration is closed.'],
    [/Registration is closed/i, 'Registration closed', 'Registration for **' + t.title + '** is closed.'],
    [/cannot register for competitive/i, 'Account restricted', 'Your TokenBlox account can\'t register for tournaments right now. Contact support if you think this is a mistake.'],
    [/team owner/i, 'Captain only', 'Only the team owner (captain) can register a 2v2 team.'],
    [/exactly two players|valid 2v2 team|teammate must be eligible/i, 'Invalid team', e]
  ];
  if (code === 'roblox') return needsRoblox(e);
  const hit = map.find(([re]) => re.test(e));
  return reply(hit ? hit[1] : 'Couldn\'t register', [hit ? hit[2] : e || 'Please try again.'], { color: COLORS.warn, buttons: [viewBtn(t)] });
}
function eligibleTeams(db, t, user) {
  const engine = T();
  return (db.teams || []).filter((team) => team.ownerId === user.id).filter((team) => !engine.eligibleTeamForRegistration(db, t, user, team.id).error);
}
function teamPicker(t, teams, action) {
  return reply('Choose your team', ['You own more than one eligible team. Pick the team to ' + (action === 'rteam' ? 'put on the reserve list' : 'register') + ' for **' + t.title + '**.'], {
    color: COLORS.info,
    selects: { type: 3, custom_id: 'tbx:tr:' + action + ':' + t.id, placeholder: 'Choose a team', min_values: 1, max_values: 1, options: teams.slice(0, 25).map((team) => ({ label: clip(team.name, 100), value: team.id })) }
  });
}
// Common checks before any registration step. Returns a reply when the player cannot go on.
function gate(db, user, t, { joining = false } = {}) {
  if (!user) return noAccount();
  // The same account rule as signing in on the website: banned or suspended players can't join or
  // check in from Discord either (a suspension that just ended is lifted first).
  if (user.standingExpiresAt) require('./moderation').expireStandings({ ...db, users: [user] });
  if (user.bannedAt || user.accountStanding === 'suspended') return reply('Account restricted', ['Your TokenBlox account can\'t take part in tournaments right now. Contact support if you think this is a mistake.'], { color: COLORS.warn });
  // Roblox is required whenever Roblox linking is switched on (owner decision, as on the website).
  if (require('./connections').configured('roblox') && !require('./onboarding').robloxConnected(user)) return needsRoblox();
  if (!t || t.deletedAt) return reply('Tournament not found', ['This tournament no longer exists.'], { color: COLORS.error });
  if (t.status === 'cancelled') return reply('⛔ Tournament cancelled', ['**' + t.title + '** was cancelled.'], { color: COLORS.warn, buttons: [viewBtn(t)] });
  if (require('./store').featurePaused(db, 'tournaments')) return reply('Temporarily unavailable', ['Tournament registration and check-in are paused for maintenance. Please try again soon.'], { color: COLORS.warn });
  if (joining && require('./store').featurePaused(db, 'tournamentJoin')) return reply('Sign-ups closed', ['New tournament sign-ups are closed: TokenBlox is winding down.'], { color: COLORS.warn });
  // No request here: the bot's own address is never used. Tournaments use the player's
  // country of residence (set from their verified website visits), as on the website.
  const block = require('./countries').blockMessage(db, null, user, 'tournaments');
  if (block) return reply('Not available in your country', [block], { color: COLORS.warn, buttons: [viewBtn(t)] });
  return null;
}
function register(db, user, t, teamId, { reserve = false } = {}) {
  const engine = T();
  const r = reserve ? engine.joinReserve(db, t, user, teamId) : engine.registerEntrant(db, t, user, teamId);
  if (r.error) return { reply: errorReply(t, r.error, r.code) };
  audit(db, { actorUserId: user.id, action: reserve ? 'tournament_reserve_discord' : 'tournament_registered_discord', targetType: 'tournament', targetId: t.id });
  return { reply: registrationReply(db, user, t, r, { reserve }), changed: true };
}
function joinPress(db, user, t, { reserve = false } = {}) {
  const stop = gate(db, user, t, { joining: true }); if (stop) return { reply: stop };
  const engine = T();
  const full = ['open', 'full'].includes(t.status) && t.entrants.length >= t.maxEntrants;
  if (full && !reserve) {
    const r = errorReply(t, 'Tournament registration is full.');
    if (engine.reservesAllowed(t) && engine.reserveList(t).filter((x) => ['reserve', 'checked_in'].includes(x.status)).length < engine.MAX_RESERVES) {
      r.embeds[0].description += '\nYou can join the reserve list: a checked-in reserve replaces a player who misses their round 1 match.';
      r.components = [row(button('Join reserve list', 'tbx:tr:reserve:' + t.id, { style: 1, emoji: '📋' }), viewBtn(t))];
    }
    return { reply: r };
  }
  if (t.mode !== '2v2') return register(db, user, t, '', { reserve });
  const teams = eligibleTeams(db, t, user);
  if (!teams.length) {
    const member = (db.teams || []).some((team) => (team.memberIds || []).includes(user.id) && team.ownerId !== user.id);
    return { reply: reply(member ? 'Captain only' : 'No eligible team', [member ? 'Only the team owner (captain) can register your 2v2 team.' : 'You need a full 2-player team where both players can play (Roblox linked, not already registered).'], { color: COLORS.warn, buttons: [linkButton('Manage Teams', D().siteUrl('/teams')), viewBtn(t)] }) };
  }
  if (teams.length === 1) return register(db, user, t, teams[0].id, { reserve });
  return { reply: teamPicker(t, teams, reserve ? 'rteam' : 'team') };
}
function checkInPress(db, user, t) {
  const stop = gate(db, user, t); if (stop) return { reply: stop };
  if (t.status !== 'checkin') return { reply: reply('Check-in is not open', [t.status === 'running' ? 'The tournament has already started.' : 'Check-in opens ' + Number(t.checkInLeadMinutes || 15) + ' minutes before the start. You\'ll see a ✅ Check In button then.'], { color: COLORS.warn, buttons: [viewBtn(t)] }) };
  const r = T().checkInEntrant(db, t, user);
  if (r.error) return { reply: reply('Not registered', [r.error], { color: COLORS.warn, buttons: [viewBtn(t)] }) };
  const done = r.reserve ? Boolean(r.reserve.checkedInAt) : Boolean(r.entrant.checkedInAt);
  return { changed: true, reply: reply('✅ Checked in', [r.reserve ? 'You are checked in as a reserve for **' + t.title + '**.' : 'You are checked in for **' + t.title + '**.', done ? 'All set. Watch for your match.' : 'Waiting for your teammate to check in too: both players must check in.'], { color: COLORS.ok, buttons: [alertsButton(user, t), viewBtn(t)] }) };
}

// ---------------- my match ----------------
function liveMatchFor(db, t, user) {
  const list = (db.matches || []).filter((m) => m.tournamentId === t.id && LIVE.has(String(m.status)) && [...(m.creatorPlayerIds || [m.creatorId]), ...(m.joinerPlayerIds || [m.joinerId])].includes(user.id));
  return list.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0] || null;
}
function roundOf(t, m) {
  for (const stage of t.bracketStages || []) if ((stage.matches || []).some((n) => n.matchId === m.id || (n.replacedMatchIds || []).includes(m.id))) return stage.label || ('Round ' + stage.number);
  return T().formatLabel(t.format);
}
function opponentName(db, m, user) {
  const identity = require('./identity');
  const mine = (m.creatorPlayerIds || [m.creatorId]).includes(user.id) ? 'creator' : 'joiner';
  const ids = mine === 'creator' ? (m.joinerPlayerIds || [m.joinerId]) : (m.creatorPlayerIds || [m.creatorId]);
  const hidden = ids.some((uid) => identity.isHidden(db, m, user, uid));
  if (hidden) return 'Hidden until both sides are ready';
  if (m.mode === '2v2') { const teamId = mine === 'creator' ? m.joinerTeamId : m.creatorTeamId; const team = (db.teams || []).find((x) => x.id === teamId); return team ? team.name + ' (' + ids.map((uid) => '@' + (userOf(db, uid)?.username || 'player')).join(', ') + ')' : ids.map((uid) => '@' + (userOf(db, uid)?.username || 'player')).join(', '); }
  return '@' + (userOf(db, ids[0])?.username || 'player');
}
function hostName(db, m, user) {
  if (!m.hostUserId) return '@' + (userOf(db, m.creatorId)?.username || 'host');
  if (m.hostUserId === user.id) return 'You';
  if (require('./identity').isHidden(db, m, user, m.hostUserId)) return 'Your opponent';
  return '@' + (userOf(db, m.hostUserId)?.username || 'host');
}
// The private match card (My Tournament Match, Refresh and alerts all use it).
function matchCard(db, t, m, user, { title = '⚔️ YOUR TOURNAMENT MATCH', deleteAt = null } = {}) {
  const ready = (m.readyUserIds || []).includes(user.id);
  const statusText = m.status === 'ready' ? 'Ready check' : m.status === 'active' ? 'Active' : m.status === 'settled' ? 'Finished' : m.status.replace('_', ' ');
  const lines = [
    '**Tournament:** ' + t.title,
    '**Round:** ' + roundOf(t, m),
    '**Mode:** ' + (m.mode || t.mode),
    '**Opponent:** ' + opponentName(db, m, user),
    '**Selected Host:** ' + hostName(db, m, user) + (m.hostUserId ? ' (picked at random)' : ''),
    '**Status:** ' + statusText,
    '**Match created:** ' + ts(m.createdAt, 'f')
  ];
  if (m.status === 'ready' && m.readyExpiresAt) {
    lines.push('**Ready Deadline:** ' + ts(m.readyExpiresAt, 'T'), '**Time Remaining:** ' + ts(m.readyExpiresAt, 'R'), '**Your Ready Status:** ' + (ready ? '🟢 Ready' : '🔴 Not ready'));
  } else if (m.autoStarted && m.startedAt) {
    lines.push('**Started:** ' + ts(m.startedAt, 'R') + ' (no ready check: join within 7 minutes)');
  }
  lines.push(m.hostServerUrl ? '🟢 The Roblox server link is ready.' : 'Waiting for the selected host to provide the Roblox server link.');
  if (deleteAt) lines.push('', '🗑️ This alert disappears ' + ts(deleteAt, 'R') + '.');
  const buttons = [linkButton('Open Match Room', D().siteUrl('/matches/' + m.id), '🎮')];
  if (m.hostServerUrl) buttons.push(linkButton('Join Roblox Server', m.hostServerUrl, '🟢'));
  buttons.push(button('Refresh Match Status', 'tbx:tr:refresh:' + t.id, { style: 2, emoji: '🔄' }));
  return reply(title, lines, { color: m.status === 'ready' && !ready ? COLORS.warn : COLORS.info, buttons });
}
function matchPress(db, user, t) {
  if (!user) return { reply: noAccount() };
  if (!t || t.deletedAt) return { reply: reply('Tournament not found', ['This tournament no longer exists.'], { color: COLORS.error }) };
  const engine = T();
  const entrant = t.entrants.find((e) => engine.entrantPlayerIds(db, t, e.id).includes(user.id));
  const reserve = engine.reserveList(t).find((r) => engine.reservePlayerIds(db, r).includes(user.id) && ['reserve', 'checked_in'].includes(r.status));
  if (!entrant && !reserve) return { reply: reply('Not registered', ['You\'re not registered for **' + t.title + '**.'], { color: COLORS.warn, buttons: [viewBtn(t)] }) };
  const m = entrant ? liveMatchFor(db, t, user) : null;
  if (m) return { reply: matchCard(db, t, m, user) };
  if (entrant && ['no_show', 'disqualified', 'eliminated', 'withdrawn'].includes(String(entrant.status))) return { reply: reply('You\'re out of this tournament', ['Thanks for playing **' + t.title + '**.'], { color: COLORS.info, buttons: [viewBtn(t)] }) };
  return { reply: reply('⏳ Waiting for Your Next Match', [reserve ? 'You\'re on the reserve list for **' + t.title + '**. If a player misses their round 1 match, you\'ll get their place here.' : 'You\'re registered for this tournament. Your next match will appear here once your opponent has been assigned.'], { color: COLORS.info, buttons: [button('Refresh Match Status', 'tbx:tr:refresh:' + t.id, { style: 2, emoji: '🔄' }), alertsButton(user, t), viewBtn(t)] }) };
}

// ---------------- private alert threads ----------------
function alertsSetupPress(db, user, t) {
  if (!user) return { reply: noAccount() };
  const a = user.discordAlerts || {};
  if (a.status === 'active' && a.threadId) return { reply: reply('🔔 Private alerts are on', ['Your private alert thread is ready. Only you and TokenBlox staff can see it.', 'Alerts mention you and disappear 15 minutes after they are sent.'], { color: COLORS.ok, buttons: [linkButton('Open my private alerts', CHANNELS_URL(guildId(), a.threadId), '🔔'), button('Turn alerts off', 'tbx:alerts:off:' + (t?.id || 'trn_0'), { style: 4 })] }) };
  if (D().settings(db).mode === 'off') return { reply: reply('Private alerts are not available yet', ['TokenBlox will switch them on soon. Your match info is always available with ⚔️ My Tournament Match.'], { color: COLORS.warn }) };
  // Turned off a moment ago and the thread is not deleted yet: keep using that same thread.
  if (a.status === 'off_requested' && a.threadId) {
    user.discordAlerts = { ...a, status: 'active', offRequestedAt: null, deleteLeaseUntil: null };
    audit(db, { actorUserId: user.id, action: 'discord_alerts_resumed', targetType: 'user', targetId: user.id });
    return { changed: true, reply: reply('🔔 Private alerts are on', ['Your private alert thread is kept. Only you and TokenBlox staff can see it.'], { color: COLORS.ok, buttons: [linkButton('Open my private alerts', CHANNELS_URL(guildId(), a.threadId), '🔔')] }) };
  }
  user.discordAlerts = { status: 'requested', requestedAt: now(), threadId: null };
  audit(db, { actorUserId: user.id, action: 'discord_alerts_requested', targetType: 'user', targetId: user.id });
  return { changed: true, reply: reply('🔔 Setting up your private alerts', ['TokenBlox Bot is creating a private thread for you in this channel. Only you and TokenBlox staff can see it.', 'It appears in a few seconds. Alerts there mention you; whether Discord shows a notification depends on your own Discord notification settings.', 'Each alert disappears 15 minutes after it is sent. You can turn alerts off at any time.'], { color: COLORS.info }) };
}
function alertsOffPress(db, user) {
  if (!user) return { reply: noAccount() };
  const a = user.discordAlerts || {};
  if (!a.threadId) { user.discordAlerts = { status: 'off', offAt: now() }; return { changed: true, reply: reply('🔕 Private alerts are off', ['You won\'t get private match alerts. ⚔️ My Tournament Match still works.'], { color: COLORS.info }) }; }
  user.discordAlerts = { ...a, status: 'off_requested', offRequestedAt: now() };
  audit(db, { actorUserId: user.id, action: 'discord_alerts_off', targetType: 'user', targetId: user.id });
  return { changed: true, reply: reply('🔕 Turning private alerts off', ['Your private alert thread will be removed in a few seconds. ⚔️ My Tournament Match still works.'], { color: COLORS.info }) };
}

// Button presses for tournaments. Returns { reply, changed } or null for an unknown action.
function interact(db, user, area, action, targetId, values = []) {
  if (area === 'alerts') {
    if (action === 'setup') return alertsSetupPress(db, user, (db.tournaments || []).find((x) => x.id === targetId));
    if (action === 'off') return alertsOffPress(db, user);
    return null;
  }
  if (area !== 'tr') return null;
  const t = (db.tournaments || []).find((x) => x.id === targetId) || null;
  if (action === 'join') return joinPress(db, user, t);
  if (action === 'reserve') return joinPress(db, user, t, { reserve: true });
  if (action === 'team' || action === 'rteam') {
    const stop = gate(db, user, t, { joining: true }); if (stop) return { reply: stop };
    const teamId = String((values || [])[0] || '');
    if (!eligibleTeams(db, t, user).some((team) => team.id === teamId)) return { reply: reply('Invalid team', ['Choose one of your own eligible teams.'], { color: COLORS.warn, buttons: [linkButton('Manage Teams', D().siteUrl('/teams'))] }) };
    return register(db, user, t, teamId, { reserve: action === 'rteam' });
  }
  if (action === 'checkin') return checkInPress(db, user, t);
  if (action === 'match' || action === 'refresh') return matchPress(db, user, t);
  return null;
}

// ---------------- alerts (records, scan, outbox) ----------------
function alertList(db) { if (!Array.isArray(db.discordAlerts)) db.discordAlerts = []; return db.discordAlerts; }
function alertUsers(db) {
  const out = new Map();
  for (const u of db.users || []) if (u.discordId && u.discordAlerts && u.discordAlerts.status === 'active' && u.discordAlerts.threadId && !u.bannedAt) out.set(u.id, u);
  return out;
}
function liveTournamentMatches(db) {
  const out = [];
  const running = (db.tournaments || []).filter((t) => ['running', 'paused'].includes(String(t.status)) && !t.deletedAt);
  if (!running.length) return out;
  const ids = new Map();
  for (const t of running) for (const mid of t.matchIds || []) ids.set(mid, t);
  for (const m of db.matches || []) { const t = ids.get(m.id); if (t && LIVE.has(String(m.status))) out.push({ t, m }); }
  return out;
}
const playersOf = (m) => [...(m.creatorPlayerIds || [m.creatorId]), ...(m.joinerPlayerIds || [m.joinerId])].filter(Boolean);
// Server tick: creates the alerts that are due right now. Each key exists once, so a restart,
// a refresh or a delayed tick can never send an alert twice or reset a timer.
function scanAlerts(db, nowMs = Date.now()) {
  if (D().settings(db).mode === 'off') return false;
  const users = alertUsers(db);
  if (!users.size) return false;
  const list = alertList(db), keys = new Set(list.map((a) => a.key));
  let changed = false;
  const add = (userId, kind, key, extra = {}) => { if (keys.has(key)) return; keys.add(key); list.push({ id: id('dal'), userId, kind, key, createdAt: new Date(nowMs).toISOString(), status: 'pending', attempts: 0, ...extra }); changed = true; };
  for (const { t, m } of liveTournamentMatches(db)) {
    for (const uid of playersOf(m)) {
      if (!users.has(uid)) continue;
      add(uid, 'match', 'match:' + m.id + ':' + uid, { tournamentId: t.id, matchId: m.id });
      if (m.hostServerUrl && m.hostUserId !== uid) add(uid, 'link', 'link:' + m.id + ':' + uid + ':' + (m.hostServerSetAt || ''), { tournamentId: t.id, matchId: m.id });
      if (m.status === 'ready' && m.readyExpiresAt && !(m.readyUserIds || []).includes(uid)) {
        const left = Date.parse(m.readyExpiresAt) - nowMs;
        if (left > 0) {
          const due = WARN_AT.filter((min) => left <= min * 60000).pop(); // the smallest threshold reached
          // Only the newest warning: after an outage, 5 and 2 are skipped when 1 is due.
          if (due && !WARN_AT.filter((min) => min <= due).some((min) => keys.has('warn' + min + ':' + m.id + ':' + uid))) add(uid, 'warn', 'warn' + due + ':' + m.id + ':' + uid, { tournamentId: t.id, matchId: m.id, minutes: due });
        }
      }
    }
  }
  // Tournament notices (starting soon, check-in open, replaced …) go to the thread too; they
  // used to be Discord DMs. "Match ready/started" notices are covered by the match alert.
  const notes = db.notifications || [];
  const floors = new Map(); for (const [uid, u] of users) if (u.discordAlerts.noticeFloorId) floors.set(u.discordAlerts.noticeFloorId, [...(floors.get(u.discordAlerts.noticeFloorId) || []), uid]);
  const beforeOptIn = new Set(); // users whose opt-in point is already behind us (newest → oldest)
  for (let i = notes.length - 1; i >= 0; i--) {
    const n = notes[i];
    for (const uid of floors.get(n.id) || []) beforeOptIn.add(uid);
    if (nowMs - Date.parse(n.createdAt || 0) > NOTICE_WINDOW_MS) break;
    if (n.type !== 'tournament' || !users.has(n.userId) || /^Tournament match (ready|started)$/i.test(n.title || '')) continue;
    // "Tournament started" adds nothing when the player's first match alert is already there.
    if (/^Tournament started$/i.test(n.title || '') && list.some((x) => x.userId === n.userId && x.kind === 'match' && nowMs - Date.parse(x.createdAt) < NOTICE_WINDOW_MS)) continue;
    // A notice about a match the player already has a match alert for ("New opponent", "You are
    // in!" after a replacement, next round …) would only repeat it.
    const about = String(n.href || '').match(/^\/matches\/(mat_[a-f0-9]+)$/);
    if (about && keys.has('match:' + about[1] + ':' + n.userId)) continue;
    // Only notices from after the player turned alerts on.
    if (beforeOptIn.has(n.userId) || Date.parse(n.createdAt || 0) < Date.parse(users.get(n.userId).discordAlerts.createdAt || 0)) continue;
    add(n.userId, 'notice', 'ntf:' + n.id, { notificationId: n.id });
  }
  return changed;
}
// Is the alert still worth sending? Drops warnings for players who are ready, finished or
// replaced matches and deadlines that already passed.
function stillValid(db, a, nowMs) {
  if (a.kind === 'notice') return nowMs - Date.parse(a.createdAt) < NOTICE_WINDOW_MS;
  const m = (db.matches || []).find((x) => x.id === a.matchId);
  if (!m || !LIVE.has(String(m.status))) return false;
  if (a.kind === 'warn') return m.status === 'ready' && Date.parse(m.readyExpiresAt) > nowMs && !(m.readyUserIds || []).includes(a.userId) && !alertList(db).some((x) => x.kind === 'warn' && x.matchId === a.matchId && x.userId === a.userId && x.minutes < a.minutes);
  if (a.kind === 'link') return Boolean(m.hostServerUrl);
  return true;
}
function alertMessage(db, a, user, deleteAt) {
  const t = (db.tournaments || []).find((x) => x.id === a.tournamentId);
  const m = (db.matches || []).find((x) => x.id === a.matchId);
  const mention = '<@' + user.discordId + '>';
  if (a.kind === 'notice') {
    const n = (db.notifications || []).find((x) => x.id === a.notificationId) || {};
    const msg = reply('🏆 ' + clip(n.title || 'Tournament update', 200), [n.message || '', '', '🗑️ This alert disappears ' + ts(deleteAt, 'R') + '.'], { color: 0x2f7bff, buttons: n.href ? [linkButton('Open on TokenBlox', D().siteUrl(n.href))] : [] });
    return { content: mention, allowedMentions: { users: [user.discordId] }, ...msg };
  }
  if (a.kind === 'warn') {
    const msg = reply('⏰ TOURNAMENT MATCH REMINDER', ['Your tournament match is waiting for you!', '**Time Remaining:** ' + ts(m.readyExpiresAt, 'R'), 'Complete your Ready action before the deadline.', '', '🗑️ This alert disappears ' + ts(deleteAt, 'R') + '.'], { color: 0xf5a524, buttons: [linkButton('Open Match Room', D().siteUrl('/matches/' + m.id), '🎮')] });
    return { content: mention, allowedMentions: { users: [user.discordId] }, ...msg };
  }
  if (a.kind === 'link') {
    const msg = reply('🟢 Roblox server ready', ['The selected host posted the Roblox server link for your **' + (t?.title || 'tournament') + '** match.', 'Opening the link does not mark you ready: use the match room for that.', '', '🗑️ This alert disappears ' + ts(deleteAt, 'R') + '.'], { color: 0x26c281, buttons: [linkButton('Join Roblox Server', m.hostServerUrl, '🟢'), linkButton('Open Match Room', D().siteUrl('/matches/' + m.id), '🎮')] });
    return { content: mention, allowedMentions: { users: [user.discordId] }, ...msg };
  }
  const isNew = m.replacesMatchId ? '🔁 NEW OPPONENT' : '⚔️ YOUR TOURNAMENT MATCH';
  return { content: mention, allowedMentions: { users: [user.discordId] }, ...matchCard(db, t, m, user, { title: isNew, deleteAt }) };
}
const MOVE_TRIES = 8;
const retiredOf = (u) => (Array.isArray(u.discordAlertsRetired) ? u.discordAlertsRetired : []);
function retire(u, threadId, parentId, nowMs) {
  if (retiredOf(u).some((r) => r.threadId === threadId)) return;
  u.discordAlertsRetired = [...retiredOf(u), { threadId, parentId: parentId || '', since: new Date(nowMs).toISOString() }];
}
// Part of the Discord outbox: threads to create or remove, alerts to send, alerts to delete.
function outboxPart(db, nowMs = Date.now()) {
  const s = D().settings(db);
  // Live: the alerts channel when one is set (an Announcement Channel cannot hold private threads),
  // else the tournaments channel.
  const parentChannelId = s.mode === 'test' ? s.testChannelId : s.mode === 'live' ? (s.alertChannelId || s.tournamentChannelId) : '';
  const out = { threads: [], threadDeletes: [], alerts: [], alertDeletes: [] };
  let changed = false;
  if (!parentChannelId) return { ...out, changed };
  for (const u of db.users || []) {
    let a = u.discordAlerts;
    if (!u.discordId) continue;
    // Test → Live (or a new alerts channel): a working thread outside the live alerts channel moves
    // there by itself.
    // The player keeps alerts on (no new setup), and the old thread is removed, never reopened.
    if (a && s.mode === 'live' && a.status === 'active' && a.threadId && a.parentId && a.parentId !== parentChannelId) {
      retire(u, a.threadId, a.parentId, nowMs);
      u.discordAlerts = a = { status: 'requested', requestedAt: new Date(nowMs).toISOString(), threadId: null, moving: { fromThreadId: a.threadId, fromParentId: a.parentId, startedAt: new Date(nowMs).toISOString(), attempts: 0 }, keep: { createdAt: a.createdAt || null, noticeFloorId: a.noticeFloorId || null } };
      audit(db, { action: 'discord_alerts_moving', targetType: 'user', targetId: u.id, before: { threadId: u.discordAlerts.moving.fromThreadId, parentId: u.discordAlerts.moving.fromParentId }, after: { parentId: parentChannelId } });
      changed = true;
    }
    // Old threads to remove (a test-channel thread after the move to Live), leased like other deletes.
    for (const r of retiredOf(u)) {
      if (!(r.deleteLeaseUntil && Date.parse(r.deleteLeaseUntil) > nowMs) && out.threadDeletes.length < 10) {
        r.deleteLeaseUntil = new Date(nowMs + THREAD_LEASE_MS).toISOString(); changed = true;
        out.threadDeletes.push({ userId: u.id, threadId: r.threadId, reason: 'TokenBlox alerts moved to the live tournament channel' });
      }
    }
    if (!a) continue;
    if (a.status === 'requested' && !(a.leaseUntil && Date.parse(a.leaseUntil) > nowMs) && !(a.retryAt && Date.parse(a.retryAt) > nowMs) && out.threads.length < 10) {
      a.leaseUntil = new Date(nowMs + THREAD_LEASE_MS).toISOString(); changed = true;
      out.threads.push({ userId: u.id, discordUserId: u.discordId, parentChannelId, name: clip('alerts-' + String(u.username || 'player').toLowerCase().replace(/[^a-z0-9_-]+/g, ''), 90), ...(a.moving ? { moved: true } : {}) });
    }
    // Leased like thread creation, so a failing delete (missing permission) is not retried every poll.
    if (a.status === 'off_requested' && a.threadId && !(a.deleteLeaseUntil && Date.parse(a.deleteLeaseUntil) > nowMs) && out.threadDeletes.length < 10) {
      a.deleteLeaseUntil = new Date(nowMs + THREAD_LEASE_MS).toISOString(); changed = true;
      out.threadDeletes.push({ userId: u.id, threadId: a.threadId });
    }
  }
  const list = alertList(db);
  for (const a of list) {
    if (a.status === 'sent' && a.messageId && !a.deletedAt && Date.parse(a.deleteAt) <= nowMs && out.alertDeletes.length < 25) out.alertDeletes.push({ id: a.id, threadId: a.threadId, messageId: a.messageId });
    if (a.status !== 'pending') continue;
    if ((a.leaseUntil && Date.parse(a.leaseUntil) > nowMs) || (a.retryAt && Date.parse(a.retryAt) > nowMs)) continue;
    const user = userOf(db, a.userId);
    // While the thread moves to the live channel, alerts wait for the new thread (not dropped).
    if (user && user.discordAlerts && user.discordAlerts.status === 'requested' && user.discordAlerts.moving && stillValid(db, a, nowMs)) continue;
    if (!user || !user.discordAlerts || user.discordAlerts.status !== 'active' || !stillValid(db, a, nowMs)) { a.status = 'dropped'; a.droppedAt = new Date(nowMs).toISOString(); changed = true; continue; }
    if (out.alerts.length >= 25) continue;
    const deleteAt = new Date(nowMs + ALERT_TTL_MS).toISOString();
    a.leaseUntil = new Date(nowMs + ALERT_LEASE_MS).toISOString(); a.threadId = user.discordAlerts.threadId; changed = true;
    // The alert id goes in the footer so the bot can find its own copy after a lost confirmation.
    const message = alertMessage(db, a, user, deleteAt);
    if (message.embeds && message.embeds[0]) message.embeds[0] = { ...message.embeds[0], footer: { text: 'TokenBlox alert · ' + a.id } };
    out.alerts.push({ id: a.id, threadId: user.discordAlerts.threadId, discordUserId: user.discordId, deleteAt, message });
  }
  return { ...out, changed };
}

// ---------------- acknowledgements from the bot ----------------
function threadCreated(db, userId, { threadId, parentId }) {
  const u = userOf(db, userId); if (!u || !u.discordAlerts) return { status: 404, error: 'Not found.' };
  if (!/^\d{15,25}$/.test(String(threadId || ''))) return { status: 400, error: 'Bad thread id.' };
  // Only a thread that is still wanted is kept: if the player turned alerts off meanwhile (or a
  // second copy was made after a crash), the answer is 409 and the bot deletes this thread.
  if (u.discordAlerts.status !== 'requested') return { status: 409, error: 'This thread is not needed any more; delete it.' };
  // noticeFloorId: the newest notification that already existed when the thread was made. Only
  // notices after it are sent; a timestamp alone is not enough (same millisecond).
  const notes = db.notifications || [];
  const moved = u.discordAlerts.moving ? u.discordAlerts : null;
  // A moved thread keeps the player's original opt-in point, so notices from the move are still
  // sent once and nothing already sent is sent again.
  u.discordAlerts = { status: 'active', threadId: String(threadId), parentId: String(parentId || ''), createdAt: moved?.keep?.createdAt || now(), requestedAt: u.discordAlerts.requestedAt || null, noticeFloorId: moved ? (moved.keep?.noticeFloorId || null) : (notes.length ? notes[notes.length - 1].id : null), ...(moved ? { movedAt: now(), movedFrom: moved.moving.fromParentId } : {}) };
  audit(db, { action: moved ? 'discord_alerts_thread_moved' : 'discord_alerts_thread_created', targetType: 'user', targetId: u.id, after: { threadId: String(threadId), parentId: String(parentId || '') } });
  return { ok: true };
}
function threadFailed(db, userId, { code, message }) {
  const u = userOf(db, userId); if (!u || !u.discordAlerts) return { status: 404, error: 'Not found.' };
  if (u.discordAlerts.status !== 'requested') return { ok: true, ignored: true }; // an unwanted extra thread was removed
  const lastError = { code: String(code || ''), message: clip(message, 200) };
  // A move to the live channel is retried by itself (1, 2, 4 … 30 minutes); the player never has
  // to set alerts up again unless Discord keeps refusing for hours.
  const mv = u.discordAlerts.moving;
  if (mv && mv.attempts + 1 < MOVE_TRIES) {
    mv.attempts += 1;
    u.discordAlerts = { ...u.discordAlerts, leaseUntil: null, retryAt: new Date(Date.now() + Math.min(30, 2 ** (mv.attempts - 1)) * MOVE_RETRY_MS).toISOString(), lastError };
    return { ok: true, retry: true };
  }
  if (mv) audit(db, { action: 'discord_alerts_move_failed', targetType: 'user', targetId: u.id, after: lastError });
  u.discordAlerts = { status: 'failed', failedAt: now(), lastError };
  return { ok: true };
}
function threadDeleted(db, userId, { threadId = null } = {}) {
  const u = userOf(db, userId); if (!u) return { status: 404, error: 'Not found.' };
  // A retired (moved) thread: forget it and the alerts that were in it; nothing else changes.
  if (threadId && retiredOf(u).some((r) => r.threadId === String(threadId))) {
    u.discordAlertsRetired = retiredOf(u).filter((r) => r.threadId !== String(threadId));
    if (!u.discordAlertsRetired.length) delete u.discordAlertsRetired;
    for (const x of alertList(db)) if (x.userId === userId && x.threadId === String(threadId) && !x.deletedAt) x.deletedAt = now();
    return { ok: true, retired: true };
  }
  const a = u.discordAlerts || {};
  if (threadId && a.threadId && String(threadId) !== a.threadId) return { ok: true, ignored: true }; // an older thread
  // Turned back on while the delete was running: make a new thread.
  if (a.status === 'active') { u.discordAlerts = { status: 'requested', requestedAt: now(), threadId: null }; return { ok: true, recreate: true }; }
  u.discordAlerts = { status: 'off', offAt: now() };
  for (const a of alertList(db)) if (a.userId === userId && a.status === 'pending') a.status = 'dropped';
  return { ok: true };
}
function alertSent(db, alertId, { messageId, deleteAt }) {
  const a = alertList(db).find((x) => x.id === alertId); if (!a) return { status: 404, error: 'Not found.' };
  if (a.status === 'sent') return { ok: true, already: true };
  const u = userOf(db, a.userId);
  Object.assign(a, { status: 'sent', sentAt: now(), messageId: String(messageId || ''), threadId: a.threadId || u?.discordAlerts?.threadId || null, deleteAt: deleteAt && Number.isFinite(Date.parse(deleteAt)) ? deleteAt : new Date(Date.now() + ALERT_TTL_MS).toISOString(), leaseUntil: null });
  return { ok: true };
}
function alertFailed(db, alertId, { code, message }) {
  const a = alertList(db).find((x) => x.id === alertId); if (!a) return { status: 404, error: 'Not found.' };
  a.attempts = (a.attempts || 0) + 1; a.leaseUntil = null; a.lastError = { code: String(code || ''), message: clip(message, 200) };
  // The thread is gone (deleted by hand): forget it; the player can set alerts up again.
  if (String(code) === '10003' || String(code) === '50001') {
    const u = userOf(db, a.userId);
    if (u && u.discordAlerts && u.discordAlerts.status === 'active') u.discordAlerts = { status: 'missing', missingAt: now() };
    a.status = 'dropped';
  } else if (a.attempts >= 5) a.status = 'failed';
  else a.retryAt = new Date(Date.now() + Math.min(60000, 5000 * 2 ** (a.attempts - 1))).toISOString();
  return { ok: true };
}
function alertDeleted(db, alertId) {
  const a = alertList(db).find((x) => x.id === alertId); if (!a) return { status: 404, error: 'Not found.' };
  a.deletedAt = now();
  return { ok: true };
}
// Keeps db.discordAlerts small: finished records older than a day are removed.
function pruneAlerts(db, nowMs = Date.now()) {
  const list = alertList(db), before = list.length;
  db.discordAlerts = list.filter((a) => a.status === 'pending' || (a.status === 'sent' && !a.deletedAt) || nowMs - Date.parse(a.createdAt) < 86400000);
  return db.discordAlerts.length !== before;
}

module.exports = { ALERT_TTL_MS, WARN_AT, tournamentMessage, interact, matchCard, liveMatchFor, scanAlerts, outboxPart, stillValid, threadCreated, threadFailed, threadDeleted, alertSent, alertFailed, alertDeleted, pruneAlerts };
