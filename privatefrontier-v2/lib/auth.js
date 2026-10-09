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
  db.sessions.push({
    id: id('ses'),
    tokenHash: hashToken(token),
    userId,
    ip: String(meta.ip || '').slice(0, 120) || null,
    userAgent: String(meta.userAgent || '').slice(0, 300) || null,
    lastSeenAt: now(),
    createdAt: now(),
    expiresAt: new Date(nowMs + 1000 * 60 * 60 * 24 * 7).toISOString()
  });
  return token;
}

// Staff sessions end after a quiet spell (default 12 hours, Admin -> Security); player
// sessions after 3 quiet days. Both also end 7 days after sign-in.
function sessionIdleLimitMs(db, user) {
  const sec = db?.settings?.security || {};
  if (user?.isAdmin) return Math.max(1, Number(sec.staffIdleHours || 12)) * 3600000;
  return Math.max(1, Number(sec.playerIdleDays || 3)) * 86400000;
}

function findSession(db, token) {
  if (!token || typeof token !== 'string' || token.length > 200) return null;
  const hash = hashToken(token);
  const nowMs = Date.now();
  // Looked up by hash instead of scanning every session (same rules as before).
  const session = sessionByHash(db, hash, token).find((s) => (s.tokenHash === hash || (s.token && s.token === token)) && new Date(s.expiresAt).getTime() > nowMs);
  if (!session) return null;
  const user = userById(db, session.userId);
  if (!user) return null;
  const last = Date.parse(session.lastSeenAt || session.createdAt || 0);
  if (Number.isFinite(last) && nowMs - last > sessionIdleLimitMs(db, user)) return null;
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

function sessionCookie(token) {
  return `pf_session=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=604800${secureFlag()}`;
}

function clearSessionCookie() {
  return `pf_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secureFlag()}`;
}

module.exports = {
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
