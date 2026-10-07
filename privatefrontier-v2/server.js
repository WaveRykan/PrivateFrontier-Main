require('dotenv').config();

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const querystring = require('querystring');

const { DATA_DIR, loadDb, saveDb, id, now, money, tokenAmount, userBalance, appendLedger, addAudit, addNotification, userStats } = require('./lib/store');
const { createSession, getSessionUser, getSession, destroySession, parseCookies, sessionCookie, clearSessionCookie } = require('./lib/auth');
const views = require('./lib/html');

const PORT = Number(process.env.PORT || 3000);
const DISCORD_CLIENT_ID = process.env.DISCORD_CLIENT_ID || '';
const DISCORD_CLIENT_SECRET = process.env.DISCORD_CLIENT_SECRET || '';
const DISCORD_GUILD_ID = process.env.DISCORD_GUILD_ID || '';
const DISCORD_VERIFIED_ROLE_ID = process.env.DISCORD_VERIFIED_ROLE_ID || '';
const DISCORD_OWNER_ID = process.env.DISCORD_OWNER_ID || '';
const DISCORD_REDIRECT_URI = process.env.DISCORD_REDIRECT_URI || `http://localhost:${PORT}/auth/discord/callback`;
const DISCORD_INVITE_URL = process.env.DISCORD_INVITE_URL || '';
const BOT_API_KEY = process.env.BOT_API_KEY || '';

function seedAdmin() {
  const db = loadDb();
  let admin = db.users.find((u) => u.isAdmin);
  if (!admin) {
    admin = {
      id: id('usr'),
      username: 'owner',
      isAdmin: true,
      discordId: null,
      createdAt: now()
    };
    db.users.push(admin);
    appendLedger(db, {
      userId: admin.id,
      amountCents: db.settings.startingTestBalanceCents,
      type: 'test_credit',
      note: 'Owner test balance'
    });
    saveDb(db);
    console.log('[seed] Owner account created. Link it with DISCORD_OWNER_ID on first Discord sign-in.');
  }
}

function send(res, status, body, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(body);
}

function sendJson(res, status, value, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(value));
}

function redirect(res, location, headers = {}) {
  res.writeHead(303, { Location: location, ...headers });
  res.end();
}

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > 1_000_000) {
        reject(new Error('Request too large'));
        req.destroy();
      }
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

async function parseBody(req) {
  return querystring.parse(await readRawBody(req));
}

async function parseJsonBody(req) {
  const raw = await readRawBody(req);
  if (!raw) return {};
  return JSON.parse(raw);
}

function readRawBuffer(req, maxBytes = 10 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('Upload is too large.'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

const SUPPORT_UPLOAD_DIR = path.join(DATA_DIR, 'uploads', 'support');
fs.mkdirSync(SUPPORT_UPLOAD_DIR, { recursive: true });

const SAFE_ATTACHMENT_TYPES = new Map([
  ['image/png', '.png'],
  ['image/jpeg', '.jpg'],
  ['image/webp', '.webp'],
  ['image/gif', '.gif'],
  ['application/pdf', '.pdf'],
  ['text/plain', '.txt'],
  ['video/mp4', '.mp4'],
  ['video/webm', '.webm']
]);

function safeAttachmentName(name = 'attachment') {
  return String(name || 'attachment').replace(/[^A-Za-z0-9._ -]+/g, '_').slice(0, 120) || 'attachment';
}

function addMatchTimeline(match, type, text, actorUserId = null, metadata = null) {
  match.timeline = Array.isArray(match.timeline) ? match.timeline : [];
  const event = { id: id('evt'), type, text: String(text || '').slice(0, 500), actorUserId, metadata, createdAt: now() };
  match.timeline.push(event);
  if (match.timeline.length > 500) match.timeline = match.timeline.slice(-500);
  match.lastActivityAt = event.createdAt;
  return event;
}

function addMatchChat(match, { authorUserId = null, authorName = 'System', role = 'player', content = '', kind = 'message', attachments = [] }) {
  match.chatMessages = Array.isArray(match.chatMessages) ? match.chatMessages : [];
  const message = {
    id: id('mmsg'),
    authorUserId,
    authorName: String(authorName || 'Unknown').slice(0, 80),
    role,
    content: String(content || '').trim().slice(0, 2000),
    kind,
    attachments: Array.isArray(attachments) ? attachments : [],
    createdAt: now()
  };
  match.chatMessages.push(message);
  if (match.chatMessages.length > 1000) match.chatMessages = match.chatMessages.slice(-1000);
  match.lastActivityAt = message.createdAt;
  return message;
}

function matchParticipants(match) {
  return [match.creatorId, match.joinerId].filter(Boolean);
}

function otherMatchPlayerId(match, userId) {
  return match.creatorId === userId ? match.joinerId : match.creatorId;
}

function randomMatchCode(db) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  do {
    code = Array.from({ length: 7 }, () => chars[crypto.randomInt(chars.length)]).join('');
  } while (db.matches.some((m) => m.joinCode === code && ['waiting','ready','active','confirming','disputed','staff_review'].includes(m.status)));
  return code;
}

function advanceMatchState(db, match) {
  if (!match) return false;
  let changed = false;

  if (match.status === 'waiting' && match.expiresAt && Date.now() >= new Date(match.expiresAt).getTime()) {
    refundMatch(db, match, 'Open challenge expired before an opponent joined.');
    changed = true;
  }

  if (match.status === 'ready' && match.readyDeadlineAt && Date.now() >= new Date(match.readyDeadlineAt).getTime()) {
    refundMatch(db, match, 'Ready check expired before both players confirmed.');
    addMatchTimeline(match, 'ready_timeout', 'Ready check expired. Both entries were refunded.');
    changed = true;
  }

  if (match.status === 'active' && match.startedAt && !match.resultAvailableAt) {
    match.resultAvailableAt = new Date(new Date(match.startedAt).getTime() + Number(db.settings.resultDelaySeconds || 120) * 1000).toISOString();
    changed = true;
  }

  if (match.status === 'confirming' && match.resultResponseDeadlineAt && Date.now() >= new Date(match.resultResponseDeadlineAt).getTime()) {
    match.status = 'staff_review';
    addMatchTimeline(match, 'result_timeout', 'One player submitted a result but the other player did not respond before the deadline. Staff review required.');
    addMatchChat(match, { authorName: 'PrivateFrontier', role: 'system', kind: 'system', content: 'The other player did not submit a result before the response deadline. The match was sent to staff review instead of awarding an automatic win.' });
    for (const uid of matchParticipants(match)) addNotification(db, uid, { type: 'match', title: 'Match sent to staff review', message: 'A result response deadline expired.', href: '/matches/' + match.id });
    changed = true;
  }

  if (match.status === 'disputed' && match.evidenceDeadlineAt && Date.now() >= new Date(match.evidenceDeadlineAt).getTime()) {
    const submittedBy = new Set((match.evidenceSubmissions || []).map((x) => x.userId));
    const players = matchParticipants(match);
    const withEvidence = players.filter((uid) => submittedBy.has(uid));

    if (withEvidence.length === 1) {
      const winnerId = withEvidence[0];
      addMatchTimeline(match, 'evidence_timeout', 'Evidence window expired. Only one player submitted proof.', winnerId);
      addMatchChat(match, { authorName: 'PrivateFrontier', role: 'system', kind: 'system', content: 'Evidence timer expired. Only one player submitted proof, so that player wins automatically.' });
      settleMatch(db, match, winnerId, 'evidence_timeout');
    } else {
      match.status = 'staff_review';
      addMatchTimeline(match, 'staff_review', withEvidence.length === 2 ? 'Both players submitted evidence. Staff review required.' : 'No player submitted evidence. Staff review required.');
      addMatchChat(match, { authorName: 'PrivateFrontier', role: 'system', kind: 'system', content: withEvidence.length === 2 ? 'Both players submitted proof. The dispute was sent to staff review.' : 'No proof was submitted before the deadline. The dispute was sent to staff review.' });
    }
    changed = true;
  }

  return changed;
}

function qualifyReferralIfNeeded(db, userId) {
  const user = db.users.find((u) => u.id === userId);
  if (!user || !user.referredByUserId || user.referralQualifiedAt) return false;
  const settledCount = db.matches.filter((m) => m.status === 'settled' && [m.creatorId, m.joinerId].includes(userId)).length;
  if (settledCount < 1) return false;

  user.referralQualifiedAt = now();
  let referral = db.referrals.find((r) => r.referredUserId === userId);
  if (!referral) {
    referral = { id: id('ref'), referrerUserId: user.referredByUserId, referredUserId: userId, status: 'qualified', createdAt: user.createdAt || now(), qualifiedAt: now(), rewardedAt: null };
    db.referrals.push(referral);
  } else {
    referral.status = 'qualified';
    referral.qualifiedAt = now();
  }

  if (!referral.rewardedAt) {
    appendLedger(db, {
      userId: referral.referrerUserId,
      amountCents: Number(db.settings.referralRewardCents || 100),
      type: 'referral_reward',
      referralId: referral.id,
      note: 'Qualified referral reward'
    });
    referral.rewardedAt = now();
    addNotification(db, referral.referrerUserId, {
      type: 'referral',
      title: 'Referral qualified',
      message: 'A referred player completed their first settled match. Your Token reward was added.',
      href: '/referrals'
    });
  }
  return true;
}

function playerPlayedCount(db, aId, bId) {
  if (!aId || !bId || aId === bId) return 0;
  return db.matches.filter((m) => [m.creatorId, m.joinerId].includes(aId) && [m.creatorId, m.joinerId].includes(bId) && ['settled','cancelled','disputed','staff_review'].includes(m.status)).length;
}

function supportCreateGuard(db, userId, category, matchId = null) {
  const active = db.supportRequests.filter((r) => r.userId === userId && ['open','escalated'].includes(String(r.status || 'open')));
  if (active.length >= 5) return 'You already have several open support requests. Please wait for staff to review them.';
  if (matchId && active.some((r) => r.matchId === matchId && r.category === category)) {
    return 'You already have an open ticket for this match and category. Continue the existing ticket instead.';
  }
  const latest = db.supportRequests.filter((r) => r.userId === userId).sort((a,b) => new Date(b.createdAt||0) - new Date(a.createdAt||0))[0];
  if (latest && Date.now() - new Date(latest.createdAt || 0).getTime() < 30000) {
    return 'Please wait 30 seconds before opening another support ticket.';
  }
  return '';
}

function currentUser(req, db) {
  const token = parseCookies(req).pf_session;
  return { token, user: getSessionUser(db, token) };
}

function requireUser(req, res, db) {
  const auth = currentUser(req, db);
  if (!auth.user) {
    redirect(res, '/login');
    return null;
  }
  if (!auth.user.discordId) {
    if (auth.token) destroySession(db, auth.token);
    saveDb(db);
    redirect(res, '/login?message=' + encodeURIComponent('Discord verification is required. Sign in with your verified Discord account.'));
    return null;
  }
  if (auth.user.bannedAt) {
    send(res, 403, views.bannedPage('This account has been blocked by the owner.'));
    return null;
  }
  const ipChanged = rememberUserIp(auth.user, clientIp(req));
  auth.user.balanceCents = userBalance(db, auth.user.id);
  auth.user.unreadNotifications = (db.notifications || []).filter((n) => n.userId === auth.user.id && !n.readAt).length;
  auth.user.platformMaintenance = db.settings.featureMaintenance || { matches:false, support:false, reason:'' };
  const pathname = safePath(req.url || '/');
  if (!auth.user.onboardingCompletedAt && !auth.user.isAdmin && !['/onboarding','/logout'].includes(pathname)) {
    if (ipChanged) saveDb(db);
    redirect(res, '/onboarding');
    return null;
  }
  if (ipChanged) saveDb(db);
  return auth;
}

function requireAdmin(req, res, db) {
  const auth = requireUser(req, res, db);
  if (!auth) return null;
  if (!auth.user.isAdmin) {
    send(res, 403, views.layout({ title: 'Forbidden', user: auth.user, body: '<main class="app-shell"><div class="error">Admin access required.</div></main>' }));
    return null;
  }
  return auth;
}

function safePath(urlPath) {
  return urlPath.split('?')[0];
}

function normalizeIp(ip = '') {
  const clean = String(ip || '').trim();
  return clean.startsWith('::ffff:') ? clean.slice(7) : clean;
}

function clientIp(req) {
  const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  const real = String(req.headers['x-real-ip'] || '').trim();
  return normalizeIp(forwarded || real || req.socket?.remoteAddress || '');
}

function rememberUserIp(user, ip) {
  if (!user || !ip) return false;
  user.knownIps = Array.isArray(user.knownIps) ? user.knownIps : [];
  if (!user.knownIps.includes(ip)) {
    user.knownIps.push(ip);
    user.knownIps = user.knownIps.slice(-12);
    user.lastIp = ip;
    user.lastSeenAt = now();
    return true;
  }
  user.lastIp = ip;
  user.lastSeenAt = now();
  return false;
}

function isIpBanned(db, ip) {
  return Boolean(ip && Array.isArray(db.bannedIps) && db.bannedIps.some((entry) => entry.ip === ip));
}

const SUPPORT_CATEGORIES = {
  not_marking: { label: 'Opponent Not Marking', matchRequired: true },
  cheating: { label: 'Opponent Cheating', matchRequired: true },
  rules: { label: 'Settings / Rule Issue', matchRequired: true },
  bugs: { label: 'Bug Report', matchRequired: false },
  payment: { label: 'Payment / Withdrawal', matchRequired: false },
  match_issue: { label: 'Match Issue', matchRequired: true },
  tournament: { label: 'Tournament Issue', matchRequired: false },
  account: { label: 'Account Issue', matchRequired: false },
  general: { label: 'General Support', matchRequired: false }
};

function extractMatchId(value = '') {
  const text = String(value || '').trim();
  if (/^mat_[a-f0-9]+$/.test(text)) return text;
  const match = text.match(/\/matches\/(mat_[a-f0-9]+)/i);
  return match ? match[1] : '';
}

function validExternalUrl(value = '') {
  if (!value) return true;
  try {
    const url = new URL(String(value));
    return ['http:', 'https:'].includes(url.protocol);
  } catch {
    return false;
  }
}

function validStreamableUrl(value = '') {
  if (!value) return true;
  try {
    const url = new URL(String(value));
    const host = url.hostname.toLowerCase();
    return ['streamable.com', 'www.streamable.com'].includes(host) && /^\/(?:e\/)?[A-Za-z0-9_-]+\/?$/.test(url.pathname);
  } catch {
    return false;
  }
}

function secureEqual(a = '', b = '') {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function botApiAuthorized(req) {
  if (!BOT_API_KEY) return false;
  const auth = String(req.headers.authorization || '');
  return auth.startsWith('Bearer ') && secureEqual(auth.slice(7), BOT_API_KEY);
}

function oauthStateCookie(value, maxAge = 600) {
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  return `pf_oauth_state=${encodeURIComponent(value)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${secure}`;
}

function clearOauthStateCookie() {
  return oauthStateCookie('', 0);
}

function sanitizeDiscordUsername(identity, db) {
  const source = String(identity.global_name || identity.username || 'player');
  let base = source.replace(/[^A-Za-z0-9_]/g, '_').replace(/_+/g, '_').slice(0, 20);
  if (base.length < 3) base = ('user_' + identity.id.slice(-6)).slice(0, 20);
  let candidate = base;
  let n = 2;
  while (db.users.some((u) => u.username.toLowerCase() === candidate.toLowerCase())) {
    const suffix = '_' + n++;
    candidate = base.slice(0, Math.max(3, 20 - suffix.length)) + suffix;
  }
  return candidate;
}

async function discordApi(pathname, accessToken) {
  const response = await fetch('https://discord.com/api/v10' + pathname, {
    headers: { authorization: `Bearer ${accessToken}` }
  });
  if (!response.ok) {
    const err = new Error('Discord API request failed.');
    err.status = response.status;
    throw err;
  }
  return response.json();
}

async function exchangeDiscordCode(code) {
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: DISCORD_REDIRECT_URI,
    client_id: DISCORD_CLIENT_ID,
    client_secret: DISCORD_CLIENT_SECRET
  });
  const response = await fetch('https://discord.com/api/oauth2/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body
  });
  if (!response.ok) throw new Error('Discord authorization could not be completed.');
  return response.json();
}

function ensureDiscordUser(db, identity, member, requestIp) {
  let user = db.users.find((u) => u.discordId === identity.id);

  if (!user && DISCORD_OWNER_ID && identity.id === DISCORD_OWNER_ID) {
    user = db.users.find((u) => u.isAdmin && !u.discordId) || null;
  }

  if (!user) {
    const legacyName = sanitizeDiscordUsername(identity, { users: [] });
    user = db.users.find((u) => !u.discordId && u.username?.toLowerCase() === legacyName.toLowerCase()) || null;
  }

  let created = false;
  if (!user) {
    user = {
      id: id('usr'),
      username: sanitizeDiscordUsername(identity, db),
      displayName: String(identity.global_name || identity.username || '').slice(0, 32),
      isAdmin: Boolean(DISCORD_OWNER_ID && identity.id === DISCORD_OWNER_ID),
      discordId: identity.id,
      onboardingCompletedAt: null,
      preferredPlatform: 'Both',
      primaryRegion: '',
      createdAt: now()
    };
    db.users.push(user);
    appendLedger(db, {
      userId: user.id,
      amountCents: db.settings.startingTestBalanceCents,
      type: 'test_credit',
      note: 'Starting test balance'
    });
    created = true;
  }

  user.discordId = identity.id;
  user.discordUsername = identity.username;
  user.discordGlobalName = identity.global_name || null;
  user.discordAvatar = identity.avatar || null;
  user.discordRoleIds = Array.isArray(member.roles) ? member.roles : [];
  user.discordVerifiedAt = now();
  user.displayName = user.displayName || identity.global_name || identity.username || user.username;
  user.connections = user.connections || {};
  user.connections.discord = {
    status: 'connected',
    username: identity.username,
    connectedAt: user.discordVerifiedAt
  };
  user.lastSeenAt = now();
  rememberUserIp(user, requestIp);

  return { user, created };
}

function supportRequestForUser(db, requestId, user) {
  const request = db.supportRequests.find((r) => r.id === requestId);
  if (!request) return null;
  if (user.isAdmin || request.userId === user.id) return request;
  return null;
}

function supportDiscordChannelId(request) {
  return String(request?.discordChannelId || request?.discordThreadId || '');
}

