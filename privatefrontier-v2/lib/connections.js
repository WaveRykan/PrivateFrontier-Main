// Linked accounts. Twitch and X link through their official OAuth sign-in (switched on by
// setting the client ID and secret). Roblox comes from Bloxlink: the Roblox account the
// player verified in our Discord server, looked up by their Discord ID (switched on by
// BLOXLINK_API_KEY and DISCORD_GUILD_ID). Until a provider is on, Connect explains why not.
const crypto = require('crypto');

const PROVIDERS = {
  roblox: {
    label: 'Roblox',
    bloxlink: true,
    unlinkFeeCents: 300,
    relinkCooldownHours: 24
  },
  twitch: {
    label: 'Twitch',
    authorizeUrl: 'https://id.twitch.tv/oauth2/authorize',
    tokenUrl: 'https://id.twitch.tv/oauth2/token',
    userinfoUrl: 'https://api.twitch.tv/helix/users',
    scope: '',
    clientIdEnv: 'TWITCH_CLIENT_ID',
    clientSecretEnv: 'TWITCH_CLIENT_SECRET',
    redirectEnv: 'TWITCH_REDIRECT_URI',
    pkce: false,
    unlinkFeeCents: 0,
    relinkCooldownHours: 0
  },
  // X (Twitter) OAuth 2.0 with PKCE. Confidential apps send their keys as HTTP Basic auth.
  x: {
    label: 'X',
    authorizeUrl: 'https://x.com/i/oauth2/authorize',
    tokenUrl: 'https://api.x.com/2/oauth2/token',
    userinfoUrl: 'https://api.x.com/2/users/me?user.fields=profile_image_url,created_at',
    scope: 'users.read tweet.read',
    clientIdEnv: 'X_CLIENT_ID',
    clientSecretEnv: 'X_CLIENT_SECRET',
    redirectEnv: 'X_REDIRECT_URI',
    pkce: true,
    basicAuth: true,
    unlinkFeeCents: 0,
    relinkCooldownHours: 0
  }
};

function provider(key) {
  return PROVIDERS[key] || null;
}

function configured(key, env = process.env) {
  const p = provider(key);
  if (p?.bloxlink) return Boolean(env.BLOXLINK_API_KEY && /^\d{10,30}$/.test(String(env.DISCORD_GUILD_ID || '')));
  return Boolean(p && env[p.clientIdEnv] && env[p.clientSecretEnv]);
}

// ---------- Roblox through Bloxlink ----------
// The API key is only ever sent to api.blox.link in the Authorization header; it is never
// logged, shown or put in an error message. BLOXLINK_API_BASE and ROBLOX_API_BASE exist only
// so the test suite can point these calls at a local fake server.
class LinkError extends Error {
  constructor(message, kind) { super(message); this.kind = kind; }
}
const BLOXLINK_VERIFY_HELP = 'Your Discord account is not verified with Bloxlink yet. In the TokenBlox Discord server run /verify (or open blox.link/verify), link your Roblox account, then press Connect again.';

async function lookupBloxlink(discordId, env = process.env, fetchImpl = fetch) {
  const guild = String(env.DISCORD_GUILD_ID || ''), id = String(discordId || '');
  if (!configured('roblox', env)) throw new LinkError('Roblox linking is not switched on yet.', 'config');
  if (!/^\d{10,30}$/.test(id)) throw new LinkError('Sign in with Discord again, then press Connect.', 'input');
  const bloxlinkBase = String(env.BLOXLINK_API_BASE || 'https://api.blox.link').replace(/\/+$/, '');
  let res;
  try {
    res = await fetchImpl(bloxlinkBase + '/v4/public/guilds/' + guild + '/discord-to-roblox/' + id, { headers: { Authorization: env.BLOXLINK_API_KEY, accept: 'application/json' }, signal: AbortSignal.timeout(10000) });
  } catch {
    throw new LinkError('Bloxlink did not answer. Try again in a minute.', 'network');
  }
  let body = null;
  try { body = await res.json(); } catch {}
  if (res.status === 404 || (!res.ok && /not\s*(found|verified|linked)/i.test(String(body?.error || '')))) return { notVerified: true };
  if (res.status === 401 || res.status === 403) throw new LinkError('Roblox linking is not available right now. Staff have been told.', 'auth');
  if (res.status === 429) throw new LinkError('Bloxlink is busy right now. Try again in a minute.', 'rate');
  if (!res.ok) throw new LinkError('Bloxlink could not be reached. Try again in a minute.', 'upstream');
  const robloxId = String(body?.robloxID ?? body?.robloxId ?? '');
  if (!robloxId) return { notVerified: true };
  if (!/^\d{1,20}$/.test(robloxId)) throw new LinkError('Bloxlink returned an unexpected Roblox account.', 'upstream');
  return { account: await robloxAccount(robloxId, body?.resolved?.roblox, env, fetchImpl) };
}

