'use strict';
// Who may talk to the signer. Every request carries an HMAC-SHA256 of
//   METHOD \n PATH \n TIMESTAMP(ms) \n NONCE \n sha256(BODY)
// under SIGNER_API_SECRET (shared with the website only). The timestamp must be within 60 seconds
// and each nonce is accepted once (replay protection). Every answer is signed back over the
// request's nonce and the answer body, so the website can tell the signer's answers from anything
// else on the network.
const crypto = require('crypto');

const WINDOW_MS = 60000;
const sha256hex = (b) => crypto.createHash('sha256').update(b).digest('hex');
const mac = (secret, text) => crypto.createHmac('sha256', secret).update(text).digest('hex');
function canonical(method, path, ts, nonce, body) { return [String(method).toUpperCase(), path, String(ts), nonce, sha256hex(body || '')].join('\n'); }

function signRequest(secret, method, path, body, nowMs = Date.now(), nonce = crypto.randomBytes(16).toString('hex')) {
  return { 'x-signer-timestamp': String(nowMs), 'x-signer-nonce': nonce, 'x-signer-signature': mac(secret, canonical(method, path, nowMs, nonce, body)) };
}
function signResponse(secret, nonce, body) { return mac(secret, 'response\n' + nonce + '\n' + sha256hex(body || '')); }
function checkResponse(secret, nonce, body, signature) {
  const want = signResponse(secret, nonce, body), got = String(signature || '');
  return got.length === want.length && crypto.timingSafeEqual(Buffer.from(got), Buffer.from(want));
}

// Remembers nonces for twice the window.
class NonceCache {
  constructor() { this.seen = new Map(); }
  use(nonce, nowMs) {
    for (const [n, t] of this.seen) if (nowMs - t > 2 * WINDOW_MS) this.seen.delete(n);
    if (this.seen.has(nonce)) return false;
    this.seen.set(nonce, nowMs);
    return true;
  }
}
// '' when the request is authentic, else why not (never says which part failed in detail).
function verifyRequest(secret, cache, { method, path, headers, body, nowMs }) {
  const ts = Number(headers['x-signer-timestamp']), nonce = String(headers['x-signer-nonce'] || ''), sig = String(headers['x-signer-signature'] || '');
  if (!Number.isSafeInteger(ts) || !/^[0-9a-f]{32,64}$/.test(nonce) || !/^[0-9a-f]{64}$/.test(sig)) return 'unauthenticated';
  if (Math.abs(nowMs - ts) > WINDOW_MS) return 'stale';
  const want = mac(secret, canonical(method, path, ts, nonce, body));
  if (!crypto.timingSafeEqual(Buffer.from(want), Buffer.from(sig))) return 'unauthenticated';
  if (!cache.use(nonce, nowMs)) return 'replayed';
  return '';
}

module.exports = { WINDOW_MS, signRequest, signResponse, checkResponse, verifyRequest, NonceCache, sha256hex };