function supportBotView(db, request) {
  const user = db.users.find((u) => u.id === request.userId);
  return {
    id: request.id,
    guildId: request.guildId,
    discordUserId: request.discordUserId || user?.discordId || null,
    username: user?.username || request.discordUsername || 'Unknown',
    category: request.category,
    categoryLabel: request.categoryLabel,
    matchId: request.matchId || null,
    evidenceUrl: request.evidenceUrl || null,
    details: request.details || '',
    status: request.status || 'open',
    claimedByDiscordId: request.claimedByDiscordId || null,
    claimedAt: request.claimedAt || null,
    resolvedAt: request.resolvedAt || null,
    resolvedByDiscordId: request.resolvedByDiscordId || null,
    resolutionReason: request.resolutionReason || null,
    resolutionCategory: request.resolutionCategory || null,
    emergencyEscalatedAt: request.emergencyEscalatedAt || null,
    emergencyEscalatedByDiscordId: request.emergencyEscalatedByDiscordId || null,
    emergencyMisuseWarningAt: request.emergencyMisuseWarningAt || null,
    emergencyMisuseWarningByDiscordId: request.emergencyMisuseWarningByDiscordId || null,
    reopenRequest: request.reopenRequest || null,
    discordChannelId: supportDiscordChannelId(request) || null,
    discordStaffMessageId: request.discordStaffMessageId || null,
    discordStateVersion: Number(request.discordStateVersion || 0),
    createdAt: request.createdAt
  };
}

function createSupportMessage(request, data = {}) {
  request.messages = Array.isArray(request.messages) ? request.messages : [];
  const role = ['staff','system'].includes(data.authorRole) ? data.authorRole : 'user';
  const message = {
    id: id('smsg'),
    authorUserId: data.authorUserId || null,
    authorDiscordId: data.authorDiscordId || null,
    authorName: String(data.authorName || (role === 'system' ? 'PrivateFrontier' : 'Unknown')).slice(0, 80),
    authorRole: role,
    source: data.source === 'discord' ? 'discord' : 'website',
    kind: data.kind || (role === 'system' ? 'system' : 'message'),
    content: String(data.content || '').trim().slice(0, 2000),
    attachments: Array.isArray(data.attachments) ? data.attachments.slice(0, 5) : [],
    createdAt: now(),
    discordDeliveredAt: data.discordDeliveredAt || null
  };
  request.messages.push(message);
  request.updatedAt = message.createdAt;
  return message;
}

function randomInvite() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const block = () => Array.from({ length: 4 }, () => chars[crypto.randomInt(chars.length)]).join('');
  return `PF-${block()}-${block()}`;
}

function settleMatch(db, match, winnerId, settledBy = 'players') {
  if (match.status === 'settled' || match.status === 'cancelled') return false;
  if (![match.creatorId, match.joinerId].includes(winnerId)) return false;
  const totalPot = Number(match.entryCents || 0) * 2;
  const prizeCents = Math.floor(totalPot * (100 - Number(db.settings.platformFeePercent || 10)) / 100);
  const feeCents = totalPot - prizeCents;
  appendLedger(db, { userId: winnerId, amountCents: prizeCents, type: 'match_prize', matchId: match.id, note: match.mode + ' win' });
  match.status = 'settled';
  match.winnerId = winnerId;
  match.prizeCents = prizeCents;
  match.feeCents = feeCents;
  match.settledBy = settledBy;
  match.settledAt = now();
  match.resultAvailableAt = match.resultAvailableAt || match.settledAt;
  addMatchTimeline(match, 'settled', 'Match settled. Winner payout: ' + money(prizeCents) + '.', winnerId, { settledBy, feeCents });
  addMatchChat(match, { authorName: 'PrivateFrontier', role: 'system', kind: 'system', content: 'Match settled. Winner receives ' + money(prizeCents) + ' after the ' + Number(db.settings.platformFeePercent || 10) + '% platform fee.' });
  for (const uid of matchParticipants(match)) {
    addNotification(db, uid, { type: 'match', title: uid === winnerId ? 'Match won' : 'Match settled', message: uid === winnerId ? 'You won ' + money(prizeCents) + '.' : 'Your match has been settled.', href: '/matches/' + match.id });
    qualifyReferralIfNeeded(db, uid);
  }
  addAudit(db, { action: 'settle_match', entityType: 'match', entityId: match.id, after: { winnerId, prizeCents, feeCents, settledBy } });
  return true;
}

function refundMatch(db, match, reason = 'Admin refund') {
  if (match.status === 'settled' || match.status === 'cancelled') return false;
  if (match.creatorId) appendLedger(db, { userId: match.creatorId, amountCents: Number(match.entryCents || 0), type: 'match_refund', matchId: match.id, note: reason });
  if (match.joinerId) appendLedger(db, { userId: match.joinerId, amountCents: Number(match.entryCents || 0), type: 'match_refund', matchId: match.id, note: reason });
  match.status = 'cancelled';
  match.cancelledAt = now();
  match.cancelReason = reason;
  addMatchTimeline(match, 'cancelled', 'Match cancelled. ' + reason);
  addMatchChat(match, { authorName: 'PrivateFrontier', role: 'system', kind: 'system', content: 'Match cancelled. ' + reason + ' Entry Tokens were refunded.' });
  for (const uid of matchParticipants(match)) addNotification(db, uid, { type: 'match', title: 'Match cancelled', message: reason, href: '/matches/' + match.id });
  addAudit(db, { action: 'cancel_match', entityType: 'match', entityId: match.id, after: { reason } });
  return true;
}

