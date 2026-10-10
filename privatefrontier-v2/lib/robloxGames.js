'use strict';
// Roblox game identity (Admin → Platform → Games) and tournament private-server link checks.
//
// Four different numbers, never mixed up:
// - Universe ID (game.robloxUniverseId): the Roblox experience as a whole.
// - Place IDs (game.robloxPlaceIds): the places inside that experience; the number after
//   roblox.com/games/ in a link. The experience's start place is added from Roblox itself.
// - Roblox user IDs belong to players and are never used here.
// - privateServerLinkCode: one private server's invitation code. Every host has their own; it is
//   never stored apart from the link and only the match's players and staff see the link.
//
// A place counts only after Roblox confirmed it belongs to the universe (the public, read-only
// endpoint apis.roblox.com/universes/v1/places/<placeId>/universe). Those calls run from the
// server tick (`sync`), never inside a POST, so link checks in POSTs only read stored results.
// Share links (roblox.com/share?code=…&type=Server) can only be resolved through Roblox with a
// signed-in Roblox account; TokenBlox has no reliable way to check them, so they are refused
// with instructions to send the standard game link instead.

const DIGITS = /^\d{1,20}$/;
const CODE = /^[A-Za-z0-9_-]{8,100}$/;
const MAX_PLACES = 20;
const ROBLOX_HOSTS = new Set(['www.roblox.com', 'roblox.com', 'web.roblox.com']);
const SHARE_PATHS = new Set(['/share', '/share-links']);

// Test servers only: never honoured in production.
const base = (dflt) => (process.env.NODE_ENV !== 'production' && process.env.ROBLOX_GAMES_API_BASE ? String(process.env.ROBLOX_GAMES_API_BASE).replace(/\/+$/, '') : dflt);

// The configured identity of a game (old games may still carry a single robloxPlaceId).
function identity(game) {
  const places = [...new Set([...(Array.isArray(game?.robloxPlaceIds) ? game.robloxPlaceIds : []), ...(game?.robloxPlaceId ? [game.robloxPlaceId] : [])].map(String).filter((p) => DIGITS.test(p)))].slice(0, MAX_PLACES);
  const universeId = DIGITS.test(String(game?.robloxUniverseId || '')) ? String(game.robloxUniverseId) : '';
  return { universeId, placeIds: places, key: universeId + ':' + [...places].sort().join(',') };
}

// Admin form input → { universeId, placeIds } or { error }.
function parseInput(body) {
  const universeId = String(body.robloxUniverseId ?? '').trim();
  if (universeId && !DIGITS.test(universeId)) return { error: 'The Universe ID is a number (Creator Dashboard → your experience → the ID shown under its name).' };
  const raw = String(body.robloxPlaceIds ?? body.robloxPlaceId ?? '').split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean);
  for (const p of raw) if (!DIGITS.test(p)) return { error: 'Place IDs are numbers: the number after roblox.com/games/ in the game\'s link. Separate several with commas.' };
  const placeIds = [...new Set(raw)];
  if (placeIds.length > MAX_PLACES) return { error: 'At most ' + MAX_PLACES + ' place IDs per game.' };
  if (placeIds.length && !universeId) return { error: 'Enter the Universe ID too: TokenBlox checks with Roblox that every place belongs to it.' };
  return { universeId, placeIds };
}

// Saves the identity on the game; a changed identity is checked again by the next sync.
function setIdentity(game, { universeId, placeIds }) {
  const before = identity(game).key;
  game.robloxUniverseId = universeId || null;
  game.robloxPlaceIds = placeIds || [];
  delete game.robloxPlaceId;
  if (identity(game).key !== before) game.robloxCheck = universeId ? { status: 'pending', key: identity(game).key, requestedAt: new Date().toISOString() } : null;
  return identity(game).key !== before;
}
function requestCheck(game) {
  if (!identity(game).universeId) return false;
  game.robloxCheck = { ...(game.robloxCheck || {}), status: 'pending', key: identity(game).key, requestedAt: new Date().toISOString() };
  return true;
}

// The verified state of a game right now (a check made for an older identity does not count).
function status(game) {
  const id = identity(game), c = game?.robloxCheck;
  if (!id.universeId) return { state: 'unconfigured', places: [] };
  if (!c || c.key !== id.key || c.status === 'pending') return { state: 'pending', places: [] };
  if (c.status !== 'verified') return { state: 'failed', error: c.error || 'Roblox could not confirm this game.', places: [] };
  const places = new Set(Object.entries(c.places || {}).filter(([, v]) => v.status === 'verified').map(([p]) => p));
  if (c.rootPlaceId) places.add(String(c.rootPlaceId));
  return { state: 'verified', name: c.name || '', rootPlaceId: c.rootPlaceId || null, checkedAt: c.checkedAt, places: [...places], detail: c.places || {} };
}

