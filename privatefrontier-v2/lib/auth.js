const crypto = require('crypto');
const { id, now, sessionByHash, userById } = require('./store');

function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  if (!stored || !stored.includes(':')) return false;
  const [salt, hash] = stored.split(':');
  const candidate = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(hash, 'hex');
  return candidate.length === expected.length && crypto.timingSafeEqual(candidate, expected);
}

// Sessions are stored as a SHA-256 hash of the cookie value, so a copy of db.json (a backup,
// a leaked volume) cannot be used to sign in as anyone. Older sessions that still hold the
// plain token are hashed when the database is normalised (lib/store.js).
const MAX_SESSIONS_PER_USER = 10;
function hashToken(token) { return crypto.createHash('sha256').update(String(token || '')).digest('hex'); }

// Session rules (owner decisions, October 2026):
// - Players: for 12 hours after a Discord sign-in, coming back always works (refresh, reopen,
//   reconnect). After that the session stays while the player is really there: page loads,
//   actions, the heartbeat a visible tab sends while someone is using it (public/app.js), and the
//   live updates of a match room while the player is in an unfinished match. Each of those renews
//   the session (and its cookie), so an active player is never signed out because time passed:
//   there is no fixed maximum. With no sign of the player for 15 minutes after the window, the
//   session ends.
// - Staff and above never get the 12-hour window: their session lives only while they are active
//   (the same 15 minutes) and never longer than 7 days, so a copied cookie is useless soon after
//   they leave. Every sign-in goes through Discord's authorization screen (prompt=consent).
// - Logout, bans and staff revocation end a session at once (destroySession / requireUser).
// A closed tab and a lost connection look the same to the server, so after the window a gap
// longer than 15 minutes counts as leaving. Sessions never touch matches or money.
const RECONNECT_WINDOW_MS = 12 * 3600000;
const PRESENCE_GRACE_MS = 15 * 60000;
const STAFF_MAX_MS = 7 * 86400000;
const PRESENCE_WRITE_MS = 60000; // presence is written at most once a minute

function createSession(db, userId, meta = {}) {
  const token = crypto.randomBytes(32).toString('hex');
  const nowMs = Date.now();
  db.sessions = db.sessions.filter((s) => new Date(s.expiresAt).getTime() > nowMs);
  // Keep the newest few per player so the list cannot grow without end.
  const mine = db.sessions.filter((s) => s.userId === userId);
  if (mine.length >= MAX_SESSIONS_PER_USER) {
    const drop = new Set(mine.slice(0, mine.length - MAX_SESSIONS_PER_USER + 1).map((s) => s.id));
    db.sessions = db.sessions.filter((s) => !drop.has(s.id));
  }
  const staff = Boolean(userById(db, userId)?.isAdmin);
  db.sessions.push({
    id: id('ses'),
    tokenHash: hashToken(token),
    userId,
    ip: String(meta.ip || '').slice(0, 120) || null,
    userAgent: String(meta.userAgent || '').slice(0, 300) || null,
    lastSeenAt: now(),
    presentAt: now(),
    createdAt: now(),
    // Players: the reconnect window, then renewed by activity (markPresent). Staff: 7 days at most.
    expiresAt: new Date(nowMs + (staff ? STAFF_MAX_MS : RECONNECT_WINDOW_MS)).toISOString()
  });
  return token;
}

// Whether a session may still be used at nowMs. The rules follow the player's current role, so
// someone made staff mid-session moves to the staff rules at once.
function sessionAlive(session, user, nowMs = Date.now()) {
  const created = Date.parse(session.createdAt || session.lastSeenAt || 0) || 0;
  // presentAt only moves on what a person does. lastSeenAt also moves on background polls, so it
  // is used only for sessions made before presentAt existed.
  const present = Math.max(Date.parse(session.presentAt ? session.presentAt : session.lastSeenAt || 0) || 0, created);
  const staff = Boolean(user?.isAdmin);
  if (nowMs >= Date.parse(session.expiresAt || 0)) return false;
  if (staff && nowMs - created >= STAFF_MAX_MS) return false;
  if (!staff && nowMs - created < RECONNECT_WINDOW_MS) return true;
  return nowMs - present <= PRESENCE_GRACE_MS;
}

