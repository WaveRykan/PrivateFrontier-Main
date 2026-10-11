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
// - Players stay signed in. Inactivity is never a reason to sign a player out: closing the tab or
//   the browser, refreshing, losing the connection or not coming back for days or weeks keeps the
//   session. Each visit renews it (renewSession, at most once a day) together with its cookie, so
//   it only ends if the player does not open TokenBlox at all for longer than browsers keep a
//   cookie (400 days, Chrome's maximum; the server keeps the same limit so an unused copied
//   cookie also expires).
// - A player's session ends only for a real reason: logout, "sign out other sessions", a ban or
//   suspension (they remove the player's sessions), staff revocation, or the browser losing the
//   cookie.
// - Staff, Moderators and the Owner (owner decision, October 2026): signed out after 3 days
//   without recorded activity; while they use the website, the tab's background heartbeat
//   (public/app.js → /session/presence) keeps the session alive; and never longer than 7 days
//   from sign-in, even with activity. Every sign-in goes through Discord's authorization screen
//   (prompt=consent).
// Sessions never touch matches or money.
const PLAYER_SESSION_MS = 400 * 86400000;
const PLAYER_RENEW_MS = 86400000; // the stored expiry and the cookie are renewed at most once a day
const PRESENCE_GRACE_MS = 3 * 86400000; // staff: 3 days without recorded activity ends the session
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
    // Players: renewed by every visit (renewSession). Staff: 7 days at most.
    expiresAt: new Date(nowMs + (staff ? STAFF_MAX_MS : PLAYER_SESSION_MS)).toISOString()
  });
  return token;
}

// Whether a session may still be used at nowMs. The rules follow the player's current role, so
// someone made staff mid-session moves to the staff rules at once.
function sessionAlive(session, user, nowMs = Date.now()) {
  if (nowMs >= Date.parse(session.expiresAt || 0)) return false;
  if (!user?.isAdmin) return true; // players: never ended by inactivity
  const created = Date.parse(session.createdAt || session.lastSeenAt || 0) || 0;
  // presentAt only moves on what a person does. lastSeenAt also moves on background polls, so it
  // is used only for sessions made before presentAt existed.
  const present = Math.max(Date.parse(session.presentAt ? session.presentAt : session.lastSeenAt || 0) || 0, created);
  if (nowMs - created >= STAFF_MAX_MS) return false;
  return nowMs - present <= PRESENCE_GRACE_MS;
}

// The person did something (a page load, an action, the heartbeat of a tab in use, or a live
// match room). This keeps a staff session alive and tells dispute cases whether their owner is
// still there (lib/disputes.js). Returns true when the session record changed and should be saved.
function markPresent(session, nowMs = Date.now()) {
  if (!session) return false;
  const last = Date.parse(session.presentAt || 0) || 0;
  if (nowMs - last < PRESENCE_WRITE_MS) return false;
  session.presentAt = new Date(nowMs).toISOString();
  return true;
}

// Any use of a player's session renews it for another PLAYER_SESSION_MS (at most once a day).
// It never revives an ended session (the caller only has a session findSession accepted). Staff
// sessions are never renewed: they keep their 7-day limit. Returns true when the stored expiry
// moved, so the caller saves it and renews the cookie (server.js).
function renewSession(session, user, nowMs = Date.now()) {
  if (!session || user?.isAdmin) return false;
  const expires = Date.parse(session.expiresAt || 0) || 0;
  if (expires - nowMs > PLAYER_SESSION_MS - PLAYER_RENEW_MS) return false;
  session.expiresAt = new Date(nowMs + PLAYER_SESSION_MS).toISOString();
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

// A player's cookie lasts as long as the session (400 days) and is renewed with it on a visit
// (server.js); a staff cookie lasts at most 7 days. The server decides the rest.
function sessionCookie(token, maxAgeSeconds = PLAYER_SESSION_MS / 1000) {
  return `pf_session=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAgeSeconds}${secureFlag()}`;
}

function clearSessionCookie() {
  return `pf_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secureFlag()}`;
}

module.exports = {
  PLAYER_SESSION_MS,
  PRESENCE_GRACE_MS,
  STAFF_MAX_MS,
  sessionAlive,
  markPresent,
  renewSession,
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
