const crypto = require('crypto');
const { id, now } = require('./store');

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

function createSession(db, userId, metadata = {}) {
  const token = crypto.randomBytes(32).toString('hex');
  db.sessions = db.sessions.filter((s) => new Date(s.expiresAt).getTime() > Date.now());
  db.sessions.push({
    id: id('ses'),
    token,
    userId,
    ip: String(metadata.ip || '').slice(0,120),
    userAgent: String(metadata.userAgent || '').slice(0,500),
    createdAt: now(),
    lastSeenAt: now(),
    expiresAt: new Date(Date.now() + 1000 * 60 * 60 * 24 * 7).toISOString()
  });
  return token;
}

function getSessionUser(db, token) {
  if (!token) return null;
  const session = db.sessions.find((s) => s.token === token && new Date(s.expiresAt).getTime() > Date.now());
  if (!session) return null;
  session.lastSeenAt = now();
  return db.users.find((u) => u.id === session.userId) || null;
}

function getSession(db, token) {
  if (!token) return null;
  return db.sessions.find((s) => s.token === token && new Date(s.expiresAt).getTime() > Date.now()) || null;
}

function destroySession(db, token) {
  db.sessions = db.sessions.filter((s) => s.token !== token);
}

function parseCookies(req) {
  const raw = req.headers.cookie || '';
  return Object.fromEntries(raw.split(';').map((part) => {
    const i = part.indexOf('=');
    if (i < 0) return [part.trim(), ''];
    return [part.slice(0, i).trim(), decodeURIComponent(part.slice(i + 1).trim())];
  }).filter(([k]) => k));
}

function sessionCookie(token) {
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  return `pf_session=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=604800${secure}`;
}

function clearSessionCookie() {
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  return `pf_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secure}`;
}

module.exports = {
  hashPassword,
  verifyPassword,
  createSession,
  getSessionUser,
  getSession,
  destroySession,
  parseCookies,
  sessionCookie,
  clearSessionCookie
};