// Public Roblox profile for a Roblox user ID (username, display name, avatar picture).
async function robloxAccount(robloxId, resolved, env = process.env, fetchImpl = fetch) {
  const base = env.ROBLOX_API_BASE ? String(env.ROBLOX_API_BASE).replace(/\/+$/, '') : null;
  const usersUrl = (base || 'https://users.roblox.com') + '/v1/users/' + robloxId;
  const thumbUrl = (base || 'https://thumbnails.roblox.com') + '/v1/users/avatar-headshot?userIds=' + robloxId + '&size=150x150&format=Png&isCircular=false';
  let info = null;
  try {
    const r = await fetchImpl(usersUrl, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(10000) });
    if (r.ok) info = await r.json();
  } catch {}
  const username = String(info?.name || resolved?.name || '');
  if (!/^[A-Za-z0-9_]{3,20}$/.test(username)) throw new LinkError('Roblox did not answer with your account details. Try again in a minute.', 'upstream');
  if (info && String(info.id) !== robloxId) throw new LinkError('Roblox returned a different account. Try again in a minute.', 'upstream');
  let avatarUrl = null;
  try {
    const r = await fetchImpl(thumbUrl, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(10000) });
    const url = r.ok ? String((await r.json())?.data?.[0]?.imageUrl || '') : '';
    if (/^https:\/\/[a-z0-9.-]+\.rbxcdn\.com\//i.test(url)) avatarUrl = url;
  } catch {}
  const created = info?.created && Number.isFinite(Date.parse(info.created)) ? new Date(info.created).toISOString() : null;
  return {
    userId: robloxId,
    username,
    displayName: String(info?.displayName || resolved?.displayName || username).slice(0, 50),
    profileUrl: 'https://www.roblox.com/users/' + robloxId + '/profile',
    avatarUrl,
    accountCreatedAt: created,
    verifiedVia: 'bloxlink'
  };
}

function publicOrigin(req, env = process.env) {
  if (env.PUBLIC_URL) return String(env.PUBLIC_URL).replace(/\/+$/, '');
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() || (req.socket?.encrypted ? 'https' : 'http');
  return proto + '://' + String(req.headers['x-forwarded-host'] || req.headers.host || 'localhost:3000');
}

function redirectUri(key, req, env = process.env) {
  const p = provider(key);
  return env[p.redirectEnv] || publicOrigin(req, env) + '/connections/' + key + '/callback';
}

