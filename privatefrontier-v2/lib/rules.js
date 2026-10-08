// Match rules shown on the Rules page and inside every match room. General rules apply to
// every game; each game in settings.games can carry its own list. Staff can edit both in
// Admin → Platform → Games (one rule per line).
const GENERAL_RULES = [
  'You have 7 minutes from the start of the match to join the lobby. If you are not ready in time, you forfeit.',
  'If a player goes AFK or disconnects mid-game, the game can be paused for up to 6 minutes. After that, the game must continue or the missing player forfeits.',
  'If a player linked a game account with the wrong platform or name, they have 5 minutes to fix it from the moment a staff member arrives.'
];

const GAME_RULES = {
  frontier: [
    'You must play on the host\'s server. The match creator is always the host. Refusing to play on it, or not joining within 7 minutes, results in a warning.',
    'If a player leaves after a round has started, the round must continue. Do not leave the match.',
    'Respawning during an active round forfeits that round.'
  ]
};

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

module.exports = { GENERAL_RULES, GAME_RULES, generalRules, gameRules, parseRulesText };
