'use strict';
// The owner's approval codes (RFC 6238 TOTP, SHA-1, 6 digits, 30 seconds). The secret lives only in
// the signer's environment (SIGNER_OWNER_TOTP_SECRET) and in the owner's authenticator app, apart
// from the website's own two-step codes: a website that is broken into cannot make these codes.
const crypto = require('crypto');

function base32Decode(text) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0, value = 0; const out = [];
  for (const ch of String(text).replace(/[\s=]/g, '').toUpperCase()) {
    const i = alphabet.indexOf(ch);
    if (i < 0) throw new Error('not base32');
    value = (value << 5) | i; bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 0xff); bits -= 8; }
  }
  return Buffer.from(out);
}
function hotp(key, counter, digits = 6) {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac('sha1', key).update(msg).digest();
  const off = h[h.length - 1] & 0x0f;
  const bin = ((h[off] & 0x7f) << 24) | (h[off + 1] << 16) | (h[off + 2] << 8) | h[off + 3];
  return String(bin % 10 ** digits).padStart(digits, '0');
}
// The time step a code belongs to (within `window` steps either side), or null. Constant-time
// comparison of each candidate.
function verify(secret, code, nowMs, window = 1) {
  const c = String(code || '').trim();
  if (!/^\d{6}$/.test(c)) return null;
  const key = base32Decode(secret), step = Math.floor(nowMs / 30000);
  let found = null;
  for (let d = -window; d <= window; d++) {
    const want = hotp(key, step + d);
    if (crypto.timingSafeEqual(Buffer.from(want), Buffer.from(c)) && found === null) found = step + d;
  }
  return found;
}
function newSecret() {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567', bytes = crypto.randomBytes(32);
  return [...bytes].map((b) => alphabet[b & 31]).join('');
}

module.exports = { base32Decode, hotp, verify, newSecret };