async function getJson(url, fetchImpl) {
  const r = await fetchImpl(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(10000) });
  if (r.status === 404 || r.status === 400) return { notFound: true };
  if (!r.ok) throw new Error('Roblox answered ' + r.status);
  return { json: await r.json() };
}
// Asks Roblox about one identity. Returns the result to store; throws only on network trouble.
async function checkIdentity(id, fetchImpl = fetch) {
  const games = await getJson(base('https://games.roblox.com') + '/v1/games?universeIds=' + id.universeId, fetchImpl);
  const info = games.json && Array.isArray(games.json.data) ? games.json.data.find((g) => String(g.id) === id.universeId) : null;
  if (!info) return { status: 'failed', error: 'Roblox has no experience with Universe ID ' + id.universeId + '. Check that you entered the Universe ID, not a Place ID.' };
  const places = {};
  for (const pid of id.placeIds) {
    const r = await getJson(base('https://apis.roblox.com') + '/universes/v1/places/' + pid + '/universe', fetchImpl);
    const uni = r.json && r.json.universeId != null ? String(r.json.universeId) : null;
    places[pid] = !uni ? { status: 'not_found' } : uni === id.universeId ? { status: 'verified', universeId: uni } : { status: 'other_universe', universeId: uni };
  }
  const bad = Object.entries(places).filter(([, v]) => v.status !== 'verified');
  return { status: 'verified', name: String(info.name || '').slice(0, 100), rootPlaceId: info.rootPlaceId != null ? String(info.rootPlaceId) : null, places, ...(bad.length ? { warning: bad.map(([p, v]) => p + (v.status === 'not_found' ? ' was not found on Roblox' : ' belongs to another experience (universe ' + v.universeId + ')')).join('; ') } : {}) };
}

// Server tick: checks every game whose identity changed or was asked to be checked again.
async function sync(loadDb, saveDb, { fetchImpl = fetch, serialize = null } = {}) {
  const run = serialize || require('./security').serialize;
  const todo = await run(async () => (loadDb().settings.games || []).filter((g) => { const id = identity(g); return id.universeId && g.robloxCheck?.status === 'pending' && g.robloxCheck.key === id.key; }).map((g) => ({ gameId: g.id, id: identity(g) })));
  if (!todo.length) return { checked: 0 };
  const answers = [];
  for (const t of todo) {
    try { answers.push({ ...t, result: await checkIdentity(t.id, fetchImpl) }); }
    catch (err) { answers.push({ ...t, result: { status: 'error', error: 'Could not reach Roblox (' + String(err.message || err).slice(0, 80) + '). It is tried again automatically.' } }); }
  }
  return run(async () => {
    const db = loadDb();
    let checked = 0;
    for (const a of answers) {
      const g = (db.settings.games || []).find((x) => x.id === a.gameId);
      if (!g || identity(g).key !== a.id.key) continue; // changed meanwhile: the next sync checks the new one
      const nowIso = new Date().toISOString();
      if (a.result.status === 'error') { g.robloxCheck = { ...g.robloxCheck, lastError: a.result.error, lastTriedAt: nowIso, tries: (g.robloxCheck.tries || 0) + 1 }; if (g.robloxCheck.tries >= 5) g.robloxCheck = { status: 'failed', key: a.id.key, error: a.result.error, checkedAt: nowIso }; }
      else g.robloxCheck = { ...a.result, key: a.id.key, checkedAt: nowIso };
      checked++;
    }
    if (checked) saveDb(db);
    return { checked };
  });
}

const STANDARD_HELP = 'In Roblox, open your private server\'s link in a web browser: the address bar then shows https://www.roblox.com/games/<number>/…?privateServerLinkCode=… — copy and post that link.';

