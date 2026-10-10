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
//
// Staff override (permission country_override, after reviewing evidence, with a reason, audited):
//   user.locationOverride = { country, reason, byUserId, at, robloxUserId }
// It verifies that country for the Roblox account it was made for; linking a different Roblox
// account ends it.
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
  const ov = activeOverride(user);
  if (ov) return { status: 'verified', country: ov.country, detected: net, declared, reason: 'override', until: null };
  const out = { status: 'unverified', country: net || declared || null, detected: net, declared, reason: '', until: null };
  if (!net) { out.reason = 'unknown'; return out; }
  if (loc && loc.country && loc.country !== net) { out.reason = 'changed'; return out; }
  const recent = (Array.isArray(loc?.changes) ? loc.changes : []).filter((c) => nowMs - (Date.parse(c.at) || 0) < CHANGE_HOLD_MS);
  if (recent.length) { out.reason = 'changed'; out.until = new Date(Date.parse(recent[recent.length - 1].at) + CHANGE_HOLD_MS).toISOString(); return out; }
  if (declared && declared !== net) { out.reason = 'mismatch'; return out; }
  out.status = 'verified';
  return out;
}

// The same check without a request, from what TokenBlox already verified on the player's own
// recent website visits (used for Discord button presses: the bot's address never counts).
// Verified only when the recorded country is fresh (seen within STORED_MAX_AGE_MS), belongs to
// the Roblox account linked now, has not changed in the last 7 days and matches the declared
// country. Otherwise the player completes the step on the website.
const STORED_MAX_AGE_MS = DAY;
function checkStored(user, nowMs = Date.now()) {
  const declared = countries.residence(user), loc = user?.location || null;
  const ov = activeOverride(user);
  if (ov) return { status: 'verified', country: ov.country, detected: null, declared, reason: 'override', until: null, stored: true };
  const out = { status: 'unverified', country: null, detected: null, declared, reason: 'unknown', until: null, stored: true };
  if (!loc || !countries.NAME.has(String(loc.country || ''))) return out;
  if (loc.robloxUserId !== robloxId(user)) return out;
  if (nowMs - (Date.parse(loc.lastSeenAt || 0) || 0) > STORED_MAX_AGE_MS) { out.reason = 'stale'; return out; }
  out.country = loc.country; out.detected = loc.country;
  const recent = (Array.isArray(loc.changes) ? loc.changes : []).filter((c) => nowMs - (Date.parse(c.at) || 0) < CHANGE_HOLD_MS);
  if (recent.length) { out.reason = 'changed'; out.until = new Date(Date.parse(recent[recent.length - 1].at) + CHANGE_HOLD_MS).toISOString(); return out; }
  if (declared && declared !== loc.country) { out.reason = 'mismatch'; return out; }
  out.status = 'verified'; out.reason = '';
  return out;
}

function activeOverride(user) {
  const ov = user?.locationOverride;
  return ov && countries.NAME.has(ov.country) && ov.robloxUserId === robloxId(user) ? ov : null;
}
// Staff set (country) or remove (country empty) the override. A reason is always required.
function setOverride(db, actor, user, country, reason) {
  const why = String(reason || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 300);
  if (why.length < 5) return { error: 'Write the reason and the evidence you checked (5 characters or more).' };
  const code = String(country || '').toUpperCase();
  const before = user.locationOverride || null;
  const store = require('./store');
  if (!code) {
    if (!before) return { error: 'This player has no country override.' };
    delete user.locationOverride;
    store.audit(db, { actorUserId: actor.id, action: 'country_override_removed', targetType: 'user', targetId: user.id, before, reason: why });
    return { ok: true, removed: true };
  }
  if (!countries.NAME.has(code)) return { error: 'Choose a country.' };
  if (!robloxId(user)) return { error: 'The player has no linked Roblox account to confirm a country for.' };
  user.locationOverride = { country: code, reason: why, byUserId: actor.id, at: new Date().toISOString(), robloxUserId: robloxId(user) };
  store.audit(db, { actorUserId: actor.id, action: 'country_override_set', targetType: 'user', targetId: user.id, before, after: user.locationOverride, reason: why });
  store.notify(db, user.id, 'security', 'Country confirmed by staff', 'Staff confirmed your country as ' + countries.NAME.get(code) + '.', '/gift-cards');
  return { ok: true };
}

module.exports = { CHANGE_HOLD_MS, STORED_MAX_AGE_MS, observe, check, checkStored, activeOverride, setOverride };
