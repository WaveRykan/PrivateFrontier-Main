// Linked accounts (Roblox, Twitch and X) through each service's official OAuth sign-in.
// A provider is switched on by setting its client ID and secret in .env; until then the
// Connect button explains that linking is not available yet.
const crypto = require('crypto');

const PROVIDERS = {
  roblox: {
    label: 'Roblox',
    authorizeUrl: 'https://apis.roblox.com/oauth/v1/authorize',
    tokenUrl: 'https://apis.roblox.com/oauth/v1/token',
    userinfoUrl: 'https://apis.roblox.com/oauth/v1/userinfo',
    scope: 'openid profile',
    clientIdEnv: 'ROBLOX_CLIENT_ID',
    clientSecretEnv: 'ROBLOX_CLIENT_SECRET',
    redirectEnv: 'ROBLOX_REDIRECT_URI',
    pkce: true,
    unlinkFeeCents: 200,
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
  return Boolean(p && env[p.clientIdEnv] && env[p.clientSecretEnv]);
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
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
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
  if (key === 'roblox') {
    const id = String(info.sub || '');
    if (!/^\d+$/.test(id)) throw new Error('Roblox returned an unexpected account.');
    return {
      userId: id,
      username: String(info.preferred_username || info.name || ''),
      displayName: String(info.nickname || info.name || info.preferred_username || ''),
      profileUrl: String(info.profile || ('https://www.roblox.com/users/' + id + '/profile')),
      avatarUrl: info.picture ? String(info.picture) : null,
      accountCreatedAt: info.created_at ? new Date(Number(info.created_at) * 1000).toISOString() : null
    };
  }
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
function applyLink(db, user, key, account, nowIso = new Date().toISOString()) {
  const p = provider(key);
  const owner = (db.users || []).find((u) => u.id !== user.id && u.connections?.[key]?.connected && String(u.connections[key].userId) === account.userId);
  if (owner) return { error: 'That ' + p.label + ' account is already linked to another TokenBlox player.' };
  const current = user.connections?.[key] || {};
  if (current.connected && String(current.userId) !== account.userId) return { error: 'Disconnect your current ' + p.label + ' account first.' };
  if (current.relinkAvailableAt && Date.parse(current.relinkAvailableAt) > Date.parse(nowIso) && String(current.previousUserId || '') !== account.userId) {
    return { error: 'You can link a different ' + p.label + ' account after the 24-hour wait ends.' };
  }
  user.connections = user.connections || {};
  user.connections[key] = { connected: true, ...account, connectedAt: nowIso, verifiedVia: 'oauth' };
  return { connection: user.connections[key] };
}

function activeMatchFor(db, userId) {
  return (db.matches || []).find((m) => ['waiting', 'ready', 'active', 'confirming', 'disputed', 'staff_review'].includes(String(m.status))
    && [...(m.creatorPlayerIds || [m.creatorId]), ...(m.joinerPlayerIds || [m.joinerId])].includes(userId));
}

module.exports = { PROVIDERS, provider, configured, startLink, finishLink, applyLink, linkCookie, redirectUri, activeMatchFor };
