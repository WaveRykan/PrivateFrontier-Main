// Two-step sign-in codes (TOTP, RFC 6238: 6 digits, 30 seconds, HMAC-SHA1) for financial
// actions. Any authenticator app works (Google Authenticator, Authy, 1Password, …).
//
// - The secret is stored encrypted (AES-256-GCM) with a key derived from the permanent ledger
//   key, so a copy of db.json alone does not reveal it. No permanent key, no MFA.
// - A code can be used once (the last used time step is remembered), and wrong codes are
//   limited to 5 per 15 minutes.
// - 8 one-time recovery codes are shown once and stored only as SHA-256 hashes.
// - A correct code marks the current session as confirmed for a few minutes
//   (finance settings: mfaWindowMinutes). Financial actions need a confirmed session.
const crypto = require('crypto');

const STEP_SECONDS = 30;
const DIGITS = 6;
const FAIL_LIMIT = 5;
const FAIL_WINDOW_MS = 15 * 60 * 1000;
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32Encode(buf) {
  let bits = 0, value = 0, out = '';
  for (const byte of buf) {
    value = (value << 8) | byte; bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}
function base32Decode(text) {
  const clean = String(text || '').toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0, value = 0;
  const out = [];
  for (const ch of clean) {
    value = (value << 5) | B32.indexOf(ch); bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}

function codeAt(secretB32, step) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const h = crypto.createHmac('sha1', base32Decode(secretB32)).update(counter).digest();
  const offset = h[h.length - 1] & 15;
  const n = ((h[offset] & 127) << 24) | (h[offset + 1] << 16) | (h[offset + 2] << 8) | h[offset + 3];
  return String(n % 10 ** DIGITS).padStart(DIGITS, '0');
}
function stepAt(nowMs = Date.now()) { return Math.floor(nowMs / 1000 / STEP_SECONDS); }

// Accepts the current code and one step either side (clock drift). Returns the step it matched,
// or null. A step at or before lastStep is refused, so a code can never be replayed.
function matchCode(secretB32, code, lastStep = -1, nowMs = Date.now()) {
  const wanted = String(code || '').replace(/\s+/g, '');
  if (!/^\d{6}$/.test(wanted)) return null;
  const now = stepAt(nowMs);
  for (const step of [now - 1, now, now + 1]) {
    if (step <= lastStep) continue;
    const got = codeAt(secretB32, step);
    if (crypto.timingSafeEqual(Buffer.from(got), Buffer.from(wanted))) return step;
  }
  return null;
}

// ---- secret storage ----
function encKey() { return require('./security').derivedKey('mfa-secret-v1'); }
function seal(secretB32) {
  const key = encKey();
  if (!key) throw new Error('Two-step codes need the permanent ledger key (LEDGER_SECRET).');
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([c.update(secretB32, 'utf8'), c.final()]);
  return [iv.toString('base64'), c.getAuthTag().toString('base64'), data.toString('base64')].join('.');
}
function unseal(blob) {
  const key = encKey();
  if (!key || !blob) return null;
  try {
    const [iv, tag, data] = String(blob).split('.').map((x) => Buffer.from(x, 'base64'));
    const d = crypto.createDecipheriv('aes-256-gcm', key, iv);
    d.setAuthTag(tag);
    return Buffer.concat([d.update(data), d.final()]).toString('utf8');
  } catch { return null; }
}
const hash = (text) => crypto.createHash('sha256').update(String(text)).digest('hex');

// ---- account state (user.mfa) ----
function enabled(user) { return Boolean(user?.mfa?.enabledAt && user.mfa.secret); }
function failures(user, nowMs = Date.now()) { return (user?.mfa?.failed || []).filter((at) => nowMs - Date.parse(at) < FAIL_WINDOW_MS); }
function locked(user, nowMs = Date.now()) { return failures(user, nowMs).length >= FAIL_LIMIT; }

// Step 1 of setup: a new secret, kept as "pending" until the first correct code.
function beginSetup(user, label = 'TokenBlox') {
  const secret = base32Encode(crypto.randomBytes(20));
  user.mfa = { ...(user.mfa || {}), pending: seal(secret), pendingAt: new Date().toISOString() };
  const name = encodeURIComponent(label + ':' + (user.username || user.id));
  return { secret, uri: 'otpauth://totp/' + name + '?secret=' + secret + '&issuer=' + encodeURIComponent(label) + '&digits=6&period=30' };
}
function pendingSecret(user) { return unseal(user?.mfa?.pending); }

// Step 2: the first correct code switches MFA on and returns the recovery codes (shown once).
function confirmSetup(user, code, nowMs = Date.now()) {
  if (locked(user, nowMs)) return { error: 'Too many wrong codes. Wait 15 minutes.' };
  const secret = pendingSecret(user);
  if (!secret) return { error: 'Start the setup again.' };
  const step = matchCode(secret, code, -1, nowMs);
  if (step === null) { fail(user, nowMs); return { error: 'That code is not right. Check the time on your phone and try again.' }; }
  const recovery = Array.from({ length: 8 }, () => crypto.randomBytes(5).toString('hex').toUpperCase());
  user.mfa = { secret: user.mfa.pending, enabledAt: new Date(nowMs).toISOString(), lastStep: step, recovery: recovery.map(hash), failed: [] };
  return { ok: true, recovery };
}

// Checks a code (or a one-time recovery code). On success the session is confirmed.
function verify(user, session, code, nowMs = Date.now()) {
  if (!enabled(user)) return { error: 'Two-step codes are not set up.' };
  if (locked(user, nowMs)) return { error: 'Too many wrong codes. Wait 15 minutes.' };
  const text = String(code || '').trim();
  // Recovery codes are hashed and need no secret, so they still work when the secret cannot be
  // read (a lost ledger key): that is the owner's way back in.
  const secret = unseal(user.mfa.secret);
  const step = secret ? matchCode(secret, text, Number(user.mfa.lastStep ?? -1), nowMs) : null;
  let how = 'code';
  if (step !== null) user.mfa.lastStep = step;
  else {
    const h = hash(text.toUpperCase().replace(/[^A-Z0-9]/g, ''));
    const i = (user.mfa.recovery || []).indexOf(h);
    if (i === -1) { fail(user, nowMs); return { error: secret ? 'That code is not right.' : 'The two-step secret cannot be read (the ledger key changed?). Use one of your recovery codes, or ask for help.' }; }
    user.mfa.recovery.splice(i, 1);
    how = 'recovery';
  }
  user.mfa.failed = [];
  if (session) session.mfaAt = new Date(nowMs).toISOString();
  return { ok: true, how, recoveryLeft: (user.mfa.recovery || []).length };
}
function fail(user, nowMs) { user.mfa = { ...(user.mfa || {}), failed: [...failures(user, nowMs), new Date(nowMs).toISOString()] }; }

// Is this session confirmed with a code within the last `minutes`?
function fresh(session, minutes = 10, nowMs = Date.now()) {
  const at = Date.parse(session?.mfaAt || 0);
  return Boolean(at) && nowMs - at <= minutes * 60000 && nowMs >= at - 5000;
}

function disable(user) { user.mfa = { disabledAt: new Date().toISOString() }; }

module.exports = { STEP_SECONDS, base32Encode, base32Decode, codeAt, stepAt, matchCode, enabled, locked, beginSetup, pendingSecret, confirmSetup, verify, fresh, disable };