function base64url(buffer) {
  return Buffer.from(buffer).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// Builds the sign-in URL and the values that must come back unchanged (kept in a cookie).
function startLink(key, req, env = process.env) {
  const p = provider(key);
  const state = base64url(crypto.randomBytes(24));
  const verifier = p.pkce ? base64url(crypto.randomBytes(48)) : '';
  const params = new URLSearchParams({
    client_id: env[p.clientIdEnv],
    redirect_uri: redirectUri(key, req, env),
    response_type: 'code',
    state
  });
  if (p.scope) params.set('scope', p.scope);
  if (p.pkce) {
    params.set('code_challenge', base64url(crypto.createHash('sha256').update(verifier).digest()));
    params.set('code_challenge_method', 'S256');
  }
  return { url: p.authorizeUrl + '?' + params.toString(), cookieValue: [key, state, verifier].join('.') };
}

function linkCookie(value, maxAge = 600) {
  const secure = require('./auth').secureFlag();
  return `pf_link=${encodeURIComponent(value)}; HttpOnly; SameSite=Lax; Path=/connections; Max-Age=${maxAge}${secure}`;
}

// Exchanges the one-time code and reads the account's public identity.
async function finishLink(key, req, code, verifier, env = process.env, fetchImpl = fetch) {
  const p = provider(key);
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri(key, req, env),
    client_id: env[p.clientIdEnv]
  });
  const tokenHeaders = { 'content-type': 'application/x-www-form-urlencoded' };
  if (p.basicAuth) tokenHeaders.authorization = 'Basic ' + Buffer.from(env[p.clientIdEnv] + ':' + env[p.clientSecretEnv]).toString('base64');
  else body.set('client_secret', env[p.clientSecretEnv]);
  if (p.pkce && verifier) body.set('code_verifier', verifier);
  const tokenRes = await fetchImpl(p.tokenUrl, { method: 'POST', headers: tokenHeaders, body, signal: AbortSignal.timeout(10000) });
  if (!tokenRes.ok) throw new Error(p.label + ' did not accept the sign-in. Try again.');
  const token = await tokenRes.json();
  const headers = { authorization: 'Bearer ' + token.access_token };
  if (key === 'twitch') headers['client-id'] = env[p.clientIdEnv];
  const infoRes = await fetchImpl(p.userinfoUrl, { headers, signal: AbortSignal.timeout(10000) });
  if (!infoRes.ok) throw new Error('Could not read your ' + p.label + ' account.');
  const info = await infoRes.json();
  if (key === 'x') {
    const xu = info && info.data;
    const id = String(xu?.id || ''), handle = String(xu?.username || '');
    if (!/^\d+$/.test(id) || !/^[A-Za-z0-9_]{1,15}$/.test(handle)) throw new Error('X returned an unexpected account.');
    return {
      userId: id,
      username: handle,
      displayName: String(xu.name || handle).slice(0, 50),
      profileUrl: 'https://x.com/' + handle,
      avatarUrl: /^https:\/\/pbs\.twimg\.com\//.test(String(xu.profile_image_url || '')) ? String(xu.profile_image_url) : null,
      accountCreatedAt: xu.created_at && Number.isFinite(Date.parse(xu.created_at)) ? new Date(xu.created_at).toISOString() : null
    };
  }
  const user = Array.isArray(info.data) ? info.data[0] : null;
  if (!user?.id) throw new Error('Twitch returned an unexpected account.');
  return {
    userId: String(user.id),
    username: String(user.login || ''),
    displayName: String(user.display_name || user.login || ''),
    profileUrl: 'https://twitch.tv/' + encodeURIComponent(String(user.login || '')),
    avatarUrl: user.profile_image_url ? String(user.profile_image_url) : null
  };
}

// Applies a finished link to the player, refusing accounts already used by someone else.
// Players are shown by their Roblox username (never the Roblox display name or Discord name).
// Once Roblox is linked, the TokenBlox username becomes the Roblox username (only when no other
// player uses that name). The display name follows it too, unless the player picked their own
// custom display name in Settings. Ledger, matches and everything else refer to players by id.
const ROBLOX_NAME = /^[A-Za-z0-9_]{3,20}$/;
function useRobloxName(db, user, nowIso = new Date().toISOString()) {
  const c = user?.connections?.roblox;
  const name = c && c.connected ? String(c.username || '') : '';
  // Nothing to change (the usual case: this runs for every player on every save, and the
  // bad-word check below is the expensive part).
  if (user.username === name && (user.displayNameChangedAt || user.displayName === name)) return false;
  // A Roblox name with a slur or very bad word is never copied onto TokenBlox.
  if (!ROBLOX_NAME.test(name) || require('./badwords').badName(name)) return false;
  let changed = false;
  if (user.username !== name) {
    const lower = name.toLowerCase();
    const taken = (db.users || []).some((u) => u.id !== user.id && String(u.username || '').toLowerCase() === lower);
    if (!taken) {
      user.previousUsernames = [...(Array.isArray(user.previousUsernames) ? user.previousUsernames : []), { username: user.username, changedAt: nowIso, reason: 'roblox' }].slice(-10);
      user.username = name;
      changed = true;
    }
  }
  // A display name the player chose themselves stays; otherwise it follows Roblox too.
  if (!user.displayNameChangedAt && user.displayName !== name) { user.displayName = name; changed = true; }
  return changed;
}

