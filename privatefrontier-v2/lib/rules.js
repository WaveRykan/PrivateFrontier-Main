// Match rules shown on the Rules page and inside every match room. General rules apply to
// every game; each game in settings.games can carry its own list. Staff can edit both in
// Admin → Platform → Games (one rule per line).
const GENERAL_RULES = [
  'Join the host\'s Roblox server within 7 minutes of the match start. If a player has not joined in time, the other side can call staff (or use the no-show claim where the match offers one). Staff review it and may award the match to the side that was present.',
  'Once a match starts, players must finish it. There is no pause or extra time for a player who goes AFK or disconnects: the match continues, and that player is responsible for any rounds or points lost.',
  'If a player linked a game account with the wrong platform or name, they have 5 minutes to fix it from the moment a staff member arrives.',
  'Cheating, exploiting, unauthorized scripts, and any software providing an unfair competitive advantage are strictly prohibited.',
  'Players must record sufficient match evidence when requested by staff. Fake, edited, or misleading evidence is prohibited.',
  'Intentionally delaying matches, refusing to cooperate, or abusing the reporting system may result in a forfeit or penalty.',
  'Account sharing, impersonating another player, or using an unapproved substitute during a match is prohibited.',
  'Match fixing, intentionally losing, and cooperating with opponents to manipulate results or prizes are prohibited.',
  'Players must report their results accurately and within the platform\'s reporting deadline. Disputed results are reviewed by staff.',
  'A player who joins a match must press Ready within 4 minutes, or they are removed from the match and their entry is returned. Before the match starts, the player who joined can leave and the host can cancel. A match that has not started when its time runs out ends, and everyone gets their entry back.',
  'Record your matches. Without a recording, staff can still review a dispute, but it may not be decided in your favour.',
  'Harassment, slurs and threats are prohibited in match chat, in game and anywhere on TokenBlox.',
  'Alternate accounts are prohibited, and so is using a VPN or similar tool to get around a ban or a country restriction.'
];

const GAME_RULES = {
  frontier: [
    'Players must play on the designated host\'s Roblox private server. For regular matches, the creator hosts. For tournaments, TokenBlox randomly selects the host. Refusing to join the designated server may result in a forfeit after staff review.',
    'If a player leaves after a round has started, the round must continue. Do not leave the match.',
    'Respawning during an active round forfeits that round.',
    'Exploiting map glitches, leaving playable boundaries, or abusing unintended game mechanics is prohibited.',
    'Players may not intentionally restart rounds, disrupt the game, or manipulate match progress to gain an advantage.',
    'Players must use the approved match settings and play the agreed game mode.',
    'Players must not use spectators, outside players, or third-party assistance to gain information or interfere with opponents.',
    'If a server becomes unplayable due to technical problems, players must preserve evidence and contact staff before restarting or abandoning the match.',
    'The host must post the Roblox private server link in the match room.',
    'If a player disconnects mid-match, the opponent is awarded the point for the round being played.',
    'If the game needs a paid private server and nobody in the match has one, the host may use a public server. The opponent must still join the host\'s server, even if the opponent has a private server, unless both sides agree otherwise in the match chat.'
  ]
};

// The lists shipped before October 2026. A stored list that is exactly one of these was never
// edited by staff (saving a game's settings also saves its rules), so it moves to the current
// defaults; a list staff changed is never touched.
const PREVIOUS_DEFAULTS = {
  general: [[
    'You have 7 minutes from the start of the match to join the lobby. If you are not ready in time, you forfeit.',
    'If a player goes AFK or disconnects mid-game, the game can be paused for up to 6 minutes. After that, the game must continue or the missing player forfeits.',
    'If a player linked a game account with the wrong platform or name, they have 5 minutes to fix it from the moment a staff member arrives.'
  ]],
  frontier: [[
    'You must play on the host\'s server. The match creator is always the host. Refusing to play on it, or not joining within 7 minutes, results in a warning.',
    'If a player leaves after a round has started, the round must continue. Do not leave the match.',
    'Respawning during an active round forfeits that round.'
  ]]
};
const sameList = (a, b) => Array.isArray(a) && a.length === b.length && a.every((x, i) => String(x).trim() === b[i]);
function upgradeStoredRules(db) {
  let changed = false;
  const st = db?.settings;
  if (!st) return false;
  if (PREVIOUS_DEFAULTS.general.some((old) => sameList(st.generalRules, old))) { st.generalRules = null; changed = true; }
  for (const g of st.games || []) {
    if ((PREVIOUS_DEFAULTS[g.id] || []).some((old) => sameList(g.rules, old))) { g.rules = null; changed = true; }
  }
  return changed;
}

function cleanList(list) {
  return (Array.isArray(list) ? list : []).map((x) => String(x || '').trim()).filter(Boolean).slice(0, 20).map((x) => x.slice(0, 400));
}

function generalRules(db) {
  const list = cleanList(db?.settings?.generalRules);
  return list.length ? list : GENERAL_RULES.slice();
}

function gameRules(db, gameId) {
  const game = (db?.settings?.games || []).find((g) => g.id === gameId) || (db?.settings?.games || [])[0];
  const list = cleanList(game?.rules);
  return list.length ? list : (GAME_RULES[game?.id] || []).slice();
}

// "one rule per line" text from the admin form -> list
function parseRulesText(text) {
  return cleanList(String(text || '').split(/\r?\n/).map((line) => line.replace(/^\s*(\d+[.)]|[-*•])\s*/, '')));
}

module.exports = { GENERAL_RULES, GAME_RULES, PREVIOUS_DEFAULTS, generalRules, gameRules, parseRulesText, upgradeStoredRules };
