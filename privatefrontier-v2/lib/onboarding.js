// Account setup (onboarding). New players finish setup before using the rest of TokenBlox:
// 1 Discord (done at sign-in), 2 platform & region, 3 Roblox through Bloxlink, 4 done.
// Progress is saved on the player (user.onboarding), so a refresh never starts over.
//
// Roblox is looked up server-side through Bloxlink with the player's signed-in Discord ID.
// The detected account is kept on the player (onboarding.roblox) and the player confirms it
// twice before it is connected; the confirm step only ever uses that stored, server-side
// result, never anything sent by the browser. Connecting is free; disconnecting later costs
// the Shop's Unlink Game Account price.
const linked = require('./connections');

const SETUP_MESSAGE = 'You need to complete your account setup before continuing.';
const CHECK_COOLDOWN_MS = 10 * 1000;     // between Bloxlink checks for one player
const RESULT_FRESH_MS = 15 * 60 * 1000;  // how long a detected account can be confirmed

// Who has to finish setup first: players (not staff) whose setup is not done. Players who
// already had accounts when mandatory setup arrived are not held back (grandfatheredAt).
function needsSetup(user) {
  if (!user || user.isAdmin) return false;
  const o = user.onboarding || {};
  return !o.completedAt && !o.grandfatheredAt;
}

// What a player may open while setup is unfinished: setup itself, support and help pages,
// the legal pages and signing out.
const ALLOWED = [/^\/onboarding(\/|$)/, /^\/support(\/|$)/, /^\/support-files\//, /^\/rules\/?$/, /^\/terms\/?$/, /^\/privacy\/?$/, /^\/logout$/, /^\/discord$/];
function setupAllowed(pathname) {
  return ALLOWED.some((re) => re.test(String(pathname || '')));
}

function preferencesDone(user) {
  return Boolean(user?.onboarding?.preferencesAt || user?.onboarding?.completedAt);
}
function robloxConnected(user) {
  return Boolean(user?.connections?.roblox?.connected);
}
function robloxDone(user) {
  return robloxConnected(user) || Boolean(user?.onboarding?.robloxDeferredAt);
}
function step(user) {
  if (!preferencesDone(user)) return 2;
  if (!robloxDone(user)) return 3;
  return 4;
}

// Marks setup complete once every step is done. Returns true when it just completed.
function maybeComplete(db, user, nowIso, audit) {
  const o = user.onboarding = user.onboarding || {};
  if (o.completedAt || !preferencesDone(user) || !robloxDone(user)) return false;
  o.completedAt = nowIso;
  if (audit) audit(db, { actorUserId: user.id, action: 'onboarding_completed', targetType: 'user', targetId: user.id, after: { roblox: robloxConnected(user) ? user.connections.roblox.username : null, robloxDeferred: Boolean(o.robloxDeferredAt) } });
  return true;
}

// The stored Bloxlink result for this player, if it is still usable.
function storedResult(user, nowMs = Date.now()) {
  const r = user?.onboarding?.roblox;
  if (!r || r.discordId !== user.discordId) return null;
  return { ...r, fresh: nowMs - Date.parse(r.checkedAt || 0) < RESULT_FRESH_MS };
}

const lastCheck = new Map();
function checkAllowed(userId, nowMs = Date.now()) {
  const last = lastCheck.get(userId) || 0;
  if (nowMs - last < CHECK_COOLDOWN_MS) return false;
  lastCheck.set(userId, nowMs);
  if (lastCheck.size > 5000) for (const [k, t] of lastCheck) if (nowMs - t > CHECK_COOLDOWN_MS) lastCheck.delete(k);
  return true;
}

// Asks Bloxlink (server-side) which Roblox account this Discord account verified. Never
// throws; returns a result to store on the player. `db` is only read (to spot a Roblox
// account that already belongs to another player).
async function lookup(db, user, env = process.env, fetchImpl = fetch) {
  const base = { discordId: user.discordId, checkedAt: new Date().toISOString() };
  if (!linked.configured('roblox', env)) return { ...base, state: 'unavailable' };
  try {
    const found = await linked.lookupBloxlink(user.discordId, env, fetchImpl);
    if (found.notVerified) return { ...base, state: 'not_verified' };
    const owner = (db.users || []).find((u) => u.id !== user.id && u.connections?.roblox?.connected && String(u.connections.roblox.userId) === found.account.userId);
    if (owner) return { ...base, state: 'taken', account: found.account };
    return { ...base, state: 'found', account: found.account };
  } catch (err) {
    const known = err instanceof linked.LinkError;
    if (!known) console.error('[bloxlink setup]', err?.message || err);
    return { ...base, state: 'error', errorKind: known ? err.kind : 'unknown', message: known ? err.message : 'Bloxlink could not be reached. Try again in a minute.' };
  }
}

// Who may skip Roblox for now: only when Bloxlink is not available (not switched on, or the
// last check failed with an error). Players who simply are not verified must verify.
function canDefer(user, env = process.env) {
  if (!linked.configured('roblox', env)) return true;
  if (linked.activeBlock(user, 'roblox')) return true; // staff blocked Roblox: never stuck in setup
  const r = storedResult(user);
  return Boolean(r && r.fresh && r.state === 'error');
}

module.exports = { SETUP_MESSAGE, CHECK_COOLDOWN_MS, RESULT_FRESH_MS, needsSetup, setupAllowed, preferencesDone, robloxConnected, robloxDone, step, maybeComplete, storedResult, checkAllowed, lookup, canDefer };
