// Where a player is, for country-restricted features (the gift card store).
//
// The only location signal TokenBlox trusts is the country Cloudflare reports for the
// connection (CF-IPCountry), and only when the request really came through our Cloudflare
// (countries.networkCountry: the X-TokenBlox-Edge secret matches; Tor "T1" and unknown "XX"
// count as no country). Nothing the browser sends is trusted, and a Roblox ID says nothing about
// a country. An IP country is a strong signal, not proof: a VPN can fake it, which is why a
// change of country or a different declared country makes the location Unverified.
//
// Stored on the player (only country codes and times, no addresses):
//   user.location = { country, firstSeenAt, lastSeenAt, robloxUserId, changes: [{ from, to, at }] }
// The declared country is the existing country of residence (Settings, lib/countries.js). It
// is only ever a claim: it never verifies a location on its own.
const countries = require('./countries');

const DAY = 86400000;
const CHANGE_HOLD_MS = 7 * DAY; // after the detected country changes, it is Unverified this long
const robloxId = (user) => (user?.connections?.roblox?.connected ? String(user.connections.roblox.userId || '') : '');

// Records the country of this request on the player. Returns true when the record changed.
function observe(user, req, nowMs = Date.now()) {
  const net = countries.networkCountry(req);
  if (!user || !net) return false;
  const at = new Date(nowMs).toISOString(), rid = robloxId(user), loc = user.location;
  if (!loc || typeof loc !== 'object') {
    user.location = { country: net, firstSeenAt: at, lastSeenAt: at, robloxUserId: rid, changes: [] };
    return true;
  }
  // A different Roblox account starts its own record (the change history stays).
  if (loc.robloxUserId !== rid) { Object.assign(loc, { country: net, firstSeenAt: at, lastSeenAt: at, robloxUserId: rid }); return true; }
  if (loc.country === net) {
    if (nowMs - (Date.parse(loc.lastSeenAt || 0) || 0) < 3600000) return false;
    loc.lastSeenAt = at;
    return true;
  }
  loc.changes = [...(Array.isArray(loc.changes) ? loc.changes : []), { from: loc.country, to: net, at }].slice(-5);
  Object.assign(loc, { country: net, firstSeenAt: at, lastSeenAt: at });
  return true;
}

// The player's location for this request:
//   { status: 'verified' | 'unverified', country, detected, declared, reason, until }
// reason: 'unknown' (no trusted country on this request), 'changed' (the detected country
// changed in the last 7 days), 'mismatch' (declared country differs from the detected one).
// `country` is what to show; only a verified one may unlock country-restricted products.
function check(user, req, nowMs = Date.now()) {
  const net = countries.networkCountry(req), declared = countries.residence(user), loc = user?.location || null;
  const out = { status: 'unverified', country: net || declared || null, detected: net, declared, reason: '', until: null };
  if (!net) { out.reason = 'unknown'; return out; }
  if (loc && loc.country && loc.country !== net) { out.reason = 'changed'; return out; }
  const recent = (Array.isArray(loc?.changes) ? loc.changes : []).filter((c) => nowMs - (Date.parse(c.at) || 0) < CHANGE_HOLD_MS);
  if (recent.length) { out.reason = 'changed'; out.until = new Date(Date.parse(recent[recent.length - 1].at) + CHANGE_HOLD_MS).toISOString(); return out; }
  if (declared && declared !== net) { out.reason = 'mismatch'; return out; }
  out.status = 'verified';
  return out;
}

module.exports = { CHANGE_HOLD_MS, observe, check };
