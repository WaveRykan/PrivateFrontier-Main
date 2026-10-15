require('dotenv').config();

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const querystring = require('querystring');

const countries = require('./lib/countries');
const { DATA_DIR, loadDb, saveDb, id, now, balanceOf, notificationsOf, matchesOf, userById, OPEN_STATUSES, appendLedger, userStats, audit, notify, snapshotSupportTranscript, featurePaused, enabledGames } = require('./lib/store');
const { createSession, findSession, destroySession, parseCookies, sessionCookie, clearSessionCookie, secureFlag, markPresent, renewSession, countsAsPresence, PLAYER_SESSION_MS, STAFF_MAX_MS } = require('./lib/auth');
const security = require('./lib/security');
const csp = require('./lib/csp');
const prefetch = require('./lib/prefetch');
const views = require('./lib/html');
const v9 = require('./lib/v9');
const tournamentEngine = require('./lib/tournaments');
const runtime = require('./lib/runtime');
const discordSync = require('./lib/discord');
const moderation = require('./lib/moderation');
const progression = require('./lib/progression');
const shop = require('./lib/shop');
const adminViews = require('./lib/adminhtml');
const legal = require('./lib/legal');
const tournamentSettings = require('./lib/tournamentSettings');
const identity = require('./lib/identity');
const roles = require('./lib/roles');
const rolePreview = require('./lib/rolePreview');
const onboarding = require('./lib/onboarding');
const banAppeals = require('./lib/banAppeals');
const appealHelpers = require('./lib/appeals');
const banAppealViews = require('./lib/banAppealshtml');

const PORT = Number(process.env.PORT || 3000);
const DISCORD_CLIENT_ID = process.env.DISCORD_CLIENT_ID || '';
const DISCORD_CLIENT_SECRET = process.env.DISCORD_CLIENT_SECRET || '';
const DISCORD_GUILD_ID = process.env.DISCORD_GUILD_ID || '';
const DISCORD_VERIFIED_ROLE_ID = process.env.DISCORD_VERIFIED_ROLE_ID || '';
const DISCORD_OWNER_ID = process.env.DISCORD_OWNER_ID || '';
const DISCORD_REDIRECT_URI = process.env.DISCORD_REDIRECT_URI || `http://localhost:${PORT}/auth/discord/callback`;
const DISCORD_INVITE_URL = process.env.DISCORD_INVITE_URL || '';
const BOT_API_KEY = process.env.BOT_API_KEY || '';
const SUPPORT_RESOLUTION_CATEGORIES = ['Solved','Refunded','Rule Explained','Player Warned','No Action Required','Duplicate','Other'];

function seedAdmin() {
  const db = loadDb();
  let admin = db.users.find((u) => u.isAdmin);
  if (!admin) {
    admin = {
      id: id('usr'),
      username: 'owner',
      isAdmin: true,
      discordId: null,
      createdAt: now(),
      starterCreditAt: now()
    };
    db.users.push(admin);
    // No starting Tokens, not even for the owner account (owner decision).
    saveDb(db);
    console.log('[seed] Owner account created. Link it with DISCORD_OWNER_ID on first Discord sign-in.');
  }
  // Ratings, ranks and achievements arrived after matches were already played: build them once.
  const live = loadDb();
  if (!live.settings.progressionVersion) {
    const rated = progression.rebuild(live);
    saveDb(live);
    console.log('[progression] Ratings built from ' + rated + ' settled matches.');
  }
}