function applyLink(db, user, key, account, nowIso = new Date().toISOString()) {
  const p = provider(key);
  const owner = (db.users || []).find((u) => u.id !== user.id && (u.connections?.[key]?.connected || u.connections?.[key]?.removedForPrivacy) && String(u.connections[key].userId) === account.userId);
  if (owner) return { error: 'That ' + p.label + ' account is already linked to another TokenBlox player.' };
  const current = user.connections?.[key] || {};
  if (current.connected && String(current.userId) !== account.userId) return { error: 'Disconnect your current ' + p.label + ' account first.' };
  if (current.relinkAvailableAt && Date.parse(current.relinkAvailableAt) > Date.parse(nowIso) && String(current.previousUserId || '') !== account.userId) {
    return { error: 'You can link a different ' + p.label + ' account after the 24-hour wait ends.' };
  }
  user.connections = user.connections || {};
  user.connections[key] = { connected: true, ...account, connectedAt: nowIso, verifiedVia: account.verifiedVia || 'oauth' };
  if (key === 'roblox') { useRobloxName(db, user, nowIso); try { require('./referrals').qualify(db, user.id); } catch {} }
  return { connection: user.connections[key] };
}

// ---------- Staff controls (Admin → Players → Linked accounts) ----------
// Staff can disconnect any linked account and block a player from connecting one service or
// all of them, for a while ("timeout") or until removed. Blocks live on user.connectionBlocks.
const LINK_KEYS = ['roblox', 'twitch', 'x'];
const BLOCK_DURATIONS = { '1h': ['1 hour', 3600000], '24h': ['24 hours', 86400000], '7d': ['7 days', 7 * 86400000], '30d': ['30 days', 30 * 86400000], permanent: ['Until removed', null] };
function activeBlock(user, key, nowMs = Date.now()) {
  const blocks = user?.connectionBlocks || {};
  for (const scope of [key, 'all']) {
    const b = blocks[scope];
    if (b && (!b.until || Date.parse(b.until) > nowMs)) return { ...b, scope };
  }
  return null;
}
function blockMessage(block, label) {
  const until = block.until ? ' until ' + new Date(block.until).toUTCString().replace(' GMT', ' UTC') : '';
  return 'Staff have blocked you from connecting ' + (block.scope === 'all' ? 'accounts' : label) + until + '.' + (block.reason ? ' Reason: ' + block.reason : '') + ' Contact support if you think this is a mistake.';
}
// Staff disconnect: no unlink fee and no relink wait for the player (staff can add a block).
function staffDisconnect(user, key, staff, reason, nowIso = new Date().toISOString()) {
  const c = user.connections?.[key];
  if (!c?.connected) return null;
  const before = { ...c };
  user.connections[key] = { connected: false, username: null, userId: null, connectedAt: null, previousUserId: c.userId || null, relinkAvailableAt: null, disconnectedByStaffAt: nowIso, disconnectedByUserId: staff.id, disconnectReason: String(reason || '').slice(0, 300) };
  return before;
}

function activeMatchFor(db, userId) {
  return (db.matches || []).find((m) => ['waiting', 'ready', 'active', 'confirming', 'disputed', 'staff_review'].includes(String(m.status))
    && [...(m.creatorPlayerIds || [m.creatorId]), ...(m.joinerPlayerIds || [m.joinerId])].includes(userId));
}

module.exports = { useRobloxName, LINK_KEYS, BLOCK_DURATIONS, activeBlock, blockMessage, staffDisconnect, PROVIDERS, provider, configured, startLink, finishLink, applyLink, linkCookie, redirectUri, activeMatchFor, lookupBloxlink, robloxAccount, LinkError, BLOXLINK_VERIFY_HELP };
