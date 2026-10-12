// Content-Security-Policy support. Inline <script> blocks written by our own templates carry
// a secret per-process marker (CSP_MARK) as their nonce; send() in server.js swaps it for a
// fresh nonce on every response. Text a visitor manages to sneak into a page can never carry
// the marker, so the browser refuses to run it even if an escaping bug ever slipped through.
const crypto = require('crypto');

const CSP_MARK = 'pfcsp' + crypto.randomBytes(12).toString('hex');

function newNonce() {
  return crypto.randomBytes(16).toString('base64');
}

function applyNonce(html, nonce) {
  return String(html).split(CSP_MARK).join(nonce);
}

// Payment pages a checkout form ends on. "Continue to secure payment" posts to /wallet/buy, which
// redirects to /wallet/orders/:id/pay and from there to the provider's payment page; browsers
// apply form-action to every step of that chain, so without these the payment page never opens.
// Only providers that are switched on (their credentials set) are listed.
function checkoutOrigins() {
  const out = [];
  try { if (require('./xsolla').configured()) out.push('https://secure.xsolla.com', 'https://sandbox-secure.xsolla.com'); } catch {}
  try { const paydo = require('./paydo'); if (paydo.configured()) out.push(new URL(paydo.config().checkoutBase).origin); } catch {}
  // Plisio invoices live on plisio.net or a subdomain (lib/plisio.js checks the invoice address).
  try { if (require('./plisio').configured()) out.push('https://plisio.net', 'https://*.plisio.net'); } catch {}
  return out;
}

function policy(nonce) {
  return [
    "default-src 'self'",
    "script-src 'self' 'nonce-" + nonce + "'",
    "style-src 'self' 'unsafe-inline'",
    // cdns.kinguin.net: Kinguin product pictures, shown only when the owner allows it (lib/kinguin.js).
    "img-src 'self' data: blob: https://*.rbxcdn.com https://cdns.kinguin.net",
    "font-src 'self'",
    "connect-src 'self'",
    "media-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'none'",
    ["form-action 'self' https://discord.com https://apis.roblox.com https://authorize.roblox.com https://id.twitch.tv https://x.com https://twitter.com", ...checkoutOrigins()].join(' '),
    "frame-ancestors 'self'"
  ].join('; ');
}

// Values placed inside an inline <script>: JSON that can never close the tag.
function jsonForScript(value) {
  return JSON.stringify(value === undefined ? null : value)
    .replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

module.exports = { CSP_MARK, newNonce, applyNonce, policy, checkoutOrigins, jsonForScript };