// HTML pages get a fresh CSP nonce on every response (see lib/csp.js).
function send(res, status, body, headers = {}) {
  const nonce = res.cspNonce || csp.newNonce();
  const isHtml = !headers['Content-Type'] || /text\/html/i.test(headers['Content-Type']);
  // A staff page opened with "can view" only (requireView): marked read-only for the browser. The
  // actions themselves are refused on the server whatever the page shows.
  if (isHtml && typeof body === 'string' && status === 200 && res.pfViewOnly) body = views.markViewOnly(body, res.pfViewOnly);
  if (isHtml && typeof body === 'string') {
    body = csp.applyNonce(body, nonce);
    res.setHeader('Content-Security-Policy', csp.policy(nonce));
  }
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

// Bodies of state-changing requests are read before the request runs (see the server
// wrapper at the bottom), so this normally returns at once.
function readRawBody(req) {
  if (req.preReadBody) return Promise.resolve(req.preReadBody.toString('utf8'));
  return security.readBody(req, 256 * 1024, 15000).then((buf) => buf.toString('utf8'));
}

async function parseBody(req) {
  return querystring.parse(await readRawBody(req));
}

async function parseJsonBody(req) {
  const raw = await readRawBody(req);
  if (!raw) return {};
  try {
    // Keys that could reach an object's prototype are dropped.
    return JSON.parse(raw, (key, value) => (key === '__proto__' || key === 'constructor' || key === 'prototype') ? undefined : value) || {};
  } catch {
    throw Object.assign(new Error('The request body is not valid JSON.'), { status: 400 });
  }
}

// After staff create a tournament: whether its Discord announcement will appear (lib/discord.js).
// Announcements ship Off, so a new tournament is silently not posted until the owner turns them on.
function discordAnnouncementNote(db) {
  const mode = require('./lib/discord').settings(db).mode, bot = require('./lib/runtime').botStatus();
  if (mode === 'off') return ' Not posted in Discord: Discord announcements are Off (owner: Admin → Platform → Discord announcements → Mode Live and the tournaments channel ID).';
  const where = mode === 'test' ? ' in the private Discord test channel only (Test mode)' : ' in Discord';
  return bot.online ? ' It is posted' + where + ' within a few seconds.' : ' It will be posted' + where + ' once TokenBlox Bot is online (bot status: ' + bot.label + ').';
}
// Promising a tournament prize (more than is already set aside) needs a fresh two-step code, as
// grants and gift cards do (security review, October 2026). Returns { error } or null.
function prizeCodeRefusal(db, auth, tournament) {
  // Bonus pools are owner only: fundPrize refuses anyone else with its own message.
  if (tournament.prizeType === 'bonus' && !roles.isOwner(auth.user)) return null;
  // Token pools are stopped by the emergency pause where the money is set aside (economy.reserve);
  // a new Bonus pool sets nothing aside, so it is stopped here.
  if (tournament.prizeType === 'bonus' && tournamentEngine.prizeTotal(tournament) > Number(tournament.promoCommittedCents || 0) && require('./lib/financeAdmin').settings(db).emergencyPause) return { error: 'The emergency pause is on, so no new prize can be promised until it ends.' };
  const committed = tournament.prizeType === 'bonus' ? Number(tournament.promoCommittedCents || 0) : require('./lib/economy').reservedLeft(db, 'tournament:' + tournament.id);
  const problem = tournamentEngine.prizeTotal(tournament) > committed ? v9.freshCodeProblem(db, auth) : '';
  return problem ? { error: problem } : null;
}
function verifiedRoleRequired(db) {
  return Boolean(db?.settings?.requireVerifiedRole);
}

// Is this request from an owner session that is previewing a role (lib/rolePreview.js)?
function previewing(req) {
  try { const found = findSession(loadDb(), parseCookies(req).pf_session); return Boolean(found && rolePreview.active(found.session, found.user)); } catch { return false; }
}
function currentUser(req, db) {
  const token = parseCookies(req).pf_session;
  const found = findSession(db, token);
  // Preview as role (lib/rolePreview.js): the owner's session shows the site as Staff or Moderator,
  // through a stand-in that is never saved. realUser is the account itself.
  if (found && rolePreview.active(found.session, found.user)) return { token, user: rolePreview.standIn(found.user, found.session), session: found.session, realUser: found.user, preview: true };
  return { token, user: found?.user || null, session: found?.session || null };
}

// A value for this request's page only (like user._db): non-enumerable, so it is never written
// into db.json and a page visit never changes the stored player record.
function requestOnly(obj, key, value) {
  Object.defineProperty(obj, key, { value, enumerable: false, configurable: true, writable: true });
}

// The signed-in shell's per-request details (balance, bell, live matches, staff search): set on
// every page a signed-in player sees, the 404 page included.
function decorateViewer(db, user) {
  // Per-player lookups (lib/store.js) instead of scanning the whole ledger, notification list
  // and match list on every request. These are for this request's page only: they are set as
  // non-enumerable, so they are never saved into the player's record (store.REQUEST_ONLY_USER_FIELDS).
  requestOnly(user, 'balanceCents', balanceOf(db, user.id));
  const mine = notificationsOf(db, user.id);
  const unread = mine.filter((n) => !n.readAt);
  requestOnly(user, 'unreadNotificationsCount', unread.length);
  // For the bell drop-down. Non-enumerable so it is never written back into db.json.
  Object.defineProperty(user, 'recentNotifications', {
    value: mine.slice().sort((a, b) => Date.parse(b.createdAt || 0) - Date.parse(a.createdAt || 0)).slice(0, 6),
    enumerable: false, configurable: true, writable: true
  });
  requestOnly(user, 'unreadMatchCount', unread.filter((n) => String(n.type || '').startsWith('match')).length);
  // Unfinished matches show as "1v1" / "2v2" shortcuts under Matches in the sidebar.
  // Not saved: lets the page layout check the viewer's staff permissions (footer settings search).
  Object.defineProperty(user, '_db', { value: db, enumerable: false, configurable: true, writable: true });
  Object.defineProperty(user, 'activeMatches', {
    value: matchesOf(db, user.id).filter((m) => OPEN_STATUSES.has(m.status))
      .slice(-3).map((m) => ({ id: m.id, mode: m.mode + (m.tournamentId || m.source === 'tournament' ? ' Tournament' : ''), status: m.status })),
    enumerable: false, configurable: true, writable: true
  });
  requestOnly(user, 'unreadSupportCount', unread.filter((n) => String(n.type || '').startsWith('ticket') || n.type === 'moderation').length);
  requestOnly(user, 'unreadTeamCount', unread.filter((n) => String(n.type || '').startsWith('team')).length);
  // A copy: the player record never shares an object with the platform settings.
  const maintenance = db.settings?.maintenance;
  // The wind-down banner rides along (lib/html.js; finance review, October 2026).
  const windDown = db.settings?.finance?.windDown === true;
  requestOnly(user, 'platformMaintenance', maintenance && typeof maintenance === 'object' ? { ...maintenance, ...(windDown ? { windDown } : {}) } : windDown ? { windDown } : null);
}

function requireUser(req, res, db) {
  const auth = currentUser(req, db);
  if (!auth.user) {
    guestBlocked(req, res);
    return null;
  }
  if (!auth.user.discordId) {
    if (auth.token) destroySession(db, auth.token);
    saveDb(db);
    redirect(res, '/login?message=' + encodeURIComponent('Discord verification is required. Sign in with your verified Discord account.'));
    return null;
  }
  // A time-limited suspension that has just ended should not wait for the next tick.
  if (auth.user.standingExpiresAt && moderation.expireStandings({ ...db, users: [auth.user] })) saveDb(db);
  if (auth.user.bannedAt || auth.user.accountStanding === 'suspended') {
    const until = auth.user.standingExpiresAt ? ' until ' + new Date(auth.user.standingExpiresAt).toUTCString().replace(' GMT', ' UTC') : '';
    const why = auth.user.bannedAt ? (auth.user.banReason ? ' Reason: ' + auth.user.banReason : '') : (auth.user.standingReason ? ' Reason: ' + auth.user.standingReason : '');
    send(res, 403, views.bannedPage((auth.user.bannedAt ? 'This account has been blocked by TokenBlox staff.' : 'This account is suspended' + until + '.') + why + ' You can appeal it on the appeal page (tokenblox.site/appeal): sign in with Discord there to open the appeal form.'));
    return null;
  }
  // New players finish account setup first (lib/onboarding.js). Setup, support, help and
  // signing out stay open.
  if (onboarding.needsSetup(auth.user)) {
    const here = safePath(String(req.url || '/'));
    if (!onboarding.setupAllowed(here)) {
      if (here.startsWith('/api/') || /json/i.test(String(req.headers.accept || ''))) sendJson(res, 403, { message: onboarding.SETUP_MESSAGE, setup: '/onboarding' });
      else redirect(res, '/onboarding?msg=' + encodeURIComponent(onboarding.SETUP_MESSAGE));
      return null;
    }
  }
  const ipChanged = rememberUserIp(auth.user, clientIp(req));
  // The trusted network country (Cloudflare through our edge only), for country-restricted
  // features such as the gift card store (lib/location.js).
  const placeChanged = require('./lib/location').observe(auth.user, req);
  // A player with no country chosen gets their connection's country automatically.
  const residenceSet = require('./lib/countries').autoResidence(auth.user, req, db);
  decorateViewer(db, auth.user);
  const session = auth.session;
  let sessionChanged = false, renewedHere = false;
  if (session) {
    const last = new Date(session.lastSeenAt || session.createdAt || 0).getTime();
    if (!Number.isFinite(last) || Date.now() - last > 5 * 60 * 1000) {
      session.lastSeenAt = now();
      sessionChanged = true;
    }
    // Only what a person does counts as presence (page loads, actions, a live match room they
    // play in), which keeps a staff session alive (lib/auth.js). Players are never signed out for
    // inactivity: any visit renews their session, and its cookie with it (at most once a day).
    if (countsAsPresence(req, auth.user, db) && markPresent(session)) sessionChanged = true;
    if (renewSession(session, auth.user)) { sessionChanged = renewedHere = true; renewSessionCookie(res, auth); }
  }
  // A new sign-in address is saved at once (bans and shared-connection checks rely on it; it is
  // rare). "Last seen" and presence ride on the next save, at most PRESENCE_SAVE_MS later (owner
  // decision: a crash may lose up to that much of them); a renewed session, a new country or
  // residence within the usual 10 s.
  if (ipChanged) saveDb(db);
  else if (renewedHere || placeChanged || residenceSet) require('./lib/store').saveSoon();
  else if (sessionChanged) require('./lib/store').saveSoon(require('./lib/store').PRESENCE_SAVE_MS);
  return auth;
}

// A renewed player session gets a renewed cookie (400 days, like the session). A response that
// sets its own session cookie (sign-in, logout) still wins: writeHead overrides.
function renewSessionCookie(res, auth) {
  if (!auth?.token || auth.user?.isAdmin || res.headersSent) return;
  res.setHeader('Set-Cookie', sessionCookie(auth.token, PLAYER_SESSION_MS / 1000));
}

// Pages anyone may see: signed-in players get the full checks of requireUser, guests get null.
function viewerOrGuest(req, res, db) {
  if (!currentUser(req, db).user) return { user: null, guest: true };
  return requireUser(req, res, db);
}
// Signed-out visitors who open something that needs an account are never sent to Discord on
// their own: they stay on a public page and see the "Login Required" pop-up (public/app.js),
// whose Login button remembers what they wanted (?next=).
const GUEST_PAGES = /^\/(tournaments(\/trn_[a-f0-9]+)?|leaderboard|rules|terms|privacy|how-it-works)?$/;
function returnPath(value) {
  const v = String(value || '');
  if (!security.isLocalPath(v) || /^\/(auth\/|logout|login|session\/|api\/)/.test(v)) return '';
  return v.slice(0, 300);
}
function guestBlocked(req, res) {
  const wanted = req.method === 'GET' ? returnPath(String(req.url || '/')) : '';
  let back = '/';
  try { const ref = new URL(String(req.headers.referer || ''), 'http://x'); if (ref.host === String(req.headers.host || '') && GUEST_PAGES.test(ref.pathname)) back = ref.pathname + ref.search.replace(/[?&](popup|popupRef)=[^&]*/g, '').replace(/^&/, '?'); } catch {}
  const ref = wanted || returnPath(back) || '/';
  if (String(req.url || '').startsWith('/api/') || /json/i.test(String(req.headers.accept || ''))) return sendJson(res, 401, { message: 'Log in with Discord to continue.', popup: 'login_required', login: '/auth/discord?next=' + encodeURIComponent(ref) });
  return redirect(res, back + (back.includes('?') ? '&' : '?') + 'popup=login_required&popupRef=' + encodeURIComponent(ref));
}

function requireAdmin(req, res, db) {
  const auth = requireUser(req, res, db);
  if (!auth) return null;
  if (!auth.user.isAdmin) {
    send(res, 403, views.errorPage({ status: 403, user: auth.user }));
    return null;
  }
  return auth;
}

// Staff pages and actions each need one permission (lib/roles.js). The owner has all of them;
// what Admins and Mods may do is set by the owner on Admin → Roles.
// Staff pages that a role may be given "can view" for (roles.VIEWABLE): the page opens, and when the
// person cannot manage it, it is marked read-only. Use only on GET routes; actions keep
// requirePermission.
function requireView(req, res, db, permission) {
  const auth = requireAdmin(req, res, db);
  if (!auth) return null;
  if (!roles.canView(db, auth.user, permission)) {
    send(res, 403, views.errorPage({ status: 403, user: auth.user, title: 'Not part of your role', message: 'Your staff role does not include this (' + (roles.PERMISSIONS.find(([k]) => k === permission)?.[1] || permission) + '). The owner can change what your role may do.', actions: '<a class="button primary" href="/admin">Staff overview</a>' }));
    return null;
  }
  if (!roles.can(db, auth.user, permission)) { auth.viewOnly = true; res.pfViewOnly = roles.PERMISSIONS.find(([k]) => k === permission)?.[1] || permission; }
  return auth;
}

function requirePermission(req, res, db, permission) {
  const auth = requireAdmin(req, res, db);
  if (!auth) return null;
  if (!roles.can(db, auth.user, permission)) {
    send(res, 403, views.errorPage({ status: 403, user: auth.user, title: 'Not part of your role', message: 'Your staff role does not include this (' + (roles.PERMISSIONS.find(([k]) => k === permission)?.[1] || permission) + '). The owner can change what your role may do.', actions: '<a class="button primary" href="/admin">Staff overview</a>' }));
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

// The visitor's real address. Proxy headers are only believed from a trusted proxy
// (TRUST_PROXY, lib/security.js), so nobody can fake an address to dodge limits or bans.
function clientIp(req) {
  return security.clientIp(req);
}

function rememberUserIp(user, ip) {
  // Internal addresses (Railway's 100.64.x.x proxies, private networks) never name a player.
  if (!user || !ip || security.isPrivateAddress(ip)) return false;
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
  if (!ip || !Array.isArray(db.bannedIps) || security.isPrivateAddress(ip)) return false;
  const net = security.networkKey(ip);
  return db.bannedIps.some((entry) => entry.ip === ip || (net.endsWith('/64') && security.networkKey(entry.ip) === net));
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

// Free text from outside (TokenBlox Bot, Discord): no control or text-direction characters.
function cleanText(value, max) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '').trim().slice(0, max);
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
  return `pf_oauth_state=${encodeURIComponent(value)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${secureFlag()}`;
}

function oauthNextCookie(value, maxAge = 600) {
  return `pf_oauth_next=${encodeURIComponent(value)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${value ? maxAge : 0}${secureFlag()}`;
}

// Ban appeals: Discord's client ID and secret plus the site's permanent key (signs the cookie).
function appealKey() { return security.derivedKey('ban-appeal-identity-v1'); }
function appealsConfigured() { return Boolean(DISCORD_CLIENT_ID && DISCORD_CLIENT_SECRET && appealKey()); }
function appealCookie(value) {
  return `pf_appeal=${encodeURIComponent(value)}; HttpOnly; SameSite=Lax; Path=/appeal; Max-Age=${value ? banAppeals.IDENTITY_MAX_AGE_S : 0}${secureFlag()}`;
}

function clearOauthStateCookie() {
  return oauthStateCookie('', 0);
}

function clearReferralCookie() {
  return `pf_referral=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secureFlag()}`;
}

function sanitizeDiscordUsername(identity, db) {
  const source = String(identity.global_name || identity.username || 'player');
  let base = source.replace(/[^A-Za-z0-9_]/g, '_').replace(/_+/g, '_').slice(0, 20);
  if (base.length < 3 || require('./lib/badwords').badName(source)) base = ('user_' + identity.id.slice(-6)).slice(0, 20);
  let candidate = base;
  let n = 2;
  const used = (name) => db.users.some((u) => u.username.toLowerCase() === name.toLowerCase() || (u.previousUsernames || []).some((x) => String(x.username || '').toLowerCase() === name.toLowerCase()));
  while (used(candidate)) {
    const suffix = '_' + n++;
    candidate = base.slice(0, Math.max(3, 20 - suffix.length)) + suffix;
  }
  return candidate;
}

async function discordApi(pathname, accessToken) {
  const response = await fetch('https://discord.com/api/v10' + pathname, {
    headers: { authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(10000)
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
    body,
    signal: AbortSignal.timeout(10000)
  });
  if (!response.ok) throw new Error('Discord authorization could not be completed.');
  return response.json();
}

// Finds or creates the TokenBlox account for a Discord identity. An account is only ever
// matched by its Discord ID: the seeded owner account is linked only to DISCORD_OWNER_ID.
// (Matching older accounts by user name let anyone named "Owner" on Discord take the owner
// account, so that path is gone.) New accounts start with 0 Tokens and $0; grantStarter only
// marks a website sign-in (accounts made by TokenBlox Bot for a ticket are not marked).
function ensureDiscordUser(db, identity, member, requestIp, { grantStarter = true } = {}) {
  let user = db.users.find((u) => u.discordId === identity.id);

  if (!user && DISCORD_OWNER_ID && identity.id === DISCORD_OWNER_ID) {
    user = db.users.find((u) => u.isAdmin && !u.discordId) || null;
  }

  let created = false;
  if (!user) {
    user = {
      id: id('usr'),
      username: sanitizeDiscordUsername(identity, db),
      isAdmin: Boolean(DISCORD_OWNER_ID && identity.id === DISCORD_OWNER_ID),
      discordId: identity.id,
      createdAt: now(),
      signupIp: requestIp && !security.isPrivateAddress(requestIp) ? requestIp : null
    };
    db.users.push(user);
    created = true;
  }
  // Owner decision: no free Tokens at sign-up, through Discord, Bloxlink, referrals or any other
  // path. New accounts start with 0 Tokens and $0. (starterCreditAt still marks the account so
  // nothing can ever pay an old-style starting credit later.)
  if (grantStarter && !user.starterCreditAt) user.starterCreditAt = now();

  user.discordId = identity.id;
  user.discordUsername = identity.username;
  user.discordGlobalName = identity.global_name || null;
  user.discordAvatar = identity.avatar || null;
  user.discordRoleIds = Array.isArray(member.roles) ? member.roles : [];
  user.discordVerifiedAt = now();
  user.lastSeenAt = now();
  rememberUserIp(user, requestIp);
  // Tickets this player opened in Discord before having a website account join the account now.
  require('./lib/support').attachTicketsToAccount(db, user);

  return { user, created };
}

// A 2v2 roster cannot change while it is playing a match or entered in a tournament that
// has not finished, otherwise the match or bracket would point at a one-player team.
function teamRosterLock(db, team) {
  const liveMatch = (db.matches || []).find((m) => (m.creatorTeamId === team.id || m.joinerTeamId === team.id) && ['waiting','ready','active','confirming','disputed','staff_review'].includes(String(m.status)));
  if (liveMatch) return 'Finish or cancel the team\'s current match first.';
  // An eliminated team stays locked until the event ends: its prize goes to the players who played.
  const event = (db.tournaments || []).find((t) => ['open','full','checkin','running'].includes(String(t.status)) && (t.entrants || []).some((e) => e.id === team.id && !['withdrawn','disqualified','no_show'].includes(String(e.status))));
  if (event) return 'This team is entered in ' + event.title + (event.status === 'running' ? '. Its roster is locked until the tournament ends.' : '. Withdraw it from the tournament first.');
  return '';
}

// Match cases: new cases, IMPORTANT / unavailable-staff alerts and Moderator requests go to Discord too.
const DM_TYPES = new Set(['match_joined', 'match_found', 'ticket_reply', 'ticket_resolved', 'team_invite', 'staff_call', 'tip_received', 'security_alert', 'staff_dispute_urgent', 'staff_dispute_mod', 'match_dispute']);
// Tournament notices are never Discord DMs (owner decision, October 2026): players who opt in
// get them in their private alert thread instead (lib/discordTournaments.js), and notices about
// a tournament match (host link, joined, dispute) are skipped too.
// `tournamentMatchIds` (optional): a Set of tournament match IDs the caller built once, instead of
// a scan of every match for each notification (performance, October 2026). Same answer.
function dmWorthy(n, db = null, tournamentMatchIds = null) {
  if (n.type === 'tournament' || n.type === 'tournament_staff') return false;
  if (!DM_TYPES.has(String(n.type || '')) && !(n.type === 'security' && n.title === 'New sign-in')) return false;
  const matchId = (String(n.href || '').match(/^\/matches\/(mat_[a-f0-9]+)/) || [])[1];
  if (matchId && db && (tournamentMatchIds ? tournamentMatchIds().has(matchId) : (db.matches || []).some((m) => m.id === matchId && m.source === 'tournament'))) return false;
  return true;
}

function supportRequestForUser(db, requestId, user) {
  const request = db.supportRequests.find((r) => r.id === requestId);
  return request && require('./lib/support').websiteAccess(db, user, request) ? request : null;
}

function supportDiscordChannelId(request) {
  return String(request?.discordChannelId || request?.discordThreadId || '');
}

function supportBotView(db, request) {
  const user = db.users.find((u) => u.id === request.userId);
  return {
    id: request.id,
    guildId: request.guildId || DISCORD_GUILD_ID || null,
    discordUserId: request.discordUserId || user?.discordId || null,
    username: user?.username || request.discordUsername || 'Unknown',
    category: request.category,
    categoryLabel: request.categoryLabel,
    matchId: request.matchId || null,
    evidenceUrl: request.evidenceUrl || null,
    details: request.details || '',
    status: request.status || 'open',
    vip: require('./lib/shop').isVip(user),
    claimedByDiscordId: request.claimedByDiscordId || null,
    claimedAt: request.claimedAt || null,
    resolvedAt: request.resolvedAt || null,
    resolvedByDiscordId: request.resolvedByDiscordId || null,
    resolutionCategory: request.resolutionCategory || null,
    resolutionReason: request.resolutionReason || null,
    emergencyEscalatedAt: request.emergencyEscalatedAt || null,
    emergencyEscalatedByDiscordId: request.emergencyEscalatedByDiscordId || null,
    emergencyMisuseWarningAt: request.emergencyMisuseWarningAt || null,
    emergencyMisuseWarningByDiscordId: request.emergencyMisuseWarningByDiscordId || null,
    reopenRequest: request.reopenRequest || null,
    discordChannelId: supportDiscordChannelId(request) || null,
    discordStaffMessageId: request.discordStaffMessageId || null,
    group: require('./lib/support').ticketGroup(request.category),
    onHoldAt: request.onHoldAt || null,
    discordQueueChannelId: request.discordQueueChannelId || null,
    discordQueueMessageId: request.discordQueueMessageId || null,
    discordQueueVersion: Number(request.discordQueueVersion || 0),
    closesAt: require('./lib/support').unclaimedClosesAt(request) ? new Date(require('./lib/support').unclaimedClosesAt(request)).toISOString() : null,
    discordStateVersion: Number(request.discordStateVersion || 0),
    createdAt: request.createdAt
  };
}

// Discord actions that change website data are authorised here, from the TokenBlox account
// linked to that Discord ID and its website staff permissions. A Discord role (Staff WS, Mod WS,
// Manage Server …) never counts on its own; it only decides what the bot shows.
function botStaff(db, discordId, permission) {
  if (!/^\d{10,30}$/.test(String(discordId || ''))) return null;
  const u = (db.users || []).find((x) => x.discordId === String(discordId));
  // Blocked or suspended staff act through Discord no more than on the website.
  return u && !u.bannedAt && !appealHelpers.blockOf(u) && roles.can(db, u, permission) ? u : null;
}
const BOT_STAFF_ONLY = 'This needs a TokenBlox staff account with the Support permission, linked to this Discord account. Discord roles alone do not give website permissions.';
function createSupportMessage(request, data = {}) {
  request.messages = Array.isArray(request.messages) ? request.messages : [];
  const message = {
    id: id('smsg'),
    authorUserId: data.authorUserId || null,
    authorDiscordId: data.authorDiscordId || null,
    authorName: String(data.authorName || 'Unknown').slice(0, 80),
    authorRole: data.authorRole === 'staff' ? 'staff' : 'user',
    source: data.source === 'discord' ? 'discord' : 'website',
    kind: data.kind || 'message',
    content: String(data.content || '').trim().slice(0, 2000),
    attachments: Array.isArray(data.attachments) ? data.attachments.slice(0, 5) : [],
    createdAt: now(),
    discordDeliveredAt: data.discordDeliveredAt || null,
    ...(data.discordMessageId ? { discordMessageId: data.discordMessageId } : {})
  };
  request.messages.push(message);
  request.updatedAt = message.createdAt;
  return message;
}

// Simple in-memory limits per network address. Enough to stop scripted spam and guessing
// without getting in the way of normal play; TokenBlox Bot's authenticated API is exempt.
const rateBuckets = new Map();
const SHARED_ADDRESS_SCALE = 50; // guests behind one internal proxy address share 50x the budget
function rateLimitWait(key, limit, windowMs) {
  const nowMs = Date.now();
  let bucket = rateBuckets.get(key);
  if (!bucket || nowMs > bucket.resetAt) {
    bucket = { count: 0, resetAt: nowMs + windowMs };
    rateBuckets.set(key, bucket);
  }
  bucket.count++;
  // Hard cap: drop the oldest buckets instead of scanning the whole map on every request.
  while (rateBuckets.size > 50000) rateBuckets.delete(rateBuckets.keys().next().value);
  return bucket.count > limit ? Math.max(1, Math.ceil((bucket.resetAt - nowMs) / 1000)) : 0;
}
// What a player without a linked Roblox account may still do (lib/onboarding.js).
const ROBLOX_FREE_ACTIONS = onboarding.ROBLOX_FREE_ACTIONS;
// Minimum wait between repeats of one action by the same player: [path, ms, what they can do].
const ACTION_COOLDOWNS = [
  [/^\/support\/[^/]+\/(reopen-request|emergency)$/, 60000, 'do that again'],
  [/^\/support\/[^/]+\/(feedback|cancel)$/, 5000],
  [/^\/matches\/create$/, 2000, 'create another match'],
  [/^\/matches\/quick$/, 5000, 'use Quick Match again'],
  [/^\/matches\/code$/, 3000, 'try another code'],
  [/^\/matches\/[^/]+\/chat$/, 500, 'send another message'],
  [/^\/matches\/[^/]+\/join$/, 300, 'join again'],
  [/^\/support\/[^/]+\/reply$/, 300, 'send another reply'],
  [/^\/matches\/[^/]+\/sticker$/, 4000, 'send another sticker'],
  [/^\/matches\/[^/]+\/(cancel-before-start|cancel-vote|decline-challenge)$/, 4000],
  [/^\/matches\/[^/]+\/(report|evidence)$/, 5000, 'send that again'],
  [/^\/matches\/[^/]+\/(host-server|regenerate-code)$/, 5000],
  [/^\/matches\/[^/]+\/(no-show|here|ready|next|offer|rematch)$/, 2000],
  [/^\/matches\/presets\//, 2000],
  [/^\/players\/[^/]+\/marker$/, 3000],
  [/^\/wallet\/tip$/, 1000, 'send another tip'],
  [/^\/wallet\/token-request$/, 15000, 'request Tokens again'],
  [/^\/wallet\/redeem$/, 5000, 'redeem another code'],
  [/^\/shop\/(buy|vip|gift|sticker|tool)$/, 4000],
  [/^\/giveaways\/[^/]+\/enter$/, 3000],
  [/^\/teams\/create$/, 1000, 'create another team'],
  [/^\/teams\/[^/]+\/invite$/, 1000, 'send another invite'],
  [/^\/teams\/[^/]+\/(leave|remove|role|transfer|delete)$/, 3000],
  [/^\/teams\/invites\/[^/]+\/(accept|decline)$/, 2000],
  [/^\/tournaments\/[^/]+\/(join|withdraw|check-in|queue|leave-queue)$/, 4000],
  [/^\/settings\//, 3000, 'save again'],
  [/^\/profile\/customize$/, 3000, 'save again'],
  [/^\/connections\//, 3000],
  [/^\/onboarding/, 1000],
  [/^\/history\/clear$/, 30000],
  [/^\/notifications\//, 1000]
];
const actionCooldowns = new Map();
// The page tests click faster than any person; they may switch cooldowns off, never in production.
const COOLDOWNS_OFF_FOR_TESTS = process.env.NODE_ENV !== 'production' && process.env.PF_TEST_NO_COOLDOWNS === '1';
function sweepRateBuckets(nowMs = Date.now()) {
  for (const [k, b] of rateBuckets) if (nowMs > b.resetAt) rateBuckets.delete(k);
}

function isHttps(req) {
  if (process.env.NODE_ENV === 'production' || /^https:/i.test(process.env.PUBLIC_URL || '') || /^https:/i.test(DISCORD_REDIRECT_URI)) return true;
  const remote = security.normalizeIp(req.socket?.remoteAddress || '');
  return security.isPrivateAddress(remote) && String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
}

function securityHeaders(req, res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), serial=(), display-capture=(), interest-cohort=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');
  res.setHeader('Origin-Agent-Cluster', '?1');
  if (isHttps(req)) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
}

// Site files are kept in memory and read again only when they change on disk.
const STATIC_FILES = {
  '/styles.css': { file: path.join('public', 'styles.css'), type: 'text/css; charset=utf-8', cache: 'public,max-age=300' },
  '/app.js': { file: path.join('public', 'app.js'), type: 'text/javascript; charset=utf-8', cache: 'public,max-age=300' },
  '/brand/logo.png': { file: path.join('public', 'brand', 'logo.png'), type: 'image/png', cache: 'public,max-age=31536000,immutable' },
  // The same logo at 256 px (it is never shown larger than 80 px): 71 KB instead of 978 KB.
  '/brand/logo-256.png': { file: path.join('public', 'brand', 'logo-256.png'), type: 'image/png', cache: 'public,max-age=31536000,immutable' },
  // The logo at 144 px for the pages (shown at most 48 px wide, so 3x screens stay sharp): about
  // 13 KB instead of 71 KB. The 256 px PNG stays for outside links.
  '/brand/logo-144.webp': { file: path.join('public', 'brand', 'logo-144.webp'), type: 'image/webp', cache: 'public,max-age=31536000,immutable' },
  // Browsers and phones ask for these fixed addresses whatever the page links (they were 404s in
  // the Railway logs). Same logo; a day of caching, since the address never changes with it.
  '/favicon.ico': { file: path.join('public', 'brand', 'logo-256.png'), type: 'image/png', cache: 'public,max-age=86400' },
  '/apple-touch-icon.png': { file: path.join('public', 'brand', 'logo-256.png'), type: 'image/png', cache: 'public,max-age=86400' },
  '/apple-touch-icon-precomposed.png': { file: path.join('public', 'brand', 'logo-256.png'), type: 'image/png', cache: 'public,max-age=86400' }
};
// Text files are also kept gzip-compressed (made once per change). Pages link the stylesheet and
// the site script with ?v=N, which changes whenever the file does, so a versioned request may be
// cached for a year; every answer carries an ETag, so a browser that asks again gets a short 304.
// They are kept Brotli-compressed too, sent to browsers that accept br. Brotli at its best level
// takes about a second for the stylesheet, so it is made on the thread pool (never on a request)
// and gzip is sent until it is ready. The ETag is that of the uncompressed body for every
// encoding (Vary: Accept-Encoding), so a 304 answers any of them (performance, October 2026).
const COMPRESSIBLE = /^(text\/|application\/(javascript|json))/;
const staticCache = new Map();
const { stripCss } = require('./lib/cssStrip');
function staticEntry(file, asset, stat) {
  let hit = staticCache.get(file);
  if (!hit || hit.mtimeMs !== stat.mtimeMs) {
    let body = fs.readFileSync(file);
    // The stylesheet is sent without its comments and indentation; the file keeps them.
    if (/^text\/css/.test(asset.type)) body = Buffer.from(stripCss(body.toString('utf8')));
    const zlib = require('zlib');
    const gzip = COMPRESSIBLE.test(asset.type) ? zlib.gzipSync(body, { level: 9 }) : null;
    hit = { mtimeMs: stat.mtimeMs, body, gzip, br: null, etag: '"' + crypto.createHash('sha1').update(body).digest('base64url').slice(0, 20) + '"' };
    staticCache.set(file, hit);
    const made = hit;
    if (gzip) zlib.brotliCompress(body, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: body.length } }, (err, br) => { if (!err && br.length < gzip.length) made.br = br; });
  }
  return hit;
}
function serveStatic(req, res, asset) {
  const file = path.join(__dirname, asset.file);
  let stat;
  try { stat = fs.statSync(file); } catch { return send(res, 404, 'Not found'); }
  const hit = staticEntry(file, asset, stat);
  // The stylesheet and the site script are cached for a year only under the version made from
  // their content (lib/assets.js), which is what the pages link. Any other ?v= (an old or
  // hand-typed number) must be checked again each time, so a wrong copy can never be pinned in a
  // browser or at Cloudflare for a year (frontend audit, October 2026). Other files keep their rule.
  const [urlPath, query = ''] = String(req.url || '').split('?');
  const requested = (/(?:^|&)v=([\w-]+)/.exec(query) || [])[1];
  const assetVersion = require('./lib/assets').FILES[urlPath] ? require('./lib/assets').version(urlPath) : null;
  const cache = !requested ? asset.cache : assetVersion === null || requested === assetVersion ? 'public,max-age=31536000,immutable' : 'no-cache';
  const headers = { 'Content-Type': asset.type, 'Cache-Control': cache, ETag: hit.etag };
  if (hit.gzip) headers.Vary = 'Accept-Encoding';
  if (String(req.headers['if-none-match'] || '') === hit.etag) { res.writeHead(304, headers); return res.end(); }
  const accepts = String(req.headers['accept-encoding'] || '');
  const useBr = hit.br && /\bbr\b/.test(accepts);
  const useGzip = !useBr && hit.gzip && /\bgzip\b/.test(accepts);
  const body = useBr ? hit.br : useGzip ? hit.gzip : hit.body;
  if (useBr || useGzip) headers['Content-Encoding'] = useBr ? 'br' : 'gzip';
  headers['Content-Length'] = body.length;
  res.writeHead(200, headers);
  return res.end(req.method === 'HEAD' ? undefined : body);
}

// 429 answer. A guest's 429 is a strike against the address; enough of them block it for a
// while. A signed-in player over their own budget (`user`) only gets the 429: many players can
// share one address (a school, a LAN event, a mobile carrier), and one of them must never get
// the address blocked for the others.
function tooManyRequests(req, res, ip, wait, user = null) {
  const blockedNow = user ? false : security.strike(ip, 1);
  if (blockedNow) {
    try { const db = loadDb(); security.logEvent(db, { type: 'ip_blocked', severity: 'high', ip, userId: user?.id || null, detail: 'Blocked for 15 minutes after repeated rate-limit hits (' + req.method + ' ' + String(req.url || '').slice(0, 80) + ').' }); saveDb(db); } catch {}
  }
  const headers = { 'Retry-After': String(wait) };
  if (/json/i.test(String(req.headers.accept || ''))) return sendJson(res, 429, { message: 'Too many requests. Try again in ' + wait + ' seconds.' }, headers);
  return send(res, 429, views.errorPage({ status: 429 }), headers);
}

const monitor = { lagMs: 0, lastTick: Date.now(), errors: [], routes: new Map(), windowStart: Date.now(), alertedAt: new Map() };
// Response times per kind of page (ids replaced), in 5-minute windows, for slow-page alerts and
// the internal /healthz. Site files are left out.
function timingRoute(req) {
  const p = String(req.url || '/').split('?')[0];
  if (STATIC_FILES[p] || p.startsWith('/fonts/')) return null;
  // Same grouping as the per-player rate limit (ids and player names replaced).
  return req.method + ' ' + p.replace(/[a-z]{2,4}_[A-Za-z0-9]+/g, ':id').replace(/\/players\/[^/]+/, '/players/:name').slice(0, 80);
}
function recordTiming(req, ms) {
  const key = timingRoute(req);
  if (!key) return;
  if (!monitor.routes.has(key) && monitor.routes.size > 500) return;
  const r = monitor.routes.get(key) || { n: 0, slow: 0, max: 0, sum: 0 };
  r.n++; r.sum += ms; if (ms > r.max) r.max = ms; if (ms > 1000) r.slow++;
  monitor.routes.set(key, r);
}
function slowRoutes(limit = 3) {
  return [...monitor.routes].filter(([, r]) => r.slow).sort((a, b) => b[1].slow - a[1].slow).slice(0, limit).map(([k, r]) => ({ route: k, slow: r.slow, of: r.n, maxMs: Math.round(r.max) }));
}
// One alert per kind every 15 minutes at most.
function alertOnce(db, type, severity, detail, nowMs = Date.now()) {
  if (nowMs - (monitor.alertedAt.get(type) || 0) < 15 * 60000) return false;
  monitor.alertedAt.set(type, nowMs);
  security.logEvent(db, { type, severity, detail });
  return true;
}

async function handler(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = safePath(url.pathname);

  // Browser security basics for every response (the CSP itself is added by send()).
  res.cspNonce = csp.newNonce();
  securityHeaders(req, res);

  // A HEAD request (uptime monitors, link checkers) gets the headers a GET would get, without the
  // body: Node drops the body of a HEAD response by itself. Before, every page answered HEAD with
  // 404 (status audit, October 2026). HEAD is a safe method, like GET, for every check below.
  if (req.method === 'HEAD') req.method = 'GET';

  // Site files come first and do not count against the request budgets below.
  const asset = STATIC_FILES[pathname];
  if ((req.method === 'GET' || req.method === 'HEAD') && asset) return serveStatic(req, res, asset);
  if ((req.method === 'GET' || req.method === 'HEAD') && pathname.startsWith('/fonts/')) {
    const name = path.basename(pathname);
    if (!/^[a-z0-9-]+\.woff2$/.test(name)) return send(res, 404, 'Not found');
    return serveStatic(req, res, { file: path.join('public', 'fonts', name), type: 'font/woff2', cache: 'public,max-age=31536000,immutable' });
  }
  if (req.method === 'GET' && pathname === '/robots.txt') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public,max-age=3600' });
    return res.end('User-agent: *\nDisallow: /admin\nDisallow: /api/\nDisallow: /auth/\nDisallow: /support-files/\n');
  }
  if ((req.method === 'GET' || req.method === 'HEAD') && pathname === '/healthz') {
    // Details only for the platform's own checks: the visitor's real address (through the trusted
    // proxy, security.clientIp) is internal. Behind Railway every socket is internal, so the
    // socket address alone would show the details to everyone.
    const visitor = security.clientIp(req);
    const fromInside = Boolean(visitor) && security.isPrivateAddress(visitor) && !req.headers['x-forwarded-for'] && !req.headers['cf-connecting-ip'];
    return sendJson(res, 200, fromInside ? { ok: true, uptimeSeconds: Math.round(process.uptime()), lagMs: monitor.lagMs, queued: security.queueLength(), inFlight, admitted: postsAdmitted, abandoned: abandonedPosts, stoppedActions: security.abandonedCount(), actionMs: Math.round(actionMsAvg), rssMb: Math.round(process.memoryUsage().rss / 1048576), saves: require('./lib/store').saveStats(), groupCommit: require('./lib/store').gcState(), slowRoutes: slowRoutes(5) } : { ok: true });
  }

  // Hover prefetch (lib/prefetch.js): only read-only pages may be loaded ahead of a click. Refused
  // with 412: the browser drops any prefetch that is not a 2xx, and a 503 here counted as a server
  // error in the Railway figures although nothing was wrong (status audit, October 2026).
  if (prefetch.isPrefetch(req) && (req.method !== 'GET' || !prefetch.allowed(pathname, url.searchParams))) {
    res.writeHead(412, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end('Not available ahead of a click.');
  }

  // Request budgets. TokenBlox Bot's authenticated API is exempt.
  // - A signed-in player (a valid, live session; looked up without renewing it) always has their
  //   own budget, whatever the address: many players can share one public address (a school, a
  //   LAN event, a mobile carrier). Going over it is a 429 for that player only, never a strike
  //   against the address.
  // - Guests have a budget per address. Going over it repeatedly blocks the address for a while
  //   (lib/security.js strikes). An internal address (Railway's proxy, or Cloudflare without the
  //   edge header) is shared by every visitor, so guests there share a much larger budget.
  const limitIp = clientIp(req) || 'unknown';
  if (!pathname.startsWith('/api/bot/')) {
    const limitUser = currentUser(req, loadDb()).user;
    let key = security.networkKey(limitIp), scale = 1;
    if (limitUser) key = 'usr:' + limitUser.id;
    else if (limitIp === 'unknown' || security.isPrivateAddress(limitIp)) { key = 'shared:' + limitIp; scale = SHARED_ADDRESS_SCALE; }
    const wait = pathname.startsWith('/auth/discord') ? rateLimitWait('auth:' + key, 20 * scale, 60000)
      : req.method === 'POST' ? rateLimitWait('post:' + key, 120 * scale, 60000)
      : rateLimitWait('get:' + key, 600 * scale, 60000);
    if (wait) return tooManyRequests(req, res, limitIp, wait, limitUser);
  }

  let db = loadDb();
  const requestIp = clientIp(req);
  const preAuth = currentUser(req, db);

  // Preview as role is read-only: nothing that could change something runs while it is on
  // (lib/rolePreview.js), whatever the role being previewed could do.
  if (preAuth.preview && rolePreview.refused(req.method, pathname)) {
    if (pathname.startsWith('/api/') || /json/.test(String(req.headers.accept || ''))) return sendJson(res, 403, { message: 'Preview as role is read-only. Exit the preview to do this.' });
    return send(res, 403, views.errorPage({ status: 403, user: preAuth.user, title: 'Preview is read-only', message: 'You are previewing the site as ' + roles.ROLE_LABELS[preAuth.session.previewRole] + '. Nothing can be changed, sent or linked from a preview. Exit the preview to act as yourself.', actions: '<form method="post" action="/admin/preview/exit"><button class="button primary" type="submit">Exit preview</button></form>' }));
  }
  // Start and end a preview (owner only; the real account is checked, not the stand-in).
  if (req.method === 'POST' && (pathname === '/admin/preview' || pathname === '/admin/preview/exit')) {
    const found = findSession(db, parseCookies(req).pf_session);
    if (!found) return redirect(res, '/login');
    const body = await parseBody(req);
    if (pathname === '/admin/preview/exit') { rolePreview.stop(db, found.session, found.user); saveDb(db); return redirect(res, '/admin/roles?msg=' + encodeURIComponent('Preview ended. You are seeing TokenBlox as yourself again.')); }
    if (!roles.isOwner(found.user)) return send(res, 403, views.errorPage({ status: 403, user: found.user, title: 'Owner only', message: 'Only the owner can preview a role.' }));
    const r = rolePreview.start(db, found.session, found.user, String(body.role || ''));
    if (r.error) return redirect(res, '/admin/roles?msg=' + encodeURIComponent(r.error));
    saveDb(db);
    return redirect(res, '/admin');
  }

  // Country restrictions (lib/countries.js): a country where the website is blocked still
  // reaches sign-in, legal pages, support and the wallet (withdrawals and refunds owed).
  if (!countries.siteAllowedPath(pathname) && !(preAuth.user && preAuth.user.isAdmin)) {
    const siteBlock = countries.blockMessage(db, req, preAuth.user, 'site');
    if (siteBlock) return send(res, 451, views.errorPage({ status: 451, user: preAuth.user, title: 'Not available in your country', message: siteBlock + ' Your account, balances and any withdrawals you are owed are kept; support can help.', actions: '<a class="button primary" href="/support">Support</a>' }));
  }

  if (pathname.startsWith('/api/bot/')) {
    if (!botApiAuthorized(req)) {
      if (BOT_API_KEY) {
        security.strike(requestIp, 3);
        // Says whether the key was missing (TokenBlox Bot always sends one) or wrong, and which
        // program sent it, so a stray test request can be told apart from a bot with an old key.
        const keyState = String(req.headers.authorization || '').startsWith('Bearer ') ? 'had a wrong key' : 'had no key';
        const agent = cleanText(req.headers['user-agent'] || 'none', 60);
        security.logEvent(db, { type: 'bot_api_auth_failed', severity: 'high', ip: requestIp, detail: 'A request to the TokenBlox Bot API ' + keyState + ' (' + req.method + ' ' + pathname.slice(0, 80) + ', client: ' + agent + ').' });
        saveDb(db);
      }
      const wait = rateLimitWait('botfail:' + requestIp, 10, 60000);
      if (wait) return sendJson(res, 429, { message: 'Too many requests.' }, { 'Retry-After': String(wait) });
      return sendJson(res, BOT_API_KEY ? 401 : 503, { message: BOT_API_KEY ? 'Unauthorized.' : 'Bot API is not configured.' });
    }

    const botSupportAttachment = pathname.match(/^\/api\/bot\/support-attachments\/(att_[a-f0-9]+)$/);
    if (req.method === 'GET' && botSupportAttachment) {
      let found = null;
      for (const request of db.supportRequests || []) {
        for (const message of request.messages || []) {
          const attachment = (message.attachments || []).find((a) => a.id === botSupportAttachment[1] && a.storageName);
          if (attachment) { found = attachment; break; }
        }
        if (found) break;
      }
      if (!found) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Attachment not found.');
        return;
      }
      const file = path.join(DATA_DIR, 'uploads', path.basename(found.storageName));
      if (!fs.existsSync(file)) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Attachment not found.');
        return;
      }
      res.writeHead(200, security.attachmentHeaders(found, fs.statSync(file).size));
      fs.createReadStream(file).pipe(res);
      return;
    }

    if (req.method === 'GET' && pathname === '/api/bot/me') {
      const discordId = String(url.searchParams.get('discordId') || '');
      const user = db.users.find((u) => u.discordId === discordId && !u.bannedAt);
      if (!user) return sendJson(res, 404, { message: 'Discord account is not linked to a TokenBlox profile yet.' });
      const stats = userStats(db, user.id);
      return sendJson(res, 200, {
        username: user.username,
        balanceCents: balanceOf(db, user.id),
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
      // One index of every player's matches and ledger entries, not a scan per player (performance, October 2026).
      const idx = require('./lib/store').statsIndex(db);
      const stats = userStats(db, user.id, idx);
      const ranked = db.users.filter((u) => !u.isAdmin && !u.leaderboardHiddenAt && !u.profileHiddenAt && !u.bannedAt)
        .map((u) => ({ u, s: userStats(db, u.id, idx) }))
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
      const idx = require('./lib/store').statsIndex(db); // one index, not a scan per player (performance, October 2026)
      const rows = db.users.filter((u) => !u.isAdmin && !u.leaderboardHiddenAt && !u.profileHiddenAt && !u.bannedAt)
        .map((u) => ({ u, s: userStats(db, u.id, idx) }));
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
      // Only public open matches; names stay hidden until a match starts (lib/identity.js).
      let matches = db.matches.filter((m) => m.status === 'waiting' && m.visibility !== 'private' && !m.invitedUserId);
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
          creator: db.users.find((u) => u.id === m.creatorId) ? { username: identity.hiddenMatch(db, m) ? 'Hidden player' : db.users.find((u) => u.id === m.creatorId).username } : null,
          joiner: db.users.find((u) => u.id === m.joinerId) ? { username: identity.hiddenMatch(db, m) ? 'Hidden player' : db.users.find((u) => u.id === m.joinerId).username } : null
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
        creator: creator ? { username: identity.hiddenMatch(db, m) ? 'Hidden player' : creator.username } : null,
        joiner: joiner ? { username: identity.hiddenMatch(db, m) ? 'Hidden player' : joiner.username } : null
      });
    }

    if (req.method === 'GET' && pathname === '/api/bot/tournaments') {
      return sendJson(res, 200, {
        tournaments: db.tournaments.filter((t) => !t.deletedAt).slice().reverse().slice(0, 25).map((t) => ({
          id: t.id,
          title: t.title,
          mode: t.mode,
          region: t.region,
          maxPlayers: t.maxPlayers,
          // Entries (a team counts once in 2v2), the same count as the website (tournament review, October 2026).
          joined: Array.isArray(t.entrants) ? t.entrants.filter((e) => !['withdrawn', 'no_show'].includes(String(e.status))).length : Array.isArray(t.playerIds) ? t.playerIds.length : 0,
          prizeCents: t.prizeCents,
          prizeType: t.prizeType === 'bonus' ? 'bonus' : 'tokens',
          status: t.status
        }))
      });
    }

    if (req.method === 'POST' && pathname === '/api/bot/support/create') {
      const supportLib = require('./lib/support');
      const body = await parseJsonBody(req);
      const discordId = String(body.discordId || '').trim();
      const discordUsername = cleanText(body.discordUsername || 'player', 80) || 'player';
      const category = String(body.category || '');
      const details = String(body.details || '').trim();
      const evidenceUrl = String(body.evidenceUrl || '').trim();
      const rawMatchLink = String(body.matchLink || '').trim();
      const categoryInfo = SUPPORT_CATEGORIES[category];
      // TokenBlox Bot sends the Discord interaction ID: a retried request returns the same ticket.
      const requestKey = /^[A-Za-z0-9:_-]{6,100}$/.test(String(body.requestKey || '')) ? String(body.requestKey) : null;

      if (!discordId || !/^\d{10,30}$/.test(discordId)) return sendJson(res, 400, { message: 'Valid Discord user ID required.' });
      if (requestKey) {
        const again = db.supportRequests.find((r) => r.requestKey === requestKey && r.discordUserId === discordId);
        if (again) return sendJson(res, 200, { request: { id: again.id, categoryLabel: again.categoryLabel, status: again.status }, repeated: true });
      }
      if (!categoryInfo) return sendJson(res, 400, { message: 'Unknown support category.' });
      if (details.length < 2 || details.length > 3500) return sendJson(res, 400, { message: 'Support details are invalid.' });
      if (evidenceUrl && !validStreamableUrl(evidenceUrl)) return sendJson(res, 400, { message: 'Evidence must be a Streamable link.' });

      // Every ticket is synced with the website (staff queue, replies, files, status). Match
      // tickets also need the link and the account to check out: a link to a TokenBlox match on
      // this site, from the Discord account a player of that match signs in with. No other type
      // needs a match link or a website account; no website account is ever made here.
      const needsMatch = supportLib.matchCategory(category);
      const MATCH_HELP = 'Paste the link of a TokenBlox match you played (https://tokenblox.site/matches/mat_…), from the Discord account you sign in to TokenBlox with.';
      const user = db.users.find((u) => u.discordId === discordId) || null;
      if (user?.bannedAt) return sendJson(res, 403, { message: 'TokenBlox access is restricted for this user.' });
      let match = null;
      if (needsMatch) {
        const matchId = supportLib.siteMatchId(rawMatchLink);
        if (!matchId) return sendJson(res, 400, { message: 'This ticket type needs a TokenBlox match link. ' + MATCH_HELP });
        match = db.matches.find((m) => m.id === matchId);
        if (!match) return sendJson(res, 404, { message: 'That TokenBlox match does not exist. ' + MATCH_HELP });
        if (!user) return sendJson(res, 403, { message: 'This Discord account is not linked to a TokenBlox account. Sign in at TokenBlox with this Discord account first. ' + MATCH_HELP });
        if (!v9._test.matchPlayerIds(match).includes(user.id) && !user.isAdmin) return sendJson(res, 403, { message: 'Your TokenBlox account did not play in that match. ' + MATCH_HELP });
      } else if (rawMatchLink && user) {
        // An optional match link on another category (a bug, a general question) is kept only when
        // it is a match this player played; otherwise it is left out and never blocks the ticket.
        const optional = db.matches.find((m) => m.id === supportLib.siteMatchId(rawMatchLink));
        if (optional && (v9._test.matchPlayerIds(optional).includes(user.id) || user.isAdmin)) match = optional;
      }
      {
        // One open ticket at a time per person (website or Discord); a new one 15 seconds after the last one closed.
        const mine = (r) => r.discordUserId === discordId || Boolean(user && r.userId === user.id);
        if (db.supportRequests.some((r) => mine(r) && ['open', 'escalated'].includes(String(r.status || '')))) return sendJson(res, 429, { message: 'You already have an open ticket. Use that one, or wait until it is closed.' });
        const lastClosed = db.supportRequests.filter((r) => mine(r) && r.resolvedAt).reduce((m, r) => Math.max(m, Date.parse(r.resolvedAt) || 0), 0);
        if (Date.now() - lastClosed < 15000) return sendJson(res, 429, { message: 'Please wait ' + Math.ceil((15000 - (Date.now() - lastClosed)) / 1000) + ' seconds after your last ticket closed.' });
      }

      const request = {
        id: id('sup'),
        userId: user ? user.id : null,
        requestKey,
        discordUserId: discordId,
        discordUsername,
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
        authorUserId: user ? user.id : null,
        authorDiscordId: discordId,
        authorName: discordUsername,
        authorRole: 'user',
        source: 'discord',
        kind: 'initial',
        content: details,
        discordDeliveredAt: now()
      });
      db.supportRequests.push(request);
      for (const admin of roles.staffWith(db, 'support')) notify(db, admin.id, 'ticket_new', 'New support ticket', request.categoryLabel + ' · ' + supportLib.requesterLabel(db, request) + ' · from Discord', '/support/' + request.id);
      audit(db, { actorDiscordId: discordId, action: 'support_created', targetType: 'support', targetId: request.id, after: { category, matchId: request.matchId, source: 'discord', websiteAccount: Boolean(user) } });
      saveDb(db);
      return sendJson(res, 201, { request: { id: request.id, categoryLabel: request.categoryLabel, status: request.status } });
    }

    if (req.method === 'GET' && pathname === '/api/bot/support/outbox') {
      runtime.markBotPoll();
      // Private rooms are made only once a staff member claimed the ticket (or it was escalated).
      // Unclaimed tickets wait as a card in their group's queue room instead.
      const supportLib = require('./lib/support');
      const tickets = db.supportRequests
        .filter((r) => ['open', 'escalated'].includes(String(r.status || 'open')) && !supportDiscordChannelId(r) && (r.claimedByDiscordId || String(r.status) === 'escalated'))
        .map((r) => supportBotView(db, r))
        .sort((a, b) => Number(b.vip) - Number(a.vip)) // VIP priority support: their rooms are made first
        .slice(0, 20);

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
                attachments: Array.isArray(message.attachments) ? message.attachments : [],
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
      // Reopen requests decided on the website: their Discord review card is marked as decided.
      const reopenReviewUpdates = db.supportRequests
        .filter((request) => request.reopenRequest && request.reopenRequest.status !== 'pending' && request.reopenRequest.discordReviewMessageId && !request.reopenRequest.discordReviewClosedAt)
        .slice(0, 50)
        .map((request) => ({ request: supportBotView(db, request), decision: request.reopenRequest.status, note: request.reopenRequest.decisionNote || '', reviewer: supportLib.staffNameForDiscordId(db, request.reopenRequest.reviewedByDiscordId) || 'staff' }));

      const queue = db.supportRequests
        .filter((r) => supportLib.inQueue(r) && !r.discordQueueMessageId)
        .map((r) => supportBotView(db, r))
        .sort((a, b) => Number(b.vip) - Number(a.vip))
        .slice(0, 20);
      // Queue cards to change: removed once the ticket is claimed or closed, edited on hold changes.
      const queueUpdates = db.supportRequests
        .filter((r) => r.discordQueueMessageId && (!supportLib.inQueue(r) || Number(r.discordQueueVersion || 0) > Number(r.discordQueueDelivered || 0)))
        .slice(0, 50)
        .map((r) => ({ version: Number(r.discordQueueVersion || 0), remove: !supportLib.inQueue(r), request: supportBotView(db, r) }));

      // Discord announcements ride on this same poll, so the integration adds no new polling loop.
      // A problem in the Discord part never stops support ticket sync.
      let discordBox = { mode: 'off', posts: [], edits: [] };
      try { discordBox = discordSync.outbox(db); if (discordBox.changed) saveDb(db); } catch (err) { console.error('[discord outbox]', err?.message || err); }
      const { changed: _discordChanged, ...discordOut } = discordBox;
      return sendJson(res, 200, { tickets, queue, queueUpdates, messages: messages.slice(0, 50), updates, reopenRequests, reopenReviewUpdates, discord: discordOut });
    }

    // ---- Discord giveaway / tournament announcements and buttons (lib/discord.js) ----
    if (req.method === 'GET' && pathname === '/api/bot/discord/outbox') {
      const box = discordSync.outbox(db);
      if (box.changed) saveDb(db);
      const { changed: _changed, ...out } = box;
      return sendJson(res, 200, out);
    }
    const discordAnnounce = pathname.match(/^\/api\/bot\/discord\/announce\/(giveaway|tournament)\/((?:gvw|trn)_[a-f0-9]+)\/(link|edited|missing|failed)$/);
    if (req.method === 'POST' && discordAnnounce) {
      const body = await parseJsonBody(req);
      const [, kind, itemId, step] = discordAnnounce;
      const result = step === 'link' ? discordSync.linked(db, kind, itemId, body) : step === 'edited' ? discordSync.edited(db, kind, itemId, body) : step === 'missing' ? discordSync.missing(db, kind, itemId, body) : discordSync.failed(db, kind, itemId, body);
      if (result.ok) saveDb(db);
      return sendJson(res, result.status || 200, result);
    }
    // Private alert threads and alerts: the bot reports what happened in Discord.
    const discordThread = pathname.match(/^\/api\/bot\/discord\/threads\/(usr_[a-z0-9_]+)\/(created|failed|deleted)$/);
    if (req.method === 'POST' && discordThread) {
      const body = await parseJsonBody(req), dt = require('./lib/discordTournaments');
      const result = discordThread[2] === 'created' ? dt.threadCreated(db, discordThread[1], body) : discordThread[2] === 'failed' ? dt.threadFailed(db, discordThread[1], body) : dt.threadDeleted(db, discordThread[1], body);
      if (result.ok) saveDb(db);
      return sendJson(res, result.status || 200, result);
    }
    const discordAlert = pathname.match(/^\/api\/bot\/discord\/alerts\/(dal_[a-f0-9]+)\/(sent|failed|deleted)$/);
    if (req.method === 'POST' && discordAlert) {
      const body = await parseJsonBody(req), dt = require('./lib/discordTournaments');
      const result = discordAlert[2] === 'sent' ? dt.alertSent(db, discordAlert[1], body) : discordAlert[2] === 'failed' ? dt.alertFailed(db, discordAlert[1], body) : dt.alertDeleted(db, discordAlert[1]);
      if (result.ok) saveDb(db);
      return sendJson(res, result.status || 200, result);
    }
    if (req.method === 'POST' && pathname === '/api/bot/discord/interact') {
      const body = await parseJsonBody(req);
      const wait = rateLimitWait('discord-press:' + String(body.discordId || ''), 20, 10000);
      if (wait) return sendJson(res, 200, { reply: discordSync.reply('Slow down', ['You pressed buttons very quickly. Try again in a few seconds.']) });
      const out = discordSync.interact(db, body);
      if (out.changed) saveDb(db);
      return sendJson(res, out.status, out.body);
    }

    // Queue cards: where the bot posted a ticket's card, and when it changed or removed it.
    const queueLink = pathname.match(/^\/api\/bot\/support\/(sup_[a-f0-9]+)\/queue-(link|done)$/);
    if (req.method === 'POST' && queueLink) {
      const request = db.supportRequests.find((r) => r.id === queueLink[1]);
      if (!request) return sendJson(res, 404, { message: 'Support request not found.' });
      const body = await parseJsonBody(req);
      if (queueLink[2] === 'link') {
        const channelId = String(body.channelId || ''), messageId = String(body.messageId || '');
        if (!/^\d{10,30}$/.test(channelId) || !/^\d{10,30}$/.test(messageId)) return sendJson(res, 400, { message: 'Valid channel and message IDs required.' });
        request.discordQueueChannelId = channelId; request.discordQueueMessageId = messageId;
        request.discordQueueDelivered = Number(request.discordQueueVersion || 0);
      } else {
        if (body.removed) { request.discordQueueChannelId = null; request.discordQueueMessageId = null; }
        request.discordQueueDelivered = Math.max(Number(request.discordQueueDelivered || 0), Number(body.version || 0));
      }
      saveDb(db);
      return sendJson(res, 200, { ok: true });
    }
    const byId = pathname.match(/^\/api\/bot\/support\/by-id\/(sup_[a-f0-9]+)$/);
    if (req.method === 'GET' && byId) {
      const request = db.supportRequests.find((r) => r.id === byId[1]);
      if (!request) return sendJson(res, 404, { message: 'Support request not found.' });
      return sendJson(res, 200, { request: supportBotView(db, request) });
    }
    // Staff in Discord: put a queued ticket on hold (or remove the hold), or close it without claiming.
    const queueAction = pathname.match(/^\/api\/bot\/support\/(sup_[a-f0-9]+)\/(hold|close-unclaimed)$/);
    if (req.method === 'POST' && queueAction) {
      const request = db.supportRequests.find((r) => r.id === queueAction[1]);
      if (!request) return sendJson(res, 404, { message: 'Support request not found.' });
      const body = await parseJsonBody(req);
      const discordId = String(body.discordId || '').trim();
      if (!/^\d{10,30}$/.test(discordId)) return sendJson(res, 400, { message: 'Valid Discord user ID required.' });
      const staffUser = db.users.find((u) => u.discordId === discordId);
      if (!roles.can(db, staffUser, 'ticket_tools')) return sendJson(res, 403, { message: 'You need the Ticket queue tools permission on TokenBlox to do this.' });
      const who = { actorUserId: staffUser?.id || null, actorDiscordId: discordId, actorName: staffUser ? '@' + staffUser.username : 'Discord staff' };
      const result = queueAction[2] === 'hold' ? v9.holdTicket(db, request, { ...who, hold: body.hold !== false }) : v9.closeUnclaimedTicket(db, request, { ...who, reason: body.reason });
      if (result.error) return sendJson(res, 409, { message: result.error });
      saveDb(db);
      return sendJson(res, 200, { request: supportBotView(db, request) });
    }

    const linkSupport = pathname.match(/^\/api\/bot\/support\/(sup_[a-f0-9]+)\/link$/);
    if (req.method === 'POST' && linkSupport) {
      const request = db.supportRequests.find((r) => r.id === linkSupport[1]);
      if (!request) return sendJson(res, 404, { message: 'Support request not found.' });
      const body = await parseJsonBody(req);
      const channelId = String(body.channelId || body.threadId || '');
      if (!/^\d{10,30}$/.test(channelId)) return sendJson(res, 400, { message: 'Valid Discord support channel ID required.' });
      request.discordChannelId = channelId;
      request.discordStaffMessageId = /^\d{10,30}$/.test(String(body.staffMessageId || '')) ? String(body.staffMessageId) : '';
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
      // TokenBlox Bot sends the Discord message id and retries when the website was busy or
      // restarting, so the same Discord message is stored once, however often it arrives.
      const discordMessageId = /^\d{10,30}$/.test(String(body.discordMessageId || '')) ? String(body.discordMessageId) : null;
      const already = discordMessageId && (request.messages || []).find((m) => m.discordMessageId === discordMessageId);
      if (already) return sendJson(res, 200, { message: { id: already.id }, duplicate: true });
      const content = String(body.content || '').trim();
      // Only Discord's own file hosts, so staff browsers never load images from anywhere else.
      const attachments = Array.isArray(body.attachments) ? body.attachments.filter((a) => a && typeof a === 'object').slice(0, 5).map((a) => ({
        id: id('att'),
        discordRef: /^[A-Za-z0-9_-]{1,40}$/.test(String(a.id || '')) ? String(a.id) : null,
        name: cleanText(a.name || 'Discord attachment', 120),
        mime: String(a.mime || '').replace(/[^a-z0-9.+\/-]/gi, '').slice(0, 120),
        size: Number.isFinite(Number(a.size)) ? Math.max(0, Math.round(Number(a.size))) : 0,
        kind: String(a.mime || '').startsWith('image/') ? 'image' : 'file',
        url: String(a.url || '').slice(0, 2000),
        source: 'discord'
      })).filter((a) => /^https:\/\/(cdn\.discordapp\.com|media\.discordapp\.net)\//i.test(a.url)) : [];
      if ((!content && !attachments.length) || content.length > 2000) return sendJson(res, 400, { message: 'Message must contain text or an attachment, with text limited to 2000 characters.' });
      // Labelled "staff" only for website staff with Support; the ticket owner is the player;
      // anyone else in the Discord room is stored as a non-staff message (no "staff replied").
      const authorDiscordId = /^\d{10,30}$/.test(String(body.authorDiscordId || '')) ? String(body.authorDiscordId) : '';
      const authorStaff = botStaff(db, authorDiscordId, 'support');
      const authorIsOwner = Boolean(authorDiscordId && authorDiscordId === String(request.discordUserId || ''));
      const verifiedStaff = Boolean(authorStaff && !authorIsOwner);
      const message = createSupportMessage(request, {
        authorUserId: authorStaff?.id || null,
        authorDiscordId,
        authorName: (cleanText(body.authorName || (verifiedStaff ? 'Staff' : 'Discord member'), 80) || 'Staff') + (!verifiedStaff && !authorIsOwner ? ' (not TokenBlox staff)' : ''),
        authorRole: verifiedStaff ? 'staff' : 'user',
        source: 'discord',
        content,
        attachments,
        discordDeliveredAt: now(),
        discordMessageId
      });
      if (!verifiedStaff && !authorIsOwner) {
        // Not staff and not the player: kept in the transcript, nobody is told staff replied.
      } else if (message.authorRole === 'staff') {
        notify(db, request.userId, 'ticket_reply', 'New support reply', (message.authorName || 'Staff') + ' replied to ' + request.id + '.', '/support/' + request.id);
      } else {
        for (const admin of roles.staffWith(db, 'support')) notify(db, admin.id, 'ticket_reply', 'Player replied to support', '@' + (message.authorName || 'Player') + ' replied to ' + request.id + '.', '/support/' + request.id);
      }
      audit(db, { actorUserId: authorStaff?.id || null, actorDiscordId: message.authorDiscordId || null, action: 'support_discord_message', targetType: 'support', targetId: request.id, meta: { authorRole: message.authorRole, verifiedStaff, attachmentCount: attachments.length } });
      saveDb(db);
      return sendJson(res, 201, { message: { id: message.id } });
    }

    // Important notifications TokenBlox Bot should also send as a Discord DM. Only recent ones
    // are offered, so a bot that was offline does not flood players with old news.
    if (req.method === 'GET' && pathname === '/api/bot/notifications/outbox') {
      const since = Date.now() - 30 * 60000;
      const items = [];
      // Notifications are added in time order, so only the newest end is read (from a minute
      // before the window, in case the clock was adjusted), oldest first as before.
      const list = db.notifications || [];
      let from = list.length;
      while (from > 0 && Date.parse(list[from - 1].createdAt || 0) >= since - 60000) from--;
      let tournamentIds = null;
      const tournamentMatchIds = () => tournamentIds || (tournamentIds = new Set((db.matches || []).filter((m) => m.source === 'tournament').map((m) => m.id)));
      for (let i = from; i < list.length; i++) {
        const n = list[i];
        if (items.length >= 25) break;
        if (n.dmDeliveredAt || n.dmFailedAt || Date.parse(n.createdAt || 0) < since || !dmWorthy(n, db, tournamentMatchIds)) continue;
        const u = userById(db, n.userId);
        if (!u?.discordId || u.bannedAt || u.notificationPreferences?.discordDms === false) continue;
        items.push({ id: n.id, discordUserId: u.discordId, title: n.title, message: n.message || '', href: n.href || '/notifications' });
      }
      return sendJson(res, 200, { notifications: items });
    }

    // Discord usernames update by themselves: the bot asks which accounts have not been
    // checked for a while, looks them up on Discord and reports the current names.
    if (req.method === 'GET' && pathname === '/api/bot/users/discord-sync') {
      const staleBefore = Date.now() - 6 * 3600000;
      // Accounts whose personal details were removed (privacy request) are never synced again.
      const users = (db.users || []).filter((u) => u.discordId && !u.bannedAt && !u.personalDataRemovedAt && Date.parse(u.discordSyncedAt || 0) < staleBefore)
        .sort((a, b) => Date.parse(a.discordSyncedAt || 0) - Date.parse(b.discordSyncedAt || 0)).slice(0, 40)
        .map((u) => ({ discordId: u.discordId, username: u.discordUsername || null }));
      return sendJson(res, 200, { users });
    }
    if (req.method === 'POST' && pathname === '/api/bot/users/discord-sync') {
      const body = await parseJsonBody(req);
      let changed = 0;
      for (const item of Array.isArray(body.users) ? body.users.slice(0, 100) : []) {
        const u = db.users.find((x) => x.discordId && x.discordId === String(item.discordId || ''));
        if (!u || u.personalDataRemovedAt) continue;
        u.discordSyncedAt = now();
        const name = cleanText(item.username || '', 40);
        if (name && name !== u.discordUsername) { u.discordUsername = name; changed++; }
        if (item.globalName !== undefined) u.discordGlobalName = item.globalName ? cleanText(item.globalName, 40) || null : null;
        if (item.avatar !== undefined) u.discordAvatar = /^(a_)?[0-9a-f]{32}$/.test(String(item.avatar || '')) ? String(item.avatar) : null;
      }
      saveDb(db);
      return sendJson(res, 200, { ok: true, changed });
    }

    const dmResult = pathname.match(/^\/api\/bot\/notifications\/(ntf_[a-f0-9]+)\/dm$/);
    if (req.method === 'POST' && dmResult) {
      const n = (db.notifications || []).find((x) => x.id === dmResult[1]);
      if (!n) return sendJson(res, 404, { message: 'Notification not found.' });
      const body = await parseJsonBody(req);
      if (body.ok === false) { n.dmFailedAt = now(); n.dmFailReason = String(body.reason || '').slice(0, 120); } else n.dmDeliveredAt = now();
      saveDb(db);
      return sendJson(res, 200, { ok: true });
    }

    // TokenBlox Bot reports a linked ticket room that Discord says no longer exists (deleted by
    // hand, or a link that was saved after the bot had already cleaned the room up). Clearing
    // the link puts an open ticket back in the outbox so a fresh room is created, and the
    // website replies that never arrived are delivered into it.
    const missingRoom = pathname.match(/^\/api\/bot\/support\/(sup_[a-f0-9]+)\/channel-missing$/);
    if (req.method === 'POST' && missingRoom) {
      const request = db.supportRequests.find((r) => r.id === missingRoom[1]);
      if (!request) return sendJson(res, 404, { message: 'Support request not found.' });
      const body = await parseJsonBody(req);
      const channelId = String(body.channelId || '');
      if (!channelId || supportDiscordChannelId(request) !== channelId) return sendJson(res, 200, { ok: true, unchanged: true });
      request.discordChannelId = null;
      request.discordThreadId = null;
      request.discordStaffMessageId = null;
      request.discordStateDeliveredVersion = Number(request.discordStateVersion || 0);
      request.discordRoomMissingAt = now();
      runtime.botHealth.lastMissingRoomAt = now();
      if (['open', 'escalated'].includes(String(request.status || ''))) {
        createSupportMessage(request, { authorName: 'TokenBlox', authorRole: 'staff', kind: 'system', content: 'The Discord room for this ticket was missing. A new private room is being created; replies continue to sync.', discordDeliveredAt: now() });
      }
      audit(db, { action: 'support_discord_room_missing', targetType: 'support', targetId: request.id, before: { channelId } });
      saveDb(db);
      return sendJson(res, 200, { ok: true, relinkPending: ['open', 'escalated'].includes(String(request.status || '')) });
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
      const takeover = body.takeover === true;
      if (!/^\d{10,30}$/.test(discordId)) return sendJson(res, 400, { message: 'Valid Discord user ID required.' });
      const claimer = botStaff(db, discordId, 'support');
      if (!claimer) return sendJson(res, 403, { message: BOT_STAFF_ONLY });
      const previousClaim = request.claimedByDiscordId || null;
      if (previousClaim && previousClaim !== discordId && !takeover) {
        return sendJson(res, 409, { message: 'This ticket is already claimed.' });
      }
      if (previousClaim && previousClaim !== discordId && !roles.can(db, db.users.find((u) => u.discordId === discordId), 'ticket_takeover')) {
        return sendJson(res, 403, { message: 'Taking over a claimed ticket needs the Take over tickets permission on TokenBlox.' });
      }
      request.claimedByDiscordId = discordId;
      request.claimedAt = now();
      request.onHoldAt = null;
      request.onHoldBy = null;
      request.discordStateVersion = Number(request.discordStateVersion || 0) + 1;
      request.updatedAt = now();
      notify(db, request.userId, 'ticket_claimed', takeover && previousClaim !== discordId ? 'Ticket taken over' : 'Ticket claimed', 'Support staff is handling ' + request.id + '.', '/support/' + request.id);
      audit(db, { actorUserId: claimer.id, actorDiscordId: discordId, action: takeover && previousClaim !== discordId ? 'support_claim_takeover' : 'support_claimed', targetType: 'support', targetId: request.id, before: { claimedByDiscordId: previousClaim }, after: { claimedByDiscordId: discordId } });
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

      const actorDiscordId = /^\d{10,30}$/.test(String(body.actorDiscordId || '').trim()) ? String(body.actorDiscordId).trim() : null;
      const actorRole = String(body.actorRole || '').toLowerCase();
      const rawResolutionCategory = String(body.resolutionCategory || '').trim().slice(0, 60);
      const resolutionCategory = SUPPORT_RESOLUTION_CATEGORIES.find((x) => x.toLowerCase() === rawResolutionCategory.toLowerCase()) || null;
      const resolutionReason = String(body.resolutionReason || '').trim().slice(0, 1500);
      // Who may do this is decided here: the ticket owner (their own resolve and the 30-second
      // emergency escalation) or website staff with Support; the role the bot sends is not trusted.
      const isOwner = Boolean(actorDiscordId && actorDiscordId === String(request.discordUserId || ''));
      const staffActor = botStaff(db, actorDiscordId, 'support');
      if (actorRole === 'staff' || status === 'open' ? !staffActor : status === 'escalated' ? !isOwner : !(isOwner || staffActor)) {
        return sendJson(res, 403, { message: status === 'escalated' ? 'Only the ticket owner can escalate this ticket.' : actorRole === 'staff' || status === 'open' ? BOT_STAFF_ONLY : 'Only the ticket owner or TokenBlox support staff can resolve this ticket.' });
      }

      if (status === 'resolved') {
        if (actorRole === 'staff' && !resolutionCategory) {
          return sendJson(res, 400, { message: 'Staff must choose a valid resolution category.' });
        }
        if (actorRole === 'staff' && resolutionReason.length < 8) {
          return sendJson(res, 400, { message: 'Staff must provide a clear resolution reason.' });
        }
        request.status = 'resolved';
        request.resolvedAt = now();
        request.resolvedByDiscordId = actorDiscordId;
        request.resolutionCategory = actorRole === 'staff' ? resolutionCategory : 'Resolved by player';
        request.resolutionReason = resolutionReason || (actorRole === 'user' ? 'Ticket owner confirmed the issue was resolved.' : null);
        request.emergencyEscalatedAt = null;
        request.emergencyEscalatedByDiscordId = null;
        createSupportMessage(request, {
          authorDiscordId: actorDiscordId,
          authorName: actorRole === 'staff' ? 'Support Staff' : 'Ticket Owner',
          authorRole: actorRole === 'staff' ? 'staff' : 'user',
          source: 'discord',
          kind: 'system',
          content: 'Ticket resolved — ' + request.resolutionCategory + (request.resolutionReason ? ': ' + request.resolutionReason : ''),
          discordDeliveredAt: now()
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
        request.claimClockAt = now();
        request.resolvedAt = null;
        request.resolvedByDiscordId = null;
        request.resolutionCategory = null;
        request.resolutionReason = null;
        request.emergencyEscalatedAt = null;
        request.emergencyEscalatedByDiscordId = null;
      }

      request.discordStateVersion = Number(request.discordStateVersion || 0) + 1;
      request.updatedAt = now();
      if (status === 'resolved' && actorRole === 'staff') notify(db, request.userId, 'ticket_resolved', 'Support ticket resolved', (request.resolutionCategory || 'Resolved') + ': ' + (request.resolutionReason || ''), '/support/' + request.id);
      if (status === 'escalated') for (const admin of roles.staffWith(db, 'support')) notify(db, admin.id, 'ticket_emergency', 'Emergency support escalation', request.id + ' needs higher-level review.', '/support/' + request.id);
      audit(db, { actorUserId: staffActor?.id || null, actorDiscordId, action: 'support_status_' + status, targetType: 'support', targetId: request.id, after: { status, resolutionCategory: request.resolutionCategory, resolutionReason: request.resolutionReason } });
      if (status === 'resolved') snapshotSupportTranscript(db, request);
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
      const warner = botStaff(db, discordId, 'support');
      if (!warner) return sendJson(res, 403, { message: BOT_STAFF_ONLY });
      request.emergencyMisuseWarningAt = now();
      request.emergencyMisuseWarningByDiscordId = discordId;
      request.discordStateVersion = Number(request.discordStateVersion || 0) + 1;
      request.updatedAt = now();
      notify(db, request.userId, 'moderation', 'Support warning issued', 'Staff reviewed your Emergency Escalation and recorded a misuse warning.', '/support/' + request.id);
      audit(db, { actorUserId: warner.id, actorDiscordId: discordId, action: 'support_emergency_misuse_warning', targetType: 'support', targetId: request.id });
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
      if (request.discordUserId && requestedByDiscordId !== String(request.discordUserId)) return sendJson(res, 403, { message: 'Only the ticket owner can ask to reopen this ticket.' });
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
      for (const admin of roles.staffWith(db, 'support')) notify(db, admin.id, 'ticket_reopen', 'Reopen request pending', request.id + ' needs review.', '/support/' + request.id);
      audit(db, { actorDiscordId: requestedByDiscordId, action: 'support_reopen_requested', targetType: 'support', targetId: request.id, after: { reason, whatChanged } });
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

    const reopenReviewDone = pathname.match(/^\/api\/bot\/support\/(sup_[a-f0-9]+)\/reopen-review-done$/);
    if (req.method === 'POST' && reopenReviewDone) {
      const request = db.supportRequests.find((r) => r.id === reopenReviewDone[1]);
      if (!request || !request.reopenRequest || request.reopenRequest.status === 'pending') return sendJson(res, 404, { message: 'Decided reopen request not found.' });
      request.reopenRequest.discordReviewClosedAt = request.reopenRequest.discordReviewClosedAt || now();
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
      const reviewer = botStaff(db, reviewerDiscordId, 'support');
      if (!reviewer) return sendJson(res, 403, { message: BOT_STAFF_ONLY });
      if (decision === 'denied' && note.length < 5) return sendJson(res, 400, { message: 'Please provide a short reason when denying a reopen request.' });
      if (note.length > 1000) return sendJson(res, 400, { message: 'Review note is too long.' });

      request.reopenRequest.status = decision;
      request.reopenRequest.reviewedByDiscordId = reviewerDiscordId;
      request.reopenRequest.reviewedAt = now();
      request.reopenRequest.decisionNote = note || null;
      // Decided from the Discord review card itself: the bot updates that card right away.
      request.reopenRequest.discordReviewClosedAt = now();

      if (decision === 'approved') {
        request.status = 'open';
        request.claimClockAt = now();
        request.claimedByDiscordId = null;
        request.claimedAt = null;
        request.resolvedAt = null;
        request.resolvedByDiscordId = null;
        request.emergencyEscalatedAt = null;
        request.emergencyEscalatedByDiscordId = null;
      }

      request.discordStateVersion = Number(request.discordStateVersion || 0) + 1;
      request.updatedAt = now();
      notify(db, request.userId, 'ticket_reopen', decision === 'approved' ? 'Reopen approved' : 'Reopen denied', decision === 'approved' ? 'Your support ticket has been reopened.' : ('Your reopen request was denied' + (note ? ': ' + note : '.')), '/support/' + request.id);
      audit(db, { actorUserId: reviewer.id, actorDiscordId: reviewerDiscordId, action: 'support_reopen_' + decision, targetType: 'support', targetId: request.id, after: { note } });
      saveDb(db);
      return sendJson(res, 200, { request: supportBotView(db, request) });
    }

    // Ban appeals (lib/banAppeals.js). The website decides; TokenBlox Bot posts the review card in
    // the staff review room, checks and lifts Discord bans, and copies the log to the logs channel.
    if (req.method === 'GET' && pathname === '/api/bot/appeals/outbox') {
      return sendJson(res, 200, { items: banAppeals.outbox(db) });
    }
    if (req.method === 'POST' && pathname === '/api/bot/appeals/create') {
      const body = await parseJsonBody(req);
      const made = banAppeals.create(db, { discordUserId: body.discordUserId, discordUsername: body.discordUsername, kind: body.kind, statement: body.statement, extra: body.extra, requestKey: body.requestKey, source: 'discord' });
      if (made.error) return sendJson(res, 400, { message: made.error });
      if (!made.repeated) saveDb(db);
      return sendJson(res, 200, { ok: true, appeal: banAppeals.view(db, made.appeal) });
    }
    const appealBot = pathname.match(/^\/api\/bot\/appeals\/(apl_[a-f0-9]+)\/(link|delivered|ban-check|unban-result|decide)$/);
    if (req.method === 'POST' && appealBot) {
      const appeal = banAppeals.byId(db, appealBot[1]);
      if (!appeal) return sendJson(res, 404, { message: 'Appeal not found.' });
      const body = await parseJsonBody(req);
      let result;
      if (appealBot[2] === 'link') {
        result = banAppeals.linkCard(appeal, body);
        if (result.duplicate) return sendJson(res, 409, { message: result.error });
      } else if (appealBot[2] === 'delivered') result = banAppeals.delivered(appeal, body);
      else if (appealBot[2] === 'ban-check') result = banAppeals.recordBanCheck(db, appeal, { banned: body.banned === true, reason: body.reason, error: body.error, bannedByDiscordId: body.bannedByDiscordId });
      else if (appealBot[2] === 'unban-result') result = banAppeals.recordUnban(db, appeal, { ok: body.ok === true, notBanned: body.notBanned === true, error: body.error });
      else {
        // A Discord user is staff here only through their linked TokenBlox account.
        const staff = botStaff(db, body.reviewerDiscordId, 'suspend_ban');
        if (!staff) return sendJson(res, 403, { message: 'This needs a TokenBlox staff account with the Suspend and ban permission, linked to this Discord account. Discord roles alone do not give website permissions.' });
        result = banAppeals.decide(db, appeal, staff, { decision: body.decision, reason: body.reason, via: 'discord' });
      }
      if (result.error) return sendJson(res, 400, { message: result.error });
      saveDb(db);
      return sendJson(res, 200, { ok: true, appeal: banAppeals.view(db, appeal) });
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

  // Discord sign-in stays reachable: the callback runs its own network-ban check, which lets
  // staff and the owner's first sign-in through and refuses everyone else.
  // Ban appeals (/appeal, its Discord sign-in and the old /ban-appeal address) stay reachable: a
  // blocked account's network is blocked with it, and the appeal is the way back.
  if (isIpBanned(db, requestIp) && !preAuth.user?.isAdmin && pathname !== '/login' && pathname !== '/auth/discord' && pathname !== '/auth/discord/callback' && pathname !== '/ban-appeal' && pathname !== '/auth/discord/appeal' && pathname !== '/appeal') {
    return send(res, 403, views.bannedPage('Access from this network has been blocked by TokenBlox staff.'));
  }

  // Per-player budgets for actions, on top of the per-address ones (several players can share
  // one address). Wallet, Shop and gift card actions get a tighter budget.
  // Joining a match and replying to a ticket are never limited per player.
  if (req.method === 'POST' && preAuth.user && !/^\/matches\/[^/]+\/join$|^\/support\/[^/]+\/reply$/.test(pathname)) {
    const routeKey = pathname.replace(/[a-z]{3}_[a-f0-9]+/g, ':id').replace(/\/players\/[^/]+/, '/players/:name');
    const money = /^\/(wallet|shop|vip|gift|giveaways)/.test(pathname);
    const wait = rateLimitWait('u:' + preAuth.user.id + ':' + routeKey, money ? 15 : 40, 60000);
    if (wait) return tooManyRequests(req, res, requestIp, wait, preAuth.user);
  }

  // No Roblox account, no actions: players without a linked Roblox account can look around but
  // cannot play, join, buy, use teams or anything else until they verify Roblox. Staff are not
  // gated, and nothing is gated while Roblox linking itself is switched off.
  if (req.method === 'POST' && preAuth.user && !preAuth.user.isAdmin && !preAuth.user.connections?.roblox?.connected
      && !ROBLOX_FREE_ACTIONS.test(pathname) && !onboarding.needsSetup(preAuth.user) && require('./lib/connections').configured('roblox')) {
    const text = 'Connect your Roblox account to continue.';
    if (/json/i.test(String(req.headers.accept || '')) || pathname.startsWith('/api/')) return sendJson(res, 403, { message: text, popup: 'roblox_required' });
    let back = '/dashboard';
    try { const ref = new URL(String(req.headers.referer || ''), 'http://x'); if (ref.host === String(req.headers.host || '') && security.isLocalPath(ref.pathname)) back = ref.pathname; } catch {}
    // Connect (in the pop-up) comes back to this page after a successful verification.
    return redirect(res, back + '?popup=roblox_required&popupRef=' + encodeURIComponent(back));
  }

  // Anti-spam: a minimum wait between repeats of the same action by one player (on top of the
  // per-minute budgets above). Refused repeats go back to the page with a short message.
  if (req.method === 'POST' && preAuth.user && !COOLDOWNS_OFF_FOR_TESTS) {
    const cd = ACTION_COOLDOWNS.find(([re]) => re.test(pathname));
    if (cd) {
      const key = 'cd:' + preAuth.user.id + ':' + cd[0].source;
      const last = actionCooldowns.get(key) || 0, nowMs = Date.now();
      if (nowMs - last < cd[1]) {
        const secs = Math.max(1, Math.ceil((cd[1] - (nowMs - last)) / 1000));
        const text = 'Slow down: you can ' + (cd[2] || 'do that again') + ' in ' + secs + ' second' + (secs === 1 ? '' : 's') + '.';
        if (/json/i.test(String(req.headers.accept || '')) || pathname.startsWith('/api/')) return sendJson(res, 429, { message: text }, { 'Retry-After': String(secs) });
        let back = '/dashboard';
        try { const ref = new URL(String(req.headers.referer || ''), 'http://x'); if (ref.host === String(req.headers.host || '') && security.isLocalPath(ref.pathname)) back = ref.pathname; } catch {}
        return redirect(res, back + '?msg=' + encodeURIComponent(text));
      }
      actionCooldowns.set(key, nowMs);
      if (actionCooldowns.size > 100000) for (const [k, t] of actionCooldowns) if (nowMs - t > 300000) actionCooldowns.delete(k);
    }
  }

  if (req.method === 'GET' && pathname === '/discord') {
    // Without an invite link, members still land in the server (everyone who signs in is a member).
    return redirect(res, DISCORD_INVITE_URL || (/^\d{5,25}$/.test(DISCORD_GUILD_ID) ? 'https://discord.com/channels/' + DISCORD_GUILD_ID : '/support'));
  }

  // No sign-in wall: visitors see TokenBlox at once and log in from the top bar when they want.
  if (req.method === 'GET' && pathname === '/') {
    const auth = currentUser(req, db);
    if (auth.user) return redirect(res, '/dashboard' + url.search);
    return send(res, 200, views.dashboardPage(db, null, url.searchParams.get('msg') || ''));
  }

  if (req.method === 'GET' && ['/access', '/register'].includes(pathname)) {
    return redirect(res, '/login');
  }

  if (req.method === 'GET' && pathname === '/login') {
    const auth = currentUser(req, db);
    if (auth.user) return redirect(res, '/matches');
    return send(res, 200, views.discordLoginPage({
      message: url.searchParams.get('message') || '',
      inviteUrl: DISCORD_INVITE_URL,
      configured: Boolean(DISCORD_CLIENT_ID && DISCORD_CLIENT_SECRET && DISCORD_GUILD_ID && (!verifiedRoleRequired(db) || DISCORD_VERIFIED_ROLE_ID))
    }));
  }

  // Ban appeals (lib/banAppeals.js). Signing in here uses Discord's `identify` scope only and never
  // makes a session: it sets a signed, one-hour appeal cookie that opens /appeal and nothing else,
  // so people banned from the Discord server or the website can still appeal.
  if (req.method === 'GET' && pathname === '/auth/discord/appeal') {
    if (!appealsConfigured()) return redirect(res, '/appeal');
    const state = 'appeal.' + crypto.randomBytes(24).toString('hex');
    const authorize = new URL('https://discord.com/oauth2/authorize');
    authorize.searchParams.set('response_type', 'code');
    authorize.searchParams.set('client_id', DISCORD_CLIENT_ID);
    authorize.searchParams.set('scope', 'identify');
    authorize.searchParams.set('state', state);
    authorize.searchParams.set('redirect_uri', DISCORD_REDIRECT_URI);
    return redirect(res, authorize.toString(), { 'Set-Cookie': [oauthStateCookie(state), oauthNextCookie('')] });
  }
  if (pathname === '/appeal' && (req.method === 'GET' || req.method === 'POST')) {
    const who = appealsConfigured() ? banAppeals.readIdentity(appealKey(), parseCookies(req).pf_appeal) : null;
    if (req.method === 'GET') return send(res, 200, banAppealViews.publicPage({ db, identity: who, configured: appealsConfigured(), message: url.searchParams.get('msg') || '' }));
    const body = await parseBody(req);
    if (!who) return redirect(res, '/appeal?msg=' + encodeURIComponent('Your appeal sign-in expired. Sign in with Discord again; nothing was sent.'));
    const made = banAppeals.create(db, { discordUserId: who.discordUserId, discordUsername: who.discordUsername, kind: body.kind, statement: body.statement, extra: body.extra, requestKey: body.requestKey, source: 'website' });
    if (made.error) return redirect(res, '/appeal?msg=' + encodeURIComponent(made.error));
    if (!made.repeated) saveDb(db);
    return redirect(res, '/appeal?msg=' + encodeURIComponent('Your appeal was sent. Staff will review it and give a reason.'));
  }

  if (req.method === 'GET' && pathname === '/auth/discord') {
    if (!DISCORD_CLIENT_ID || !DISCORD_CLIENT_SECRET || !DISCORD_GUILD_ID || (verifiedRoleRequired(db) && !DISCORD_VERIFIED_ROLE_ID)) {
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
    // Where to go back to after signing in (only a path on this site, never an address elsewhere).
    const next = returnPath(url.searchParams.get('next'));
    return redirect(res, authorize.toString(), { 'Set-Cookie': [oauthStateCookie(state), oauthNextCookie(next || '')] });
  }

  if (req.method === 'GET' && pathname === '/auth/discord/callback') {
    const code = String(url.searchParams.get('code') || '');
    const returnedState = String(url.searchParams.get('state') || '');
    const expectedState = String(parseCookies(req).pf_oauth_state || '');
    const refuse = (message, eventType = null, severity = 'info') => {
      if (eventType) { security.logEvent(db, { type: eventType, severity, ip: requestIp, detail: message }); security.strike(requestIp, 2); saveDb(db); }
      return redirect(res, '/login?message=' + encodeURIComponent(message), { 'Set-Cookie': clearOauthStateCookie() });
    };

    if (url.searchParams.get('error')) return refuse('Discord sign-in was cancelled.');
    if (!code || !returnedState || !expectedState || !secureEqual(returnedState, expectedState)) {
      return refuse('Discord sign-in expired or could not be verified.', 'oauth_state_failed', 'medium');
    }

    // A ban appeal sign-in (/auth/discord/appeal): Discord identity only, no session, no server
    // membership needed (the state, and so the mode, comes from our own cookie).
    if (expectedState.startsWith('appeal.')) {
      const back = (message) => redirect(res, '/appeal' + (message ? '?msg=' + encodeURIComponent(message) : ''), { 'Set-Cookie': clearOauthStateCookie() });
      if (!appealsConfigured()) return back('');
      try {
        const token = await exchangeDiscordCode(code);
        const identity = await discordApi('/users/@me', token.access_token);
        if (!identity || !/^\d{10,30}$/.test(String(identity.id || '')) || identity.bot || identity.system) return back('Discord sign-in failed. Please try again.');
        const value = banAppeals.signIdentity(appealKey(), { discordUserId: identity.id, discordUsername: identity.username });
        return redirect(res, '/appeal', { 'Set-Cookie': [clearOauthStateCookie(), appealCookie(value)] });
      } catch {
        return back('Discord could not be reached. Please try again.');
      }
    }

    try {
      const token = await exchangeDiscordCode(code);
      const identity = await discordApi('/users/@me', token.access_token);
      let member;
      try {
        member = await discordApi('/users/@me/guilds/' + encodeURIComponent(DISCORD_GUILD_ID) + '/member', token.access_token);
      } catch (err) {
        if (err.status === 404 || err.status === 403) {
          return redirect(res, '/login?message=' + encodeURIComponent('You are not in the TokenBlox Discord server yet. Join the server in Step 1, then sign in again. Banned from the server? Appeal at /appeal.'), { 'Set-Cookie': clearOauthStateCookie() });
        }
        throw err;
      }
      // The awaits are over: everything below runs in one go, so the database is current.
      db = loadDb();
      if (!identity || !/^\d{10,30}$/.test(String(identity.id || ''))) return refuse('Discord sign-in failed. Please try again.', 'oauth_bad_identity', 'medium');
      if (identity.bot || identity.system) return refuse('Bot accounts cannot sign in to TokenBlox.', 'oauth_bot_account', 'medium');
      if (member && member.pending) return refuse('Finish the Discord server\'s membership screening first, then sign in again.');

      // Being in the Discord server is enough to sign in. Staff can still require the
      // Verified role (Admin → Platform → Sign-in).
      if (verifiedRoleRequired(db) && (!Array.isArray(member.roles) || !member.roles.includes(DISCORD_VERIFIED_ROLE_ID))) {
        return redirect(res, '/login?message=' + encodeURIComponent('You are in the Discord server, but you do not have the Verified role yet. Complete the server verification, then click Verify & Continue again.'), { 'Set-Cookie': clearOauthStateCookie() });
      }

      // Every check happens before anything is created or changed.
      const existing = db.users.find((u) => u.discordId === identity.id) || null;
      const ownerLink = !existing && DISCORD_OWNER_ID && identity.id === DISCORD_OWNER_ID;
      const block = require('./lib/appeals').blockOf(existing);
      if (block) {
        security.logEvent(db, { type: 'banned_signin', severity: 'info', ip: requestIp, userId: existing.id, detail: '@' + existing.username + ' tried to sign in while ' + (block.kind === 'ban' ? 'blocked' : 'suspended') + '.' });
        // Owner decision (October 2026): a blocked or suspended player goes to the one ban appeal
        // page, /appeal (lib/banAppeals.js), signed in there by their Discord identity only. No
        // session is created.
        saveDb(db);
        const appealId = appealKey() ? banAppeals.signIdentity(appealKey(), { discordUserId: identity.id, discordUsername: identity.username }) : '';
        return redirect(res, '/appeal', { 'Set-Cookie': [clearOauthStateCookie(), ...(appealId ? [appealCookie(appealId)] : [])] });
      }
      if (isIpBanned(db, requestIp) && !existing?.isAdmin && !ownerLink) {
        security.logEvent(db, { type: 'banned_network_signin', severity: 'medium', ip: requestIp, userId: existing?.id || null, detail: 'Sign-in from a blocked network' + (existing ? ' by @' + existing.username : ' (new Discord account ' + identity.id + ')') + '.' });
        saveDb(db);
        return send(res, 403, views.discordAccessDeniedPage('Access from this network is restricted.', DISCORD_INVITE_URL), { 'Set-Cookie': clearOauthStateCookie() });
      }
      // Anti-bot for new accounts: a minimum Discord account age, and only a few new
      // TokenBlox accounts per network per day (Admin → Security).
      const sec = db.settings.security || {};
      const discordCreated = security.discordAccountCreatedAt(identity.id);
      const minAgeDays = Math.max(0, Number(sec.minDiscordAgeDays || 0));
      const oldEnough = !discordCreated || Date.now() - discordCreated.getTime() >= minAgeDays * 86400000;
      if (!existing && !ownerLink) {
        const regBlock = countries.blockMessage(db, req, null, 'registration');
        if (regBlock) return refuse(regBlock + ' New accounts cannot be created from here.', 'signup_country_blocked', 'info');
        if (!oldEnough) return refuse('Your Discord account is too new. Discord accounts must be at least ' + minAgeDays + ' day' + (minAgeDays === 1 ? '' : 's') + ' old to join TokenBlox.', 'signup_young_discord', 'info');
        const perIp = Math.max(0, Number(sec.maxNewAccountsPerIpPerDay || 0));
        // Internal addresses (Railway's proxies) are shared by everyone, so they are never counted.
        const recent = perIp && !security.isPrivateAddress(requestIp) ? db.users.filter((u) => u.signupIp && u.signupIp === requestIp && Date.now() - Date.parse(u.createdAt || 0) < 86400000).length : 0;
        if (perIp && recent >= perIp) return refuse('Too many new TokenBlox accounts were made from this connection today. Try again tomorrow or ask staff in Discord.', 'signup_network_limit', 'high');
      }

      const linked = ensureDiscordUser(db, identity, member, requestIp, { grantStarter: oldEnough });
      const user = linked.user;

      const referralCode = String(parseCookies(req).pf_referral || '').trim();
      if (linked.created && referralCode) {
        const referrer = db.users.find((u) => String(u.referralCode || '').toUpperCase() === referralCode.toUpperCase());
        if (referrer && referrer.id !== user.id && !db.referrals.some((r) => r.referredUserId === user.id)) {
          db.referrals.push({
            id: id('ref'),
            referrerUserId: referrer.id,
            referredUserId: user.id,
            status: 'pending',
            rewardCents: 0,
            createdAt: now(),
            qualifiedAt: null
          });
        }
      }
      // A new sign-in replaces whatever session this browser had. The device is checked first:
      // this browser's own old session is the record that it is a known device.
      const userAgent = String(req.headers['user-agent'] || '');
      const knownDevice = (db.sessions || []).some((s) => s.userId === user.id && s.ip === requestIp && s.userAgent === userAgent);
      const oldToken = parseCookies(req).pf_session;
      if (oldToken) destroySession(db, oldToken);
      const sessionToken = createSession(db, user.id, { ip: requestIp, userAgent });
      const session = findSession(db, sessionToken)?.session;
      if (!linked.created && !knownDevice) {
        notify(db, user.id, 'security', 'New sign-in', 'A new TokenBlox session signed in through Discord.', '/settings');
        audit(db, { actorUserId: user.id, action: 'new_device_signin', targetType: 'session', targetId: session?.id || null, meta: { ip: requestIp, userAgent: userAgent.slice(0, 120) } });
      }
      if (user.isAdmin) security.logEvent(db, { type: knownDevice ? 'staff_signin' : 'staff_signin_new_device', severity: knownDevice ? 'info' : 'medium', ip: requestIp, userId: user.id, detail: '@' + user.username + ' (' + (roles.ROLE_LABELS[roles.roleOf(user)] || 'Staff') + ') signed in' + (knownDevice ? '.' : ' from a new device or network.') });
      saveDb(db);
      // A Roblox account verified before is remembered: such players skip the Roblox step.
      if (onboarding.needsSetup(user) && onboarding.maybeComplete(db, user, now(), audit)) saveDb(db);
      const needsOnboarding = onboarding.needsSetup(user);
      // Back to what the player wanted before signing in (Create match, a tournament...).
      const next = returnPath(parseCookies(req).pf_oauth_next);
      if (needsOnboarding && next) { user.onboarding = { ...(user.onboarding || {}), returnTo: next }; saveDb(db); }
      return redirect(res, needsOnboarding ? '/onboarding' : (next || (linked.created ? '/matches?msg=' + encodeURIComponent('Discord verified. TokenBlox account created.') : '/matches?msg=' + encodeURIComponent('Signed in with Discord.'))), {
        'Set-Cookie': [sessionCookie(sessionToken, user.isAdmin ? STAFF_MAX_MS / 1000 : PLAYER_SESSION_MS / 1000), clearOauthStateCookie(), oauthNextCookie(''), clearReferralCookie()]
      });
    } catch (err) {
      console.error('[discord oauth]', err?.status || '', err?.message || err);
      security.strike(requestIp, 1);
      return redirect(res, '/login?message=' + encodeURIComponent('Discord sign-in failed. Please try again.'), { 'Set-Cookie': clearOauthStateCookie() });
    }
  }

  // Heartbeat from a visible tab that someone is using (public/app.js). It only keeps an
  // existing session alive (staff presence, a player's renewal); it never brings back one that
  // already ended.
  if (req.method === 'POST' && pathname === '/session/presence') {
    const auth = currentUser(req, db), { session } = auth;
    if (!session) return sendJson(res, 401, { ok: false });
    const present = markPresent(session), renewed = renewSession(session, auth.user);
    if (renewed) renewSessionCookie(res, auth);
    if (renewed) require('./lib/store').saveSoon();
    else if (present) require('./lib/store').saveSoon(require('./lib/store').PRESENCE_SAVE_MS);
    return sendJson(res, 200, { ok: true });
  }

  if (req.method === 'POST' && pathname === '/logout') {
    const { token } = currentUser(req, db);
    if (token) destroySession(db, token);
    saveDb(db);
    return redirect(res, '/', { 'Set-Cookie': clearSessionCookie(), 'Clear-Site-Data': '"cookies", "storage"' });
  }

  // ---------- Admin → Security (owner only) ----------
  if (pathname === '/admin/security' || pathname.startsWith('/admin/security/')) {
    const auth = requirePermission(req, res, db, 'security'); if (!auth) return;
    const back = (msg) => redirect(res, '/admin/security?msg=' + encodeURIComponent(msg));
    if (req.method === 'GET' && pathname === '/admin/security') {
      return send(res, 200, require('./lib/securityhtml').securityPage(db, auth.user, url.searchParams.get('msg') || ''));
    }
    const download = pathname.match(/^\/admin\/security\/backups\/([A-Za-z0-9TZ.-]+)$/);
    if (req.method === 'GET' && download) {
      const file = security.backupFile(download[1]);
      if (!file) return send(res, 404, views.errorPage({ status: 404, user: auth.user }));
      // A backup holds the whole database: it is downloaded from Admin → Security only, and with
      // two-step codes on, only within the window of a fresh code.
      if (security.crossSiteNavigation(req)) return redirect(res, '/admin/security?msg=' + encodeURIComponent('Download backups from this page.'));
      { const mfa = require('./lib/mfa'), fa = require('./lib/financeAdmin'); if (mfa.enabled(auth.user) && !mfa.fresh(auth.session, fa.settings(db).mfaWindowMinutes)) return redirect(res, '/admin/finance?msg=' + encodeURIComponent('Enter your two-step code first, then download the backup.') + '#mfa'); }
      audit(db, { actorUserId: auth.user.id, action: 'backup_downloaded', targetType: 'backup', targetId: download[1] });
      saveDb(db);
      res.writeHead(200, { 'Content-Type': 'application/gzip', 'Content-Disposition': 'attachment; filename="' + download[1] + '"', 'Content-Length': fs.statSync(file).size, 'Cache-Control': 'private,no-store' });
      return fs.createReadStream(file).pipe(res);
    }
    if (req.method !== 'POST') return send(res, 404, views.errorPage({ status: 404, user: auth.user }));
    const body = await parseBody(req);
    if (pathname === '/admin/security/check') {
      security.runIntegrity(db); saveDb(db);
      const n = (db.securityState?.lastIssues || []).length;
      return back(n ? 'Check finished: ' + n + ' thing' + (n === 1 ? '' : 's') + ' to look at.' : 'Check finished: every Token is accounted for.');
    }
    if (pathname === '/admin/security/backup') {
      try { const b = security.backupNow('manual'); audit(db, { actorUserId: auth.user.id, action: 'backup_created', targetType: 'backup', targetId: b.file }); saveDb(db); return back('Backup saved: ' + b.file + '. ' + b.files + ' uploaded file' + (b.files === 1 ? '' : 's') + ' included (' + b.newFiles + ' new).'); }
      catch (err) { return back('The backup failed: ' + err.message); }
    }
    if (pathname === '/admin/security/unblock') {
      const ip = String(body.ip || '').trim().slice(0, 64);
      security.unblockIp(ip); audit(db, { actorUserId: auth.user.id, action: 'ip_unblocked', targetType: 'ip', targetId: ip }); saveDb(db);
      return back(ip + ' can connect again.');
    }
    if (pathname === '/admin/security/block') {
      const ip = security.normalizeIp(body.ip), minutes = Math.floor(Number(body.minutes || 60));
      if (!require('net').isIP(ip)) return back('That is not a valid address.');
      if (!(minutes >= 5 && minutes <= 10080)) return back('Block for 5 minutes to 7 days.');
      if (ip === requestIp) return back('That is your own address, so it was not blocked.');
      security.blockIp(ip, minutes, 'Blocked by the owner');
      security.logEvent(db, { type: 'manual_block', severity: 'info', ip, userId: auth.user.id, detail: 'Blocked for ' + minutes + ' minutes by @' + auth.user.username + '.' });
      audit(db, { actorUserId: auth.user.id, action: 'ip_blocked', targetType: 'ip', targetId: ip, after: { minutes } }); saveDb(db);
      return back(ip + ' is blocked for ' + minutes + ' minutes.' + (security.isPrivateAddress(ip) ? ' (Private network addresses are never blocked.)' : ''));
    }
    // Accepting the ledger and changing the security limits need a fresh two-step code (security review, October 2026).
    if (pathname === '/admin/security/reseal' || pathname === '/admin/security/settings') { const codeProblem = v9.freshCodeProblem(db, auth); if (codeProblem) return back(codeProblem + ' Nothing was changed.'); }
    if (pathname === '/admin/security/reseal') {
      if (String(body.confirm || '').trim().toUpperCase() !== 'ACCEPT') return back('Type ACCEPT to accept the ledger. Nothing was changed.');
      // "Accept current ledger end": every transaction seal checks out and only the saved end
      // point (data/ledger.head) differs. Nothing is sealed again, so this is allowed with paid
      // Tokens and real-money records too; a broken seal is still refused (security.acceptLedgerHead).
      if (body.scope === 'head') {
        const r = security.acceptLedgerHead(db);
        if (r.error) return back(r.error + ' Nothing was changed.');
        const was = r.before?.left || r.before || null, when = (iso) => String(iso || '').slice(0, 16).replace('T', ' ') + ' UTC';
        security.logEvent(db, { type: 'ledger_head_accepted', severity: 'high', userId: auth.user.id, detail: '@' + auth.user.username + ' accepted the current end of the ledger (' + db.ledger.length + ' transactions). Every transaction seal checked out; only the saved end point differed' + (was ? ' (' + was.count + ' transactions on ' + when(was.at) + ')' : '') + '. No transaction was changed.' });
        audit(db, { actorUserId: auth.user.id, action: 'ledger_head_accepted', targetType: 'ledger', targetId: String(db.ledger.length), before: r.before ? { count: r.before.count, at: r.before.at, left: r.before.left ? { count: r.before.left.count, at: r.before.left.at } : null, departures: r.before.departures || 0 } : null, after: r.after ? { count: r.after.count, at: r.after.at } : null });
        security.runIntegrity(db); saveDb(db);
        return back('The current end of the ledger was accepted. No transaction was changed. Resume Token actions in Admin → Platform when ready.');
      }
      if (!security.resealAllowed(db)) return back('The ledger holds paid Tokens or real-money records, so it cannot be accepted as it is. Nothing was changed.');
      security.resealLedger(db);
      db.securityState = { ...(db.securityState || {}), knownIssues: [], lastIssues: [] };
      security.logEvent(db, { type: 'ledger_resealed', severity: 'high', userId: auth.user.id, detail: '@' + auth.user.username + ' accepted the ledger as it is (' + db.ledger.length + ' transactions).' });
      audit(db, { actorUserId: auth.user.id, action: 'ledger_resealed', targetType: 'ledger', targetId: String(db.ledger.length) });
      security.runIntegrity(db); saveDb(db);
      return back('The ledger was accepted. Resume Token actions in Admin → Platform when ready.');
    }
    if (pathname === '/admin/security/settings') {
      const int = (v, min, max) => { const n = Math.floor(Number(v)); return Number.isInteger(n) && n >= min && n <= max ? n : null; };
      const next = {
        minDiscordAgeDays: int(body.minDiscordAgeDays, 0, 365), maxNewAccountsPerIpPerDay: int(body.maxNewAccountsPerIpPerDay, 0, 100),
        staffDailyMintCents: int(body.staffDailyMintTokens, 0, 10000000), gainAlertCents: int(body.gainAlertTokens, 1, 10000000)
      };
      if (Object.values(next).some((v) => v === null)) return back('Every setting must be a whole number in its range. Nothing was saved.');
      next.staffDailyMintCents *= 100; next.gainAlertCents *= 100;
      const before = { ...db.settings.security };
      db.settings.security = { ...db.settings.security, ...next, autoPauseOnTamper: body.autoPauseOnTamper === '1' };
      audit(db, { actorUserId: auth.user.id, action: 'security_settings_updated', targetType: 'settings', targetId: 'security', before, after: db.settings.security });
      saveDb(db);
      return back('Security settings saved.');
    }
    return send(res, 404, views.errorPage({ status: 404, user: auth.user }));
  }

  if (await require('./lib/analyticsRoutes').handle({
    req, res, url, pathname, db, saveDb, send, requirePermission, audit, views
  })) return;

  if (await require('./lib/countryRoutes').handle({
    req, res, url, pathname, db, saveDb, send, redirect, parseBody, requireUser, requirePermission, currentUser
  })) return;

  if (await require('./lib/sandboxRoutes').handle({
    req, res, pathname, db, saveDb, redirect, parseBody, requireUser, requirePermission
  })) return;

  if (await require('./lib/kinguinRoutes').handle({
    req, res, url, pathname, db, saveDb, loadDb, send, redirect, parseBody, readRawBody, requireUser, requirePermission
  })) return;

  if (await require('./lib/paymentRoutes').handle({
    req, res, url, pathname, db, saveDb, send, redirect, parseBody, readRawBody, requireUser, views
  })) return;

  if (await require('./lib/financeRoutes').handle({
    req, res, url, pathname, db, saveDb, send, redirect, parseBody, requireAdmin, requirePermission, audit, logEvent: security.logEvent
  })) return;

  if (await require('./lib/giftshopRoutes').handle({
    req, res, url, pathname, db, saveDb, send, redirect, parseBody, requireUser, requirePermission, requireView, parseMultipart: v9.parseMultipart, attachmentContentLooksSafe: v9.attachmentContentLooksSafe
  })) return;

  if (await require('./lib/appealRoutes').handle({
    req, res, url, pathname, db, saveDb, send, redirect, parseBody, parseCookies, requireUser, requireAdmin, requirePermission
  })) return;

  if (await v9.handle({
    req, res, url, pathname, db, saveDb, send, sendJson, redirect, parseBody, requireUser, requireAdmin, requirePermission, requireView, botApiAuthorized
  })) return;

  // Home: signed-in players get their Home at /dashboard (the logo opens it; the sidebar shows
  // a Home link until Roblox is linked). Guests get the public Home page at /.
  if (req.method === 'GET' && pathname === '/dashboard') {
    const auth = requireUser(req, res, db); if (!auth) return;
    return send(res, 200, views.dashboardPage(db, auth.user, url.searchParams.get('msg') || ''));
  }

  if (req.method === 'GET' && pathname === '/players') {
    const auth = requireUser(req, res, db); if (!auth) return;
    const query = String(url.searchParams.get('q') || '').trim();
    return send(res, 200, views.playersPage(db, auth.user, query));
  }

  if (req.method === 'GET' && pathname === '/leaderboard') {
    const auth = viewerOrGuest(req, res, db); if (!auth) return;
    return send(res, 200, views.leaderboardPage(db, auth.user, url.searchParams.get('metric') || 'month'));
  }

  if (req.method === 'GET' && pathname === '/teams') {
    const auth = requireUser(req, res, db); if (!auth) return;
    require('./lib/store').markNotificationsRead(db, auth.user.id, (n) => String(n.type || '').startsWith('team'));
    return send(res, 200, views.teamsPage(db, auth.user, url.searchParams.get('msg') || ''));
  }

  if (req.method === 'GET' && pathname === '/teams/create') {
    const auth = requireUser(req, res, db); if (!auth) return;
    return send(res, 200, views.createTeamPage(db, auth.user, ''));
  }

  if (req.method === 'POST' && pathname === '/teams/create') {
    const auth = requireUser(req, res, db); if (!auth) return;
    if (featurePaused(db, 'teams')) return send(res, 503, views.createTeamPage(db, auth.user, 'Team changes are temporarily unavailable.'));
    const body = await parseBody(req);
    const name = String(body.name || '').trim();
    const owned = db.teams.filter((t) => t.ownerId === auth.user.id).length;
    const memberOf = db.teams.filter((t) => (t.memberIds || []).includes(auth.user.id)).length;
    const invalid = !/^[A-Za-z0-9 _.-]{2,28}$/.test(name) ? 'Team name must be 2–28 characters.'
      : require('./lib/badwords').badName(name) ? 'That team name cannot be used. Pick another one.'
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
      roles: { [auth.user.id]: 'owner' },
      activity: [{ id: id('tact'), type: 'created', actorUserId: auth.user.id, text: 'Team created', createdAt: now() }],
      maxMembers: 2,
      wins: 0,
      losses: 0,
      createdAt: now()
    };
    db.teams.push(team);
    audit(db, { actorUserId: auth.user.id, action: 'team_created', targetType: 'team', targetId: team.id, after: { name } });
    saveDb(db);
    return redirect(res, '/teams?msg=' + encodeURIComponent('Team created.'));
  }

  const teamInvite = pathname.match(/^\/teams\/(team_[a-f0-9]+)\/invite$/);
  if (req.method === 'POST' && teamInvite) {
    const auth = requireUser(req, res, db); if (!auth) return;
    const team = db.teams.find((t) => t.id === teamInvite[1]);
    const teamRole = team?.roles?.[auth.user.id] || (team?.ownerId === auth.user.id ? 'owner' : 'member');
    if (!team || !['owner','captain'].includes(teamRole)) return send(res, 403, views.errorPage({ status: 403, title: 'Not allowed', message: 'You do not have permission to do that here.', user: auth.user }));
    if (featurePaused(db, 'teams')) return redirect(res, '/teams?msg=' + encodeURIComponent('Team changes are temporarily unavailable.'));
    const body = await parseBody(req);
    const username = String(body.username || '').trim().replace(/^@/, '');
    const target = db.users.find((u) => u.username.toLowerCase() === username.toLowerCase());
    if (!target) return redirect(res, '/teams?msg=' + encodeURIComponent('Player not found.'));
    if (!target.discordId) return redirect(res, '/teams?msg=' + encodeURIComponent('That player must sign in with Discord before joining teams.'));
    if ((team.memberIds || []).includes(target.id)) return redirect(res, '/teams?msg=' + encodeURIComponent('That player is already on the team.'));
    if ((team.memberIds || []).length >= (team.maxMembers || 2)) return redirect(res, '/teams?msg=' + encodeURIComponent('That team is full.'));
    const existing = db.teamInvites.find((x) => x.teamId === team.id && x.invitedUserId === target.id && x.status === 'pending');
    if (!existing) {
      db.teamInvites.push({
        id: id('tinv'),
        teamId: team.id,
        invitedUserId: target.id,
        invitedByUserId: auth.user.id,
        status: 'pending',
        createdAt: now(),
        expiresAt: new Date(Date.now() + Number(db.settings.teamInviteExpiryHours || 72) * 3600000).toISOString()
      });
      team.activity = Array.isArray(team.activity) ? team.activity : [];
      team.activity.push({ id: id('tact'), type: 'invite', actorUserId: auth.user.id, targetUserId: target.id, text: '@' + auth.user.username + ' invited @' + target.username, createdAt: now() });
      notify(db, target.id, 'team_invite', 'Team invite', '@' + auth.user.username + ' invited you to ' + team.name + '.', '/teams');
      audit(db, { actorUserId: auth.user.id, action: 'team_invite_sent', targetType: 'team', targetId: team.id, after: { targetUserId: target.id } });
      saveDb(db);
    }
    return redirect(res, '/teams?msg=' + encodeURIComponent('Team invite sent.'));
  }

  const teamInviteAction = pathname.match(/^\/teams\/invites\/(tinv_[a-f0-9]+)\/(accept|decline)$/);
  if (req.method === 'POST' && teamInviteAction) {
    const auth = requireUser(req, res, db); if (!auth) return;
    const invite = db.teamInvites.find((x) => x.id === teamInviteAction[1] && x.invitedUserId === auth.user.id && x.status === 'pending');
    if (!invite) return redirect(res, '/teams?msg=' + encodeURIComponent('Invite not found.'));
    const team = db.teams.find((t) => t.id === invite.teamId);
    if (!team) {
      invite.status = 'expired';
      saveDb(db);
      return redirect(res, '/teams?msg=' + encodeURIComponent('That team no longer exists.'));
    }
    if (teamInviteAction[2] === 'accept') {
      // A team in a running tournament keeps the roster that played (its prize goes to them); the invite stays pending.
      const joinLock = teamRosterLock(db, team);
      if (joinLock) return redirect(res, '/teams?msg=' + encodeURIComponent(joinLock));
      if (featurePaused(db, 'teams')) return redirect(res, '/teams?msg=' + encodeURIComponent('Team changes are temporarily unavailable.'));
      if (invite.expiresAt && Date.parse(invite.expiresAt) <= Date.now()) {
        invite.status = 'expired';
        invite.respondedAt = now();
        saveDb(db);
        return redirect(res, '/teams?msg=' + encodeURIComponent('That invite has expired. Ask for a new one.'));
      }
      if ((team.memberIds || []).length >= (team.maxMembers || 2)) return redirect(res, '/teams?msg=' + encodeURIComponent('That team is full.'));
      if (!team.memberIds.includes(auth.user.id) && db.teams.filter((t) => (t.memberIds || []).includes(auth.user.id)).length >= 12) return redirect(res, '/teams?msg=' + encodeURIComponent('You are already in the maximum number of teams.'));
      if (!team.memberIds.includes(auth.user.id)) team.memberIds.push(auth.user.id);
      team.roles = team.roles || {};
      team.roles[auth.user.id] = 'member';
      for (const otherInvite of db.teamInvites || []) {
        if (otherInvite.teamId === team.id && otherInvite.id !== invite.id && otherInvite.status === 'pending') {
          otherInvite.status = 'expired';
          otherInvite.respondedAt = now();
        }
      }
      team.activity = Array.isArray(team.activity) ? team.activity : [];
      team.activity.push({ id: id('tact'), type: 'joined', actorUserId: auth.user.id, targetUserId: auth.user.id, text: '@' + auth.user.username + ' joined the team', createdAt: now() });
      invite.status = 'accepted';
      invite.respondedAt = now();
      notify(db, team.ownerId, 'team_update', 'Team member joined', '@' + auth.user.username + ' joined ' + team.name + '.', '/teams');
      audit(db, { actorUserId: auth.user.id, action: 'team_joined', targetType: 'team', targetId: team.id });
    } else {
      invite.status = 'declined';
      invite.respondedAt = now();
      team.activity = Array.isArray(team.activity) ? team.activity : [];
      team.activity.push({ id: id('tact'), type: 'invite_declined', actorUserId: auth.user.id, targetUserId: auth.user.id, text: '@' + auth.user.username + ' declined an invite', createdAt: now() });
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
    const leaveLock = teamRosterLock(db, team);
    if (leaveLock) return redirect(res, '/teams?msg=' + encodeURIComponent(leaveLock));
    team.memberIds = team.memberIds.filter((uid) => uid !== auth.user.id);
    if (team.roles) delete team.roles[auth.user.id];
    team.activity = Array.isArray(team.activity) ? team.activity : [];
    team.activity.push({ id: id('tact'), type: 'left', actorUserId: auth.user.id, targetUserId: auth.user.id, text: '@' + auth.user.username + ' left the team', createdAt: now() });
    audit(db, { actorUserId: auth.user.id, action: 'team_left', targetType: 'team', targetId: team.id });
    saveDb(db);
    return redirect(res, '/teams?msg=' + encodeURIComponent('You left the team.'));
  }

  const teamTransfer = pathname.match(/^\/teams\/(team_[a-f0-9]+)\/transfer$/);
  if (req.method === 'POST' && teamTransfer) {
    const auth = requireUser(req, res, db); if (!auth) return;
    const team = db.teams.find((t) => t.id === teamTransfer[1]);
    if (!team || team.ownerId !== auth.user.id) return send(res, 403, views.errorPage({ status: 403, title: 'Not allowed', message: 'You do not have permission to do that here.', user: auth.user }));
    const body = await parseBody(req);
    const memberId = String(body.memberId || '');
    const newOwner = db.users.find((u) => u.id === memberId);
    if (!newOwner || memberId === team.ownerId || !(team.memberIds || []).includes(memberId)) return redirect(res, '/teams?msg=' + encodeURIComponent('Choose a current team member as the new owner.'));
    if (db.teams.filter((t) => t.ownerId === memberId).length >= 5) return redirect(res, '/teams?msg=' + encodeURIComponent('@' + newOwner.username + ' already owns 5 teams, the most one player can own.'));
    const previousOwnerId = team.ownerId;
    team.ownerId = memberId;
    team.roles = team.roles || {};
    team.roles[memberId] = 'owner';
    team.roles[previousOwnerId] = 'member';
    team.activity = Array.isArray(team.activity) ? team.activity : [];
    team.activity.push({ id: id('tact'), type: 'ownership_transfer', actorUserId: auth.user.id, targetUserId: memberId, text: 'Ownership transferred to @' + newOwner.username, createdAt: now() });
    notify(db, memberId, 'team_update', 'You are now team owner', 'Ownership of ' + team.name + ' was transferred to you.', '/teams');
    audit(db, { actorUserId: auth.user.id, action: 'team_ownership_transferred', targetType: 'team', targetId: team.id, before: { ownerId: previousOwnerId }, after: { ownerId: memberId } });
    saveDb(db);
    return redirect(res, '/teams?msg=' + encodeURIComponent('Team ownership transferred. You are now a member of the team.'));
  }

  const teamRemove = pathname.match(/^\/teams\/(team_[a-f0-9]+)\/remove$/);
  if (req.method === 'POST' && teamRemove) {
    const auth = requireUser(req, res, db); if (!auth) return;
    const team = db.teams.find((t) => t.id === teamRemove[1]);
    if (!team || team.ownerId !== auth.user.id) return send(res, 403, views.errorPage({ status: 403, title: 'Not allowed', message: 'You do not have permission to do that here.', user: auth.user }));
    const body = await parseBody(req);
    const memberId = String(body.memberId || '');
    const removeLock = memberId && memberId !== team.ownerId ? teamRosterLock(db, team) : '';
    if (removeLock) return redirect(res, '/teams?msg=' + encodeURIComponent(removeLock));
    if (memberId && memberId !== team.ownerId) {
      const removed = db.users.find((u) => u.id === memberId);
      team.memberIds = team.memberIds.filter((uid) => uid !== memberId);
      if (team.roles) delete team.roles[memberId];
      team.activity = Array.isArray(team.activity) ? team.activity : [];
      team.activity.push({ id: id('tact'), type: 'removed', actorUserId: auth.user.id, targetUserId: memberId, text: '@' + (removed?.username || 'player') + ' was removed', createdAt: now() });
      notify(db, memberId, 'team_update', 'Removed from team', 'You were removed from ' + team.name + '.', '/teams');
      audit(db, { actorUserId: auth.user.id, action: 'team_member_removed', targetType: 'team', targetId: team.id, after: { memberId } });
      saveDb(db);
    }
    return redirect(res, '/teams?msg=' + encodeURIComponent('Team member updated.'));
  }

  const teamDelete = pathname.match(/^\/teams\/(team_[a-f0-9]+)\/delete$/);
  if (req.method === 'POST' && teamDelete) {
    const auth = requireUser(req, res, db); if (!auth) return;
    const team = db.teams.find((t) => t.id === teamDelete[1]);
    if (!team || team.ownerId !== auth.user.id) return send(res, 403, views.errorPage({ status: 403, title: 'Not allowed', message: 'You do not have permission to do that here.', user: auth.user }));
    const deleteLock = teamRosterLock(db, team);
    if (deleteLock) return redirect(res, '/teams?msg=' + encodeURIComponent(deleteLock));
    const formerMembers = (team.memberIds || []).filter((uid) => uid !== auth.user.id);
    db.teams = db.teams.filter((t) => t.id !== team.id);
    db.teamInvites = db.teamInvites.filter((x) => x.teamId !== team.id);
    for (const uid of formerMembers) notify(db, uid, 'team_update', 'Team deleted', team.name + ' was deleted by its owner.', '/teams');
    audit(db, { actorUserId: auth.user.id, action: 'team_deleted', targetType: 'team', targetId: team.id, before: { name: team.name, members: team.memberIds } });
    saveDb(db);
    return redirect(res, '/teams?msg=' + encodeURIComponent('Team deleted.'));
  }

  if (req.method === 'GET' && pathname === '/tournaments') {
    const auth = viewerOrGuest(req, res, db); if (!auth) return;
    return send(res, 200, views.tournamentsPage(db, auth.user, url.searchParams.get('msg') || '', {
      tab: url.searchParams.get('tab'),
      region: url.searchParams.get('region'),
      q: url.searchParams.get('q')
    }));
  }

  const tournamentDetail = pathname.match(/^\/tournaments\/(trn_[a-f0-9]+)$/);
  if (req.method === 'GET' && tournamentDetail) {
    const auth = viewerOrGuest(req, res, db); if (!auth) return;
    const tournament = db.tournaments.find((item) => item.id === tournamentDetail[1] && !item.deletedAt);
    if (!tournament) return redirect(res, '/tournaments?msg=' + encodeURIComponent('Tournament not found.'));
    tournamentEngine.ensureTournament(tournament);
    return send(res, 200, views.tournamentDetailPage(db, auth.user, tournament, url.searchParams.get('msg') || ''));
  }

  // Reserve list (single elimination): join or leave before the start.
  const reserveTournament = pathname.match(/^\/tournaments\/(trn_[a-f0-9]+)\/reserve(\/leave)?$/);
  if (req.method === 'POST' && reserveTournament) {
    const auth = requireUser(req, res, db); if (!auth) return;
    const tournament = db.tournaments.find((item) => item.id === reserveTournament[1]);
    if (!tournament) return redirect(res, '/tournaments?msg=' + encodeURIComponent('Tournament not found.'));
    if (featurePaused(db, 'tournaments')) return redirect(res, '/tournaments/' + tournament.id + '?msg=' + encodeURIComponent('Tournament registration and check-in are temporarily unavailable.'));
    const body = await parseBody(req);
    let result;
    if (reserveTournament[2]) result = tournamentEngine.leaveReserve(db, tournament, auth.user);
    else if (featurePaused(db, 'tournamentJoin')) result = { error: 'New tournament sign-ups are closed: TokenBlox is winding down.' };
    else {
      const trnBlock = countries.blockMessage(db, req, auth.user, 'tournaments');
      if (trnBlock) return redirect(res, '/tournaments/' + tournament.id + '?msg=' + encodeURIComponent(trnBlock));
      result = tournamentEngine.joinReserve(db, tournament, auth.user, String(body.teamId || ''));
    }
    if (!result.error) saveDb(db);
    return redirect(res, '/tournaments/' + tournament.id + '?msg=' + encodeURIComponent(result.error || (reserveTournament[2] ? 'You left the reserve list.' : 'You are reserve #' + result.position + '.')));
  }
  const joinTournament = pathname.match(/^\/tournaments\/(trn_[a-f0-9]+)\/join$/);
  if (req.method === 'POST' && joinTournament) {
    const auth = requireUser(req, res, db); if (!auth) return;
    if (featurePaused(db, 'tournaments')) return redirect(res, '/tournaments/' + joinTournament[1] + '?msg=' + encodeURIComponent('Tournament registration and check-in are temporarily unavailable.'));
    if (featurePaused(db, 'tournamentJoin')) return redirect(res, '/tournaments/' + joinTournament[1] + '?msg=' + encodeURIComponent('New tournament sign-ups are closed: TokenBlox is winding down.'));
    const tournament = db.tournaments.find((item) => item.id === joinTournament[1]);
    if (!tournament) return redirect(res, '/tournaments?msg=' + encodeURIComponent('Tournament not found.'));
    const trnBlock = countries.blockMessage(db, req, auth.user, 'tournaments');
    if (trnBlock) return redirect(res, '/tournaments/' + tournament.id + '?msg=' + encodeURIComponent(trnBlock));
    const body = await parseBody(req);
    const result = tournamentEngine.registerEntrant(db, tournament, auth.user, String(body.teamId || ''));
    if (result.error) return redirect(res, '/tournaments/' + tournament.id + '?msg=' + encodeURIComponent(result.error));
    saveDb(db);
    if (result.lateJoin && result.match) return redirect(res, '/matches/' + result.match.id + '?msg=' + encodeURIComponent('You joined ' + tournament.title + ' and were paired with a waiting player. Your match has started.'));
    return redirect(res, '/tournaments/' + tournament.id + '?msg=' + encodeURIComponent('Tournament registration confirmed.'));
  }

  const closeLateJoins = pathname.match(/^\/admin\/tournaments\/(trn_[a-f0-9]+)\/close-late-joins$/);
  if (req.method === 'POST' && closeLateJoins) {
    const auth = requirePermission(req, res, db, 'tournaments'); if (!auth) return;
    const tournament = db.tournaments.find((item) => item.id === closeLateJoins[1]);
    if (!tournament) return redirect(res, '/admin/tournaments?msg=' + encodeURIComponent('Tournament not found.'));
    const conflict = tournamentEngine.staffConflict(db, tournament, auth.user, [], 'close late joins');
    if (conflict) return redirect(res, '/tournaments/' + tournament.id + '?msg=' + encodeURIComponent(conflict) + '#staff');
    const result = tournamentEngine.closeLateJoins(db, tournament, auth.user);
    if (!result.error) { tournamentEngine.syncTournament(db, tournament); saveDb(db); }
    return redirect(res, '/tournaments/' + tournament.id + '?msg=' + encodeURIComponent(result.error || 'Late joins closed. Waiting players go through on their bye.') + '#staff');
  }

  const withdrawTournament = pathname.match(/^\/tournaments\/(trn_[a-f0-9]+)\/withdraw$/);
  if (req.method === 'POST' && withdrawTournament) {
    const auth = requireUser(req, res, db); if (!auth) return;
    const tournament = db.tournaments.find((item) => item.id === withdrawTournament[1]);
    if (!tournament) return redirect(res, '/tournaments?msg=' + encodeURIComponent('Tournament not found.'));
    const result = tournamentEngine.withdrawEntrant(db, tournament, auth.user);
    if (result.error) return redirect(res, '/tournaments/' + tournament.id + '?msg=' + encodeURIComponent(result.error));
    saveDb(db);
    return redirect(res, '/tournaments/' + tournament.id + '?msg=' + encodeURIComponent('You left the tournament. Your slot is open again.'));
  }

  const checkInTournament = pathname.match(/^\/tournaments\/(trn_[a-f0-9]+)\/check-in$/);
  if (req.method === 'POST' && checkInTournament) {
    const auth = requireUser(req, res, db); if (!auth) return;
    if (featurePaused(db, 'tournaments')) return redirect(res, '/tournaments/' + checkInTournament[1] + '?msg=' + encodeURIComponent('Tournament registration and check-in are temporarily unavailable.'));
    const tournament = db.tournaments.find((item) => item.id === checkInTournament[1]);
    if (!tournament) return redirect(res, '/tournaments');
    const result = tournamentEngine.checkInEntrant(db, tournament, auth.user);
    if (result.error) return redirect(res, '/tournaments/' + tournament.id + '?msg=' + encodeURIComponent(result.error));
    saveDb(db);
    const checkedIn = result.reserve || result.entrant;
    return redirect(res, '/tournaments/' + tournament.id + '?msg=' + encodeURIComponent(checkedIn.checkedInAt ? (result.reserve ? 'Check-in complete. You are a checked-in reserve.' : 'Check-in complete.') : 'Your check-in was recorded. Your teammate must also check in.'));
  }

  const queueTournament = pathname.match(/^\/tournaments\/(trn_[a-f0-9]+)\/queue$/);
  if (req.method === 'POST' && queueTournament) {
    const auth = requireUser(req, res, db); if (!auth) return;
    if (featurePaused(db, 'tournaments')) return redirect(res, '/tournaments/' + queueTournament[1] + '?msg=' + encodeURIComponent('Tournament registration and check-in are temporarily unavailable.'));
    const tournament = db.tournaments.find((item) => item.id === queueTournament[1]);
    if (!tournament) return redirect(res, '/tournaments?msg=' + encodeURIComponent('Tournament not found.'));
    const result = tournamentEngine.queueLadderEntrant(db, tournament, auth.user);
    if (result.error) return redirect(res, '/tournaments/' + tournament.id + '?msg=' + encodeURIComponent(result.error));
    saveDb(db);
    if (result.matched && result.node?.matchId) return redirect(res, '/matches/' + result.node.matchId + '?msg=' + encodeURIComponent('Tournament opponent found. Complete the ready check.'));
    return redirect(res, '/tournaments/' + tournament.id + '?msg=' + encodeURIComponent('Searching for an eligible tournament opponent.'));
  }

  const leaveTournamentQueue = pathname.match(/^\/tournaments\/(trn_[a-f0-9]+)\/leave-queue$/);
  if (req.method === 'POST' && leaveTournamentQueue) {
    const auth = requireUser(req, res, db); if (!auth) return;
    const tournament = db.tournaments.find((item) => item.id === leaveTournamentQueue[1]);
    if (!tournament) return redirect(res, '/tournaments');
    const result = tournamentEngine.leaveLadderQueue(db, tournament, auth.user);
    if (result.error) return redirect(res, '/tournaments/' + tournament.id + '?msg=' + encodeURIComponent(result.error));
    saveDb(db);
    return redirect(res, '/tournaments/' + tournament.id + '?msg=' + encodeURIComponent(result.removed ? 'Tournament search cancelled.' : 'You were not searching.'));
  }

  if (req.method === 'GET' && pathname === '/support') {
    const auth = requireUser(req, res, db); if (!auth) return;
    const matchId = extractMatchId(url.searchParams.get('match') || '');
    const reportPlayer = String(url.searchParams.get('player') || '').trim();
    const maintenanceBlocked = db.settings?.maintenance?.enabled || db.settings?.maintenance?.support;
    const message = maintenanceBlocked ? 'Support ticket creation is temporarily unavailable.' : (url.searchParams.get('msg') || '');
    const topic = url.searchParams.get('topic') === 'username' ? 'username' : '';
    return send(res, maintenanceBlocked ? 503 : 200, views.supportPage(db, auth.user, message, matchId, reportPlayer, topic));
  }

  if (req.method === 'POST' && pathname === '/support') {
    const auth = requireUser(req, res, db); if (!auth) return;
    if (db.settings?.maintenance?.enabled || db.settings?.maintenance?.support) {
      return redirect(res, '/support?msg=' + encodeURIComponent('Support ticket creation is temporarily unavailable.'));
    }
    const body = await parseBody(req);
    const category = String(body.category || '');
    const details = String(body.details || '').trim();
    const evidenceUrl = String(body.evidenceUrl || '').trim();
    const rawMatchLink = String(body.matchLink || body.matchId || '').trim();
    const matchId = extractMatchId(rawMatchLink);
    const categoryInfo = SUPPORT_CATEGORIES[category];
    const mineTicket = (r) => r.userId === auth.user.id || Boolean(auth.user.discordId && r.discordUserId === auth.user.discordId);
    const openRequests = db.supportRequests.filter((r) => mineTicket(r) && ['open', 'escalated'].includes(String(r.status || 'open')));
    const openCount = openRequests.length;
    const duplicate = openRequests.find((r) => r.category === category && String(r.matchId || '') === String(matchId || ''));
    const latest = db.supportRequests.filter((r) => r.userId === auth.user.id).slice().sort((a,b) => new Date(b.createdAt) - new Date(a.createdAt))[0];
    // One open ticket at a time; a new one 15 seconds after the last one closed.
    const lastClosedMs = db.supportRequests.filter((r) => mineTicket(r) && r.resolvedAt).reduce((m, r) => Math.max(m, Date.parse(r.resolvedAt) || 0), 0);
    const cooldownActive = Date.now() - lastClosedMs < 15000;
    void latest;

    const supportLib = require('./lib/support');
    // Every category can be opened on the website (and gets its Discord queue card and room).
    // Match categories need a TokenBlox match the player played; a full link must point to this site.
    let linkHost = ''; try { linkHost = /^https?:\/\//i.test(rawMatchLink) ? new URL(rawMatchLink).hostname.toLowerCase() : ''; } catch { linkHost = '?'; }
    const foreignLink = Boolean(linkHost) && !supportLib.siteHosts().has(linkHost) && linkHost !== String(req.headers.host || '').split(':')[0].toLowerCase();
    let invalid = !categoryInfo ? 'Choose a valid support category.'
      : details.length < 8 ? 'Please explain the issue in a little more detail.'
      : details.length > 3500 ? 'Support details are too long.'
      : !validStreamableUrl(evidenceUrl) ? 'Evidence must be a Streamable link (streamable.com).'
      : (rawMatchLink && !matchId) || foreignLink ? 'Match link must point to a TokenBlox match.'
      : openCount >= 5 ? 'You already have several open support requests. Please wait for staff to review them.'
      : '';

    let match = null;
    if (!invalid && (matchId || categoryInfo?.matchRequired)) {
      if (!matchId) invalid = 'This support category requires a TokenBlox match link.';
      else {
        match = db.matches.find((m) => m.id === matchId);
        if (!match) invalid = 'That TokenBlox match could not be found.';
        else {
          const participantIds = v9._test.matchPlayerIds(match);
          if (!participantIds.includes(auth.user.id) && !auth.user.isAdmin) invalid = 'You can only submit match support for a match you participated in.';
        }
      }
    }

    // One open ticket at a time.
    const openInDiscord = openCount ? openRequests.find((r) => (r.messages || []).some((m) => m.kind === 'initial' && m.source === 'discord')) : null;
    if (!invalid && openCount) invalid = openInDiscord ? 'You already have an open ticket that you opened in Discord (' + openInDiscord.id + '). Use that one, or wait until it is closed before opening a new one.' : 'You already have an open ticket. Use that conversation, or wait until it is closed before opening a new one.';
    if (!invalid && cooldownActive) invalid = 'Please wait ' + Math.ceil((15000 - (Date.now() - lastClosedMs)) / 1000) + ' seconds after your last ticket closed before opening a new one.';
    if (invalid) return send(res, 400, views.supportPage(db, auth.user, invalid, matchId));

    // A ticket is always a ticket. Call staff in the match room is the fast way for a match
    // being played; the two are never mixed.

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
    for (const admin of roles.staffWith(db, 'support')) notify(db, admin.id, 'ticket_new', 'New support ticket', request.categoryLabel + ' · @' + auth.user.username, '/support/' + request.id);
    audit(db, { actorUserId: auth.user.id, action: 'support_created', targetType: 'support', targetId: request.id, after: { category, matchId: request.matchId, source: 'website' } });
    saveDb(db);
    return redirect(res, '/support/' + request.id + '?msg=' + encodeURIComponent('Support request submitted. Discord staff can reply from the synced ticket room.'));
  }

  const supportReopenRequest = pathname.match(/^\/support\/(sup_[a-f0-9]+)\/reopen-request$/);
  if (req.method === 'POST' && supportReopenRequest) {
    const auth = requireUser(req, res, db); if (!auth) return;
    const request = supportRequestForUser(db, supportReopenRequest[1], auth.user);
    if (!request) return send(res, 404, views.errorPage({ status: 404, title: 'Ticket not found', user: auth.user }));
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
    for (const admin of roles.staffWith(db, 'support')) {
      notify(db, admin.id, 'ticket_reopen', 'Reopen request pending', request.id + ' needs review.', '/support/' + request.id);
    }
    audit(db, { actorUserId: auth.user.id, action: 'support_reopen_requested', targetType: 'support', targetId: request.id, after: { reason, whatChanged, evidenceUrl: evidenceUrl || null } });
    saveDb(db);
    return redirect(res, '/support/' + request.id + '?msg=' + encodeURIComponent('Reopen request submitted for staff review.'));
  }

  // Rules, Terms and Privacy are linked from every footer, so anyone can read them; How it works
  // is the fourth Legal tab (reached from the Home cards and the Legal tabs only). A signed-in
  // player in good standing still gets the normal sidebar around them.
  if (req.method === 'GET' && ['/rules', '/terms', '/privacy', '/how-it-works'].includes(pathname)) {
    const viewer = currentUser(req, db).user;
    let user = null;
    if (viewer && viewer.discordId && !viewer.bannedAt && viewer.accountStanding !== 'suspended') {
      const auth = requireUser(req, res, db); if (!auth) return;
      user = auth.user;
    }
    const page = pathname === '/terms' ? legal.termsPage(user) : pathname === '/privacy' ? legal.privacyPage(user) : pathname === '/how-it-works' ? legal.howItWorksPage(user) : views.rulesPage(db, user);
    return send(res, 200, page);
  }

  if (req.method === 'GET' && pathname === '/admin/support') {
    const auth = requireView(req, res, db, 'support'); if (!auth) return;
    return send(res, 200, adminViews.supportQueuePage(db, auth.user, url.searchParams.get('msg') || '', {
      stage: url.searchParams.get('stage') || 'active',
      q: url.searchParams.get('q') || '',
      mine: url.searchParams.get('mine') === '1'
    }));
  }

  if (req.method === 'GET' && pathname === '/admin/players') {
    const auth = requirePermission(req, res, db, 'admin_panel'); if (!auth) return;
    return send(res, 200, adminViews.playersPage(db, auth.user, url.searchParams.get('msg') || '', {
      q: url.searchParams.get('q') || '',
      filter: url.searchParams.get('filter') || 'all',
      sort: url.searchParams.get('sort') || 'recent',
      page: Number(url.searchParams.get('page') || 1),
      open: /^usr_[a-f0-9]+$/.test(String(url.searchParams.get('open') || '')) ? url.searchParams.get('open') : ''
    }));
  }

  // One player's management tools, loaded when their row on Admin → Players is opened. Read only:
  // the same HTML the page renders for an open row, under the same permission.
  const playerTools = req.method === 'GET' && pathname.match(/^\/admin\/players\/(usr_[A-Za-z0-9]+)\/tools$/);
  if (playerTools) {
    const auth = requirePermission(req, res, db, 'admin_panel'); if (!auth) return;
    const target = (db.users || []).find((u) => u.id === playerTools[1]);
    if (!target) return send(res, 404, '<p class="muted">This player no longer exists.</p>');
    const back = moderation.adminReturn({ returnTo: url.searchParams.get('returnTo') }, '/admin/players?open=' + target.id);
    return send(res, 200, adminViews.playerManage(db, target, back, auth.user));
  }

  if (req.method === 'GET' && pathname === '/admin/tournaments') {
    const auth = requireView(req, res, db, 'tournaments'); if (!auth) return;
    return send(res, 200, adminViews.tournamentsAdminPage(db, auth.user, url.searchParams.get('msg') || ''));
  }

  // The overview's live panels refresh themselves from this fragment every few seconds.
  if (req.method === 'GET' && pathname === '/admin/live') {
    const auth = requirePermission(req, res, db, 'admin_panel'); if (!auth) return;
    return send(res, 200, adminViews.overviewLive(db, auth.user));
  }

  if (req.method === 'GET' && pathname === '/admin') {
    const auth = requirePermission(req, res, db, 'admin_panel'); if (!auth) return;
    return send(res, 200, adminViews.overviewPage(db, auth.user, url.searchParams.get('msg') || ''));
  }

  // Admin → Appeals → Ban appeals (lib/banAppeals.js): staff with Suspend and ban read and decide
  // ban appeals. Match appeals stay on /admin/appeals (lib/appealRoutes.js).
  if (req.method === 'GET' && pathname === '/admin/ban-appeals') {
    const auth = requirePermission(req, res, db, 'suspend_ban'); if (!auth) return;
    return send(res, 200, banAppealViews.adminPage(db, auth.user, { view: url.searchParams.get('view') === 'decided' ? 'decided' : 'pending', msg: url.searchParams.get('msg') || '' }));
  }
  const appealDecide = pathname.match(/^\/admin\/ban-appeals\/(apl_[a-f0-9]+)\/decide$/);
  if (req.method === 'POST' && appealDecide) {
    const auth = requirePermission(req, res, db, 'suspend_ban'); if (!auth) return;
    const body = await parseBody(req);
    const done = banAppeals.decide(db, banAppeals.byId(db, appealDecide[1]), auth.user, { decision: body.decision, reason: body.reason, via: 'website' });
    if (done.error) return redirect(res, '/admin/ban-appeals?msg=' + encodeURIComponent(done.error) + '#' + appealDecide[1]);
    saveDb(db);
    return redirect(res, '/admin/ban-appeals?msg=' + encodeURIComponent('Appeal ' + done.appeal.status + '.' + (done.lifted.length ? ' ' + done.lifted.join(', ') + '.' : '')));
  }

  // Privacy requests: the owner removes a closed account's personal details (lib/moderation.js
  // removePersonalDetails). Fresh two-step code, a reason and the typed confirmation.
  const removeDetails = pathname.match(/^\/admin\/users\/(usr_[a-f0-9]+)\/remove-personal-details$/);
  if (req.method === 'POST' && removeDetails) {
    const auth = requireAdmin(req, res, db); if (!auth) return;
    const body = await parseBody(req);
    const back = (msg) => redirect(res, moderation.withMsg(moderation.adminReturn(body), msg));
    if (!roles.isOwner(auth.user)) return back('Only the owner can remove personal details.');
    const codeProblem = v9.freshCodeProblem(db, auth); if (codeProblem) return back(codeProblem);
    const r = moderation.removePersonalDetails(db, auth.user, db.users.find((u) => u.id === removeDetails[1]), { reason: body.reason, confirm: body.confirm });
    if (r.error) return back(r.error);
    saveDb(db);
    return back('Personal details removed.');
  }

  const adminUserAction = pathname.match(/^\/admin\/users\/(usr_[a-f0-9]+)\/(hide-leaderboard|show-leaderboard|hide-profile|show-profile|ban|unban)$/);
  if (req.method === 'POST' && adminUserAction) {
    const auth = requirePermission(req, res, db, 'suspend_ban'); if (!auth) return;
    const target = db.users.find((u) => u.id === adminUserAction[1]);
    const action = adminUserAction[2];
    const body = await parseBody(req);
    const back = moderation.adminReturn(body);
    const reason = String(body.reason || '').trim().slice(0, 500);
    if (!target) return redirect(res, moderation.withMsg(back, 'Player not found.'));
    if (!roles.canActOn(auth.user, target) || (action === 'ban' && target.id === auth.user.id)) return redirect(res, moderation.withMsg(back, 'You can only do this to players ranked below you.'));
    if (action === 'ban' && reason.length < 5) return redirect(res, moderation.withMsg(back, 'Give a reason of at least 5 characters before blocking an account.'));
    const beforeState = { bannedAt: target.bannedAt || null, profileHiddenAt: target.profileHiddenAt || null, leaderboardHiddenAt: target.leaderboardHiddenAt || null };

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
      const ips = Array.from(new Set([...(target.knownIps || []), target.lastIp].filter((ip) => ip && !security.isPrivateAddress(ip))));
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

    if (action === 'ban') target.banReason = reason;
    if (action === 'unban') target.banReason = null;
    db.adminActions.push({ id: id('adm'), adminId: auth.user.id, action: `${action} @${target.username}`, createdAt: now() });
    moderation.addHistory(target, { action: action.replaceAll('-', '_'), reason: reason || null, byUserId: auth.user.id });
    audit(db, { actorUserId: auth.user.id, action: 'admin_user_' + action.replaceAll('-', '_'), targetType: 'user', targetId: target.id, before: beforeState, after: { bannedAt: target.bannedAt || null, profileHiddenAt: target.profileHiddenAt || null, leaderboardHiddenAt: target.leaderboardHiddenAt || null, reason: reason || null } });
    notify(db, target.id, action === 'ban' ? 'security' : 'moderation', 'Account status updated', 'Staff changed your TokenBlox account status.' + (reason ? ' Reason: ' + reason : ''), '/profile');
    saveDb(db);
    const labels = { 'hide-leaderboard': 'removed from the leaderboard', 'show-leaderboard': 'restored to the leaderboard', 'hide-profile': 'profile hidden', 'show-profile': 'profile visible again', ban: 'blocked', unban: 'unblocked' };
    return redirect(res, moderation.withMsg(back, '@' + target.username + ' ' + labels[action] + '.'));
  }

  if (req.method === 'POST' && pathname === '/admin/tournaments') {
    const auth = requirePermission(req, res, db, 'tournaments'); if (!auth) return;
    const body = await parseBody(req);
    const parsed = tournamentSettings.parseTournamentSettings(db, body, null);
    if (parsed.error) return redirect(res, '/admin/tournaments?msg=' + encodeURIComponent(parsed.error) + '#tournamentBuilder');
    const v = parsed.values;
    const tournament = {
      id: id('trn'),
      ...v,
      ruleset: 'Standard',
      maxPlayers: v.maxEntrants,
      status: 'open',
      playerIds: [],
      teamIds: [],
      entrants: [],
      bracketStages: [],
      matchIds: [],
      prizeTransactionIds: [],
      createdAt: now(),
      createdByUserId: auth.user.id,
      needsAdmin: false,
      phase: ['most_wins','points_race'].includes(v.format) ? 'ladder' : v.format === 'groups_bracket' ? 'groups' : 'competition',
      ladderQueue: [],
      ladderMatches: [],
      opponentHistory: [],
      roundSchedule: [],
      groups: [],
      groupRoundSchedule: [],
      pausedAt: null,
      endsAt: null
    };
    tournamentEngine.ensureTournament(tournament);
    db.tournaments.push(tournament);
    { const funded = prizeCodeRefusal(db, auth, tournament) || tournamentEngine.fundPrize(db, tournament, auth.user); if (funded.error) { db.tournaments.pop(); return redirect(res, '/admin/tournaments?msg=' + encodeURIComponent(funded.error) + '#tournamentBuilder'); } }
    const templateName = String(body.templateName || v.title || '').trim().slice(0, 60);
    if (String(body.saveTemplate || '') === '1' && templateName) {
      db.tournamentTemplates = Array.isArray(db.tournamentTemplates) ? db.tournamentTemplates : [];
      const templateData = { name: templateName, title: v.title, format: v.format, mode: v.mode, region: v.region, maxEntrants: v.maxEntrants, prizeTokens: v.prizeCents / 100, form: tournamentSettings.templateForm(body) };
      const existing = db.tournamentTemplates.find((item) => String(item.name || '').toLowerCase() === templateName.toLowerCase());
      if (existing) Object.assign(existing, templateData, { updatedAt: now(), updatedByUserId: auth.user.id });
      else db.tournamentTemplates.push({ id: id('ttpl'), ...templateData, createdAt: now(), createdByUserId: auth.user.id, updatedAt: now(), updatedByUserId: auth.user.id });
      audit(db, { actorUserId: auth.user.id, action: 'tournament_template_saved', targetType: 'tournament_template', after: { name: templateName, format: v.format, mode: v.mode } });
    }
    db.adminActions.push({ id: id('adm'), adminId: auth.user.id, action: 'Created tournament ' + v.title, createdAt: now() });
    for (const u of db.users) if (!u.bannedAt) notify(db, u.id, 'tournament', 'New tournament', v.title + ' is now open in ' + v.region + '.' + (v.startsAt ? ' It has a scheduled start time.' : ''), '/tournaments/' + tournament.id);
    audit(db, { actorUserId: auth.user.id, action: 'tournament_created', targetType: 'tournament', targetId: tournament.id, after: { ...v, extraRules: v.extraRules.length } });
    saveDb(db);
    return redirect(res, '/tournaments/' + tournament.id + '?msg=' + encodeURIComponent('Tournament created.' + discordAnnouncementNote(db)));
  }

  // Edit an existing tournament's settings. Before it starts everything can change; once it
  // is running only texts, the ready-check and no-show rules and the prizes can.
  const editTournament = pathname.match(/^\/admin\/tournaments\/(trn_[a-f0-9]+)\/settings$/);
  if (req.method === 'POST' && editTournament) {
    const auth = requirePermission(req, res, db, 'tournaments'); if (!auth) return;
    const tournament = db.tournaments.find((t) => t.id === editTournament[1]);
    if (!tournament) return send(res, 404, views.errorPage({ status: 404, user: auth.user }));
    tournamentEngine.ensureTournament(tournament);
    const body = await parseBody(req);
    const back = '/tournaments/' + tournament.id;
    // Staff who play leave its settings to others; once it has started (prizes can still
    // change), nobody ranked below one of its players may change them either.
    const started = !['open', 'full', 'checkin'].includes(String(tournament.status));
    const conflict = tournamentEngine.staffConflict(db, tournament, auth.user, started ? 'all' : [], 'change its settings');
    if (conflict) return redirect(res, back + '?msg=' + encodeURIComponent(conflict) + '#staff');
    const parsed = tournamentSettings.parseTournamentSettings(db, body, tournament);
    if (parsed.error) return redirect(res, back + '?msg=' + encodeURIComponent(parsed.error) + '#staff');
    const before = { title: tournament.title, prizeCents: tournament.prizeCents, prizeSplit: tournament.prizeSplit, maxEntrants: tournament.maxEntrants, format: tournament.format };
    // A refused edit changes nothing: the whole tournament is put back as it was (fundPrize
    // itself changes no money when it refuses).
    const unchanged = JSON.stringify(tournament);
    const { startsAt, ...changes } = parsed.values;
    Object.assign(tournament, changes, { maxPlayers: changes.maxEntrants, updatedAt: now(), updatedByUserId: auth.user.id });
    if (!parsed.started) tournament.phase = ['most_wins','points_race'].includes(tournament.format) ? 'ladder' : tournament.format === 'groups_bracket' ? 'groups' : 'competition';
    if (['open','full'].includes(tournament.status)) tournament.status = tournament.entrants.length >= tournament.maxEntrants ? 'full' : 'open';
    tournamentEngine.ensureTournament(tournament);
    { const funded = prizeCodeRefusal(db, auth, tournament) || tournamentEngine.fundPrize(db, tournament, auth.user); if (funded.error) { const old = JSON.parse(unchanged); for (const key of Object.keys(tournament)) if (!(key in old)) delete tournament[key]; Object.assign(tournament, old); return redirect(res, back + '?msg=' + encodeURIComponent(funded.error) + '#staff'); } }
    audit(db, { actorUserId: auth.user.id, action: 'tournament_settings_updated', targetType: 'tournament', targetId: tournament.id, before, after: { title: tournament.title, prizeCents: tournament.prizeCents, prizeSplit: tournament.prizeSplit, maxEntrants: tournament.maxEntrants, format: tournament.format } });
    saveDb(db);
    return redirect(res, back + '?msg=' + encodeURIComponent('Tournament settings saved.') + '#staff');
  }

  // Turn a saved template into a new tournament (same form values, fresh start time).
  const useTournamentTemplate = pathname.match(/^\/admin\/tournament-templates\/(ttpl_[a-f0-9]+)\/create$/);
  if (req.method === 'POST' && useTournamentTemplate) {
    const auth = requirePermission(req, res, db, 'tournaments'); if (!auth) return;
    const template = (db.tournamentTemplates || []).find((item) => item.id === useTournamentTemplate[1]);
    if (!template) return redirect(res, '/admin/tournaments?msg=' + encodeURIComponent('Tournament template not found.'));
    const form = template.form || tournamentSettings.legacyTemplateForm(template);
    const parsed = tournamentSettings.parseTournamentSettings(db, form, null);
    if (parsed.error) return redirect(res, '/admin/tournaments?msg=' + encodeURIComponent('Template could not be used: ' + parsed.error));
    const v = parsed.values;
    const tournament = { id: id('trn'), ...v, ruleset: 'Standard', maxPlayers: v.maxEntrants, status: 'open', playerIds: [], teamIds: [], entrants: [], bracketStages: [], matchIds: [], prizeTransactionIds: [], createdAt: now(), createdByUserId: auth.user.id, needsAdmin: false, ladderQueue: [], ladderMatches: [], opponentHistory: [], roundSchedule: [], groups: [], groupRoundSchedule: [], pausedAt: null, endsAt: null };
    tournamentEngine.ensureTournament(tournament);
    db.tournaments.push(tournament);
    { const funded = prizeCodeRefusal(db, auth, tournament) || tournamentEngine.fundPrize(db, tournament, auth.user); if (funded.error) { db.tournaments.pop(); return redirect(res, '/admin/tournaments?msg=' + encodeURIComponent(funded.error)); } }
    for (const u of db.users) if (!u.bannedAt) notify(db, u.id, 'tournament', 'New tournament', v.title + ' is now open in ' + v.region + '.', '/tournaments/' + tournament.id);
    audit(db, { actorUserId: auth.user.id, action: 'tournament_created', targetType: 'tournament', targetId: tournament.id, after: { title: v.title, fromTemplate: template.id } });
    saveDb(db);
    return redirect(res, '/tournaments/' + tournament.id + '?msg=' + encodeURIComponent('Tournament created from the template.' + discordAnnouncementNote(db)));
  }

  const deleteTournamentTemplate = pathname.match(/^\/admin\/tournament-templates\/(ttpl_[a-f0-9]+)\/delete$/);
  if (req.method === 'POST' && deleteTournamentTemplate) {
    const auth = requirePermission(req, res, db, 'tournaments'); if (!auth) return;
    db.tournamentTemplates = Array.isArray(db.tournamentTemplates) ? db.tournamentTemplates : [];
    const template = db.tournamentTemplates.find((item) => item.id === deleteTournamentTemplate[1]);
    if (!template) return redirect(res, '/admin/tournaments?msg=' + encodeURIComponent('Tournament template not found.'));
    db.tournamentTemplates = db.tournamentTemplates.filter((item) => item.id !== template.id);
    audit(db, { actorUserId: auth.user.id, action:'tournament_template_deleted', targetType:'tournament_template', targetId:template.id, before:{name:template.name} });
    saveDb(db);
    return redirect(res, '/admin/tournaments?msg=' + encodeURIComponent('Tournament template deleted.'));
  }

  const setTournamentSeed = pathname.match(/^\/admin\/tournaments\/(trn_[a-f0-9]+)\/entrants\/([^/]+)\/seed$/);
  if (req.method === 'POST' && setTournamentSeed) {
    const auth = requirePermission(req, res, db, 'tournaments'); if (!auth) return;
    const tournament = db.tournaments.find((item) => item.id === setTournamentSeed[1]);
    if (!tournament) return redirect(res, '/admin/tournaments?msg=' + encodeURIComponent('Tournament not found.'));
    const body = await parseBody(req);
    const conflict = tournamentEngine.staffConflict(db, tournament, auth.user, [], 'set the seeds');
    if (conflict) return redirect(res, '/tournaments/' + tournament.id + '?msg=' + encodeURIComponent(conflict));
    const result = tournamentEngine.setManualSeed(db, tournament, decodeURIComponent(setTournamentSeed[2]), Number(body.seed), auth.user.id);
    if (result.error) return redirect(res, '/tournaments/' + tournament.id + '?msg=' + encodeURIComponent(result.error));
    saveDb(db);
    return redirect(res, '/tournaments/' + tournament.id + '?msg=' + encodeURIComponent('Manual seed updated.'));
  }

  const removeTournamentEntrant = pathname.match(/^\/admin\/tournaments\/(trn_[a-f0-9]+)\/entrants\/([^/]+)\/remove$/);
  if (req.method === 'POST' && removeTournamentEntrant) {
    const auth = requirePermission(req, res, db, 'tournaments'); if (!auth) return;
    const tournament = db.tournaments.find((item) => item.id === removeTournamentEntrant[1]);
    if (!tournament) return redirect(res, '/admin/tournaments?msg=' + encodeURIComponent('Tournament not found.'));
    const body = await parseBody(req);
    const entrantId = decodeURIComponent(removeTournamentEntrant[2]);
    const conflict = tournamentEngine.staffConflict(db, tournament, auth.user, [entrantId], 'remove entrants');
    if (conflict) return redirect(res, '/tournaments/' + tournament.id + '?msg=' + encodeURIComponent(conflict));
    const result = tournamentEngine.removeEntrantBeforeStart(db, tournament, entrantId, String(body.reason || ''), auth.user.id);
    if (result.error) return redirect(res, '/tournaments/' + tournament.id + '?msg=' + encodeURIComponent(result.error));
    saveDb(db);
    return redirect(res, '/tournaments/' + tournament.id + '?msg=' + encodeURIComponent('Entrant removed. The slot is available again.'));
  }

  const reopenTournamentRegistration = pathname.match(/^\/admin\/tournaments\/(trn_[a-f0-9]+)\/reopen-registration$/);
  if (req.method === 'POST' && reopenTournamentRegistration) {
    const auth = requirePermission(req, res, db, 'tournaments'); if (!auth) return;
    const tournament = db.tournaments.find((item) => item.id === reopenTournamentRegistration[1]);
    if (!tournament) return redirect(res, '/admin/tournaments?msg=' + encodeURIComponent('Tournament not found.'));
    const conflict = tournamentEngine.staffConflict(db, tournament, auth.user, [], 'reopen registration');
    if (conflict) return redirect(res, '/tournaments/' + tournament.id + '?msg=' + encodeURIComponent(conflict));
    const result = tournamentEngine.reopenRegistration(db, tournament, auth.user.id);
    if (result.error) return redirect(res, '/tournaments/' + tournament.id + '?msg=' + encodeURIComponent(result.error));
    saveDb(db);
    return redirect(res, '/tournaments/' + tournament.id + '?msg=' + encodeURIComponent('Registration reopened. Existing check-ins were reset.'));
  }

  const scheduleTournament = pathname.match(/^\/admin\/tournaments\/(trn_[a-f0-9]+)\/schedule$/);
  if (req.method === 'POST' && scheduleTournament) {
    const auth = requirePermission(req, res, db, 'tournaments'); if (!auth) return;
    const tournament = db.tournaments.find((item) => item.id === scheduleTournament[1]);
    if (!tournament) return redirect(res, '/admin/tournaments?msg=' + encodeURIComponent('Tournament not found.'));
    const body = await parseBody(req);
    const conflict = tournamentEngine.staffConflict(db, tournament, auth.user, [], 'change the start time');
    if (conflict) return redirect(res, '/tournaments/' + tournament.id + '?msg=' + encodeURIComponent(conflict));
    const clearing = String(body.clear || '') === '1';
    const schedule = clearing ? { startsAt: null } : tournamentEngine.parseStartsAt(body);
    if (schedule.error) return redirect(res, '/tournaments/' + tournament.id + '?msg=' + encodeURIComponent(schedule.error));
    if (!clearing && !schedule.startsAt) return redirect(res, '/tournaments/' + tournament.id + '?msg=' + encodeURIComponent('Choose a start date and time.'));
    if (body.checkInLeadMinutes !== undefined) tournament.checkInLeadMinutes = Math.max(5, Math.min(240, Number(body.checkInLeadMinutes) || 15));
    const result = tournamentEngine.rescheduleTournament(db, tournament, schedule.startsAt, auth.user.id);
    if (result.error) return redirect(res, '/tournaments/' + tournament.id + '?msg=' + encodeURIComponent(result.error));
    saveDb(db);
    return redirect(res, '/tournaments/' + tournament.id + '?msg=' + encodeURIComponent(clearing ? 'Scheduled start removed. Start the tournament manually.' : 'Start time saved. Registered players were notified.'));
  }

  const openTournamentCheckIn = pathname.match(/^\/admin\/tournaments\/(trn_[a-f0-9]+)\/open-checkin$/);
  if (req.method === 'POST' && openTournamentCheckIn) {
    const auth = requirePermission(req, res, db, 'tournaments'); if (!auth) return;
    const tournament = db.tournaments.find((item) => item.id === openTournamentCheckIn[1]);
    if (!tournament) return redirect(res, '/admin/tournaments?msg=' + encodeURIComponent('Tournament not found.'));
    const conflict = tournamentEngine.staffConflict(db, tournament, auth.user, [], 'open check-in');
    if (conflict) return redirect(res, '/tournaments/' + tournament.id + '?msg=' + encodeURIComponent(conflict));
    const result = tournamentEngine.openCheckIn(db, tournament, auth.user.id);
    if (result.error) return redirect(res, '/tournaments/' + tournament.id + '?msg=' + encodeURIComponent(result.error));
    saveDb(db);
    return redirect(res, '/tournaments/' + tournament.id + '?msg=' + encodeURIComponent('Check-in opened.'));
  }

  const startTournament = pathname.match(/^\/admin\/tournaments\/(trn_[a-f0-9]+)\/start$/);
  if (req.method === 'POST' && startTournament) {
    const auth = requirePermission(req, res, db, 'tournaments'); if (!auth) return;
    const tournament = db.tournaments.find((item) => item.id === startTournament[1]);
    if (!tournament) return redirect(res, '/admin/tournaments?msg=' + encodeURIComponent('Tournament not found.'));
    const conflict = tournamentEngine.staffConflict(db, tournament, auth.user, [], 'start it');
    if (conflict) return redirect(res, '/tournaments/' + tournament.id + '?msg=' + encodeURIComponent(conflict));
    const result = tournamentEngine.startTournament(db, tournament, auth.user.id);
    if (result.error) return redirect(res, '/tournaments/' + tournament.id + '?msg=' + encodeURIComponent(result.error));
    saveDb(db);
    return redirect(res, '/tournaments/' + tournament.id + '?msg=' + encodeURIComponent('Tournament bracket started.'));
  }

  const pauseTournament = pathname.match(/^\/admin\/tournaments\/(trn_[a-f0-9]+)\/pause$/);
  if (req.method === 'POST' && pauseTournament) {
    const auth = requirePermission(req, res, db, 'tournaments'); if (!auth) return;
    const tournament = db.tournaments.find((item) => item.id === pauseTournament[1]);
    if (!tournament) return redirect(res, '/admin');
    const conflict = tournamentEngine.staffConflict(db, tournament, auth.user, [], 'pause it');
    if (conflict) return redirect(res, '/tournaments/' + tournament.id + '?msg=' + encodeURIComponent(conflict));
    const result = tournamentEngine.pauseTournament(db, tournament, auth.user.id);
    if (result.error) return redirect(res, '/tournaments/' + tournament.id + '?msg=' + encodeURIComponent(result.error));
    saveDb(db);
    return redirect(res, '/tournaments/' + tournament.id + '?msg=' + encodeURIComponent('Tournament paused.'));
  }

  const resumeTournament = pathname.match(/^\/admin\/tournaments\/(trn_[a-f0-9]+)\/resume$/);
  if (req.method === 'POST' && resumeTournament) {
    const auth = requirePermission(req, res, db, 'tournaments'); if (!auth) return;
    const tournament = db.tournaments.find((item) => item.id === resumeTournament[1]);
    if (!tournament) return redirect(res, '/admin');
    const conflict = tournamentEngine.staffConflict(db, tournament, auth.user, [], 'resume it');
    if (conflict) return redirect(res, '/tournaments/' + tournament.id + '?msg=' + encodeURIComponent(conflict));
    const result = tournamentEngine.resumeTournament(db, tournament, auth.user.id);
    if (result.error) return redirect(res, '/tournaments/' + tournament.id + '?msg=' + encodeURIComponent(result.error));
    saveDb(db);
    return redirect(res, '/tournaments/' + tournament.id + '?msg=' + encodeURIComponent('Tournament resumed.'));
  }

  const payUnpaidTournament = pathname.match(/^\/admin\/tournaments\/(trn_[a-f0-9]+)\/pay-unpaid$/);
  if (req.method === 'POST' && payUnpaidTournament) {
    const auth = requirePermission(req, res, db, 'tournaments'); if (!auth) return;
    const tournament = db.tournaments.find((item) => item.id === payUnpaidTournament[1]);
    if (!tournament) return send(res, 404, views.errorPage({ status: 404, user: auth.user }));
    const codeProblem = v9.freshCodeProblem(db, auth);
    if (codeProblem) return redirect(res, '/tournaments/' + tournament.id + '?msg=' + encodeURIComponent(codeProblem) + '#staff');
    const r = tournamentEngine.payUnpaidPrizes(db, tournament, auth.user);
    if (!r.error) saveDb(db);
    return redirect(res, '/tournaments/' + tournament.id + '?msg=' + encodeURIComponent(r.error || (r.paidCount + ' unpaid prize(s) paid.' + (r.failedCount ? ' ' + r.failedCount + ' could not be paid and stay on the list.' : ''))) + '#staff');
  }
  const finalizeTournament = pathname.match(/^\/admin\/tournaments\/(trn_[a-f0-9]+)\/finalize$/);
  if (req.method === 'POST' && finalizeTournament) {
    const auth = requirePermission(req, res, db, 'tournaments'); if (!auth) return;
    const tournament = db.tournaments.find((item) => item.id === finalizeTournament[1]);
    if (!tournament) return redirect(res, '/admin');
    const body = await parseBody(req);
    const conflict = tournamentEngine.staffConflict(db, tournament, auth.user, [], 'finalize it');
    if (conflict) return redirect(res, '/tournaments/' + tournament.id + '?msg=' + encodeURIComponent(conflict));
    const result = tournamentEngine.finalizeTournament(db, tournament, String(body.reason || ''), auth.user.id);
    if (result.error) return redirect(res, '/tournaments/' + tournament.id + '?msg=' + encodeURIComponent(result.error));
    saveDb(db);
    return redirect(res, '/tournaments/' + tournament.id + '?msg=' + encodeURIComponent('Tournament standings finalized.'));
  }

  const disqualifyTournamentEntrant = pathname.match(/^\/admin\/tournaments\/(trn_[a-f0-9]+)\/entrants\/([^/]+)\/disqualify$/);
  if (req.method === 'POST' && disqualifyTournamentEntrant) {
    const auth = requirePermission(req, res, db, 'tournaments'); if (!auth) return;
    const tournament = db.tournaments.find((item) => item.id === disqualifyTournamentEntrant[1]);
    if (!tournament) return redirect(res, '/admin');
    const body = await parseBody(req);
    const entrantId = decodeURIComponent(disqualifyTournamentEntrant[2]);
    const conflict = tournamentEngine.staffConflict(db, tournament, auth.user, [entrantId], 'disqualify players');
    if (conflict) return redirect(res, '/tournaments/' + tournament.id + '?msg=' + encodeURIComponent(conflict));
    const result = tournamentEngine.disqualifyEntrant(db, tournament, entrantId, String(body.reason || ''), auth.user.id);
    if (result.error) return redirect(res, '/tournaments/' + tournament.id + '?msg=' + encodeURIComponent(result.error));
    saveDb(db);
    return redirect(res, '/tournaments/' + tournament.id + '?msg=' + encodeURIComponent('Entrant disqualified.'));
  }

  const forceTournamentWinner = pathname.match(/^\/admin\/tournaments\/(trn_[a-f0-9]+)\/bracket\/(tbm_[a-f0-9]+)\/winner$/);
  if (req.method === 'POST' && forceTournamentWinner) {
    const auth = requirePermission(req, res, db, 'tournaments'); if (!auth) return;
    const tournament = db.tournaments.find((item) => item.id === forceTournamentWinner[1]);
    if (!tournament) return redirect(res, '/admin');
    const body = await parseBody(req);
    const node = tournamentEngine.bracketMatchById(tournament, forceTournamentWinner[2])?.match;
    const conflict = tournamentEngine.staffConflict(db, tournament, auth.user, node ? [node.entrantAId, node.entrantBId] : [], 'decide its matches');
    if (conflict) return redirect(res, '/tournaments/' + tournament.id + '?msg=' + encodeURIComponent(conflict));
    const result = tournamentEngine.forceBracketWinner(db, tournament, forceTournamentWinner[2], String(body.winnerEntrantId || ''), String(body.reason || ''), auth.user.id);
    if (result.error) return redirect(res, '/tournaments/' + tournament.id + '?msg=' + encodeURIComponent(result.error));
    saveDb(db);
    return redirect(res, '/tournaments/' + tournament.id + '?msg=' + encodeURIComponent('Bracket result updated.'));
  }

  // Owner only, fresh two-step code: correct a recorded result (lib/tournaments.js correctResult).
  const correctTournamentResult = pathname.match(/^\/admin\/tournaments\/(trn_[a-f0-9]+)\/correct-result$/);
  if (req.method === 'POST' && correctTournamentResult) {
    const auth = requirePermission(req, res, db, 'tournaments'); if (!auth) return;
    const tournament = db.tournaments.find((item) => item.id === correctTournamentResult[1]);
    if (!tournament) return redirect(res, '/admin');
    const body = await parseBody(req);
    const back = (m) => redirect(res, '/tournaments/' + tournament.id + '?msg=' + encodeURIComponent(m) + '#staff');
    if (!roles.isOwner(auth.user)) return back('Only the owner can correct a recorded result.');
    const codeProblem = v9.freshCodeProblem(db, auth);
    if (codeProblem) return back(codeProblem);
    const result = tournamentEngine.correctResult(db, tournament, String(body.nodeId || ''), String(body.reason || ''), auth.user);
    if (result.error) return back(result.error);
    saveDb(db);
    return back('Result corrected.' + (result.replay ? ' The next match starts again with the corrected player.' : ''));
  }

  const cancelTournament = pathname.match(/^\/admin\/tournaments\/(trn_[a-f0-9]+)\/cancel$/);
  if (req.method === 'POST' && cancelTournament) {
    const auth = requirePermission(req, res, db, 'tournaments'); if (!auth) return;
    const tournament = db.tournaments.find((item) => item.id === cancelTournament[1]);
    if (!tournament) return redirect(res, '/admin');
    const body = await parseBody(req);
    // Cancelling undoes every result and releases the prize: never by staff who play, nor by
    // anyone ranked below one of its players.
    const conflict = tournamentEngine.staffConflict(db, tournament, auth.user, 'all', 'cancel it');
    if (conflict) return redirect(res, '/tournaments/' + tournament.id + '?msg=' + encodeURIComponent(conflict));
    const result = tournamentEngine.cancelTournament(db, tournament, String(body.reason || ''), auth.user.id);
    if (result.error) return redirect(res, '/tournaments/' + tournament.id + '?msg=' + encodeURIComponent(result.error));
    saveDb(db);
    return redirect(res, '/tournaments/' + tournament.id + '?msg=' + encodeURIComponent('Tournament cancelled.'));
  }

  // Delete a past (completed or cancelled) tournament from every list. It is only hidden:
  // prizes already paid, their ledger entries and player stats stay exactly as they are.
  const deleteTournament = pathname.match(/^\/admin\/tournaments\/(trn_[a-f0-9]+)\/delete$/);
  if (req.method === 'POST' && deleteTournament) {
    const auth = requirePermission(req, res, db, 'delete_content'); if (!auth) return;
    const tournament = db.tournaments.find((item) => item.id === deleteTournament[1] && !item.deletedAt);
    // Back to the page the button was on (only our own tournament lists).
    const delBody = await parseBody(req);
    const backTo = ['/tournaments?tab=past', '/admin/tournaments'].includes(String(delBody.back || '')) ? String(delBody.back) : '/admin/tournaments';
    const backMsg = (m) => backTo + (backTo.includes('?') ? '&' : '?') + 'msg=' + encodeURIComponent(m);
    if (!tournament) return redirect(res, backMsg('Tournament not found.'));
    if (!['completed', 'cancelled'].includes(String(tournament.status))) return redirect(res, backMsg('Only finished or cancelled tournaments can be deleted. Cancel it first.'));
    tournament.deletedAt = now(); tournament.deletedByUserId = auth.user.id;
    audit(db, { actorUserId: auth.user.id, action: 'tournament_deleted', targetType: 'tournament', targetId: tournament.id, before: { title: tournament.title, status: tournament.status } });
    saveDb(db);
    return redirect(res, backMsg('Tournament deleted.'));
  }

  // Unknown address: show the 404 inside the app shell when the visitor is signed in.
  const lost = currentUser(req, db).user;
  const shell = lost && lost.discordId && !lost.bannedAt ? lost : null;
  if (shell) decorateViewer(db, shell);
  return send(res, 404, views.errorPage({ status: 404, user: shell }));
}

// ---------- The front door ----------
// Every request passes through here first:
// 1. blocked addresses are turned away before any work is done;
// 2. the request filter drops exploit probes and scanner traffic;
// 3. state-changing requests from another website are refused (CSRF), and only form,
//    upload and JSON bodies are accepted;
// 4. the body is read in full first (size and time limited), then the request runs on its
//    own, one at a time, so two requests can never interleave a balance check and a ledger
//    write (no double spends, double joins or duplicated payouts);
// 5. a double-submitted form (same one-time key from public/app.js) runs only once.
const FORM_LIMIT_BYTES = 256 * 1024;
const JSON_LIMIT_BYTES = 1024 * 1024;
let uploadsInFlight = 0;
const idemSeen = new Map();
const IDEM_MAX = 50000;

function plain(res, status, text, headers = {}) {
  if (res.headersSent) { try { res.end(); } catch {} return; }
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers });
  res.end(text);
}

// Security events from refused requests are written at most once every few seconds, so a
// flood of bad requests cannot turn into a flood of full database writes.
function noteEvent(event) {
  try {
    const db = loadDb(); security.logEvent(db, event);
    if (!EVENT_SAVE_DELAY_MS) return saveDb(db);
    require('./lib/store').saveSoon(EVENT_SAVE_DELAY_MS, { keep: true });
  } catch (err) { console.error('[security event]', err.message); }
}
// Tests can shorten the wait (never in production).
const EVENT_SAVE_DELAY_MS = process.env.NODE_ENV !== 'production' && process.env.PF_EVENT_SAVE_MS !== undefined ? Math.max(0, Number(process.env.PF_EVENT_SAVE_MS) || 0) : 3000;

function withIdempotency(req, res, run) {
  if (!/x-www-form-urlencoded/i.test(String(req.headers['content-type'] || '')) || !req.preReadBody?.length) return run();
  const key = String(querystring.parse(req.preReadBody.toString('utf8'))._idem || '');
  const token = parseCookies(req).pf_session;
  if (!token || !/^[A-Za-z0-9-]{8,64}$/.test(key)) return run();
  // Remembered only for a signed-in session, and the list is capped.
  if (!currentUser(req, loadDb()).user) return run();
  if (idemSeen.size >= IDEM_MAX) idemSeen.delete(idemSeen.keys().next().value);
  const id = security.hashToken(token).slice(0, 24) + ':' + key;
  const seen = idemSeen.get(id);
  if (seen && Date.now() - seen.at < 10 * 60000 && seen.location) return redirect(res, seen.location);
  idemSeen.set(id, { at: Date.now(), location: null });
  res.pfIdemId = id; // forgotten again if a held answer turns into "try again" (holdAnswer)
  const writeHead = res.writeHead;
  res.writeHead = function (status, ...rest) {
    const headers = rest.find((x) => x && typeof x === 'object') || {};
    const location = headers.Location || headers.location || res.getHeader('location');
    const entry = idemSeen.get(id);
    if (entry) entry.location = status >= 300 && status < 400 && location ? String(location) : null;
    return writeHead.apply(this, [status, ...rest]);
  };
  return run();
}

async function frontDoor(req, res) {
  // Cloudflare-only mode: requests that did not come through our Cloudflare (for example
  // straight to the Railway address) are refused. TokenBlox Bot's API (key-protected) and the
  // health check stay open so the bot and Railway keep working.
  if (security.edgeRequired() && !security.edgeVerified(req)) {
    const p = String(req.url || '').split('?')[0];
    if (!p.startsWith('/api/bot/') && p !== '/healthz') {
      const home = String(process.env.PUBLIC_URL || '').replace(/\/+$/, '');
      let homeHost = '';
      try { homeHost = new URL(home).host.toLowerCase(); } catch {}
      // Only send people to the normal address when they came in on another one (the Railway
      // address); on the normal address itself that would loop if the Cloudflare rule is off.
      if (homeHost && homeHost !== String(req.headers.host || '').toLowerCase() && (req.method === 'GET' || req.method === 'HEAD')) { res.writeHead(308, { Location: home + (req.url || '/'), 'Cache-Control': 'no-store' }); return res.end(); }
      return plain(res, 403, 'Please open TokenBlox through its normal address.', { Connection: 'close' });
    }
  }
  const ip = security.clientIp(req) || 'unknown';
  if (security.isBlocked(ip)) return plain(res, 429, 'Too many blocked requests came from your network. Try again in a few minutes.', { 'Retry-After': '900' });

  const filtered = security.filterRequest(req, req.url);
  if (filtered) {
    const blockedNow = security.strike(ip, filtered.quiet ? 2 : 3);
    if (!filtered.quiet || blockedNow) noteEvent({ type: blockedNow ? 'ip_blocked' : 'request_filtered', severity: blockedNow ? 'high' : 'medium', ip, detail: filtered.reason + ': ' + req.method + ' ' + String(req.url || '').slice(0, 160) });
    return plain(res, filtered.status, filtered.status === 404 ? 'Not found.' : 'This request was blocked.');
  }

  if (req.method !== 'POST') {
    // TokenBlox Bot acts in Discord on what it reads (support rooms, DMs, unbans), so with group
    // commit it only ever reads data that is already on disk. No time limit: behind a long queue
    // the bot simply waits (it polls again on its own), which beats reading unsaved data.
    const store = require('./lib/store');
    if (store.groupCommitOn() && String(req.url || '').startsWith('/api/bot/')) {
      try { await store.whenDurable(store.pendingGeneration()); } catch { return sendJson(res, 503, { message: 'Try again in a moment.' }, { 'Retry-After': '2' }); }
    }
    // Preview as role: the owner's page views run on a private copy of the data and can save
    // nothing (lib/store.js runReadOnly). Every POST in a preview is refused in handler().
    if (previewing(req)) return require('./lib/store').runReadOnly(() => handler(req, res));
    return handler(req, res);
  }

  const pathname = String(req.url || '').split('?')[0];
  // Payment provider webhooks come from the provider's servers (no browser, JSON body). They
  // are checked by signature instead (lib/payments.js), like the bot API is checked by key.
  const isBot = pathname.startsWith('/api/bot/') || pathname.startsWith('/api/payments/webhook/') || pathname === '/api/kinguin/webhook';
  const type = String(req.headers['content-type'] || '').toLowerCase();
  if (!isBot && !security.sameOriginRequest(req)) {
    security.strike(ip, 2);
    noteEvent({ type: 'csrf_blocked', severity: 'medium', ip, detail: 'A form was sent to ' + pathname.slice(0, 80) + ' from another website (' + String(req.headers.origin || req.headers.referer || 'unknown').slice(0, 80) + ').' });
    return send(res, 403, views.errorPage({ status: 403, title: 'Request refused', message: 'This action came from another website, so it was not carried out. Open TokenBlox directly and try again.' }), { Connection: 'close' });
  }
  const multipart = type.startsWith('multipart/form-data');
  const length = Number(req.headers['content-length'] || 0);
  if (!isBot && length > 0 && !(multipart || type.startsWith('application/x-www-form-urlencoded'))) return plain(res, 415, 'Unsupported form type.', { Connection: 'close' });
  let max = isBot ? JSON_LIMIT_BYTES : FORM_LIMIT_BYTES;
  if (multipart) { try { max = Number(loadDb().settings.supportUploadMaxBytes || 15 * 1024 * 1024) + 1024 * 1024; } catch { max = 16 * 1024 * 1024; } }
  if (length > max) return plain(res, 413, 'This request is too large.', { Connection: 'close' });
  // The one-at-a-time queue is bounded: a full queue, or one client with many requests already
  // waiting, is told to retry instead of holding memory and everyone else's turn.
  // postsAdmitted also counts actions whose body is still arriving: when hundreds arrive in the
  // same instant they are all checked before any of them reaches the queue (Release B).
  // A player action is also refused when the wait already queued ahead of it (actions waiting ×
  // the recent time per action) would pass POST_WAIT_MAX_MS: a quick "busy" beats a page that
  // hangs until the browser or Cloudflare gives up. Bot and payment calls keep only the count
  // limit (they retry on their own).
  // While the server is stopping, the limit is the time left before it must exit.
  // An action costs at least one save, so the estimate never drops below the recent save time.
  const waitLimitMs = shutdownDeadline ? Math.min(POST_WAIT_MAX_MS, shutdownDeadline - Date.now() - 1000) : POST_WAIT_MAX_MS;
  const perActionMs = Math.max(actionMsAvg, require('./lib/store').saveStats().avgMs || 0);
  if (security.queueLength() >= POST_QUEUE_MAX || postsAdmitted >= POST_QUEUE_MAX || (!isBot && (postsAdmitted >= 20 || shutdownDeadline) && (postsAdmitted + 1) * perActionMs > waitLimitMs)) return plain(res, 503, 'TokenBlox is busy. Try again in a moment.', { 'Retry-After': '5' });
  const clientKey = isBot ? 'bot:' + security.networkKey(ip) : postClientKey(req, ip);
  if ((postsInFlight.get(clientKey) || 0) >= (multipart ? UPLOADS_PER_CLIENT : isBot ? BOT_POSTS_PER_CLIENT : POSTS_PER_CLIENT)) return plain(res, 429, 'Too many requests at once. Wait for the last one to finish.', { 'Retry-After': '5' });
  // Uploads are only read for a signed-in player (support files, owner backgrounds).
  if (multipart && !currentUser(req, loadDb()).user) return plain(res, 401, 'Sign in to upload files.', { Connection: 'close' });
  if (multipart && uploadsInFlight >= 4) return plain(res, 503, 'Too many uploads at once. Try again in a moment.', { 'Retry-After': '10', Connection: 'close' });

  postsInFlight.set(clientKey, (postsInFlight.get(clientKey) || 0) + 1);
  postsAdmitted++;
  const releaseClient = () => { postsAdmitted--; const n = (postsInFlight.get(clientKey) || 1) - 1; if (n > 0) postsInFlight.set(clientKey, n); else postsInFlight.delete(clientKey); };
  // A player who closed the page or gave up while the action waited its turn no longer gets it
  // carried out behind their back (it has not started, so nothing is lost; a retry with the same
  // form key still runs once).
  let clientGone = false;
  res.once('close', () => { if (!res.writableEnded) clientGone = true; });
  if (multipart) uploadsInFlight++;
  try {
    req.preReadBody = await security.readBody(req, max, multipart ? 120000 : 15000);
  } catch (err) {
    security.strike(ip, 1);
    releaseClient();
    return plain(res, err.status || 400, err.status === 413 ? 'This request is too large.' : err.status === 408 ? 'The request took too long to arrive.' : 'The request could not be read.');
  } finally {
    if (multipart) uploadsInFlight--;
  }
  return security.serialize(async () => {
    if (clientGone) { abandonedPosts++; return; }
    const startedAt = Date.now();
    const store = require('./lib/store');
    if (store.groupCommitOn()) {
      // Group commit (lib/store.js): every action's answer waits until what it changed, and
      // everything it could have seen, is on disk. Only the low-risk actions listed below may
      // share one write; anything else saves at once as before.
      holdAnswer(req, res, security.currentTask());
      if (!isBot && GROUP_COMMIT_ROUTES.some((r) => r.test(pathname))) store.beginDeferrable(security.currentTask(), loadDb());
    }
    try {
      await withIdempotency(req, res, () => handler(req, res));
    } catch (err) {
      // The lock drops a failed request's half-made changes. One it already stopped was answered
      // then; what it throws afterwards (loadDb/saveDb refuse it) has nowhere to go.
      if (security.currentTask()?.abandoned) return;
      throw err;
    } finally {
      actionMsAvg = actionMsAvg * 0.9 + (Date.now() - startedAt) * 0.1;
    }
  }, undefined, () => answerTooLong(req, res)).finally(releaseClient);
}
// The answer to an action the one-at-a-time lock stopped (nothing it changed was saved).
const TOO_LONG = 'This action took too long and was stopped. Nothing it changed was saved; please try again.';
function answerTooLong(req, res) {
  if (res.pfReleaseHold) res.pfReleaseHold();
  if (res.headersSent) { try { res.end(); } catch {} return; }
  if (String(req.url || '').startsWith('/api/')) return sendJson(res, 503, { message: TOO_LONG });
  send(res, 503, views.errorPage({ status: 503, title: 'That took too long', message: TOO_LONG }));
}
// Group commit (owner decision, October 2026): the only actions whose save may be shared with
// other actions. All are low-risk and can simply be repeated: a chat line or sticker, Ready,
// creating or joining a match, read marks, profile looks and personal settings. Any of them that
// moves Tokens or money (a Token-entry match locks the entry), decides a match or touches staff
// decisions still saves at once (lib/store.js markCritical and the critical-list check).
// Results, reports, the shop, wallet, withdrawals, tips, gift cards, support, appeals, bans,
// roles and every staff page are deliberately not listed.
const GROUP_COMMIT_ROUTES = [
  /^\/matches\/mat_[a-f0-9]+\/(chat|sticker|ready|join)$/,
  /^\/matches\/(create|quick)$/,
  /^\/notifications\/(read-all|ntf_[a-f0-9]+\/read)$/,
  /^\/profile\/customize$/,
  /^\/(guide\/dismiss|recent-opponents\/clear)$/,
  /^\/settings\/(notifications|streamer)$/,
];
// Holds an action's answer (status, headers, body) until the write that covers it is on disk.
// There is deliberately no time limit (only shutdown ends it): a "try again" for an action that
// is then saved would invite a duplicate.
// If that write fails, or an action in the same batch failed and its changes were dropped, the
// player gets "try again" (503) instead, and the form key is forgotten so the retry runs anew:
// nobody is ever told an action succeeded that was not saved.
function holdAnswer(req, res, task) {
  const store = require('./lib/store');
  const real = { writeHead: res.writeHead, write: res.write, end: res.end };
  const queued = [];
  let ended = false;
  const restore = () => { res.writeHead = real.writeHead; res.write = real.write; res.end = real.end; res.pfReleaseHold = null; };
  res.writeHead = function (...args) { if (!ended) queued.push(['writeHead', args]); return res; };
  res.write = function (...args) { if (!ended) queued.push(['write', args]); return true; };
  res.end = function (...args) {
    if (ended) return res;
    ended = true;
    queued.push(['end', args]);
    const gen = Math.max(task?.needGen || 0, store.pendingGeneration());
    store.whenDurable(gen).then(() => {
      if (!res.pfReleaseHold) return;
      restore();
      for (const [method, a] of queued) real[method].apply(res, a);
    }, () => {
      if (!res.pfReleaseHold) return;
      restore();
      if (res.pfIdemId) idemSeen.delete(res.pfIdemId);
      // Nothing of the held answer goes out (no redirect, cookie, security policy or download of a
      // success); Retry-After tells the browser's fetch actions they may send again (public/app.js).
      for (const h of res.getHeaderNames()) res.removeHeader(h);
      const message = 'This action could not be saved, so it did not happen. Please try again.';
      const accept = String(req.headers.accept || '');
      if (String(req.url || '').startsWith('/api/') || (/application\/json/i.test(accept) && !/text\/html/i.test(accept))) return sendJson(res, 503, { message }, { 'Retry-After': '1' });
      let back = '/', user = null;
      try { const u = new URL(String(req.headers.referer || '')); if (u.host === req.headers.host) back = u.pathname + u.search; } catch {}
      try { user = currentUser(req, loadDb()).user || null; } catch {}
      send(res, 503, views.notSavedPage({ user, back }), { 'Retry-After': '1' });
    });
    return res;
  };
  // An answer sent outside the normal path (the lock stopped the action) goes out directly.
  res.pfReleaseHold = restore;
}
const POST_QUEUE_MAX = 300, POST_WAIT_MAX_MS = 25000, POSTS_PER_CLIENT = 10, BOT_POSTS_PER_CLIENT = 50, UPLOADS_PER_CLIENT = 2;
const postsInFlight = new Map();
let postsAdmitted = 0, abandonedPosts = 0, actionMsAvg = 50;
// One key per player when signed in, otherwise per network (an IPv6 /64 counts as one). Only a
// live session counts: a made-up cookie shares its network's limit.
function postClientKey(req, ip) {
  const token = parseCookies(req).pf_session;
  return token && findSession(loadDb(), token) ? 'session:' + security.hashToken(token).slice(0, 24) : 'net:' + security.networkKey(ip);
}

// The ledger key must be in place before anything loads the database: the first load seals
// older transactions, and sealing them with a temporary key made every one of them look edited.
security.useKeyFile();
// PostgreSQL for money records (FINANCE_DATABASE_URL): migrate, import or recover, then check.
{
  const financeStore = require('./lib/financeStore');
  if (financeStore.enabled()) {
    const fdb = loadDb();
    const result = financeStore.init(fdb);
    console.log('[finance db] ' + result);
    if (financeStore.status().recovered) { try { saveDb(fdb); } catch (err) { console.error('[finance db] could not save recovered entries:', err.message); } }
    if (!financeStore.status().ok) { try { security.logEvent(fdb, { type: 'finance_db_unavailable', severity: 'critical', detail: 'Finance database: ' + result + '. Money changes are paused.' }); } catch {} }
  }
}
seedAdmin();
{
  // The backed economy starts by recording how many legacy (unbacked) Tokens exist, once. From
  // then on that total can only shrink (lib/economy.js legacyIssues).
  // Recorded only while finance storage can take it: with the finance database down, saving
  // would throw on every start-up; it is recorded on the first start with the database back.
  const fst = require('./lib/financeStore').status();
  if (!fst.enabled || fst.ok) {
    const db = loadDb();
    try { if (require('./lib/economy').ensureLegacyBaseline(db)) saveDb(db); } catch (err) { console.error('[finance] could not record the legacy baseline:', err.message); }
  }
}
{
  // Start-up notices about the protection keys.
  const db = loadDb();
  if (security.ledgerKeySource() === 'file') noteEvent({ type: 'ledger_key_local', severity: 'info', detail: 'The ledger seal key is kept in data/ledger.key. For stronger protection set LEDGER_SECRET outside the data folder.' });
  if (String(process.env.TRUST_PROXY || '').toLowerCase() === 'cloudflare' && !security.edgeSecret()) noteEvent({ type: 'cf_edge_secret_missing', severity: 'medium', detail: 'TRUST_PROXY=cloudflare is set but CF_EDGE_SECRET is missing or shorter than 24 characters, so Cloudflare visitor addresses are not trusted. Railway\'s X-Real-IP is used instead.' });
  if (BOT_API_KEY && BOT_API_KEY.length < 32) noteEvent({ type: 'bot_key_weak', severity: 'medium', detail: 'BOT_API_KEY is shorter than 32 characters. Use a long random key.' });
  // On Railway, everything in the data folder (players, balances, settings, packages, uploads,
  // the ledger key) survives a redeploy only on a volume. Railway sets RAILWAY_VOLUME_MOUNT_PATH
  // when one is attached; the data folder must be inside it.
  if (process.env.RAILWAY_ENVIRONMENT_NAME || process.env.RAILWAY_PROJECT_ID) {
    const vol = process.env.RAILWAY_VOLUME_MOUNT_PATH ? path.resolve(process.env.RAILWAY_VOLUME_MOUNT_PATH) : '';
    const dir = path.resolve(DATA_DIR);
    if (!vol || (dir !== vol && !dir.startsWith(vol + path.sep))) {
      const detail = 'The data folder (' + dir + ') is not on a Railway volume' + (vol ? ' (the volume is at ' + vol + ')' : '') + ', so players, balances and settings are lost on every redeploy. Attach a volume at ' + dir + '.';
      console.error('[data] ' + detail);
      noteEvent({ type: 'data_not_persistent', severity: 'critical', detail });
    }
  }
  void db;
}
// Requests being handled right now (for a graceful shutdown).
let inFlight = 0, shuttingDown = false, shutdownDeadline = 0;
const server = http.createServer((req, res) => {
  inFlight++;
  let counted = true;
  const startedAt = process.hrtime.bigint();
  const done = () => { if (counted) { counted = false; inFlight--; recordTiming(req, Number(process.hrtime.bigint() - startedAt) / 1e6); } };
  res.on('finish', done);
  res.on('close', done);
  // While the server is stopping, connections are not kept open for further requests.
  if (shuttingDown) res.setHeader('Connection', 'close');
  frontDoor(req, res).catch((err) => {
    const status = [400, 408, 413, 415].includes(err?.status) ? err.status : 500;
    if (status === 500) {
      console.error(err);
      monitor.errors.push(Date.now());
    }
    if (res.headersSent) { try { res.end(); } catch {} return; }
    if (String(req.url || '').startsWith('/api/')) return sendJson(res, status, { message: status === 500 ? 'Something went wrong.' : err.message });
    send(res, status, views.errorPage({ status }));
  });
});
// Slow or idle connections are closed quickly, and no address may hold too many at once.
server.headersTimeout = 15000;
server.requestTimeout = 130000;
server.keepAliveTimeout = 5000;
// A connection that sends or reads nothing for a minute is closed (slow-read clients).
server.timeout = 60000;
server.maxRequestsPerSocket = 1000;
server.maxConnections = 4000;
server.on('connection', (socket) => security.trackConnection(socket, 80));
// '::' takes IPv4 and IPv6: Railway's private network (the bot calling the website directly) can be
// IPv6-only. IPv4 visitors then show as ::ffff:a.b.c.d, which security.normalizeIp strips. A host
// without IPv6 falls back to IPv4 as before.
const announce = () => console.log(`TokenBlox V9 running on http://localhost:${PORT}`);
const ipv4Fallback = (err) => { if (err && ['EAFNOSUPPORT', 'EADDRNOTAVAIL'].includes(err.code)) return server.listen(PORT, '0.0.0.0', announce); throw err; };
server.once('error', ipv4Fallback);
server.once('listening', () => server.removeListener('error', ipv4Fallback));
server.listen(PORT, '::', announce);
// The versioned site files are read, gzipped and (on the thread pool) Brotli-compressed just after
// start, so the first visitors already get the small copies (performance, October 2026).
setImmediate(() => { for (const p of ['/styles.css', '/app.js']) try { const file = path.join(__dirname, STATIC_FILES[p].file); staticEntry(file, STATIC_FILES[p], fs.statSync(file)); } catch {} });

// Graceful shutdown. Railway sends SIGTERM before it stops an instance (deploy, restart, scaling
// down). Without this the process died at once: requests being handled got no answer and the
// security events waiting to be written (noteEvent) were lost. Now every request that reached
// the server gets an answer (carried out, or 503 when it cannot finish in time), queued player
// actions finish, the waiting events are written and the process exits. After SHUTDOWN_GRACE_MS
// (default 20 s) or a second signal it exits anyway; every save is already complete on disk
// (lib/store.js writeDbFile).
function shutdown(signal) {
  if (shuttingDown) { console.error('[shutdown] second ' + signal + '; exiting now'); process.exit(1); }
  shuttingDown = true;
  heartbeat();
  const graceMs = Math.max(1000, Number(process.env.SHUTDOWN_GRACE_MS) || 20000);
  shutdownDeadline = Date.now() + graceMs;
  console.log('[shutdown] ' + signal + ': finishing ' + inFlight + ' open request(s) and ' + security.queueLength() + ' queued action(s)');
  setTimeout(() => { console.error('[shutdown] still busy after ' + graceMs + ' ms; exiting'); process.exit(0); }, graceMs).unref();
  // Connections that reached the machine just before the signal wait in the system's queue until
  // Node takes them in, and closing the listener resets them with no answer (Node's own
  // server.close() also drops accepted connections whose request is not read yet). So the
  // listener stays open until the server has been quiet for QUIET_MS (nothing running, nothing
  // queued, no new connection), then stops taking connections (net.Server close only) and the
  // process exits once what is left has been answered. Behind Railway no new traffic arrives
  // after the signal, so this ends quickly; SHUTDOWN_GRACE_MS still bounds it.
  let listening = true, quietSince = 0, lastSeen = security.connectionCount();
  const QUIET_MS = 250;
  const stopAt = Date.now() + graceMs / 2; // traffic that never stops: stop listening halfway
  const stopListening = () => { listening = false; quietSince = 0; require('net').Server.prototype.close.call(server); };
  const finish = () => {
    if (listening && Date.now() > stopAt) stopListening();
    const seen = security.connectionCount();
    if (seen !== lastSeen || inFlight > 0 || security.queueLength() > 0) { lastSeen = seen; quietSince = 0; return setTimeout(finish, 50); }
    if (!quietSince) quietSince = Date.now();
    if (Date.now() - quietSince < QUIET_MS) return setTimeout(finish, 50);
    if (listening) { stopListening(); return setTimeout(finish, 50); }
    // Waiting marks and security events (saveSoon) are written now.
    require('./lib/store').flushSaveSoon().finally(() => { console.log('[shutdown] done'); process.exit(0); });
  };
  finish();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

process.on('unhandledRejection', (err) => {
  console.error('[unhandledRejection]', err);
  noteEvent({ type: 'server_error', severity: 'high', detail: 'Unhandled error: ' + String(err?.message || err).slice(0, 200) });
});

// Background protection jobs: integrity check every 5 minutes, a backup every hour (and one
// at start-up), expired sessions and limiter buckets cleared every minute, and simple health
// numbers (event-loop lag, memory, error bursts) that alert the owner when they look wrong.
const jobs = { integrityAt: 0, backupAt: 0, sweepAt: 0, healthAt: 0 };
function runProtectionJobs(nowMs = Date.now()) {
  const db = loadDb();
  let changed = false;
  if (nowMs - jobs.sweepAt > 60000) {
    jobs.sweepAt = nowMs;
    sweepRateBuckets(nowMs);
    for (const [k, v] of idemSeen) if (nowMs - v.at > 10 * 60000) idemSeen.delete(k);
    const before = db.sessions.length;
    db.sessions = db.sessions.filter((x) => new Date(x.expiresAt).getTime() > nowMs && require('./lib/auth').sessionAlive(x, require('./lib/store').userById(db, x.userId), nowMs));
    if (db.sessions.length !== before) changed = true;
  }
  if (db.securityState?.restoredFrom && !db.securityState.restoredFrom.reportedAt) {
    const r = db.securityState.restoredFrom;
    security.logEvent(db, { type: 'db_restored', severity: 'critical', detail: 'db.json was ' + r.reason + ', so it was restored from backup ' + r.backup + '. Changes made after that backup are missing; check recent matches and payments.' + (r.files ? ' Uploaded files: ' + r.files.written + ' written back, ' + r.files.unchanged + ' already there' + (r.files.missing ? ', ' + r.files.missing + ' missing from the backup' : '') + '.' : '') + (r.filesError ? ' Uploaded files were not restored: ' + r.filesError : '') });
    r.reportedAt = new Date(nowMs).toISOString();
    changed = true;
  }
  if (nowMs - jobs.integrityAt > 5 * 60000) {
    jobs.integrityAt = nowMs;
    if (security.runIntegrity(db)) changed = true;
  }
  if (nowMs - jobs.healthAt > 60000) {
    jobs.healthAt = nowMs;
    monitor.errors = monitor.errors.filter((t) => nowMs - t < 5 * 60000);
    if (monitor.errors.length >= 20) { security.logEvent(db, { type: 'error_burst', severity: 'high', detail: monitor.errors.length + ' server errors in the last 5 minutes.' }); changed = true; }
    if (monitor.lagMs > 2000) { security.logEvent(db, { type: 'server_slow', severity: 'medium', detail: 'The server was unresponsive for ' + Math.round(monitor.lagMs) + ' ms (possible flood or overload).' }); changed = true; }
    const rssMb = process.memoryUsage().rss / 1048576;
    if (rssMb > 1500) { security.logEvent(db, { type: 'memory_high', severity: 'high', detail: 'The server is using ' + Math.round(rssMb) + ' MB of memory.' }); changed = true; }
    // Release B: slow pages, a growing queue of player actions and slow database saves.
    const slowTotal = [...monitor.routes.values()].reduce((s, r) => s + r.slow, 0);
    if (slowTotal >= 20 && alertOnce(db, 'slow_pages', 'medium', slowTotal + ' answers took over 1 s in the last few minutes. Slowest: ' + slowRoutes(3).map((r) => r.route + ' (' + r.slow + 'x, max ' + r.maxMs + ' ms)').join('; '), nowMs)) changed = true;
    if (security.queueLength() >= 100 && alertOnce(db, 'action_backlog', 'high', security.queueLength() + ' player actions are waiting their turn (each one saves the whole database).', nowMs)) changed = true;
    const saves = require('./lib/store').saveStats();
    if (saves.recent >= 10 && saves.avgMs > 750 && alertOnce(db, 'slow_saves', 'high', 'Database saves take ' + saves.avgMs + ' ms on average (max ' + saves.maxMs + ' ms); every player action waits for one. The data has outgrown the single file: see docs/performance/RELEASE_B.md.', nowMs)) changed = true;
    if (nowMs - monitor.windowStart > 5 * 60000) { monitor.routes.clear(); monitor.windowStart = nowMs; }
  }
  if (changed) saveDb(db);
  if (nowMs - jobs.backupAt > 60 * 60000) {
    jobs.backupAt = nowMs;
    try { security.backupNow('scheduled'); } catch (err) {
      console.error('[backup]', err.message);
      noteEvent({ type: 'backup_failed', severity: 'high', detail: 'The automatic backup failed: ' + err.message });
    }
  }
}
setInterval(() => {
  const nowMs = Date.now();
  monitor.lagMs = Math.max(0, nowMs - monitor.lastTick - 5000);
  monitor.lastTick = nowMs;
  try { runProtectionJobs(nowMs); } catch (err) { console.error('[protection jobs]', err); }
}, 5000).unref();
setTimeout(() => { try { runProtectionJobs(); } catch (err) { console.error('[protection jobs]', err); } }, 3000).unref();
// Payouts: approved withdrawals go to the payout provider, unknown ones are reconciled (lib/cash.js).
// PAYOUT_TICK_MS (outside production only, at least 1 s) lets tests run the job sooner.
const PAYOUT_TICK_MS = process.env.NODE_ENV !== 'production' && Number(process.env.PAYOUT_TICK_MS) >= 1000 ? Number(process.env.PAYOUT_TICK_MS) : 60000;
setInterval(() => {
  const cash = require('./lib/cash');
  cash.processPayouts(loadDb, saveDb).catch((err) => console.error('[payouts]', err));
  cash.reconcileUnknownQueued(loadDb, saveDb).catch((err) => console.error('[payout reconcile]', err));
  // Manual USDT payouts: check each claimed transaction on Ethereum (ETH_RPC_URL, lib/usdtCheck.js).
  cash.verifyManualPayouts(loadDb, saveDb).catch((err) => console.error('[usdt payout check]', String(err && err.message || err).replace(/https?:\/\/\S+/g, '[node]')));
  // Manual BTC payouts: the BTC price, each claimed transaction and each "not sent" request, read
  // from two Bitcoin APIs (lib/btcPayout.js, lib/btcCheck.js). Never sends money.
  require('./lib/btcPayout').verify(loadDb, saveDb).catch((err) => console.error('[btc payout check]', String(err && err.message || err).replace(/https?:\/\/\S+/g, '[api]')));
  // Real balances against the books (lib/holdings.js): Plisio and the payout wallets, read only when
  // set up, at most every 10 minutes. Never sends money.
  require('./lib/holdings').check(loadDb, saveDb).catch((err) => console.error('[holdings]', String(err && err.message || err).replace(/https?:\/\/\S+/g, '[url]').replace(/api_key=[^&\s]+/g, 'api_key=…')));
  // Plisio: confirms crypto invoices through Plisio's API (lib/plisio.js); never sends money.
  require('./lib/plisio').sync(loadDb, saveDb).catch((err) => console.error('[plisio]', String(err && err.message || err).replace(/api_key=[^&\s]+/g, 'api_key=…')));
  // Kinguin gift cards: ECB rate, product data, placing and following orders, keys (lib/kinguin.js).
  require('./lib/kinguin').sync(loadDb, saveDb).catch((err) => console.error('[kinguin]', err));
  // Roblox game identity (Admin → Platform → Games): confirm Universe and Place IDs with Roblox.
  require('./lib/robloxGames').sync(loadDb, saveDb).catch((err) => console.error('[roblox games]', err));
  // Evidence from synced tickets' Discord rooms: the website keeps its own copy (lib/supportFiles.js).
  require('./lib/supportFiles').sync(loadDb, saveDb).catch((err) => console.error('[support files]', err));
  // Finance database: after a failed start, a lost connection or an unconfirmed money change,
  // try again (one at a time with requests). Money stays paused until it succeeds.
  const financeStore = require('./lib/financeStore');
  if (financeStore.enabled() && !financeStore.status().ok) {
    security.serialize(async () => {
      const db = loadDb();
      const result = financeStore.retry(db);
      if (result === null) return;
      console.log('[finance db] retry: ' + result);
      if (!financeStore.status().ok) return;
      require('./lib/economy').ensureLegacyBaseline(db);
      try { saveDb(db); } catch (err) { console.error('[finance db] could not save after recovery:', err.message); }
    }).catch((err) => console.error('[finance db]', err));
  }
}, PAYOUT_TICK_MS).unref();

// The 5-second jobs, in this order. Each one runs on its own: a job that throws (for example on
// one record it cannot handle) no longer stops the jobs after it.
const TICK_JOBS = [
  ['match deadlines', (db) => { let changed = false; for (const match of db.matches || []) if (v9.applyDeadlines(db, match)) changed = true; return changed; }],
  // Matchmaking is retired; nothing can pair a leftover queue entry any more.
  ['matchmaking queue', (db) => { if (!(db.matchmakingQueue || []).length) return false; db.matchmakingQueue = []; return true; }],
  ['expire standings', (db) => moderation.expireStandings(db)],
  ['tournaments', (db) => tournamentEngine.syncAllTournaments(db)],
  ['tournament host links', (db) => tournamentEngine.hostLinkWatch(db)],
  ['match host links', (db) => v9.regularHostLinkWatch(db)],
  ['Discord tournament alerts', (db) => require('./lib/discordTournaments').scanAlerts(db)],
  ['VIP reminders', (db) => shop.vipReminders(db)],
  ['giveaways', (db) => require('./lib/giveaways').syncGiveaways(db)],
  ['unclaimed tickets', (db) => v9.expireUnclaimedTickets(db)],
  ['old notifications', (db) => require('./lib/store').pruneNotifications(db)],
  ['old Discord alerts', (db) => Array.isArray(db.discordAlerts) && db.discordAlerts.length > 200 && require('./lib/discordTournaments').pruneAlerts(db)],
  ['pending finance actions', (db) => require('./lib/financeAdmin').runDueActions(db)],
  ['payment clearing', (db) => require('./lib/payments').clearDue(db)],
  // Purchases that never reached a payment page are cancelled after a day (nothing can be paid).
  ['unopened orders', (db) => require('./lib/payments').expireUnopened(db) > 0],
  ['revenue recognition', (db) => require('./lib/economy').recognizeDue(db)],
  ['expired gift card holds', (db) => require('./lib/giftcards').releaseExpired(db)],
  // Older staff/owner gift cards keep only a hash + encrypted copy of their code (security review, October 2026).
  ['seal gift card codes', (db) => require('./lib/giftcards').sealPlainCodes(db) > 0],
  ['VIP renewals', (db) => require('./lib/shop').renewVips(db)],
  ['reserve watch', (db) => require('./lib/cash').reserveWatch(db)],
  ['cash hold release', (db) => require('./lib/cash').releaseHolds(db)],
  // Payment holds from a refund, chargeback or dispute end once nothing is owed for the order.
  ['payment hold lift', (db) => require('./lib/payments').liftSettledHolds(db)],
  ['stale withdrawals', (db) => require('./lib/cash').markStale(db)]
];
// Jobs that failed and have not succeeded since: name -> { count, reported }.
const tickFailures = new Map();
const TICK_FAILURES_REPORTED_AT = 3;
function runTickJobs() {
  const store = require('./lib/store');
  let db = loadDb();
  let changed = false;
  // Security events of refused requests waiting for saveSoon are saved first: a job failing for
  // the first time drops everything unsaved (discardUncommitted below), and they must not go with
  // it. Last seen, presence, read marks and session renewals wait for their own save (10 s, presence 45 s):
  // saving them here wrote the whole database every 5 s once a dozen players were online
  // (performance, October 2026). Nothing waiting: no extra save.
  // Group commit: low-risk actions still waiting for their write are saved before the jobs run
  // (jobs talk to Discord and payment providers, and a failing job must not drop them).
  if (store.saveSoonMustKeep() || store.gcState().pending) saveDb(db);
  for (let i = 0; i < TICK_JOBS.length; i++) {
    const [name, job] = TICK_JOBS[i];
    const failing = tickFailures.get(name);
    // A job that failed before runs only after everything before it (and any waiting marks) is
    // saved, so failing again drops nothing but its own half-made changes.
    if (failing && (changed || store.saveSoonPending())) { saveDb(db); changed = false; }
    try {
      if (job(db)) changed = true;
      if (failing) tickFailures.delete(name);
    } catch (err) {
      console.error('[tick job: ' + name + ']', err);
      // Drop the half-applied changes so no later save can write them out.
      store.discardUncommitted();
      db = loadDb();
      changed = false;
      const f = failing || { count: 0, reported: false };
      f.count++;
      tickFailures.set(name, f);
      if (f.count >= TICK_FAILURES_REPORTED_AT && !f.reported) {
        f.reported = true;
        security.logEvent(db, { type: 'tick_job_failed', severity: 'high', detail: 'The background job "' + name + '" failed ' + f.count + ' times in a row: ' + String(err?.message || err).slice(0, 160) + '. The other background jobs keep running; see the server log.' });
        changed = true;
      }
      // A first failure also dropped what the jobs before it did in this round: run them again
      // (this job now waits for a save first, see above).
      if (!failing) i = -1;
    }
  }
  if (changed) saveDb(db);
}
// Outages: a heartbeat file every 10 seconds (and at shutdown). On start, open Ready, result,
// no-show, proof and no-result timers (and check-in tournament starts) move on by the time
// TokenBlox was down (lib/v9.js extendForOutage).
const HEARTBEAT_FILE = path.join(require('./lib/store').DATA_DIR, 'heartbeat');
const heartbeat = () => { try { fs.writeFileSync(HEARTBEAT_FILE, String(Date.now())); } catch (err) { console.error('[heartbeat]', err.message); } };
try {
  const last = Number(fs.existsSync(HEARTBEAT_FILE) ? fs.readFileSync(HEARTBEAT_FILE, 'utf8') : 0) || 0;
  if (last) { const db = loadDb(), moved = v9.extendForOutage(db, Date.now() - last); if (moved) { saveDb(db); console.log('[outage] ' + moved + ' match timer(s) extended by ' + Math.round((Date.now() - last) / 1000) + ' s'); } }
} catch (err) { console.error('[outage]', err); }
heartbeat();
setInterval(heartbeat, 10000).unref();
setInterval(() => {
  try { runTickJobs(); } catch (err) {
    // Loading or saving failed: drop half-applied changes so the next save cannot write them out.
    require('./lib/store').discardUncommitted();
    console.error('[v9 match deadlines]', err);
  }
}, 5000).unref();