// The player did something (a page load, an action, the heartbeat of a tab in use, or a live
// match room). It renews a player's session: the stored expiry moves forward with the activity,
// so an active player is never signed out by the clock. It never revives an ended session (the
// caller only has a session findSession accepted). Staff sessions keep their 7-day limit.
// Returns true when the session record changed and should be saved (and, for a player, the
// cookie renewed: server.js).
function markPresent(session, nowMs = Date.now(), user = null) {
  if (!session) return false;
  const last = Date.parse(session.presentAt || 0) || 0;
  if (nowMs - last < PRESENCE_WRITE_MS) return false;
  session.presentAt = new Date(nowMs).toISOString();
  if (!user?.isAdmin) {
    const until = nowMs + Math.max(PRESENCE_GRACE_MS, (Date.parse(session.createdAt || 0) || 0) + RECONNECT_WINDOW_MS - nowMs);
    if (until > (Date.parse(session.expiresAt || 0) || 0)) session.expiresAt = new Date(until).toISOString();
  }
  return true;
}

// Which requests count as the person being there: page loads and actions, and the live updates
// of a match room while the viewer plays in that unfinished match (the room only polls while its
// tab is visible). Other background polls (JSON) and prefetches never count.
function countsAsPresence(req, user, db) {
  if (req.method === 'POST') return true;
  if (req.method !== 'GET') return false;
  if (req.headers['x-pf-prefetch'] || /prefetch|prerender/i.test(String(req.headers['sec-purpose'] || req.headers.purpose || ''))) return false;
  if (/text\/html/i.test(String(req.headers.accept || ''))) return true;
  const live = /^\/matches\/(mat_[a-f0-9]+)\/live$/.exec(String(req.url || '').split('?')[0]);
  if (!live || !user || !db) return false;
  const store = require('./store');
  const m = (db.matches || []).find((x) => x.id === live[1]);
  return Boolean(m && store.OPEN_STATUSES.has(m.status) && store.matchPlayerIds(m).includes(user.id));
}

function findSession(db, token, nowMs = Date.now()) {
  if (!token || typeof token !== 'string' || token.length > 200) return null;
  const hash = hashToken(token);
  // Looked up by hash instead of scanning every session (same rules as before).
  const session = sessionByHash(db, hash, token).find((s) => (s.tokenHash === hash || (s.token && s.token === token)) && new Date(s.expiresAt).getTime() > nowMs);
  if (!session) return null;
  const user = userById(db, session.userId);
  if (!user) return null;
  if (!sessionAlive(session, user, nowMs)) return null;
  return { session, user };
}

function getSessionUser(db, token) {
  return findSession(db, token)?.user || null;
}

function destroySession(db, token) {
  if (!token) return;
  const hash = hashToken(token);
  db.sessions = db.sessions.filter((s) => s.tokenHash !== hash && s.token !== token);
}

// Never throws on a malformed cookie, and a cookie name sent twice (a sibling site trying to
// plant its own session) counts as signed out.
function parseCookies(req) {
  const raw = String(req.headers.cookie || '');
  const out = {};
  const seen = new Set();
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    const key = (i < 0 ? part : part.slice(0, i)).trim();
    if (!key) continue;
    let value = i < 0 ? '' : part.slice(i + 1).trim();
    try { value = decodeURIComponent(value); } catch { value = ''; }
    if (seen.has(key)) { out[key] = key === 'pf_session' ? '' : value; continue; }
    seen.add(key);
    out[key] = value;
  }
  return out;
}

// Cookies are marked Secure whenever the site is served over HTTPS (production, or a public
// https:// address in PUBLIC_URL / DISCORD_REDIRECT_URI).
function secureFlag() {
  const https = process.env.NODE_ENV === 'production' || /^https:/i.test(process.env.PUBLIC_URL || '') || /^https:/i.test(process.env.DISCORD_REDIRECT_URI || '');
  return https ? '; Secure' : '';
}

// A player's cookie lasts the reconnect window and is renewed whenever activity renews the
// session (server.js); a staff cookie lasts at most 7 days. The server decides the rest.
function sessionCookie(token, maxAgeSeconds = RECONNECT_WINDOW_MS / 1000) {
  return `pf_session=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAgeSeconds}${secureFlag()}`;
}

function clearSessionCookie() {
  return `pf_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secureFlag()}`;
}

module.exports = {
  RECONNECT_WINDOW_MS,
  PRESENCE_GRACE_MS,
  STAFF_MAX_MS,
  sessionAlive,
  markPresent,
  countsAsPresence,
  hashPassword,
  verifyPassword,
  createSession,
  findSession,
  getSessionUser,
  hashToken,
  secureFlag,
  destroySession,
  parseCookies,
  sessionCookie,
  clearSessionCookie
};