async function handler(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = safePath(url.pathname);

  if (req.method === 'GET' && pathname === '/styles.css') {
    const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'));
    res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8', 'Cache-Control': 'public,max-age=300' });
    res.end(css);
    return;
  }

  let db = loadDb();
  const requestIp = clientIp(req);
  const preAuth = currentUser(req, db);

  if (pathname.startsWith('/api/bot/')) {
    if (!botApiAuthorized(req)) return sendJson(res, BOT_API_KEY ? 401 : 503, { message: BOT_API_KEY ? 'Unauthorized.' : 'Bot API is not configured.' });

    const botAttachment = pathname.match(/^\/api\/bot\/support\/attachments\/(att_[a-f0-9]+)$/);
    if (req.method === 'GET' && botAttachment) {
      let attachment = null;
      for (const request of db.supportRequests) {
        for (const message of request.messages || []) {
          attachment = (message.attachments || []).find((a) => a.id === botAttachment[1] && a.storageKey);
          if (attachment) break;
        }
        if (attachment) break;
      }
      if (!attachment) return sendJson(res, 404, { message: 'Attachment not found.' });
      const filePath = path.join(SUPPORT_UPLOAD_DIR, path.basename(attachment.storageKey));
      if (!fs.existsSync(filePath)) return sendJson(res, 404, { message: 'Attachment file is missing.' });
      res.writeHead(200, {
        'Content-Type': attachment.contentType || 'application/octet-stream',
        'Content-Length': fs.statSync(filePath).size,
        'Content-Disposition': 'attachment; filename="' + safeAttachmentName(attachment.name) + '"',
        'Cache-Control': 'private,max-age=60',
        'X-Content-Type-Options': 'nosniff'
      });
      fs.createReadStream(filePath).pipe(res);
      return;
    }

    if (req.method === 'GET' && pathname === '/api/bot/me') {
      const discordId = String(url.searchParams.get('discordId') || '');
      const user = db.users.find((u) => u.discordId === discordId && !u.bannedAt);
      if (!user) return sendJson(res, 404, { message: 'Discord account is not linked to a PrivateFrontier profile yet.' });
      const stats = userStats(db, user.id);
      return sendJson(res, 200, {
        username: user.username,
        balanceCents: userBalance(db, user.id),
        wins: stats.wins,
        losses: stats.losses
      });
    }

    if (req.method === 'GET' && pathname === '/api/bot/profile') {
      const discordId = String(url.searchParams.get('discordId') || '');
      const username = String(url.searchParams.get('username') || '').trim();
      const user = discordId
        ? db.users.find((u) => u.discordId === discordId)
        : db.users.find((u) => u.username.toLowerCase() === username.toLowerCase());
      if (!user || user.bannedAt || user.profileHiddenAt) return sendJson(res, 404, { message: 'Player not found.' });
      const stats = userStats(db, user.id);
      const ranked = db.users.filter((u) => !u.isAdmin && !u.leaderboardHiddenAt && !u.profileHiddenAt && !u.bannedAt)
        .map((u) => ({ u, s: userStats(db, u.id) }))
        .sort((a,b) => b.s.earnedCents - a.s.earnedCents);
      const rankIndex = ranked.findIndex((row) => row.u.id === user.id);
      return sendJson(res, 200, {
        username: user.username,
        wins: stats.wins,
        losses: stats.losses,
        streak: stats.streak,
        earnedCents: stats.earnedCents,
        profitCents: stats.profitCents,
        rank: rankIndex >= 0 ? rankIndex + 1 : null,
        profileUrl: '/players/' + encodeURIComponent(user.username)
      });
    }

    if (req.method === 'GET' && pathname === '/api/bot/leaderboard') {
      const metric = ['earned','profit','wins'].includes(String(url.searchParams.get('metric') || '')) ? String(url.searchParams.get('metric')) : 'earned';
      const rows = db.users.filter((u) => !u.isAdmin && !u.leaderboardHiddenAt && !u.profileHiddenAt && !u.bannedAt)
        .map((u) => ({ u, s: userStats(db, u.id) }));
      const key = metric === 'wins' ? 'wins' : metric === 'profit' ? 'profitCents' : 'earnedCents';
      rows.sort((a,b) => b.s[key] - a.s[key]);
      return sendJson(res, 200, {
        players: rows.slice(0, 25).map(({u,s}) => ({
          username: u.username,
          wins: s.wins,
          losses: s.losses,
          earnedCents: s.earnedCents,
          profitCents: s.profitCents,
          streak: s.streak
        }))
      });
    }

    if (req.method === 'GET' && pathname === '/api/bot/matches') {
      const mode = String(url.searchParams.get('mode') || '');
      const region = String(url.searchParams.get('region') || '');
      let matches = db.matches.filter((m) => m.status === 'waiting');
      if (mode) matches = matches.filter((m) => m.mode === mode);
      if (region) matches = matches.filter((m) => m.region === region);
      return sendJson(res, 200, {
        matches: matches.slice().reverse().slice(0, 25).map((m) => ({
          id: m.id,
          mode: m.mode,
          region: m.region,
          status: m.status,
          entryCents: m.entryCents,
          prizeCents: Math.floor((m.entryCents * 2) * (100 - db.settings.platformFeePercent) / 100),
          creator: db.users.find((u) => u.id === m.creatorId) ? { username: db.users.find((u) => u.id === m.creatorId).username } : null,
          joiner: db.users.find((u) => u.id === m.joinerId) ? { username: db.users.find((u) => u.id === m.joinerId).username } : null
        }))
      });
    }

    const botMatch = pathname.match(/^\/api\/bot\/matches\/(mat_[a-f0-9]+)$/);
    if (req.method === 'GET' && botMatch) {
      const m = db.matches.find((match) => match.id === botMatch[1]);
      if (!m) return sendJson(res, 404, { message: 'Match not found.' });
      const creator = db.users.find((u) => u.id === m.creatorId);
      const joiner = db.users.find((u) => u.id === m.joinerId);
      return sendJson(res, 200, {
        id: m.id,
        mode: m.mode,
        region: m.region,
        status: m.status,
        entryCents: m.entryCents,
        prizeCents: m.prizeCents || Math.floor((m.entryCents * 2) * (100 - db.settings.platformFeePercent) / 100),
        creator: creator ? { username: creator.username } : null,
        joiner: joiner ? { username: joiner.username } : null
      });
    }

    if (req.method === 'GET' && pathname === '/api/bot/tournaments') {
      return sendJson(res, 200, {
        tournaments: db.tournaments.slice().reverse().slice(0, 25).map((t) => ({
          id: t.id,
          title: t.title,
          mode: t.mode,
          region: t.region,
          maxPlayers: t.maxPlayers,
          joined: Array.isArray(t.playerIds) ? t.playerIds.length : 0,
          prizeCents: t.prizeCents,
          status: t.status
        }))
      });
    }

    if (req.method === 'POST' && pathname === '/api/bot/support/create') {
      if (db.settings.featureMaintenance?.support) return sendJson(res, 503, { message: 'Support ticket creation is temporarily paused for maintenance.' });
      const body = await parseJsonBody(req);
      const discordId = String(body.discordId || '').trim();
      const discordUsername = String(body.discordUsername || 'player').trim().slice(0, 80);
      const category = String(body.category || '');
      const details = String(body.details || '').trim();
      const evidenceUrl = String(body.evidenceUrl || '').trim();
      const rawMatchLink = String(body.matchLink || '').trim();
      const matchId = extractMatchId(rawMatchLink);
      const categoryInfo = SUPPORT_CATEGORIES[category];

      if (!discordId || !/^\d{10,30}$/.test(discordId)) return sendJson(res, 400, { message: 'Valid Discord user ID required.' });
      if (!categoryInfo) return sendJson(res, 400, { message: 'Unknown support category.' });
      if (details.length < 2 || details.length > 3500) return sendJson(res, 400, { message: 'Support details are invalid.' });
      if (evidenceUrl && !validStreamableUrl(evidenceUrl)) return sendJson(res, 400, { message: 'Evidence must be a Streamable link.' });
      if (categoryInfo.matchRequired && !matchId) return sendJson(res, 400, { message: 'This ticket type requires a PrivateFrontier match link.' });

      let user = db.users.find((u) => u.discordId === discordId);
      if (!user) {
        const identity = { id: discordId, username: discordUsername, global_name: discordUsername };
        user = ensureDiscordUser(db, identity, { roles: [] }, '').user;
      }
      if (user.bannedAt) return sendJson(res, 403, { message: 'PrivateFrontier access is restricted for this user.' });

      let match = null;
      if (matchId) {
        match = db.matches.find((m) => m.id === matchId);
        if (!match) return sendJson(res, 404, { message: 'Match not found.' });
        if (![match.creatorId, match.joinerId].includes(user.id) && !user.isAdmin) {
          return sendJson(res, 403, { message: 'That match is not linked to this PrivateFrontier account.' });
        }
      }
      const guardMessage = supportCreateGuard(db, user.id, category, match?.id || null);
      if (guardMessage) return sendJson(res, 409, { message: guardMessage });

      const request = {
        id: id('sup'),
        userId: user.id,
        discordUserId: discordId,
        guildId: String(body.guildId || DISCORD_GUILD_ID || ''),
        category,
        categoryLabel: categoryInfo.label,
        matchId: match?.id || null,
        evidenceUrl: evidenceUrl || null,
        details,
        status: 'open',
        claimedByDiscordId: null,
        claimedAt: null,
        resolvedAt: null,
        resolvedByDiscordId: null,
        emergencyEscalatedAt: null,
        emergencyEscalatedByDiscordId: null,
        emergencyMisuseWarningAt: null,
        emergencyMisuseWarningByDiscordId: null,
        reopenRequest: null,
        discordStateVersion: 0,
        discordStateDeliveredVersion: 0,
        discordChannelId: null,
        discordThreadId: null,
        discordStaffMessageId: null,
        messages: [],
        createdAt: now(),
        updatedAt: now()
      };
      createSupportMessage(request, {
        authorUserId: user.id,
        authorDiscordId: discordId,
        authorName: discordUsername,
        authorRole: 'user',
        source: 'discord',
        kind: 'initial',
        content: details,
        discordDeliveredAt: now()
      });
      db.supportRequests.push(request);
      saveDb(db);
      return sendJson(res, 201, { request: { id: request.id, categoryLabel: request.categoryLabel, status: request.status } });
    }

    if (req.method === 'GET' && pathname === '/api/bot/support/outbox') {
      const tickets = db.supportRequests
        .filter((r) => ['open', 'escalated'].includes(String(r.status || 'open')) && !supportDiscordChannelId(r) && r.guildId)
        .slice(0, 20)
        .map((r) => supportBotView(db, r));

      const messages = [];
      for (const request of db.supportRequests) {
        const channelId = supportDiscordChannelId(request);
        if (!channelId) continue;
        for (const message of request.messages || []) {
          if (message.source === 'website' && !message.discordDeliveredAt && message.kind !== 'initial') {
            messages.push({
              requestId: request.id,
              channelId,
              message: {
                id: message.id,
                authorName: message.authorName,
                authorRole: message.authorRole,
                content: message.content,
                attachments: message.attachments || [],
                kind: message.kind || 'message',
                createdAt: message.createdAt
              }
            });
          }
        }
      }

      const updates = db.supportRequests
        .filter((request) => {
          const channelId = supportDiscordChannelId(request);
          const version = Number(request.discordStateVersion || 0);
          const delivered = Number(request.discordStateDeliveredVersion || 0);
          return Boolean(channelId) && version > delivered;
        })
        .slice(0, 50)
        .map((request) => ({
          version: Number(request.discordStateVersion || 0),
          request: supportBotView(db, request)
        }));

      const reopenRequests = db.supportRequests
        .filter((request) => request.reopenRequest?.status === 'pending' && !request.reopenRequest.discordReviewMessageId)
        .slice(0, 50)
        .map((request) => ({ request: supportBotView(db, request) }));

      return sendJson(res, 200, { tickets, messages: messages.slice(0, 50), updates, reopenRequests });
    }

    const linkSupport = pathname.match(/^\/api\/bot\/support\/(sup_[a-f0-9]+)\/link$/);
    if (req.method === 'POST' && linkSupport) {
      const request = db.supportRequests.find((r) => r.id === linkSupport[1]);
      if (!request) return sendJson(res, 404, { message: 'Support request not found.' });
      const body = await parseJsonBody(req);
      const channelId = String(body.channelId || body.threadId || '');
      if (!/^\d{10,30}$/.test(channelId)) return sendJson(res, 400, { message: 'Valid Discord support channel ID required.' });
      request.discordChannelId = channelId;
      request.discordStaffMessageId = String(body.staffMessageId || '');
      request.discordStateDeliveredVersion = Number(request.discordStateVersion || 0);
      request.updatedAt = now();
      for (const message of request.messages || []) {
        if (message.kind === 'initial' && !message.discordDeliveredAt) message.discordDeliveredAt = now();
      }
      saveDb(db);
      return sendJson(res, 200, { ok: true });
    }

    const channelLookup = pathname.match(/^\/api\/bot\/support\/channel\/(\d{10,30})$/);
    if (req.method === 'GET' && channelLookup) {
      const request = db.supportRequests.find((r) => supportDiscordChannelId(r) === channelLookup[1]);
      if (!request) return sendJson(res, 404, { message: 'Support request not found.' });
      return sendJson(res, 200, { request: supportBotView(db, request) });
    }

    const threadLookup = pathname.match(/^\/api\/bot\/support\/thread\/(\d{10,30})$/);
    if (req.method === 'GET' && threadLookup) {
      const request = db.supportRequests.find((r) => supportDiscordChannelId(r) === threadLookup[1]);
      if (!request) return sendJson(res, 404, { message: 'Support request not found.' });
      return sendJson(res, 200, { request: supportBotView(db, request) });
    }

    const addDiscordMessage = pathname.match(/^\/api\/bot\/support\/(sup_[a-f0-9]+)\/messages$/);
    if (req.method === 'POST' && addDiscordMessage) {
      const request = db.supportRequests.find((r) => r.id === addDiscordMessage[1]);
      if (!request) return sendJson(res, 404, { message: 'Support request not found.' });
      if (!['open', 'escalated'].includes(String(request.status || ''))) return sendJson(res, 409, { message: 'Support request is resolved.' });
      const body = await parseJsonBody(req);
      const content = String(body.content || '').trim();
      const attachments = Array.isArray(body.attachments) ? body.attachments.slice(0, 5).map((a) => ({
        id: String(a.id || id('att')).slice(0, 80),
        name: safeAttachmentName(a.name || 'attachment'),
        contentType: String(a.contentType || 'application/octet-stream').slice(0,120),
        size: Math.max(0, Number(a.size || 0)),
        externalUrl: String(a.externalUrl || '').slice(0,1000)
      })) : [];
      if ((!content && attachments.length === 0) || content.length > 2000) return sendJson(res, 400, { message: 'Message or attachment required. Text must be at most 2000 characters.' });
      const discordAuthorRole = body.authorRole === 'user' ? 'user' : 'staff';
      const message = createSupportMessage(request, {
        authorDiscordId: String(body.authorDiscordId || ''),
        authorName: String(body.authorName || 'Staff'),
        authorRole: discordAuthorRole,
        source: 'discord',
        content,
        attachments,
        discordDeliveredAt: now()
      });
      if (discordAuthorRole === 'staff') {
        addNotification(db, request.userId, {
          type: 'support',
          title: 'New support reply',
          message: content ? String(body.authorName || 'Staff') + ': ' + content.slice(0, 140) : 'Staff sent an attachment.',
          href: '/support/' + request.id
        });
      }
      saveDb(db);
      return sendJson(res, 201, { message: { id: message.id } });
    }

    const delivered = pathname.match(/^\/api\/bot\/support\/messages\/(smsg_[a-f0-9]+)\/delivered$/);
    if (req.method === 'POST' && delivered) {
      let found = false;
      for (const request of db.supportRequests) {
        const message = (request.messages || []).find((m) => m.id === delivered[1]);
        if (message) {
          message.discordDeliveredAt = now();
          request.updatedAt = now();
          found = true;
          break;
        }
      }
      if (!found) return sendJson(res, 404, { message: 'Support message not found.' });
      saveDb(db);
      return sendJson(res, 200, { ok: true });
    }

    const supportClaim = pathname.match(/^\/api\/bot\/support\/(sup_[a-f0-9]+)\/claim$/);
    if (req.method === 'POST' && supportClaim) {
      const request = db.supportRequests.find((r) => r.id === supportClaim[1]);
      if (!request) return sendJson(res, 404, { message: 'Support request not found.' });
      if (!['open', 'escalated'].includes(String(request.status || ''))) return sendJson(res, 409, { message: 'Resolved tickets cannot be claimed.' });
      const body = await parseJsonBody(req);
      const discordId = String(body.discordId || '').trim();
      if (!/^\d{10,30}$/.test(discordId)) return sendJson(res, 400, { message: 'Valid Discord user ID required.' });
      if (request.claimedByDiscordId && request.claimedByDiscordId !== discordId) {
        return sendJson(res, 409, { message: 'This ticket is already claimed.' });
      }
      request.claimedByDiscordId = discordId;
      request.claimedAt = request.claimedAt || now();
      request.discordStateVersion = Number(request.discordStateVersion || 0) + 1;
      request.updatedAt = now();
      saveDb(db);
      return sendJson(res, 200, { request: supportBotView(db, request) });
    }

    const supportStatus = pathname.match(/^\/api\/bot\/support\/(sup_[a-f0-9]+)\/status$/);
    if (req.method === 'POST' && supportStatus) {
      const request = db.supportRequests.find((r) => r.id === supportStatus[1]);
      if (!request) return sendJson(res, 404, { message: 'Support request not found.' });
      const body = await parseJsonBody(req);
      let status = String(body.status || '').toLowerCase();
      if (status === 'closed') status = 'resolved';
      if (!['open', 'resolved', 'escalated'].includes(status)) return sendJson(res, 400, { message: 'Invalid status.' });

      const actorDiscordId = String(body.actorDiscordId || '').trim() || null;
      const resolutionReason = String(body.resolutionReason || '').trim().slice(0, 1500);
      const resolutionCategory = String(body.resolutionCategory || 'Solved').trim().slice(0, 80);

      if (status === 'resolved') {
        if (resolutionReason.length < 5) return sendJson(res, 400, { message: 'A resolution reason is required.' });
        request.status = 'resolved';
        request.resolvedAt = now();
        request.resolvedByDiscordId = actorDiscordId;
        request.resolutionReason = resolutionReason;
        request.resolutionCategory = resolutionCategory;
        request.emergencyEscalatedAt = null;
        request.emergencyEscalatedByDiscordId = null;
        createSupportMessage(request, {
          authorDiscordId: actorDiscordId,
          authorName: 'PrivateFrontier',
          authorRole: 'system',
          source: body.source === 'discord' ? 'discord' : 'website',
          kind: 'resolution',
          content: 'Ticket resolved (' + resolutionCategory + '): ' + resolutionReason
        });
      } else if (status === 'escalated') {
        const resolvedAt = new Date(request.resolvedAt || 0).getTime();
        if (!['resolved', 'closed'].includes(String(request.status || '')) || !Number.isFinite(resolvedAt) || resolvedAt <= 0 || Date.now() > resolvedAt + 30000) {
          return sendJson(res, 409, { message: 'The 30-second emergency escalation window has expired.' });
        }
        request.status = 'escalated';
        request.emergencyEscalatedAt = now();
        request.emergencyEscalatedByDiscordId = actorDiscordId;
      } else {
        request.status = 'open';
        request.resolvedAt = null;
        request.resolvedByDiscordId = null;
        request.resolutionReason = null;
        request.resolutionCategory = null;
        request.emergencyEscalatedAt = null;
        request.emergencyEscalatedByDiscordId = null;
      }

      request.discordStateVersion = Number(request.discordStateVersion || 0) + 1;
      request.updatedAt = now();
      saveDb(db);
      return sendJson(res, 200, { request: supportBotView(db, request) });
    }

    const emergencyWarning = pathname.match(/^\/api\/bot\/support\/(sup_[a-f0-9]+)\/emergency-warning$/);
    if (req.method === 'POST' && emergencyWarning) {
      const request = db.supportRequests.find((r) => r.id === emergencyWarning[1]);
      if (!request) return sendJson(res, 404, { message: 'Support request not found.' });
      if (request.status !== 'escalated') return sendJson(res, 409, { message: 'Only escalated tickets can receive an emergency misuse warning.' });
      if (request.emergencyMisuseWarningAt) return sendJson(res, 409, { message: 'An emergency misuse warning has already been issued for this ticket.' });
      const body = await parseJsonBody(req);
      const discordId = String(body.discordId || '').trim();
      if (!/^\d{10,30}$/.test(discordId)) return sendJson(res, 400, { message: 'Valid Discord moderator ID required.' });
      request.emergencyMisuseWarningAt = now();
      request.emergencyMisuseWarningByDiscordId = discordId;
      request.discordStateVersion = Number(request.discordStateVersion || 0) + 1;
      request.updatedAt = now();
      saveDb(db);
      return sendJson(res, 200, { request: supportBotView(db, request) });
    }

    const reopenRequestApi = pathname.match(/^\/api\/bot\/support\/(sup_[a-f0-9]+)\/reopen-request$/);
    if (req.method === 'POST' && reopenRequestApi) {
      const request = db.supportRequests.find((r) => r.id === reopenRequestApi[1]);
      if (!request) return sendJson(res, 404, { message: 'Support request not found.' });
      if (!['resolved', 'closed'].includes(String(request.status || ''))) {
        return sendJson(res, 409, { message: 'Only resolved tickets can request reopening.' });
      }
      if (request.reopenRequest?.status === 'pending') {
        return sendJson(res, 409, { message: 'A reopen request is already pending review.' });
      }

      const body = await parseJsonBody(req);
      const requestedByDiscordId = String(body.requestedByDiscordId || '').trim() || request.discordUserId || null;
      const reason = String(body.reason || '').trim();
      const whatChanged = String(body.whatChanged || '').trim();
      const evidenceUrl = String(body.evidenceUrl || '').trim();

      if (reason.length < 10 || reason.length > 1500) return sendJson(res, 400, { message: 'Explain why this ticket should be reopened in 10–1500 characters.' });
      if (whatChanged.length < 5 || whatChanged.length > 1500) return sendJson(res, 400, { message: 'Explain what changed since resolution in 5–1500 characters.' });
      if (evidenceUrl && !validStreamableUrl(evidenceUrl)) return sendJson(res, 400, { message: 'New evidence must be a Streamable link.' });

      request.reopenRequest = {
        id: id('reopen'),
        status: 'pending',
        requestedByDiscordId,
        reason,
        whatChanged,
        evidenceUrl: evidenceUrl || null,
        requestedAt: now(),
        discordReviewChannelId: null,
        discordReviewMessageId: null,
        reviewedByDiscordId: null,
        reviewedAt: null,
        decisionNote: null
      };
      request.discordStateVersion = Number(request.discordStateVersion || 0) + 1;
      request.updatedAt = now();
      saveDb(db);
      return sendJson(res, 201, { request: supportBotView(db, request) });
    }

    const reopenReviewLink = pathname.match(/^\/api\/bot\/support\/(sup_[a-f0-9]+)\/reopen-review-link$/);
    if (req.method === 'POST' && reopenReviewLink) {
      const request = db.supportRequests.find((r) => r.id === reopenReviewLink[1]);
      if (!request || request.reopenRequest?.status !== 'pending') return sendJson(res, 404, { message: 'Pending reopen request not found.' });
      const body = await parseJsonBody(req);
      request.reopenRequest.discordReviewChannelId = String(body.channelId || '');
      request.reopenRequest.discordReviewMessageId = String(body.messageId || '');
      request.updatedAt = now();
      saveDb(db);
      return sendJson(res, 200, { ok: true });
    }

    const reopenDecision = pathname.match(/^\/api\/bot\/support\/(sup_[a-f0-9]+)\/reopen-decision$/);
    if (req.method === 'POST' && reopenDecision) {
      const request = db.supportRequests.find((r) => r.id === reopenDecision[1]);
      if (!request || request.reopenRequest?.status !== 'pending') return sendJson(res, 404, { message: 'Pending reopen request not found.' });
      const body = await parseJsonBody(req);
      const decision = String(body.decision || '').toLowerCase();
      const reviewerDiscordId = String(body.reviewerDiscordId || '').trim();
      const note = String(body.note || '').trim();

      if (!['approved', 'denied'].includes(decision)) return sendJson(res, 400, { message: 'Invalid reopen decision.' });
      if (!/^\d{10,30}$/.test(reviewerDiscordId)) return sendJson(res, 400, { message: 'Valid reviewer Discord ID required.' });
      if (decision === 'denied' && note.length < 5) return sendJson(res, 400, { message: 'Please provide a short reason when denying a reopen request.' });
      if (note.length > 1000) return sendJson(res, 400, { message: 'Review note is too long.' });

      request.reopenRequest.status = decision;
      request.reopenRequest.reviewedByDiscordId = reviewerDiscordId;
      request.reopenRequest.reviewedAt = now();
      request.reopenRequest.decisionNote = note || null;

      if (decision === 'approved') {
        request.status = 'open';
        request.claimedByDiscordId = null;
        request.claimedAt = null;
        request.resolvedAt = null;
        request.resolvedByDiscordId = null;
        request.resolutionReason = null;
        request.resolutionCategory = null;
        request.emergencyEscalatedAt = null;
        request.emergencyEscalatedByDiscordId = null;
      }

      request.discordStateVersion = Number(request.discordStateVersion || 0) + 1;
      request.updatedAt = now();
      saveDb(db);
      return sendJson(res, 200, { request: supportBotView(db, request) });
    }

    const stateDelivered = pathname.match(/^\/api\/bot\/support\/(sup_[a-f0-9]+)\/state-delivered$/);
    if (req.method === 'POST' && stateDelivered) {
      const request = db.supportRequests.find((r) => r.id === stateDelivered[1]);
      if (!request) return sendJson(res, 404, { message: 'Support request not found.' });
      const body = await parseJsonBody(req);
      const version = Number(body.version || 0);
      if (!Number.isInteger(version) || version < 0) return sendJson(res, 400, { message: 'Invalid state version.' });
      request.discordStateDeliveredVersion = Math.max(Number(request.discordStateDeliveredVersion || 0), version);
      request.updatedAt = now();
      saveDb(db);
      return sendJson(res, 200, { ok: true });
    }

    return sendJson(res, 404, { message: 'Bot API endpoint not found.' });
  }

  if (isIpBanned(db, requestIp) && !preAuth.user?.isAdmin && pathname !== '/login') {
    return send(res, 403, views.bannedPage('Access from this network has been blocked by the owner.'));
  }

  const referralVisit = pathname.match(/^\/r\/([A-Fa-f0-9]{8})$/);
  if (req.method === 'GET' && referralVisit) {
    const code = referralVisit[1].toUpperCase();
    const referrer = db.users.find((u) => u.referralCode === code);
    if (!referrer) return redirect(res, '/login?message=' + encodeURIComponent('That referral link is invalid or expired.'));
    const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
    return redirect(res, '/login?message=' + encodeURIComponent('Referral saved. Join the Discord server and verify to continue.'), {
      'Set-Cookie': 'pf_ref=' + encodeURIComponent(code) + '; HttpOnly; SameSite=Lax; Path=/; Max-Age=604800' + secure
    });
  }

  if (req.method === 'GET' && pathname === '/') {
    const auth = currentUser(req, db);
    if (auth.user) return redirect(res, '/dashboard');
    return redirect(res, '/login');
  }

  if (req.method === 'GET' && ['/access', '/register'].includes(pathname)) {
    return redirect(res, '/login');
  }

  if (req.method === 'GET' && pathname === '/login') {
    const auth = currentUser(req, db);
    if (auth.user) return redirect(res, '/dashboard');
    return send(res, 200, views.discordLoginPage({
      message: url.searchParams.get('message') || '',
      inviteUrl: DISCORD_INVITE_URL,
      configured: Boolean(DISCORD_CLIENT_ID && DISCORD_CLIENT_SECRET && DISCORD_GUILD_ID && DISCORD_VERIFIED_ROLE_ID)
    }));
  }

  if (req.method === 'GET' && pathname === '/auth/discord') {
    if (!DISCORD_CLIENT_ID || !DISCORD_CLIENT_SECRET || !DISCORD_GUILD_ID || !DISCORD_VERIFIED_ROLE_ID) {
      return redirect(res, '/login?message=' + encodeURIComponent('Discord login is not configured yet.'));
    }
    const state = crypto.randomBytes(24).toString('hex');
    const authorize = new URL('https://discord.com/oauth2/authorize');
    authorize.searchParams.set('response_type', 'code');
    authorize.searchParams.set('client_id', DISCORD_CLIENT_ID);
    authorize.searchParams.set('scope', 'identify guilds.members.read');
    authorize.searchParams.set('state', state);
    authorize.searchParams.set('redirect_uri', DISCORD_REDIRECT_URI);
    authorize.searchParams.set('prompt', 'consent');
    return redirect(res, authorize.toString(), { 'Set-Cookie': oauthStateCookie(state) });
  }

  if (req.method === 'GET' && pathname === '/auth/discord/callback') {
    const code = String(url.searchParams.get('code') || '');
    const returnedState = String(url.searchParams.get('state') || '');
    const expectedState = String(parseCookies(req).pf_oauth_state || '');

    if (!code || !returnedState || !expectedState || !secureEqual(returnedState, expectedState)) {
      return redirect(res, '/login?message=' + encodeURIComponent('Discord sign-in expired or could not be verified.'), { 'Set-Cookie': clearOauthStateCookie() });
    }

    try {
      const token = await exchangeDiscordCode(code);
      const identity = await discordApi('/users/@me', token.access_token);
      let member;
      try {
        member = await discordApi('/users/@me/guilds/' + encodeURIComponent(DISCORD_GUILD_ID) + '/member', token.access_token);
      } catch (err) {
        if (err.status === 404 || err.status === 403) {
          return redirect(res, '/login?message=' + encodeURIComponent('You are not in the PrivateFrontier Discord server yet. Join the server in Step 1, complete verification there, then click Verify & Continue again.'), { 'Set-Cookie': clearOauthStateCookie() });
        }
        throw err;
      }

      if (!Array.isArray(member.roles) || !member.roles.includes(DISCORD_VERIFIED_ROLE_ID)) {
        return redirect(res, '/login?message=' + encodeURIComponent('You are in the Discord server, but you do not have the Verified role yet. Complete the server verification, then click Verify & Continue again.'), { 'Set-Cookie': clearOauthStateCookie() });
      }

      const linked = ensureDiscordUser(db, identity, member, requestIp);
      const user = linked.user;

      if (user.bannedAt) {
        return send(res, 403, views.discordAccessDeniedPage('Your PrivateFrontier access is restricted. Contact staff through the Discord server if you believe this is a mistake.', DISCORD_INVITE_URL), { 'Set-Cookie': clearOauthStateCookie() });
      }

      if (isIpBanned(db, requestIp) && !user.isAdmin) {
        return send(res, 403, views.discordAccessDeniedPage('Access from this network is restricted.', DISCORD_INVITE_URL), { 'Set-Cookie': clearOauthStateCookie() });
      }

      if (linked.created) {
        const refCode = String(parseCookies(req).pf_ref || '').toUpperCase();
        const referrer = refCode ? db.users.find((u) => u.referralCode === refCode && u.id !== user.id) : null;
        if (referrer) {
          user.referredByUserId = referrer.id;
          db.referrals.push({
            id: id('ref'),
            referrerUserId: referrer.id,
            referredUserId: user.id,
            status: 'pending',
            createdAt: now(),
            qualifiedAt: null,
            rewardedAt: null
          });
        }
      }

      if (!user.referralCode) {
        let code;
        do { code = crypto.randomBytes(4).toString('hex').toUpperCase(); }
        while (db.users.some((u) => u.referralCode === code));
        user.referralCode = code;
      }

      const session = createSession(db, user.id, {
        ip: requestIp,
        userAgent: req.headers['user-agent'] || ''
      });
      saveDb(db);
      const destination = (!user.onboardingCompletedAt && !user.isAdmin) ? '/onboarding' : '/dashboard';
      return redirect(res, destination + (destination === '/dashboard' ? '?msg=' + encodeURIComponent(linked.created ? 'Discord verified. PrivateFrontier account created.' : 'Signed in with Discord.') : ''), {
        'Set-Cookie': [sessionCookie(session), clearOauthStateCookie(), 'pf_ref=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0']
      });
    } catch (err) {
      console.error('[discord oauth]', err);
      return redirect(res, '/login?message=' + encodeURIComponent('Discord sign-in failed. Please try again.'), { 'Set-Cookie': clearOauthStateCookie() });
    }
  }

  if (req.method === 'POST' && pathname === '/logout') {
    const { token } = currentUser(req, db);
    if (token) destroySession(db, token);
    saveDb(db);
    return redirect(res, '/', { 'Set-Cookie': clearSessionCookie() });
  }

  if (req.method === 'GET' && pathname === '/onboarding') {
    const auth = currentUser(req, db);
    if (!auth.user) return redirect(res, '/login');
    if (auth.user.bannedAt) return send(res, 403, views.bannedPage('This account has been blocked by the owner.'));
    if (auth.user.onboardingCompletedAt) return redirect(res, '/dashboard');
    return send(res, 200, views.onboardingPage(db, auth.user, url.searchParams.get('msg') || ''));
  }

  if (req.method === 'POST' && pathname === '/onboarding') {
    const auth = currentUser(req, db);
    if (!auth.user) return redirect(res, '/login');
    const body = await parseBody(req);
    const preferredPlatform = String(body.preferredPlatform || 'Both');
    const primaryRegion = String(body.primaryRegion || '');
    if (!db.settings.platforms.includes(preferredPlatform) || !db.settings.regions.includes(primaryRegion)) {
      return send(res, 400, views.onboardingPage(db, auth.user, 'Choose a valid platform and region.'));
    }
    auth.user.preferredPlatform = preferredPlatform;
    auth.user.primaryRegion = primaryRegion;
    auth.user.onboardingCompletedAt = now();
    addAudit(db, { actorUserId: auth.user.id, action: 'complete_onboarding', entityType: 'user', entityId: auth.user.id, after: { preferredPlatform, primaryRegion } });
    saveDb(db);
    return redirect(res, '/dashboard?msg=' + encodeURIComponent('Setup complete. Welcome to PrivateFrontier.'));
  }

  if (req.method === 'GET' && pathname === '/settings') {
    const auth = requireUser(req, res, db); if (!auth) return;
    return send(res, 200, views.settingsPage(db, auth.user, url.searchParams.get('msg') || ''));
  }

  if (req.method === 'POST' && pathname === '/settings/profile') {
    const auth = requireUser(req, res, db); if (!auth) return;
    const body = await parseBody(req);
    const displayName = String(body.displayName || '').trim();
    const preferredPlatform = String(body.preferredPlatform || auth.user.preferredPlatform || 'Both');
    const primaryRegion = String(body.primaryRegion || auth.user.primaryRegion || '');
    if (displayName.length < 2 || displayName.length > 32) return redirect(res, '/settings?msg=' + encodeURIComponent('Display name must be 2–32 characters.'));
    if (!db.settings.platforms.includes(preferredPlatform) || !db.settings.regions.includes(primaryRegion)) return redirect(res, '/settings?msg=' + encodeURIComponent('Invalid platform or region.'));
    const before = { displayName: auth.user.displayName, preferredPlatform: auth.user.preferredPlatform, primaryRegion: auth.user.primaryRegion };
    auth.user.displayName = displayName;
    auth.user.preferredPlatform = preferredPlatform;
    auth.user.primaryRegion = primaryRegion;
    addAudit(db, { actorUserId: auth.user.id, action: 'update_profile_settings', entityType: 'user', entityId: auth.user.id, before, after: { displayName, preferredPlatform, primaryRegion } });
    saveDb(db);
    return redirect(res, '/settings?msg=' + encodeURIComponent('Profile settings updated.'));
  }

  if (req.method === 'POST' && pathname === '/settings/streamer') {
    const auth = requireUser(req, res, db); if (!auth) return;
    const body = await parseBody(req);
    auth.user.streamerMode = {
      enabled: body.enabled === 'on',
      hideTokenBalance: body.hideTokenBalance === 'on',
      hideEarnings: body.hideEarnings === 'on',
      hideUsername: body.hideUsername === 'on'
    };
    addAudit(db, { actorUserId: auth.user.id, action: 'update_streamer_mode', entityType: 'user', entityId: auth.user.id, after: auth.user.streamerMode });
    saveDb(db);
    return redirect(res, '/settings?msg=' + encodeURIComponent('Streamer Mode settings saved.'));
  }

  if (req.method === 'POST' && pathname === '/settings/sessions/signout-other') {
    const auth = requireUser(req, res, db); if (!auth) return;
    const current = getSession(db, auth.token);
    db.sessions = db.sessions.filter((s) => s.userId !== auth.user.id || (current && s.id === current.id));
    addAudit(db, { actorUserId: auth.user.id, action: 'sign_out_other_sessions', entityType: 'user', entityId: auth.user.id });
    saveDb(db);
    return redirect(res, '/settings?msg=' + encodeURIComponent('Other sessions signed out.'));
  }

  if (req.method === 'GET' && pathname === '/connections') {
    const auth = requireUser(req, res, db); if (!auth) return;
    return send(res, 200, views.connectionsPage(db, auth.user, url.searchParams.get('msg') || ''));
  }

  const connectionPlaceholder = pathname.match(/^\/connections\/(roblox|twitch|x)\/connect$/);
  if (req.method === 'POST' && connectionPlaceholder) {
    const auth = requireUser(req, res, db); if (!auth) return;
    return redirect(res, '/connections?msg=' + encodeURIComponent(connectionPlaceholder[1].toUpperCase() + ' connection is coming soon. No account was connected.'));
  }

  if (req.method === 'POST' && pathname === '/connections/roblox/remove') {
    const auth = requireUser(req, res, db); if (!auth) return;
    const connection = auth.user.connections?.roblox;
    if (!connection || connection.status !== 'connected') return redirect(res, '/connections?msg=' + encodeURIComponent('No Roblox account is connected.'));
    const fee = Number(db.settings.robloxUnlinkFeeCents || 200);
    if (userBalance(db, auth.user.id) < fee) return redirect(res, '/connections?msg=' + encodeURIComponent('You need ' + money(fee) + ' to remove the Roblox connection.'));
    appendLedger(db, { userId: auth.user.id, amountCents: -fee, type: 'connection_unlink_fee', connectionProvider: 'roblox', note: 'Roblox account removal fee' });
    auth.user.connections.roblox = { status: 'disconnected' };
    addAudit(db, { actorUserId: auth.user.id, action: 'remove_roblox_connection', entityType: 'connection', entityId: auth.user.id, metadata: { feeCents: fee } });
    saveDb(db);
    return redirect(res, '/connections?msg=' + encodeURIComponent('Roblox connection removed. ' + money(fee) + ' was charged.'));
  }

  if (req.method === 'GET' && pathname === '/transactions') {
    const auth = requireUser(req, res, db); if (!auth) return;
    return send(res, 200, views.transactionsPage(db, auth.user, url.searchParams.get('type') || 'all'));
  }

  if (req.method === 'GET' && pathname === '/referrals') {
    const auth = requireUser(req, res, db); if (!auth) return;
    if (!auth.user.referralCode) {
      let code;
      do { code = crypto.randomBytes(4).toString('hex').toUpperCase(); }
      while (db.users.some((u) => u.referralCode === code));
      auth.user.referralCode = code;
      saveDb(db);
    }
    return send(res, 200, views.referralsPage(db, auth.user));
  }

  if (req.method === 'GET' && pathname === '/notifications') {
    const auth = requireUser(req, res, db); if (!auth) return;
    return send(res, 200, views.notificationsPage(db, auth.user));
  }

  if (req.method === 'POST' && pathname === '/notifications/read-all') {
    const auth = requireUser(req, res, db); if (!auth) return;
    for (const item of db.notifications) if (item.userId === auth.user.id && !item.readAt) item.readAt = now();
    saveDb(db);
    return redirect(res, '/notifications');
  }

  if (req.method === 'GET' && pathname === '/dashboard') {
    const auth = requireUser(req, res, db); if (!auth) return;
    return send(res, 200, views.dashboardPage(db, auth.user, url.searchParams.get('msg') || ''));
  }

  if (req.method === 'GET' && pathname === '/search') {
    const auth = requireUser(req, res, db); if (!auth) return;
    const query = String(url.searchParams.get('q') || '').trim().slice(0, 80);
    return send(res, 200, views.searchPage(db, auth.user, query));
  }

  if (req.method === 'GET' && pathname === '/matches') {
    const auth = requireUser(req, res, db); if (!auth) return;
    let changed = false;
    for (const match of db.matches) if (advanceMatchState(db, match)) changed = true;
    if (changed) saveDb(db);
    const hasFilterQuery = ['mode','region','entry','platform'].some((key) => url.searchParams.has(key));
    const filters = hasFilterQuery ? {
      mode: url.searchParams.get('mode') || '',
      region: url.searchParams.get('region') || '',
      entry: url.searchParams.get('entry') || '',
      platform: url.searchParams.get('platform') || ''
    } : { ...(auth.user.savedMatchFilters || { mode:'',region:'',entry:'',platform:'' }) };
    if (hasFilterQuery) {
      auth.user.savedMatchFilters = filters;
      saveDb(db);
    }
    return send(res, 200, views.matchesPage(db, auth.user, url.searchParams.get('msg') || '', filters));
  }

  if (req.method === 'GET' && pathname === '/matches/create') {
    const auth = requireUser(req, res, db); if (!auth) return;
    return send(res, 200, views.createMatchPage(db, auth.user, url.searchParams.get('msg') || ''));
  }

  if (req.method === 'POST' && pathname === '/matches/create') {
    const auth = requireUser(req, res, db); if (!auth) return;
    if (db.settings.featureMaintenance?.matches && !auth.user.isAdmin) return redirect(res, '/matches?msg=' + encodeURIComponent('Match creation is temporarily paused for maintenance.'));
    const body = await parseBody(req);
    const mode = String(body.mode || '');
    const region = String(body.region || '');
    const firstTo = Number(body.firstTo || 5);
    const ruleset = String(body.ruleset || 'Standard');
    const platformPreference = String(body.platformPreference || 'Both');
    const platformLock = body.platformLock === 'on';
    const visibility = body.visibility === 'private' ? 'private' : 'public';
    const balance = userBalance(db, auth.user.id);

    let entryCents;
    if (String(body.entryMode || '') === 'allin') entryCents = balance;
    else entryCents = Math.round(Number(body.entryTokens || 0) * 100);

    const invalid = !db.settings.modes.includes(mode) ? 'Invalid mode.'
      : !db.settings.regions.includes(region) ? 'Invalid region.'
      : !db.settings.allowedFirstTo.includes(firstTo) ? 'Invalid first-to target.'
      : !db.settings.rulesets.includes(ruleset) ? 'Invalid ruleset.'
      : !db.settings.platforms.includes(platformPreference) ? 'Invalid platform.'
      : !Number.isInteger(entryCents) || entryCents < Number(db.settings.minimumEntryCents || 50) ? 'Entry must be at least ' + money(db.settings.minimumEntryCents || 50) + '.'
      : entryCents > Number(db.settings.maximumEntryCents || 100000) ? 'Entry is above the platform maximum.'
      : balance < entryCents ? 'Not enough Tokens.'
      : '';
    if (invalid) return send(res, 400, views.createMatchPage(db, auth.user, invalid));

    const match = {
      id: id('mat'),
      mode,
      region,
      firstTo,
      ruleset,
      entryCents,
      platformPreference,
      platformLock,
      visibility,
      joinCode: visibility === 'private' ? randomMatchCode(db) : null,
      creatorId: auth.user.id,
      joinerId: null,
      status: 'waiting',
      readyUserIds: [],
      reports: [],
      chatMessages: [],
      timeline: [],
      cancelVotes: [],
      evidenceSubmissions: [],
      createdAt: now(),
      expiresAt: new Date(Date.now() + Number(db.settings.waitingMatchExpiryMinutes || 60) * 60000).toISOString()
    };
    addMatchTimeline(match, 'created', '@' + auth.user.username + ' created the match.', auth.user.id, { visibility, platformPreference, platformLock });
    addMatchChat(match, { authorName: 'PrivateFrontier', role: 'system', kind: 'system', content: 'Match created. Entry: ' + money(entryCents) + ' per player.' });
    db.matches.push(match);
    appendLedger(db, { userId: auth.user.id, amountCents: -entryCents, type: 'match_lock', matchId: match.id, note: 'Entry locked for match' });
    auth.user.lastMatchSettings = { mode, region, firstTo, ruleset, entryCents, platformPreference, platformLock, visibility };
    addAudit(db, { actorUserId: auth.user.id, action: 'create_match', entityType: 'match', entityId: match.id, after: auth.user.lastMatchSettings });
    saveDb(db);
    return redirect(res, '/matches/' + match.id + '?msg=' + encodeURIComponent(visibility === 'private' ? 'Private match created. Share the join code with your opponent.' : 'Match created.'));
  }

  if (req.method === 'POST' && pathname === '/matches/quick') {
    const auth = requireUser(req, res, db); if (!auth) return;
    if (db.settings.featureMaintenance?.matches && !auth.user.isAdmin) return redirect(res, '/matches?msg=' + encodeURIComponent('Quick Match is temporarily paused for maintenance.'));
    const settings = auth.user.lastMatchSettings;
    if (!settings) return redirect(res, '/matches/create?msg=' + encodeURIComponent('Create one match first so Quick Match knows your preferred settings.'));
    const balance = userBalance(db, auth.user.id);
    const entryCents = Math.min(Number(settings.entryCents || db.settings.minimumEntryCents || 50), balance);
    if (entryCents < Number(db.settings.minimumEntryCents || 50)) return redirect(res, '/matches?msg=' + encodeURIComponent('Not enough Tokens for your last match settings.'));

    const visibility = settings.visibility === 'private' ? 'private' : 'public';
    const match = {
      id: id('mat'),
      mode: settings.mode,
      region: settings.region,
      firstTo: settings.firstTo,
      ruleset: settings.ruleset,
      entryCents,
      platformPreference: settings.platformPreference || 'Both',
      platformLock: Boolean(settings.platformLock),
      visibility,
      joinCode: visibility === 'private' ? randomMatchCode(db) : null,
      creatorId: auth.user.id,
      joinerId: null,
      status: 'waiting',
      readyUserIds: [],
      reports: [],
      chatMessages: [],
      timeline: [],
      cancelVotes: [],
      evidenceSubmissions: [],
      createdAt: now(),
      expiresAt: new Date(Date.now() + Number(db.settings.waitingMatchExpiryMinutes || 60) * 60000).toISOString(),
      quickMatch: true
    };
    addMatchTimeline(match, 'created', '@' + auth.user.username + ' created a Quick Match.', auth.user.id);
    addMatchChat(match, { authorName: 'PrivateFrontier', role: 'system', kind: 'system', content: 'Quick Match created using your most recent settings.' });
    db.matches.push(match);
    appendLedger(db, { userId: auth.user.id, amountCents: -entryCents, type: 'match_lock', matchId: match.id, note: 'Quick Match entry locked' });
    saveDb(db);
    return redirect(res, '/matches/' + match.id + '?msg=' + encodeURIComponent('Quick Match created from your last settings.'));
  }

  const quickPreset = pathname.match(/^\/matches\/quick\/(1|2)$/);
  if (req.method === 'POST' && quickPreset) {
    const auth = requireUser(req, res, db); if (!auth) return;
    if (db.settings.featureMaintenance?.matches && !auth.user.isAdmin) return redirect(res, '/matches?msg=' + encodeURIComponent('Quick Match is temporarily paused for maintenance.'));
    const preset = (auth.user.quickMatchPresets || [])[Number(quickPreset[1]) - 1];
    if (!preset?.settings) return redirect(res, '/matches/create?msg=' + encodeURIComponent('That Quick Match preset is empty.'));
    const settings = preset.settings;
    const balance = userBalance(db, auth.user.id);
    const entryCents = Math.min(Number(settings.entryCents || db.settings.minimumEntryCents || 50), balance);
    if (entryCents < Number(db.settings.minimumEntryCents || 50)) return redirect(res, '/matches?msg=' + encodeURIComponent('Not enough Tokens for this preset.'));
    const visibility = settings.visibility === 'private' ? 'private' : 'public';
    const match = {
      id: id('mat'),
      mode: settings.mode,
      region: settings.region,
      firstTo: settings.firstTo,
      ruleset: settings.ruleset,
      entryCents,
      platformPreference: settings.platformPreference || 'Both',
      platformLock: Boolean(settings.platformLock),
      visibility,
      joinCode: visibility === 'private' ? randomMatchCode(db) : null,
      creatorId: auth.user.id,
      joinerId: null,
      status: 'waiting',
      readyUserIds: [],
      reports: [],
      chatMessages: [],
      timeline: [],
      cancelVotes: [],
      evidenceSubmissions: [],
      createdAt: now(),
      expiresAt: new Date(Date.now() + Number(db.settings.waitingMatchExpiryMinutes || 60) * 60000).toISOString(),
      quickMatch: true,
      quickPresetName: preset.name || ('Preset ' + quickPreset[1])
    };
    addMatchTimeline(match, 'created', '@' + auth.user.username + ' created Quick Match preset "' + match.quickPresetName + '".', auth.user.id);
    addMatchChat(match, { authorName: 'PrivateFrontier', role: 'system', kind: 'system', content: 'Quick Match created from preset "' + match.quickPresetName + '".' });
    db.matches.push(match);
    appendLedger(db, { userId: auth.user.id, amountCents: -entryCents, type: 'match_lock', matchId: match.id, note: 'Quick Match preset entry locked' });
    auth.user.lastMatchSettings = { ...settings, entryCents };
    addAudit(db, { actorUserId: auth.user.id, action: 'create_quick_match_preset', entityType: 'match', entityId: match.id, metadata: { presetSlot: Number(quickPreset[1]), presetName: match.quickPresetName } });
    saveDb(db);
    return redirect(res, '/matches/' + match.id + '?msg=' + encodeURIComponent('Quick Match created from ' + match.quickPresetName + '.'));
  }

  if (req.method === 'POST' && pathname === '/matches/presets/save') {
    const auth = requireUser(req, res, db); if (!auth) return;
    if (!auth.user.lastMatchSettings) return redirect(res, '/matches/create?msg=' + encodeURIComponent('Create a match before saving a preset.'));
    const body = await parseBody(req);
    const slot = Math.max(1, Math.min(2, Number(body.slot || 1)));
    const name = String(body.name || ('Preset ' + slot)).trim().slice(0, 24) || ('Preset ' + slot);
    auth.user.quickMatchPresets = Array.isArray(auth.user.quickMatchPresets) ? auth.user.quickMatchPresets : [];
    auth.user.quickMatchPresets[slot - 1] = { name, settings: { ...auth.user.lastMatchSettings }, savedAt: now() };
    auth.user.quickMatchPresets = auth.user.quickMatchPresets.slice(0, 2);
    saveDb(db);
    return redirect(res, '/matches/create?msg=' + encodeURIComponent('Quick Match preset saved.'));
  }

  if (req.method === 'POST' && pathname === '/matches/join-code') {
    const auth = requireUser(req, res, db); if (!auth) return;
    const body = await parseBody(req);
    const code = String(body.code || '').trim().toUpperCase();
    let match = db.matches.find((m) => m.visibility === 'private' && m.joinCode === code && m.status === 'waiting');
    if (match && advanceMatchState(db, match)) saveDb(db);
    if (!match || match.status !== 'waiting') return redirect(res, '/matches?msg=' + encodeURIComponent('Private match code not found or no longer available.'));
    return redirect(res, '/matches/' + match.id + '?code=' + encodeURIComponent(code));
  }

  const matchView = pathname.match(/^\/matches\/(mat_[a-f0-9]+)$/);
  if (req.method === 'GET' && matchView) {
    const auth = requireUser(req, res, db); if (!auth) return;
    const match = db.matches.find((m) => m.id === matchView[1]);
    if (!match) return send(res, 404, views.layout({ title: 'Not Found', user: auth.user, body: '<main class="app-shell"><div class="error">Match not found.</div></main>' }));
    const code = String(url.searchParams.get('code') || '').toUpperCase();
    const participant = matchParticipants(match).includes(auth.user.id);
    if (match.visibility === 'private' && !participant && code !== match.joinCode) return send(res, 403, views.layout({ title: 'Private Match', user: auth.user, body: '<main class="app-shell"><div class="error">This is a private match. Enter its join code from the Matches page.</div></main>' }));
    if (advanceMatchState(db, match)) saveDb(db);
    return send(res, 200, views.matchPage(db, auth.user, match, url.searchParams.get('msg') || '', { code }));
  }

  const joinMatch = pathname.match(/^\/matches\/(mat_[a-f0-9]+)\/join$/);
  if (req.method === 'POST' && joinMatch) {
    const auth = requireUser(req, res, db); if (!auth) return;
    if (db.settings.featureMaintenance?.matches && !auth.user.isAdmin) return redirect(res, '/matches?msg=' + encodeURIComponent('Joining matches is temporarily paused for maintenance.'));
    const match = db.matches.find((m) => m.id === joinMatch[1]);
    if (match && advanceMatchState(db, match)) saveDb(db);
    if (!match || match.status !== 'waiting') return redirect(res, '/matches?msg=' + encodeURIComponent('Match is not available.'));
    if (match.creatorId === auth.user.id) return redirect(res, '/matches/' + match.id + '?msg=' + encodeURIComponent('You created this match.'));
    const body = await parseBody(req);
    if (match.visibility === 'private' && String(body.code || '').toUpperCase() !== match.joinCode) return redirect(res, '/matches?msg=' + encodeURIComponent('Invalid private match code.'));
    if (userBalance(db, auth.user.id) < Number(match.entryCents || 0)) return redirect(res, '/matches/' + match.id + '?msg=' + encodeURIComponent('Not enough Tokens.'));

    const playerPlatform = auth.user.preferredPlatform || 'Both';
    if (match.platformLock && match.platformPreference !== 'Both' && playerPlatform !== 'Both' && playerPlatform !== match.platformPreference) {
      return redirect(res, '/matches/' + match.id + (match.visibility === 'private' ? '?code=' + encodeURIComponent(match.joinCode) + '&' : '?') + 'msg=' + encodeURIComponent('This match is locked to ' + match.platformPreference + ' players.'));
    }

    match.joinerId = auth.user.id;
    match.status = 'ready';
    match.readyUserIds = [];
    match.joinedAt = now();
    match.readyDeadlineAt = new Date(Date.now() + Number(db.settings.readyCheckSeconds || 300) * 1000).toISOString();
    appendLedger(db, { userId: auth.user.id, amountCents: -Number(match.entryCents || 0), type: 'match_lock', matchId: match.id, note: 'Entry locked for match' });
    addMatchTimeline(match, 'joined', '@' + auth.user.username + ' joined the match.', auth.user.id);
    addMatchChat(match, { authorName: 'PrivateFrontier', role: 'system', kind: 'system', content: '@' + auth.user.username + ' joined. Both players must press Ready.' });
    addNotification(db, match.creatorId, { type: 'match', title: 'Opponent joined', message: '@' + auth.user.username + ' joined your match.', href: '/matches/' + match.id });
    auth.user.lastMatchSettings = {
      mode: match.mode,
      region: match.region,
      firstTo: match.firstTo,
      ruleset: match.ruleset,
      entryCents: match.entryCents,
      platformPreference: match.platformPreference || 'Both',
      platformLock: Boolean(match.platformLock),
      visibility: match.visibility || 'public'
    };
    saveDb(db);
    return redirect(res, '/matches/' + match.id + '?msg=' + encodeURIComponent('Joined. Both players must ready up.'));
  }

  const readyMatch = pathname.match(/^\/matches\/(mat_[a-f0-9]+)\/ready$/);
  if (req.method === 'POST' && readyMatch) {
    const auth = requireUser(req, res, db); if (!auth) return;
    const match = db.matches.find((m) => m.id === readyMatch[1]);
    if (!match || match.status !== 'ready' || !match.joinerId) return redirect(res, '/matches?msg=' + encodeURIComponent('Match is not ready.'));
    if (!matchParticipants(match).includes(auth.user.id)) return send(res, 403, 'Forbidden');
    match.readyUserIds = Array.isArray(match.readyUserIds) ? match.readyUserIds : [];
    if (!match.readyUserIds.includes(auth.user.id)) {
      match.readyUserIds.push(auth.user.id);
      addMatchTimeline(match, 'ready', '@' + auth.user.username + ' is ready.', auth.user.id);
      addMatchChat(match, { authorName: 'PrivateFrontier', role: 'system', kind: 'system', content: '@' + auth.user.username + ' is ready.' });
      const opponentId = otherMatchPlayerId(match, auth.user.id);
      addNotification(db, opponentId, { type: 'match', title: 'Opponent ready', message: '@' + auth.user.username + ' is ready.', href: '/matches/' + match.id });
    }
    if (matchParticipants(match).every((uid) => match.readyUserIds.includes(uid))) {
      match.status = 'active';
      match.startedAt = now();
      match.resultAvailableAt = new Date(Date.now() + Number(db.settings.resultDelaySeconds || 120) * 1000).toISOString();
      addMatchTimeline(match, 'started', 'Both players are ready. Match started.');
      addMatchChat(match, { authorName: 'PrivateFrontier', role: 'system', kind: 'system', content: 'Both players are ready. Match started. Results can be submitted after 2 minutes.' });
    }
    saveDb(db);
    return redirect(res, '/matches/' + match.id + '?msg=' + encodeURIComponent(match.status === 'active' ? 'Both players ready. Match started.' : 'Ready confirmed. Waiting for opponent.'));
  }

  const cancelMatch = pathname.match(/^\/matches\/(mat_[a-f0-9]+)\/cancel$/);
  if (req.method === 'POST' && cancelMatch) {
    const auth = requireUser(req, res, db); if (!auth) return;
    const match = db.matches.find((m) => m.id === cancelMatch[1]);
    if (!match) return redirect(res, '/matches?msg=' + encodeURIComponent('Match not found.'));
    if (match.creatorId !== auth.user.id) return send(res, 403, 'Forbidden');
    if (!['waiting', 'ready'].includes(match.status) || (match.reports?.length || 0) > 0) return redirect(res, '/matches/' + match.id + '?msg=' + encodeURIComponent('This match can no longer be cancelled directly.'));
    refundMatch(db, match, 'Creator cancelled before match start.');
    saveDb(db);
    return redirect(res, '/matches?msg=' + encodeURIComponent('Match cancelled and entry refunded.'));
  }

  const leaveMatch = pathname.match(/^\/matches\/(mat_[a-f0-9]+)\/leave$/);
  if (req.method === 'POST' && leaveMatch) {
    const auth = requireUser(req, res, db); if (!auth) return;
    const match = db.matches.find((m) => m.id === leaveMatch[1]);
    if (!match) return redirect(res, '/matches?msg=' + encodeURIComponent('Match not found.'));
    if (match.joinerId !== auth.user.id) return send(res, 403, 'Forbidden');
    if (match.status !== 'ready' || (match.reports?.length || 0) > 0) return redirect(res, '/matches/' + match.id + '?msg=' + encodeURIComponent('You can only leave before both players ready up.'));
    appendLedger(db, { userId: auth.user.id, amountCents: Number(match.entryCents || 0), type: 'match_refund', matchId: match.id, note: 'Left before ready-up completed' });
    addMatchTimeline(match, 'left', '@' + auth.user.username + ' left before the match started.', auth.user.id);
    addMatchChat(match, { authorName: 'PrivateFrontier', role: 'system', kind: 'system', content: '@' + auth.user.username + ' left before the match started.' });
    match.joinerId = null;
    match.status = 'waiting';
    match.readyUserIds = [];
    match.reports = [];
    match.joinedAt = null;
    match.readyDeadlineAt = null;
    saveDb(db);
    return redirect(res, '/matches?msg=' + encodeURIComponent('You left the match and your entry was refunded.'));
  }

  const voteCancel = pathname.match(/^\/matches\/(mat_[a-f0-9]+)\/vote-cancel$/);
  if (req.method === 'POST' && voteCancel) {
    const auth = requireUser(req, res, db); if (!auth) return;
    const match = db.matches.find((m) => m.id === voteCancel[1]);
    if (!match || !['active','confirming','disputed'].includes(match.status)) return redirect(res, '/matches');
    if (!matchParticipants(match).includes(auth.user.id)) return send(res, 403, 'Forbidden');
    match.cancelVotes = Array.isArray(match.cancelVotes) ? match.cancelVotes : [];
    if (!match.cancelVotes.includes(auth.user.id)) {
      match.cancelVotes.push(auth.user.id);
      addMatchTimeline(match, 'cancel_vote', '@' + auth.user.username + ' voted to cancel.', auth.user.id);
      addMatchChat(match, { authorName: 'PrivateFrontier', role: 'system', kind: 'system', content: '@' + auth.user.username + ' voted to cancel the match.' });
    }
    if (matchParticipants(match).every((uid) => match.cancelVotes.includes(uid))) {
      refundMatch(db, match, 'Both players voted to cancel.');
    }
    saveDb(db);
    return redirect(res, '/matches/' + match.id + '?msg=' + encodeURIComponent(match.status === 'cancelled' ? 'Both players agreed. Match cancelled.' : 'Cancel vote recorded.'));
  }

  const matchChat = pathname.match(/^\/matches\/(mat_[a-f0-9]+)\/chat$/);
  if (req.method === 'POST' && matchChat) {
    const auth = requireUser(req, res, db); if (!auth) return;
    const match = db.matches.find((m) => m.id === matchChat[1]);
    if (!match || !matchParticipants(match).includes(auth.user.id)) return send(res, 403, 'Forbidden');
    if (!['ready','active','confirming','disputed','staff_review'].includes(match.status)) return redirect(res, '/matches/' + match.id);
    const body = await parseBody(req);
    const message = String(body.message || '').trim();
    if (!message || message.length > 1000) return redirect(res, '/matches/' + match.id + '?msg=' + encodeURIComponent('Chat messages must be 1–1000 characters.'));
    addMatchChat(match, { authorUserId: auth.user.id, authorName: auth.user.username, role: 'player', content: message });
    const opponentId = otherMatchPlayerId(match, auth.user.id);
    addNotification(db, opponentId, { type: 'match_chat', title: 'New match message', message: '@' + auth.user.username + ': ' + message.slice(0,120), href: '/matches/' + match.id });
    saveDb(db);
    return redirect(res, '/matches/' + match.id);
  }

  const matchMessages = pathname.match(/^\/matches\/(mat_[a-f0-9]+)\/messages$/);
  if (req.method === 'GET' && matchMessages) {
    const auth = requireUser(req, res, db); if (!auth) return;
    const match = db.matches.find((m) => m.id === matchMessages[1]);
    if (!match || !matchParticipants(match).includes(auth.user.id)) return sendJson(res, 403, { message: 'Forbidden.' });
    const changed = advanceMatchState(db, match);
    if (changed) saveDb(db);
    return sendJson(res, 200, {
      status: match.status,
      resultAvailableAt: match.resultAvailableAt,
      evidenceDeadlineAt: match.evidenceDeadlineAt,
      chatMessages: match.chatMessages || [],
      timeline: match.timeline || [],
      cancelVotes: match.cancelVotes || [],
      reports: match.reports || [],
      evidenceSubmissions: (match.evidenceSubmissions || []).map((x) => ({ userId: x.userId, createdAt: x.createdAt }))
    });
  }

  const reportMatch = pathname.match(/^\/matches\/(mat_[a-f0-9]+)\/report$/);
  if (req.method === 'POST' && reportMatch) {
    const auth = requireUser(req, res, db); if (!auth) return;
    const match = db.matches.find((m) => m.id === reportMatch[1]);
    if (!match || !['active', 'confirming'].includes(match.status)) return redirect(res, '/matches');
    if (!matchParticipants(match).includes(auth.user.id)) return send(res, 403, 'Forbidden');
    if (match.resultAvailableAt && Date.now() < new Date(match.resultAvailableAt).getTime()) return redirect(res, '/matches/' + match.id + '?msg=' + encodeURIComponent('Results unlock 2 minutes after the match starts.'));
    if ((match.reports || []).some((r) => r.reporterId === auth.user.id)) return redirect(res, '/matches/' + match.id + '?msg=' + encodeURIComponent('Result already submitted.'));
    const body = await parseBody(req);
    const winnerId = String(body.winnerId || '');
    if (!matchParticipants(match).includes(winnerId)) return redirect(res, '/matches/' + match.id + '?msg=' + encodeURIComponent('Invalid winner.'));
    match.reports.push({ reporterId: auth.user.id, winnerId, createdAt: now() });
    match.status = 'confirming';
    if (match.reports.length === 1) match.resultResponseDeadlineAt = new Date(Date.now() + Number(db.settings.resultResponseSeconds || 300) * 1000).toISOString();
    const winner = db.users.find((u) => u.id === winnerId);
    addMatchTimeline(match, 'result_report', '@' + auth.user.username + ' reported ' + (winner ? '@' + winner.username : 'a player') + ' as the winner.', auth.user.id, { winnerId });
    addMatchChat(match, { authorName: 'PrivateFrontier', role: 'system', kind: 'system', content: '@' + auth.user.username + ' submitted a match result.' });

    if (match.reports.length === 2) {
      if (match.reports[0].winnerId === match.reports[1].winnerId) {
        settleMatch(db, match, match.reports[0].winnerId, 'players');
      } else {
        match.status = 'disputed';
        match.resultResponseDeadlineAt = null;
        match.evidenceDeadlineAt = new Date(Date.now() + Number(db.settings.disputeEvidenceSeconds || 180) * 1000).toISOString();
        addMatchTimeline(match, 'disputed', 'The players submitted conflicting results. Evidence requested from both sides.');
        addMatchChat(match, { authorName: 'PrivateFrontier', role: 'system', kind: 'system', content: 'Results conflict. Both players have 3 minutes to submit proof. If only one player submits proof, that player wins automatically. If both or neither submit proof, staff will review the dispute.' });
        for (const uid of matchParticipants(match)) addNotification(db, uid, { type: 'dispute', title: 'Proof required', message: 'Your match has conflicting results. Submit proof within 3 minutes.', href: '/matches/' + match.id });
      }
    }
    saveDb(db);
    return redirect(res, '/matches/' + match.id + '?msg=' + encodeURIComponent('Result submitted.'));
  }

  const evidenceMatch = pathname.match(/^\/matches\/(mat_[a-f0-9]+)\/evidence$/);
  if (req.method === 'POST' && evidenceMatch) {
    const auth = requireUser(req, res, db); if (!auth) return;
    const match = db.matches.find((m) => m.id === evidenceMatch[1]);
    if (!match || match.status !== 'disputed') return redirect(res, '/matches');
    if (!matchParticipants(match).includes(auth.user.id)) return send(res, 403, 'Forbidden');
    if (match.evidenceDeadlineAt && Date.now() > new Date(match.evidenceDeadlineAt).getTime()) {
      advanceMatchState(db, match);
      saveDb(db);
      return redirect(res, '/matches/' + match.id + '?msg=' + encodeURIComponent('The evidence deadline has expired.'));
    }
    if ((match.evidenceSubmissions || []).some((x) => x.userId === auth.user.id)) return redirect(res, '/matches/' + match.id + '?msg=' + encodeURIComponent('You already submitted evidence.'));
    const body = await parseBody(req);
    const evidenceUrl = String(body.evidenceUrl || '').trim();
    const note = String(body.note || '').trim();
    if (!evidenceUrl || !validStreamableUrl(evidenceUrl)) return redirect(res, '/matches/' + match.id + '?msg=' + encodeURIComponent('Evidence must be a valid Streamable link.'));
    match.evidenceSubmissions.push({ id: id('proof'), userId: auth.user.id, evidenceUrl, note: note.slice(0,1000), createdAt: now() });
    addMatchTimeline(match, 'evidence', '@' + auth.user.username + ' submitted proof.', auth.user.id);
    addMatchChat(match, { authorName: 'PrivateFrontier', role: 'system', kind: 'system', content: '@' + auth.user.username + ' submitted proof. The proof itself is hidden from the opponent while the dispute is active.' });
    if (matchParticipants(match).every((uid) => match.evidenceSubmissions.some((x) => x.userId === uid))) {
      match.status = 'staff_review';
      addMatchTimeline(match, 'staff_review', 'Both players submitted evidence. Staff review started immediately.');
      addMatchChat(match, { authorName: 'PrivateFrontier', role: 'system', kind: 'system', content: 'Both players submitted proof. The evidence stage is complete and staff review has started.' });
      for (const uid of matchParticipants(match)) addNotification(db, uid, { type: 'dispute', title: 'Evidence submitted by both sides', message: 'Staff review has started.', href: '/matches/' + match.id });
    }
    saveDb(db);
    return redirect(res, '/matches/' + match.id + '?msg=' + encodeURIComponent('Evidence submitted.'));
  }

  const rematchRoute = pathname.match(/^\/matches\/(mat_[a-f0-9]+)\/rematch$/);
  if (req.method === 'POST' && rematchRoute) {
    const auth = requireUser(req, res, db); if (!auth) return;
    const original = db.matches.find((m) => m.id === rematchRoute[1]);
    if (!original || !matchParticipants(original).includes(auth.user.id) || !['settled','cancelled'].includes(original.status)) return redirect(res, '/matches?msg=' + encodeURIComponent('That match cannot be rematched.'));
    const opponentId = otherMatchPlayerId(original, auth.user.id);
    if (!opponentId) return redirect(res, '/matches?msg=' + encodeURIComponent('No opponent is available for a rematch.'));
    const entryCents = Number(original.entryCents || 0);
    if (userBalance(db, auth.user.id) < entryCents) return redirect(res, '/matches?msg=' + encodeURIComponent('Not enough Tokens for this rematch.'));
    const match = {
      id: id('mat'),
      mode: original.mode,
      region: original.region,
      firstTo: original.firstTo,
      ruleset: original.ruleset,
      entryCents,
      platformPreference: original.platformPreference || 'Both',
      platformLock: Boolean(original.platformLock),
      visibility: 'private',
      joinCode: randomMatchCode(db),
      rematchOfId: original.id,
      invitedOpponentId: opponentId,
      creatorId: auth.user.id,
      joinerId: null,
      status: 'waiting',
      readyUserIds: [],
      reports: [],
      chatMessages: [],
      timeline: [],
      cancelVotes: [],
      evidenceSubmissions: [],
      createdAt: now(),
      expiresAt: new Date(Date.now() + Number(db.settings.waitingMatchExpiryMinutes || 60) * 60000).toISOString()
    };
    addMatchTimeline(match, 'rematch_created', '@' + auth.user.username + ' requested a rematch of ' + original.id + '.', auth.user.id);
    addMatchChat(match, { authorName: 'PrivateFrontier', role: 'system', kind: 'system', content: 'Private rematch created from the previous match settings.' });
    db.matches.push(match);
    appendLedger(db, { userId: auth.user.id, amountCents: -entryCents, type: 'match_lock', matchId: match.id, note: 'Rematch entry locked' });
    const opponent = db.users.find((u) => u.id === opponentId);
    addNotification(db, opponentId, { type: 'match', title: 'Rematch invitation', message: '@' + auth.user.username + ' invited you to a rematch.', href: '/matches/' + match.id + '?code=' + encodeURIComponent(match.joinCode) });
    addAudit(db, { actorUserId: auth.user.id, action: 'create_rematch', entityType: 'match', entityId: match.id, metadata: { originalMatchId: original.id, opponentId } });
    auth.user.lastMatchSettings = { mode: match.mode, region: match.region, firstTo: match.firstTo, ruleset: match.ruleset, entryCents, platformPreference: match.platformPreference, platformLock: match.platformLock, visibility: 'private' };
    saveDb(db);
    return redirect(res, '/matches/' + match.id + '?msg=' + encodeURIComponent('Rematch created. Your opponent was notified.'));
  }

  const regeneratePrivateCode = pathname.match(/^\/matches\/(mat_[a-f0-9]+)\/regenerate-code$/);
  if (req.method === 'POST' && regeneratePrivateCode) {
    const auth = requireUser(req, res, db); if (!auth) return;
    const match = db.matches.find((m) => m.id === regeneratePrivateCode[1]);
    if (!match || match.creatorId !== auth.user.id || match.visibility !== 'private' || match.status !== 'waiting') return send(res, 403, 'Forbidden');
    match.joinCode = randomMatchCode(db);
    addMatchTimeline(match, 'code_regenerated', 'Private match code regenerated.', auth.user.id);
    saveDb(db);
    return redirect(res, '/matches/' + match.id + '?msg=' + encodeURIComponent('Private join code regenerated.'));
  }

  const playerMark = pathname.match(/^\/players\/([A-Za-z0-9_]{3,20})\/mark$/);
  if (req.method === 'POST' && playerMark) {
    const auth = requireUser(req, res, db); if (!auth) return;
    const target = db.users.find((u) => u.username.toLowerCase() === decodeURIComponent(playerMark[1]).toLowerCase());
    if (!target || target.id === auth.user.id) return redirect(res, '/players');
    const existingIndex = db.playerMarkers.findIndex((x) => x.ownerUserId === auth.user.id && x.targetUserId === target.id);
    if (existingIndex >= 0) {
      db.playerMarkers.splice(existingIndex, 1);
      addAudit(db, { actorUserId: auth.user.id, action: 'unmark_player', entityType: 'user', entityId: target.id });
      saveDb(db);
      return redirect(res, '/players/' + encodeURIComponent(target.username) + '?msg=' + encodeURIComponent('Private marker removed.'));
    }
    db.playerMarkers.push({ id: id('mark'), ownerUserId: auth.user.id, targetUserId: target.id, createdAt: now() });
    addAudit(db, { actorUserId: auth.user.id, action: 'mark_player', entityType: 'user', entityId: target.id });
    saveDb(db);
    return redirect(res, '/players/' + encodeURIComponent(target.username) + '?msg=' + encodeURIComponent('Player marked privately. Only you can see this marker.'));
  }

  if (req.method === 'GET' && pathname === '/profile') {
    const auth = requireUser(req, res, db); if (!auth) return;
    return send(res, 200, views.profilePage(db, auth.user, auth.user, url.searchParams.get('msg') || ''));
  }

  if (req.method === 'GET' && pathname === '/players') {
    const auth = requireUser(req, res, db); if (!auth) return;
    const query = String(url.searchParams.get('q') || '').trim();
    return send(res, 200, views.playersPage(db, auth.user, query));
  }

  const playerProfile = pathname.match(/^\/players\/([A-Za-z0-9_]{3,20})$/);
  if (req.method === 'GET' && playerProfile) {
    const auth = requireUser(req, res, db); if (!auth) return;
    const target = db.users.find((u) => u.username.toLowerCase() === decodeURIComponent(playerProfile[1]).toLowerCase());
    if (!target || ((target.profileHiddenAt || target.bannedAt) && !auth.user.isAdmin && target.id !== auth.user.id)) return send(res, 404, views.layout({ title: 'Player Not Found', user: auth.user, body: '<main class="app-shell"><div class="error">Player not found.</div></main>' }));
    return send(res, 200, views.profilePage(db, auth.user, target, url.searchParams.get('msg') || ''));
  }

  if (req.method === 'GET' && pathname === '/leaderboard') {
    const auth = requireUser(req, res, db); if (!auth) return;
    return send(res, 200, views.leaderboardPage(db, auth.user, url.searchParams.get('metric') || 'earned'));
  }

  if (req.method === 'GET' && pathname === '/wallet') {
    const auth = requireUser(req, res, db); if (!auth) return;
    return send(res, 200, views.walletPage(db, auth.user));
  }

  if (req.method === 'GET' && pathname === '/teams') {
    const auth = requireUser(req, res, db); if (!auth) return;
    return send(res, 200, views.teamsPage(db, auth.user, url.searchParams.get('msg') || ''));
  }

  if (req.method === 'GET' && pathname === '/teams/create') {
    const auth = requireUser(req, res, db); if (!auth) return;
    return send(res, 200, views.createTeamPage(db, auth.user, ''));
  }

  if (req.method === 'POST' && pathname === '/teams/create') {
    const auth = requireUser(req, res, db); if (!auth) return;
    const body = await parseBody(req);
    const name = String(body.name || '').trim();
    const owned = db.teams.filter((t) => t.ownerId === auth.user.id).length;
    const memberOf = db.teams.filter((t) => (t.memberIds || []).includes(auth.user.id)).length;
    const invalid = !/^[A-Za-z0-9 _.-]{2,28}$/.test(name) ? 'Team name must be 2–28 characters.'
      : db.teams.some((t) => t.name.toLowerCase() === name.toLowerCase()) ? 'That team name is already taken.'
      : owned >= 5 ? 'You can own up to 5 teams.'
      : memberOf >= 12 ? 'You are already in the maximum number of teams.'
      : '';
    if (invalid) return send(res, 400, views.createTeamPage(db, auth.user, invalid));

    const team = {
      id: id('team'),
      name,
      ownerId: auth.user.id,
      memberIds: [auth.user.id],
      captainIds: [],
      maxMembers: 5,
      wins: 0,
      losses: 0,
      activity: [{ id: id('tevt'), type: 'created', text: '@' + auth.user.username + ' created the team.', actorUserId: auth.user.id, createdAt: now() }],
      createdAt: now()
    };
    db.teams.push(team);
    addAudit(db, { actorUserId: auth.user.id, action: 'create_team', entityType: 'team', entityId: team.id, after: { name: team.name } });
    saveDb(db);
    return redirect(res, '/teams?msg=' + encodeURIComponent('Team created.'));
  }

  const teamInvite = pathname.match(/^\/teams\/(team_[a-f0-9]+)\/invite$/);
  if (req.method === 'POST' && teamInvite) {
    const auth = requireUser(req, res, db); if (!auth) return;
    const team = db.teams.find((t) => t.id === teamInvite[1]);
    const canInvite = team && (team.ownerId === auth.user.id || (team.captainIds || []).includes(auth.user.id));
    if (!canInvite) return send(res, 403, 'Forbidden');
    const body = await parseBody(req);
    const username = String(body.username || '').trim().replace(/^@/, '');
    const target = db.users.find((u) => u.username.toLowerCase() === username.toLowerCase());
    if (!target) return redirect(res, '/teams?msg=' + encodeURIComponent('Player not found.'));
    if (!target.discordId) return redirect(res, '/teams?msg=' + encodeURIComponent('That player must sign in with Discord before joining teams.'));
    if ((team.memberIds || []).includes(target.id)) return redirect(res, '/teams?msg=' + encodeURIComponent('That player is already on the team.'));
    if ((team.memberIds || []).length >= (team.maxMembers || 5)) return redirect(res, '/teams?msg=' + encodeURIComponent('That team is full.'));
    const existing = db.teamInvites.find((x) => x.teamId === team.id && x.invitedUserId === target.id && x.status === 'pending');
    if (!existing) {
      const createdAt = now();
      const invite = {
        id: id('tinv'),
        teamId: team.id,
        invitedUserId: target.id,
        invitedByUserId: auth.user.id,
        status: 'pending',
        createdAt,
        expiresAt: new Date(Date.now() + Number(db.settings.teamInviteExpiryHours || 72) * 3600000).toISOString()
      };
      db.teamInvites.push(invite);
      team.activity = Array.isArray(team.activity) ? team.activity : [];
      team.activity.push({ id: id('tevt'), type: 'invite', text: '@' + auth.user.username + ' invited @' + target.username + '.', actorUserId: auth.user.id, targetUserId: target.id, createdAt });
      addNotification(db, target.id, { type: 'team', title: 'Team invite', message: '@' + auth.user.username + ' invited you to ' + team.name + '.', href: '/teams' });
      addAudit(db, { actorUserId: auth.user.id, action: 'invite_team_member', entityType: 'team', entityId: team.id, metadata: { targetUserId: target.id, inviteId: invite.id } });
      saveDb(db);
    }
    return redirect(res, '/teams?msg=' + encodeURIComponent('Team invite sent.'));
  }

  const teamInviteAction = pathname.match(/^\/teams\/invites\/(tinv_[a-f0-9]+)\/(accept|decline)$/);
  if (req.method === 'POST' && teamInviteAction) {
    const auth = requireUser(req, res, db); if (!auth) return;
    const invite = db.teamInvites.find((x) => x.id === teamInviteAction[1] && x.invitedUserId === auth.user.id && x.status === 'pending');
    if (!invite) return redirect(res, '/teams?msg=' + encodeURIComponent('Invite not found.'));
    if (invite.expiresAt && Date.now() > new Date(invite.expiresAt).getTime()) {
      invite.status = 'expired';
      invite.respondedAt = now();
      saveDb(db);
      return redirect(res, '/teams?msg=' + encodeURIComponent('That team invite expired.'));
    }
    const team = db.teams.find((t) => t.id === invite.teamId);
    if (!team) {
      invite.status = 'expired';
      saveDb(db);
      return redirect(res, '/teams?msg=' + encodeURIComponent('That team no longer exists.'));
    }
    if (teamInviteAction[2] === 'accept') {
      if ((team.memberIds || []).length >= (team.maxMembers || 5)) return redirect(res, '/teams?msg=' + encodeURIComponent('That team is full.'));
      if (!team.memberIds.includes(auth.user.id)) team.memberIds.push(auth.user.id);
      invite.status = 'accepted';
      invite.respondedAt = now();
      team.activity = Array.isArray(team.activity) ? team.activity : [];
      team.activity.push({ id: id('tevt'), type: 'joined', text: '@' + auth.user.username + ' joined the team.', actorUserId: auth.user.id, createdAt: now() });
      addNotification(db, team.ownerId, { type: 'team', title: 'Player joined team', message: '@' + auth.user.username + ' joined ' + team.name + '.', href: '/teams' });
      addAudit(db, { actorUserId: auth.user.id, action: 'accept_team_invite', entityType: 'team', entityId: team.id });
    } else {
      invite.status = 'declined';
      invite.respondedAt = now();
      team.activity = Array.isArray(team.activity) ? team.activity : [];
      team.activity.push({ id: id('tevt'), type: 'declined', text: '@' + auth.user.username + ' declined a team invite.', actorUserId: auth.user.id, createdAt: now() });
      addAudit(db, { actorUserId: auth.user.id, action: 'decline_team_invite', entityType: 'team', entityId: team.id });
    }
    saveDb(db);
    return redirect(res, '/teams?msg=' + encodeURIComponent(teamInviteAction[2] === 'accept' ? 'Team joined.' : 'Invite declined.'));
  }

  const teamLeave = pathname.match(/^\/teams\/(team_[a-f0-9]+)\/leave$/);
  if (req.method === 'POST' && teamLeave) {
    const auth = requireUser(req, res, db); if (!auth) return;
    const team = db.teams.find((t) => t.id === teamLeave[1]);
    if (!team || !team.memberIds.includes(auth.user.id)) return redirect(res, '/teams');
    if (team.ownerId === auth.user.id) return redirect(res, '/teams?msg=' + encodeURIComponent('Team owners must delete the team instead of leaving it.'));
    team.memberIds = team.memberIds.filter((uid) => uid !== auth.user.id);
    team.captainIds = (team.captainIds || []).filter((uid) => uid !== auth.user.id);
    team.activity = Array.isArray(team.activity) ? team.activity : [];
    team.activity.push({ id: id('tevt'), type: 'left', text: '@' + auth.user.username + ' left the team.', actorUserId: auth.user.id, createdAt: now() });
    addNotification(db, team.ownerId, { type: 'team', title: 'Player left team', message: '@' + auth.user.username + ' left ' + team.name + '.', href: '/teams' });
    addAudit(db, { actorUserId: auth.user.id, action: 'leave_team', entityType: 'team', entityId: team.id });
    saveDb(db);
    return redirect(res, '/teams?msg=' + encodeURIComponent('You left the team.'));
  }

  const teamRemove = pathname.match(/^\/teams\/(team_[a-f0-9]+)\/remove$/);
  if (req.method === 'POST' && teamRemove) {
    const auth = requireUser(req, res, db); if (!auth) return;
    const team = db.teams.find((t) => t.id === teamRemove[1]);
    if (!team || team.ownerId !== auth.user.id) return send(res, 403, 'Forbidden');
    const body = await parseBody(req);
    const memberId = String(body.memberId || '');
    if (memberId && memberId !== team.ownerId) {
      const removed = db.users.find((u) => u.id === memberId);
      team.memberIds = team.memberIds.filter((uid) => uid !== memberId);
      team.captainIds = (team.captainIds || []).filter((uid) => uid !== memberId);
      team.activity = Array.isArray(team.activity) ? team.activity : [];
      team.activity.push({ id: id('tevt'), type: 'removed', text: (removed ? '@' + removed.username : 'A member') + ' was removed by @' + auth.user.username + '.', actorUserId: auth.user.id, targetUserId: memberId, createdAt: now() });
      addNotification(db, memberId, { type: 'team', title: 'Removed from team', message: 'You were removed from ' + team.name + '.', href: '/teams' });
      addAudit(db, { actorUserId: auth.user.id, action: 'remove_team_member', entityType: 'team', entityId: team.id, metadata: { memberId } });
      saveDb(db);
    }
    return redirect(res, '/teams?msg=' + encodeURIComponent('Team member updated.'));
  }

  const teamCaptain = pathname.match(/^\/teams\/(team_[a-f0-9]+)\/captain$/);
  if (req.method === 'POST' && teamCaptain) {
    const auth = requireUser(req, res, db); if (!auth) return;
    const team = db.teams.find((t) => t.id === teamCaptain[1]);
    if (!team || team.ownerId !== auth.user.id) return send(res, 403, 'Forbidden');
    const body = await parseBody(req);
    const memberId = String(body.memberId || '');
    if (!memberId || memberId === team.ownerId || !(team.memberIds || []).includes(memberId)) return redirect(res, '/teams?msg=' + encodeURIComponent('Invalid team member.'));
    team.captainIds = Array.isArray(team.captainIds) ? team.captainIds : [];
    const becomingCaptain = !team.captainIds.includes(memberId);
    team.captainIds = becomingCaptain ? [...team.captainIds, memberId] : team.captainIds.filter((uid) => uid !== memberId);
    const member = db.users.find((u) => u.id === memberId);
    team.activity = Array.isArray(team.activity) ? team.activity : [];
    team.activity.push({ id: id('tevt'), type: 'captain', text: (member ? '@' + member.username : 'A member') + (becomingCaptain ? ' was promoted to Captain.' : ' is no longer a Captain.'), actorUserId: auth.user.id, targetUserId: memberId, createdAt: now() });
    addNotification(db, memberId, { type: 'team', title: becomingCaptain ? 'Promoted to Captain' : 'Captain role removed', message: team.name + ' updated your team role.', href: '/teams' });
    addAudit(db, { actorUserId: auth.user.id, action: becomingCaptain ? 'promote_team_captain' : 'demote_team_captain', entityType: 'team', entityId: team.id, metadata: { memberId } });
    saveDb(db);
    return redirect(res, '/teams?msg=' + encodeURIComponent(becomingCaptain ? 'Captain promoted.' : 'Captain role removed.'));
  }

  const teamDelete = pathname.match(/^\/teams\/(team_[a-f0-9]+)\/delete$/);
  if (req.method === 'POST' && teamDelete) {
    const auth = requireUser(req, res, db); if (!auth) return;
    const team = db.teams.find((t) => t.id === teamDelete[1]);
    if (!team || team.ownerId !== auth.user.id) return send(res, 403, 'Forbidden');
    db.teams = db.teams.filter((t) => t.id !== team.id);
    db.teamInvites = db.teamInvites.filter((x) => x.teamId !== team.id);
    saveDb(db);
    return redirect(res, '/teams?msg=' + encodeURIComponent('Team deleted.'));
  }

  if (req.method === 'GET' && pathname === '/tournaments') {
    const auth = requireUser(req, res, db); if (!auth) return;
    return send(res, 200, views.tournamentsPage(db, auth.user));
  }

  const joinTournament = pathname.match(/^\/tournaments\/(trn_[a-f0-9]+)\/join$/);
  if (req.method === 'POST' && joinTournament) {
    const auth = requireUser(req, res, db); if (!auth) return;
    const t = db.tournaments.find((x) => x.id === joinTournament[1]);
    if (!t || t.status !== 'open') return redirect(res, '/tournaments');
    t.playerIds = Array.isArray(t.playerIds) ? t.playerIds : [];
    if (!t.playerIds.includes(auth.user.id) && t.playerIds.length < t.maxPlayers) t.playerIds.push(auth.user.id);
    if (t.playerIds.length >= t.maxPlayers) t.status = 'full';
    saveDb(db);
    return redirect(res, '/tournaments?msg=Tournament%20joined');
  }

  if (req.method === 'GET' && pathname === '/support') {
    const auth = requireUser(req, res, db); if (!auth) return;
    const matchId = extractMatchId(url.searchParams.get('match') || '');
    return send(res, 200, views.supportPage(db, auth.user, '', matchId));
  }

  if (req.method === 'POST' && pathname === '/support') {
    const auth = requireUser(req, res, db); if (!auth) return;
    if (db.settings.featureMaintenance?.support && !auth.user.isAdmin) return send(res, 503, views.supportPage(db, auth.user, 'Support ticket creation is temporarily paused for maintenance.', extractMatchId(url.searchParams.get('match') || '')));
    const body = await parseBody(req);
    const category = String(body.category || '');
    const details = String(body.details || '').trim();
    const evidenceUrl = String(body.evidenceUrl || '').trim();
    const rawMatchLink = String(body.matchLink || body.matchId || '').trim();
    const matchId = extractMatchId(rawMatchLink);
    const categoryInfo = SUPPORT_CATEGORIES[category];
    let invalid = !categoryInfo ? 'Choose a valid support category.'
      : details.length < 8 ? 'Please explain the issue in a little more detail.'
      : details.length > 3500 ? 'Support details are too long.'
      : !validStreamableUrl(evidenceUrl) ? 'Evidence must be a Streamable link (streamable.com).'
      : rawMatchLink && !matchId ? 'Match link must point to a PrivateFrontier match.'
      : '';

    let match = null;
    if (!invalid && (matchId || categoryInfo?.matchRequired)) {
      if (!matchId) invalid = 'This support category requires a PrivateFrontier match link.';
      else {
        match = db.matches.find((m) => m.id === matchId);
        if (!match) invalid = 'That PrivateFrontier match could not be found.';
        else if (![match.creatorId, match.joinerId].includes(auth.user.id) && !auth.user.isAdmin) invalid = 'You can only submit match support for a match you participated in.';
      }
    }

    if (!invalid) invalid = supportCreateGuard(db, auth.user.id, category, match?.id || null);
    if (invalid) return send(res, 400, views.supportPage(db, auth.user, invalid, matchId));

    const request = {
      id: id('sup'),
      userId: auth.user.id,
      discordUserId: auth.user.discordId || null,
      guildId: DISCORD_GUILD_ID || null,
      category,
      categoryLabel: categoryInfo.label,
      matchId: match?.id || null,
      evidenceUrl: evidenceUrl || null,
      details,
      status: 'open',
      claimedByDiscordId: null,
      claimedAt: null,
      resolvedAt: null,
      resolvedByDiscordId: null,
      emergencyEscalatedAt: null,
      emergencyEscalatedByDiscordId: null,
      emergencyMisuseWarningAt: null,
      emergencyMisuseWarningByDiscordId: null,
      reopenRequest: null,
      discordStateVersion: 0,
      discordStateDeliveredVersion: 0,
      discordChannelId: null,
      discordThreadId: null,
      discordStaffMessageId: null,
      messages: [],
      createdAt: now(),
      updatedAt: now()
    };
    createSupportMessage(request, {
      authorUserId: auth.user.id,
      authorDiscordId: auth.user.discordId || null,
      authorName: auth.user.username,
      authorRole: 'user',
      source: 'website',
      kind: 'initial',
      content: details
    });
    db.supportRequests.push(request);
    saveDb(db);
    return redirect(res, '/support/' + request.id + '?msg=' + encodeURIComponent('Support request submitted. Discord staff can reply from the synced ticket room.'));
  }

  const supportView = pathname.match(/^\/support\/(sup_[a-f0-9]+)$/);
  if (req.method === 'GET' && supportView) {
    const auth = requireUser(req, res, db); if (!auth) return;
    const request = supportRequestForUser(db, supportView[1], auth.user);
    if (!request) return send(res, 404, views.layout({ title: 'Support Not Found', user: auth.user, body: '<main class="app-shell"><div class="error">Support request not found.</div></main>' }));
    return send(res, 200, views.supportThreadPage(db, auth.user, request, url.searchParams.get('msg') || ''));
  }

  const supportReply = pathname.match(/^\/support\/(sup_[a-f0-9]+)\/reply$/);
  if (req.method === 'POST' && supportReply) {
    const auth = requireUser(req, res, db); if (!auth) return;
    const request = supportRequestForUser(db, supportReply[1], auth.user);
    if (!request) return send(res, 404, 'Support request not found.');
    if (!['open', 'escalated'].includes(String(request.status || ''))) return redirect(res, '/support/' + request.id + '?msg=' + encodeURIComponent('This support request is resolved.'));
    const body = await parseBody(req);
    const messageText = String(body.message || '').trim();
    if (!messageText || messageText.length > 2000) return redirect(res, '/support/' + request.id + '?msg=' + encodeURIComponent('Message must be between 1 and 2000 characters.'));
    createSupportMessage(request, {
      authorUserId: auth.user.id,
      authorDiscordId: auth.user.discordId || null,
      authorName: auth.user.username,
      authorRole: auth.user.isAdmin ? 'staff' : 'user',
      source: 'website',
      content: messageText
    });
    if (auth.user.isAdmin && auth.user.id !== request.userId) {
      addNotification(db, request.userId, {
        type: 'support',
        title: 'New support reply',
        message: '@' + auth.user.username + ': ' + messageText.slice(0, 140),
        href: '/support/' + request.id
      });
    }
    saveDb(db);
    return redirect(res, '/support/' + request.id);
  }

  const supportClaimWeb = pathname.match(/^\/support\/(sup_[a-f0-9]+)\/claim$/);
  if (req.method === 'POST' && supportClaimWeb) {
    const auth = requireAdmin(req, res, db); if (!auth) return;
    const request = db.supportRequests.find((r) => r.id === supportClaimWeb[1]);
    if (!request) return send(res, 404, 'Support request not found.');
    if (!['open','escalated'].includes(String(request.status || ''))) return redirect(res, '/support/' + request.id + '?msg=' + encodeURIComponent('Resolved tickets cannot be claimed.'));
    if (request.claimedByDiscordId && request.claimedByDiscordId !== auth.user.discordId) return redirect(res, '/support/' + request.id + '?msg=' + encodeURIComponent('This ticket is already claimed by another staff member.'));
    request.claimedByDiscordId = auth.user.discordId || request.claimedByDiscordId || null;
    request.claimedAt = request.claimedAt || now();
    request.discordStateVersion = Number(request.discordStateVersion || 0) + 1;
    createSupportMessage(request, {
      authorUserId: auth.user.id,
      authorDiscordId: auth.user.discordId || null,
      authorName: 'PrivateFrontier',
      authorRole: 'system',
      source: 'website',
      kind: 'claim',
      content: 'Ticket claimed by @' + auth.user.username + '.'
    });
    addAudit(db, { actorUserId: auth.user.id, action: 'claim_support_ticket', entityType: 'support', entityId: request.id });
    saveDb(db);
    return redirect(res, '/support/' + request.id + '?msg=' + encodeURIComponent('Ticket claimed.'));
  }

  const supportResolveWeb = pathname.match(/^\/support\/(sup_[a-f0-9]+)\/resolve$/);
  if (req.method === 'POST' && supportResolveWeb) {
    const auth = requireUser(req, res, db); if (!auth) return;
    const request = supportRequestForUser(db, supportResolveWeb[1], auth.user);
    if (!request) return send(res, 404, 'Support request not found.');
    if (!['open','escalated'].includes(String(request.status || ''))) return redirect(res, '/support/' + request.id + '?msg=' + encodeURIComponent('This ticket is already resolved.'));
    const body = await parseBody(req);
    const resolutionReason = String(body.resolutionReason || '').trim();
    const resolutionCategory = String(body.resolutionCategory || 'Solved').trim();
    if (resolutionReason.length < 5 || resolutionReason.length > 1500) return redirect(res, '/support/' + request.id + '?msg=' + encodeURIComponent('Explain why the ticket is resolved in 5–1500 characters.'));

    request.status = 'resolved';
    request.resolvedAt = now();
    request.resolvedByDiscordId = auth.user.discordId || null;
    request.resolutionReason = resolutionReason;
    request.resolutionCategory = resolutionCategory.slice(0,80);
    request.emergencyEscalatedAt = null;
    request.emergencyEscalatedByDiscordId = null;
    request.discordStateVersion = Number(request.discordStateVersion || 0) + 1;
    createSupportMessage(request, {
      authorUserId: auth.user.id,
      authorDiscordId: auth.user.discordId || null,
      authorName: 'PrivateFrontier',
      authorRole: 'system',
      source: 'website',
      kind: 'resolution',
      content: 'Ticket resolved by @' + auth.user.username + ' (' + request.resolutionCategory + '): ' + resolutionReason
    });
    if (auth.user.id !== request.userId) addNotification(db, request.userId, { type: 'support', title: 'Support ticket resolved', message: resolutionReason, href: '/support/' + request.id });
    addAudit(db, { actorUserId: auth.user.id, action: 'resolve_support_ticket', entityType: 'support', entityId: request.id, after: { resolutionCategory: request.resolutionCategory, resolutionReason } });
    saveDb(db);
    return redirect(res, '/support/' + request.id + '?msg=' + encodeURIComponent('Ticket resolved. The 30-second emergency window has started.'));
  }

  const supportEmergencyWeb = pathname.match(/^\/support\/(sup_[a-f0-9]+)\/emergency$/);
  if (req.method === 'POST' && supportEmergencyWeb) {
    const auth = requireUser(req, res, db); if (!auth) return;
    const request = db.supportRequests.find((r) => r.id === supportEmergencyWeb[1] && r.userId === auth.user.id);
    if (!request) return send(res, 404, 'Support request not found.');
    if (request.status !== 'resolved' || !request.resolvedAt) return redirect(res, '/support/' + request.id + '?msg=' + encodeURIComponent('Emergency escalation is only available immediately after resolution.'));
    if (Date.now() > new Date(request.resolvedAt).getTime() + 30000) return redirect(res, '/support/' + request.id + '?msg=' + encodeURIComponent('The 30-second emergency escalation window has expired.'));
    request.status = 'escalated';
    request.emergencyEscalatedAt = now();
    request.emergencyEscalatedByDiscordId = auth.user.discordId || null;
    request.discordStateVersion = Number(request.discordStateVersion || 0) + 1;
    createSupportMessage(request, {
      authorUserId: auth.user.id,
      authorDiscordId: auth.user.discordId || null,
      authorName: 'PrivateFrontier',
      authorRole: 'system',
      source: 'website',
      kind: 'emergency',
      content: 'Emergency Escalation requested by the ticket owner. Higher-ups review required.'
    });
    addAudit(db, { actorUserId: auth.user.id, action: 'emergency_escalate_support', entityType: 'support', entityId: request.id });
    saveDb(db);
    return redirect(res, '/support/' + request.id + '?msg=' + encodeURIComponent('Emergency escalation sent to higher-ups.'));
  }

  const supportAttachmentUpload = pathname.match(/^\/support\/(sup_[a-f0-9]+)\/attachment$/);
  if (req.method === 'POST' && supportAttachmentUpload) {
    const auth = requireUser(req, res, db); if (!auth) return;
    const request = supportRequestForUser(db, supportAttachmentUpload[1], auth.user);
    if (!request) return sendJson(res, 404, { message: 'Support request not found.' });
    if (!['open','escalated'].includes(String(request.status || ''))) return sendJson(res, 409, { message: 'Resolved tickets cannot receive new attachments.' });

    const contentType = String(req.headers['content-type'] || '').split(';')[0].toLowerCase();
    const ext = SAFE_ATTACHMENT_TYPES.get(contentType);
    if (!ext) return sendJson(res, 415, { message: 'Unsupported file type. Use PNG, JPG, WEBP, GIF, PDF, TXT, MP4 or WEBM.' });

    const maxBytes = Number(db.settings.attachmentMaxBytes || 10 * 1024 * 1024);
    let data;
    try { data = await readRawBuffer(req, maxBytes); }
    catch (err) { return sendJson(res, 413, { message: err.message || 'Upload is too large.' }); }
    if (!data.length) return sendJson(res, 400, { message: 'The uploaded file is empty.' });

    const originalName = safeAttachmentName(decodeURIComponent(String(req.headers['x-file-name'] || 'attachment' + ext)));
    const attachmentId = id('att');
    const storageKey = attachmentId + ext;
    fs.writeFileSync(path.join(SUPPORT_UPLOAD_DIR, storageKey), data);
    const attachment = { id: attachmentId, name: originalName, contentType, size: data.length, storageKey };
    const message = createSupportMessage(request, {
      authorUserId: auth.user.id,
      authorDiscordId: auth.user.discordId || null,
      authorName: auth.user.username,
      authorRole: auth.user.isAdmin ? 'staff' : 'user',
      source: 'website',
      kind: 'attachment',
      content: '',
      attachments: [attachment]
    });
    addAudit(db, { actorUserId: auth.user.id, action: 'upload_support_attachment', entityType: 'support', entityId: request.id, metadata: { attachmentId, name: originalName, size: data.length } });
    saveDb(db);
    return sendJson(res, 201, { ok: true, messageId: message.id, attachment: { id: attachment.id, name: attachment.name, contentType: attachment.contentType, size: attachment.size } });
  }

  const supportAttachmentDownload = pathname.match(/^\/support\/(sup_[a-f0-9]+)\/attachments\/(att_[a-f0-9]+)$/);
  if (req.method === 'GET' && supportAttachmentDownload) {
    const auth = requireUser(req, res, db); if (!auth) return;
    const request = supportRequestForUser(db, supportAttachmentDownload[1], auth.user);
    if (!request) return send(res, 404, 'Attachment not found.');
    let attachment = null;
    for (const message of request.messages || []) {
      attachment = (message.attachments || []).find((a) => a.id === supportAttachmentDownload[2]);
      if (attachment) break;
    }
    if (!attachment || !attachment.storageKey) return send(res, 404, 'Attachment not found.');
    const filePath = path.join(SUPPORT_UPLOAD_DIR, path.basename(attachment.storageKey));
    if (!fs.existsSync(filePath)) return send(res, 404, 'Attachment file is missing.');
    res.writeHead(200, {
      'Content-Type': attachment.contentType || 'application/octet-stream',
      'Content-Length': fs.statSync(filePath).size,
      'Content-Disposition': (String(attachment.contentType || '').startsWith('image/') || String(attachment.contentType || '').startsWith('video/')) ? 'inline' : 'attachment; filename="' + safeAttachmentName(attachment.name) + '"',
      'Cache-Control': 'private,max-age=300',
      'X-Content-Type-Options': 'nosniff'
    });
    fs.createReadStream(filePath).pipe(res);
    return;
  }

  const supportTranscript = pathname.match(/^\/support\/(sup_[a-f0-9]+)\/transcript\.txt$/);
  if (req.method === 'GET' && supportTranscript) {
    const auth = requireUser(req, res, db); if (!auth) return;
    const request = supportRequestForUser(db, supportTranscript[1], auth.user);
    if (!request) return send(res, 404, 'Support request not found.');
    const requester = db.users.find((u) => u.id === request.userId);
    const lines = [
      'PrivateFrontier Support Transcript',
      'Ticket: ' + request.id,
      'Category: ' + (request.categoryLabel || request.category || ''),
      'Player: @' + (requester?.username || 'Unknown'),
      'Status: ' + String(request.status || 'open').toUpperCase(),
      'Created: ' + request.createdAt,
      request.resolvedAt ? 'Resolved: ' + request.resolvedAt : '',
      request.resolutionCategory ? 'Resolution category: ' + request.resolutionCategory : '',
      request.resolutionReason ? 'Resolution reason: ' + request.resolutionReason : '',
      '',
      'Conversation:',
      ...(request.messages || []).flatMap((message) => {
        const head = '[' + message.createdAt + '] ' + (message.authorName || 'Unknown') + ' (' + (message.authorRole || 'user') + ', ' + (message.source || 'website') + ')';
        const body = String(message.content || '');
        const attachments = (message.attachments || []).map((a) => 'Attachment: ' + (a.name || a.id) + ' [' + (a.contentType || 'file') + ']');
        return [head, body, ...attachments, ''];
      })
    ].filter((line) => line !== null && line !== undefined);
    const transcript = lines.join('\n');
    res.writeHead(200, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Disposition': 'attachment; filename="' + request.id + '-transcript.txt"',
      'Cache-Control': 'private,no-store'
    });
    res.end(transcript);
    return;
  }

  const supportFeedback = pathname.match(/^\/support\/(sup_[a-f0-9]+)\/feedback$/);
  if (req.method === 'POST' && supportFeedback) {
    const auth = requireUser(req, res, db); if (!auth) return;
    const request = db.supportRequests.find((r) => r.id === supportFeedback[1] && r.userId === auth.user.id);
    if (!request) return send(res, 404, 'Support request not found.');
    if (!['resolved','closed'].includes(String(request.status || ''))) return redirect(res, '/support/' + request.id + '?msg=' + encodeURIComponent('Feedback is available after the ticket is resolved.'));
    if (request.feedback) return redirect(res, '/support/' + request.id + '?msg=' + encodeURIComponent('Feedback was already submitted.'));
    const body = await parseBody(req);
    const resolved = String(body.resolved || '') === 'yes';
    const rating = Math.max(1, Math.min(5, Number(body.rating || 5)));
    const comment = String(body.comment || '').trim().slice(0,1000);
    request.feedback = { resolved, rating, comment, userId: auth.user.id, createdAt: now() };
    addAudit(db, { actorUserId: auth.user.id, action: 'submit_support_feedback', entityType: 'support', entityId: request.id, metadata: { resolved, rating } });
    saveDb(db);
    return redirect(res, '/support/' + request.id + '?msg=' + encodeURIComponent('Thanks. Your support feedback was saved.'));
  }

  const supportReopenRequest = pathname.match(/^\/support\/(sup_[a-f0-9]+)\/reopen-request$/);
  if (req.method === 'POST' && supportReopenRequest) {
    const auth = requireUser(req, res, db); if (!auth) return;
    const request = supportRequestForUser(db, supportReopenRequest[1], auth.user);
    if (!request) return send(res, 404, 'Support request not found.');
    if (!['resolved', 'closed'].includes(String(request.status || ''))) {
      return redirect(res, '/support/' + request.id + '?msg=' + encodeURIComponent('Only resolved tickets can request reopening.'));
    }
    if (request.reopenRequest?.status === 'pending') {
      return redirect(res, '/support/' + request.id + '?msg=' + encodeURIComponent('A reopen request is already pending review.'));
    }

    const body = await parseBody(req);
    const reason = String(body.reason || '').trim();
    const whatChanged = String(body.whatChanged || '').trim();
    const evidenceUrl = String(body.evidenceUrl || '').trim();

    let invalid = reason.length < 10 ? 'Please explain why the ticket should be reopened.'
      : reason.length > 1500 ? 'Your reopen reason is too long.'
      : whatChanged.length < 5 ? 'Please explain what changed since the ticket was resolved.'
      : whatChanged.length > 1500 ? 'The update is too long.'
      : evidenceUrl && !validStreamableUrl(evidenceUrl) ? 'New evidence must be a Streamable link.'
      : '';

    if (invalid) return redirect(res, '/support/' + request.id + '?msg=' + encodeURIComponent(invalid));

    request.reopenRequest = {
      id: id('reopen'),
      status: 'pending',
      requestedByDiscordId: auth.user.discordId || null,
      requestedByUserId: auth.user.id,
      reason,
      whatChanged,
      evidenceUrl: evidenceUrl || null,
      requestedAt: now(),
      discordReviewChannelId: null,
      discordReviewMessageId: null,
      reviewedByDiscordId: null,
      reviewedAt: null,
      decisionNote: null
    };
    request.discordStateVersion = Number(request.discordStateVersion || 0) + 1;
    request.updatedAt = now();
    saveDb(db);
    return redirect(res, '/support/' + request.id + '?msg=' + encodeURIComponent('Reopen request submitted for staff review.'));
  }

  const supportMessages = pathname.match(/^\/support\/(sup_[a-f0-9]+)\/messages$/);
  if (req.method === 'GET' && supportMessages) {
    const auth = requireUser(req, res, db); if (!auth) return;
    const request = supportRequestForUser(db, supportMessages[1], auth.user);
    if (!request) return sendJson(res, 404, { message: 'Support request not found.' });
    return sendJson(res, 200, {
      id: request.id,
      status: request.status,
      discordConnected: Boolean(supportDiscordChannelId(request)),
      messages: (request.messages || []).map((message) => ({
        id: message.id,
        authorName: message.authorName,
        authorRole: message.authorRole,
        source: message.source,
        kind: message.kind || 'message',
        content: message.content,
        attachments: (message.attachments || []).map((a) => ({
          id: a.id,
          name: a.name,
          contentType: a.contentType,
          size: a.size,
          url: a.externalUrl || ('/support/' + request.id + '/attachments/' + a.id)
        })),
        createdAt: message.createdAt
      }))
    });
  }

  if (req.method === 'GET' && pathname === '/rules') {
    const auth = requireUser(req, res, db); if (!auth) return;
    return send(res, 200, views.rulesPage(db, auth.user));
  }

  if (req.method === 'GET' && pathname === '/history') {
    const auth = requireUser(req, res, db); if (!auth) return;
    return redirect(res, '/wallet');
  }

  if (req.method === 'GET' && pathname === '/admin/support') {
    const auth = requireAdmin(req, res, db); if (!auth) return;
    return send(res, 200, views.supportAdminPage(db, auth.user, url.searchParams.get('msg') || ''));
  }

  // Resolution is intentionally handled from the live ticket page so staff must record a reason.


  if (req.method === 'GET' && pathname === '/admin') {
    const auth = requireAdmin(req, res, db); if (!auth) return;
    return send(res, 200, views.adminPage(db, auth.user, url.searchParams.get('msg') || ''));
  }

  if (req.method === 'POST' && pathname === '/admin/invites') {
    const auth = requireAdmin(req, res, db); if (!auth) return;
    const body = await parseBody(req);
    const count = Math.max(1, Math.min(25, Number(body.count || 1)));
    for (let i = 0; i < count; i++) {
      let code = randomInvite();
      while (db.inviteCodes.some((c) => c.code === code)) code = randomInvite();
      db.inviteCodes.push({ id: id('inv'), code, createdByUserId: auth.user.id, createdAt: now(), usedByUserId: null, usedAt: null, revokedAt: null });
    }
    db.adminActions.push({ id: id('adm'), adminId: auth.user.id, action: `Generated ${count} invite code(s)`, createdAt: now() });
    saveDb(db);
    return redirect(res, `/admin?msg=${encodeURIComponent(`${count} invite code(s) generated`)}`);
  }

  if (req.method === 'POST' && pathname === '/admin/maintenance') {
    const auth = requireAdmin(req, res, db); if (!auth) return;
    const body = await parseBody(req);
    const feature = String(body.feature || '');
    const enabled = String(body.enabled || '') === 'true';
    const reason = String(body.reason || '').trim().slice(0, 300);
    if (!['matches','support'].includes(feature)) return redirect(res, '/admin?msg=' + encodeURIComponent('Invalid maintenance feature.'));
    db.settings.featureMaintenance = { ...(db.settings.featureMaintenance || { matches:false,support:false,reason:'' }), [feature]: enabled, reason: enabled ? reason : (db.settings.featureMaintenance?.reason || '') };
    addAudit(db, { actorUserId: auth.user.id, action: 'feature_maintenance', entityType: 'settings', entityId: feature, after: { enabled, reason } });
    saveDb(db);
    return redirect(res, '/admin?msg=' + encodeURIComponent((enabled ? 'Enabled' : 'Disabled') + ' maintenance for ' + feature + '.'));
  }

  const adminStanding = pathname.match(/^\/admin\/users\/(usr_[a-f0-9]+)\/standing$/);
  if (req.method === 'POST' && adminStanding) {
    const auth = requireAdmin(req, res, db); if (!auth) return;
    const target = db.users.find((u) => u.id === adminStanding[1]);
    if (!target || target.isAdmin) return redirect(res, '/admin?msg=' + encodeURIComponent('Invalid user.'));
    const body = await parseBody(req);
    const standing = String(body.standing || '').toLowerCase();
    if (!['good','warning','restricted'].includes(standing)) return redirect(res, '/admin?msg=' + encodeURIComponent('Invalid account standing.'));
    const before = target.accountStanding || 'good';
    target.accountStanding = standing;
    addAudit(db, { actorUserId: auth.user.id, action: 'set_account_standing', entityType: 'user', entityId: target.id, before: { standing: before }, after: { standing } });
    db.adminActions.push({ id: id('adm'), adminId: auth.user.id, action: 'Set @' + target.username + ' standing to ' + standing, createdAt: now() });
    saveDb(db);
    return redirect(res, '/admin?msg=' + encodeURIComponent('Account standing updated.'));
  }

  const adminStaffNote = pathname.match(/^\/admin\/users\/(usr_[a-f0-9]+)\/note$/);
  if (req.method === 'POST' && adminStaffNote) {
    const auth = requireAdmin(req, res, db); if (!auth) return;
    const target = db.users.find((u) => u.id === adminStaffNote[1]);
    if (!target || target.isAdmin) return redirect(res, '/admin?msg=' + encodeURIComponent('Invalid user.'));
    const body = await parseBody(req);
    const note = String(body.note || '').trim().slice(0, 1000);
    if (note.length < 3) return redirect(res, '/admin?msg=' + encodeURIComponent('Staff note must be at least 3 characters.'));
    target.staffNotes = Array.isArray(target.staffNotes) ? target.staffNotes : [];
    target.staffNotes.push({ id: id('note'), text: note, adminUserId: auth.user.id, createdAt: now() });
    target.staffNotes = target.staffNotes.slice(-100);
    addAudit(db, { actorUserId: auth.user.id, action: 'add_staff_note', entityType: 'user', entityId: target.id, metadata: { noteId: target.staffNotes[target.staffNotes.length-1].id } });
    saveDb(db);
    return redirect(res, '/admin?msg=' + encodeURIComponent('Private staff note added.'));
  }

  const adminUserAction = pathname.match(/^\/admin\/users\/(usr_[a-f0-9]+)\/(hide-leaderboard|show-leaderboard|hide-profile|show-profile|ban|unban)$/);
  if (req.method === 'POST' && adminUserAction) {
    const auth = requireAdmin(req, res, db); if (!auth) return;
    const target = db.users.find((u) => u.id === adminUserAction[1]);
    const action = adminUserAction[2];
    if (!target || target.isAdmin) return redirect(res, '/admin?msg=Invalid%20user');

    if (action === 'hide-leaderboard') target.leaderboardHiddenAt = now();
    if (action === 'show-leaderboard') target.leaderboardHiddenAt = null;
    if (action === 'hide-profile') {
      target.profileHiddenAt = now();
      target.leaderboardHiddenAt = target.leaderboardHiddenAt || now();
    }
    if (action === 'show-profile') target.profileHiddenAt = null;

    if (action === 'ban') {
      target.bannedAt = now();
      target.bannedByUserId = auth.user.id;
      const ips = Array.from(new Set([...(target.knownIps || []), target.lastIp].filter(Boolean)));
      for (const ip of ips) {
        if (!db.bannedIps.some((x) => x.ip === ip && x.userId === target.id)) {
          db.bannedIps.push({ id: id('ban'), ip, userId: target.id, createdByUserId: auth.user.id, createdAt: now() });
        }
      }
      db.sessions = db.sessions.filter((s) => s.userId !== target.id);
    }

    if (action === 'unban') {
      target.bannedAt = null;
      target.bannedByUserId = null;
      db.bannedIps = db.bannedIps.filter((x) => x.userId !== target.id);
    }

    db.adminActions.push({ id: id('adm'), adminId: auth.user.id, action: `${action} @${target.username}`, createdAt: now() });
    saveDb(db);
    return redirect(res, '/admin?msg=Player%20updated');
  }

  if (req.method === 'POST' && pathname === '/admin/tournaments') {
    const auth = requireAdmin(req, res, db); if (!auth) return;
    const body = await parseBody(req);
    const title = String(body.title || '').trim().slice(0, 60);
    const mode = String(body.mode || '');
    const region = String(body.region || '');
    const maxPlayers = Math.max(2, Math.min(128, Number(body.maxPlayers || 16)));
    const prizeCents = Math.max(0, Math.min(100000000, Number(body.prizeCents || 0)));
    if (!title || !db.settings.modes.includes(mode) || !db.settings.regions.includes(region)) return redirect(res, '/admin?msg=Invalid%20tournament');
    db.tournaments.push({ id: id('trn'), title, mode, region, maxPlayers, prizeCents, status: 'open', playerIds: [], createdAt: now(), createdByUserId: auth.user.id });
    db.adminActions.push({ id: id('adm'), adminId: auth.user.id, action: `Created tournament ${title}`, createdAt: now() });
    saveDb(db);
    return redirect(res, '/admin?msg=Tournament%20created');
  }

  const settleAdmin = pathname.match(/^\/admin\/matches\/(mat_[a-f0-9]+)\/settle$/);
  if (req.method === 'POST' && settleAdmin) {
    const auth = requireAdmin(req, res, db); if (!auth) return;
    const match = db.matches.find((m) => m.id === settleAdmin[1]);
    const body = await parseBody(req);
    const reason = String(body.reason || '').trim().slice(0, 500);
    const winnerId = String(body.winnerId || '');
    if (!match || !['disputed','staff_review','confirming'].includes(match.status)) return redirect(res, '/admin?msg=' + encodeURIComponent('Match is not awaiting staff review.'));
    if (reason.length < 5) return redirect(res, '/admin?msg=' + encodeURIComponent('A staff decision reason is required.'));
    if (settleMatch(db, match, winnerId, 'admin')) {
      match.staffDecision = { type: 'winner', winnerId, reason, adminUserId: auth.user.id, createdAt: now() };
      addMatchTimeline(match, 'staff_decision', 'Staff awarded the match. Reason: ' + reason, auth.user.id, { winnerId });
      addMatchChat(match, { authorName: 'PrivateFrontier Staff', role: 'system', kind: 'system', content: 'Staff resolved the dispute. Reason: ' + reason });
      db.adminActions.push({ id: id('adm'), adminId: auth.user.id, action: 'Settled ' + match.id + ': ' + reason, createdAt: now() });
      addAudit(db, { actorUserId: auth.user.id, action: 'staff_settle_match', entityType: 'match', entityId: match.id, after: { winnerId, reason } });
      saveDb(db);
    }
    return redirect(res, '/admin?msg=' + encodeURIComponent('Dispute settled.'));
  }

  const extendEvidence = pathname.match(/^\/admin\/matches\/(mat_[a-f0-9]+)\/extend-evidence$/);
  if (req.method === 'POST' && extendEvidence) {
    const auth = requireAdmin(req, res, db); if (!auth) return;
    const match = db.matches.find((m) => m.id === extendEvidence[1]);
    if (!match || match.status !== 'disputed') return redirect(res, '/admin?msg=' + encodeURIComponent('That match is not in the evidence stage.'));
    const base = Math.max(Date.now(), match.evidenceDeadlineAt ? new Date(match.evidenceDeadlineAt).getTime() : Date.now());
    match.evidenceDeadlineAt = new Date(base + 2 * 60 * 1000).toISOString();
    addMatchTimeline(match, 'evidence_extended', 'Staff extended the proof deadline by 2 minutes.', auth.user.id);
    addMatchChat(match, { authorName: 'PrivateFrontier Staff', role: 'system', kind: 'system', content: 'Staff extended the proof deadline by 2 minutes.' });
    for (const uid of matchParticipants(match)) addNotification(db, uid, { type: 'dispute', title: 'Proof deadline extended', message: 'Staff added 2 minutes to the evidence window.', href: '/matches/' + match.id });
    addAudit(db, { actorUserId: auth.user.id, action: 'extend_match_evidence', entityType: 'match', entityId: match.id, after: { evidenceDeadlineAt: match.evidenceDeadlineAt } });
    saveDb(db);
    return redirect(res, '/admin?msg=' + encodeURIComponent('Evidence deadline extended by 2 minutes.'));
  }

  const cancelAdmin = pathname.match(/^\/admin\/matches\/(mat_[a-f0-9]+)\/cancel$/);
  if (req.method === 'POST' && cancelAdmin) {
    const auth = requireAdmin(req, res, db); if (!auth) return;
    const match = db.matches.find((m) => m.id === cancelAdmin[1]);
    const body = await parseBody(req);
    const reason = String(body.reason || '').trim().slice(0, 500);
    if (!match) return redirect(res, '/admin?msg=' + encodeURIComponent('Match not found.'));
    if (reason.length < 5) return redirect(res, '/admin?msg=' + encodeURIComponent('A refund/no-contest reason is required.'));
    if (refundMatch(db, match, 'Staff no contest: ' + reason)) {
      match.staffDecision = { type: 'refund', reason, adminUserId: auth.user.id, createdAt: now() };
      db.adminActions.push({ id: id('adm'), adminId: auth.user.id, action: 'Refunded ' + match.id + ': ' + reason, createdAt: now() });
      addAudit(db, { actorUserId: auth.user.id, action: 'staff_refund_match', entityType: 'match', entityId: match.id, after: { reason } });
      saveDb(db);
    }
    return redirect(res, '/admin?msg=' + encodeURIComponent('Match refunded / marked no contest.'));
  }

  return send(res, 404, views.layout({ title: 'Not Found', body: '<main class="access-shell"><section class="access-card"><h2>404</h2><p class="muted">Page not found.</p><a class="button primary" href="/">Go home</a></section></main>' }));
}

seedAdmin();
const server = http.createServer((req, res) => {
  handler(req, res).catch((err) => {
    console.error(err);
    send(res, 500, views.layout({ title: 'Error', body: '<main class="access-shell"><section class="access-card"><div class="error">Something went wrong.</div></section></main>' }));
  });
});
server.listen(PORT, '0.0.0.0', () => console.log(`PrivateFrontier MVP running on http://localhost:${PORT}`));