// Tournament host link: { url } (rebuilt from the place and code only) or { error }.
function checkTournamentLink(db, match, value) {
  let u; try { u = new URL(String(value || '').trim()); } catch { return { error: 'Paste a Roblox private server link.' }; }
  if (u.protocol !== 'https:' || !ROBLOX_HOSTS.has(u.hostname)) return { error: 'Paste a Roblox private server link (it starts with https://www.roblox.com/).' };
  const path = u.pathname.replace(/\/+$/, '') || '/';
  if (SHARE_PATHS.has(path) && u.searchParams.get('code')) return { error: 'Share links (roblox.com/share?code=…) cannot be checked against the tournament game, so they are not accepted. ' + STANDARD_HELP, code: 'share' };
  const games = path.match(/^\/games\/(\d{1,20})(?:\/[^/]*)?$/);
  if (!games) return { error: 'That is not a Roblox private server link. ' + STANDARD_HELP };
  const code = u.searchParams.get('privateServerLinkCode') || '';
  if (!CODE.test(code)) return { error: 'That is a game link, not a private server link: it has no privateServerLinkCode. ' + STANDARD_HELP };
  const game = (db.settings.games || []).find((g) => g.id === (match.gameId || 'frontier'));
  const st = status(game);
  // Players see no game name while only one game is on (owner decision, October 2026).
  const gameName = (game && require('./store').playerGameName(db, game.id)) || 'this game';
  if (st.state === 'unconfigured') return { error: 'TokenBlox cannot check links for ' + gameName + ' yet: staff must add its Roblox Universe ID in Admin → Platform → Games.', code: 'unconfigured' };
  if (st.state === 'pending') return { error: 'TokenBlox is still confirming ' + gameName + ' with Roblox. Try again in a minute.', code: 'pending' };
  if (st.state === 'failed') return { error: 'Roblox could not confirm ' + gameName + '\'s identity, so links cannot be checked. Ask staff to look at Admin → Platform → Games.', code: 'failed' };
  if (!st.places.includes(games[1])) return { error: (gameName === 'this game' ? 'That private server is for a different Roblox game.' : 'That private server is for a different Roblox game than ' + gameName + '.'), code: 'other_game' };
  return { url: 'https://www.roblox.com/games/' + games[1] + '?privateServerLinkCode=' + encodeURIComponent(code), placeId: games[1] };
}

// Regular match host link (owner decision, October 2026): any server of a game is fine, so a
// private server link, a Roblox share link to a server or a game, or a game's own page (public
// servers). Pages that are not a game or a server (profiles, catalog, groups) and links Roblox's
// share service cannot be read from (ro.blox.com) are refused. The link is rebuilt from the parts
// that were checked, so nothing else from the pasted text is kept.
const SHARE_TYPES = new Set(['Server', 'ExperienceDetails']);
const SHARE_CODE = /^[A-Za-z0-9_-]{1,100}$/;
const REGULAR_HELP = 'Post your private server link (roblox.com/share?code=…&type=Server or roblox.com/games/<number>?privateServerLinkCode=…), or the game\'s page if you play on a public server.';
function regularServerLink(value) {
  let u; try { u = new URL(String(value || '').trim()); } catch { return { error: 'Paste a Roblox server link. ' + REGULAR_HELP }; }
  if (u.protocol !== 'https:' || !ROBLOX_HOSTS.has(u.hostname) || u.username || u.password || u.port) return { error: 'Paste a Roblox server link (it starts with https://www.roblox.com/). ' + REGULAR_HELP };
  const path = u.pathname.replace(/\/+$/, '') || '/';
  if (SHARE_PATHS.has(path)) {
    const code = u.searchParams.get('code') || '', type = u.searchParams.get('type') || '';
    if (!SHARE_CODE.test(code) || !SHARE_TYPES.has(type)) return { error: 'That share link is not for a game or a server. ' + REGULAR_HELP };
    return { url: 'https://www.roblox.com/share?code=' + encodeURIComponent(code) + '&type=' + type, kind: type === 'Server' ? 'share_server' : 'share_game' };
  }
  const games = path.match(/^\/games\/(\d{1,20})(?:\/[^/]*)?$/);
  if (!games) return { error: 'That is not a Roblox game or server link. ' + REGULAR_HELP };
  const code = u.searchParams.get('privateServerLinkCode');
  if (code === null || code === '') return { url: 'https://www.roblox.com/games/' + games[1], placeId: games[1], kind: 'public' };
  if (!CODE.test(code)) return { error: 'That private server link is not complete: copy the whole link again. ' + REGULAR_HELP };
  return { url: 'https://www.roblox.com/games/' + games[1] + '?privateServerLinkCode=' + encodeURIComponent(code), placeId: games[1], linkCode: code, kind: 'private' };
}
// The documented "direct to app" deep link (Roblox creator docs, Deep links: roblox://placeId=…
// with linkCode for a private server). Only for /games/<place> links; a share link's code is not
// a private server link code, so share links have no app link. Opening it needs the Roblox app.
function appLink(value) {
  const r = regularServerLink(value);
  if (!r.url || !r.placeId) return '';
  return 'roblox://placeId=' + r.placeId + (r.linkCode ? '&linkCode=' + encodeURIComponent(r.linkCode) : '');
}

module.exports = { identity, parseInput, setIdentity, requestCheck, status, checkIdentity, sync, checkTournamentLink, regularServerLink, appLink, MAX_PLACES };
