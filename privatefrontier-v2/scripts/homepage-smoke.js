const assert = require('node:assert/strict');
const { defaultDb, normalizeDb, appendLedger } = require('../lib/store');
const { dashboardPage } = require('../lib/html');

const now = new Date().toISOString();
const db = defaultDb();
db.users = [
  {
    id:'usr_home_owner',
    username:'Owner',
    displayName:'Owner',
    discordId:'100000000000000001',
    lastSeenAt:now,
    isAdmin:true,
    streamerMode:{},
    notificationPreferences:{},
    connections:{}
  },
  {
    id:'usr_home_player',
    username:'PlayerTwo',
    displayName:'Player Two',
    discordId:'100000000000000002',
    lastSeenAt:now,
    isAdmin:false,
    streamerMode:{},
    notificationPreferences:{},
    connections:{}
  }
];
db.matches = [
  {
    id:'mat_home_settled',
    status:'settled',
    mode:'1v1',
    region:'EU',
    entryCents:100,
    creatorId:'usr_home_owner',
    creatorPlayerIds:['usr_home_owner'],
    joinerId:'usr_home_player',
    joinerPlayerIds:['usr_home_player'],
    winnerId:'usr_home_player',
    winnerPlayerIds:['usr_home_player'],
    feeCents:20,
    visibility:'public',
    createdAt:now,
    settledAt:now
  },
  {
    id:'mat_home_active',
    status:'active',
    mode:'1v1',
    region:'EU',
    entryCents:100,
    creatorId:'usr_home_owner',
    creatorPlayerIds:['usr_home_owner'],
    joinerId:'usr_home_player',
    joinerPlayerIds:['usr_home_player'],
    visibility:'public',
    createdAt:now
  }
];
db.tournaments = [{
  id:'trn_home',
  title:'Homepage Cup',
  mode:'1v1',
  region:'EU',
  status:'open',
  playerIds:['usr_home_player'],
  maxPlayers:16,
  prizeCents:5000,
  createdAt:now
}];

normalizeDb(db);
appendLedger(db, { legacySeed: true, userId:'usr_home_player',amountCents:180,type:'match_prize',matchId:'mat_home_settled',note:'Homepage smoke prize'});
appendLedger(db, { legacySeed: true, userId:'usr_home_player',amountCents:5000,type:'tournament_prize',tournamentId:'trn_home',note:'Homepage smoke tournament prize'});

const owner = db.users.find(u=>u.id==='usr_home_owner');
const html = dashboardPage(db, owner, '');

for (const required of [
  'TokenBlox',
  'Play <span class="home-matches-word">Matches</span>',
  'Select Your Game',
  'ROBLOX',
  'Free to Enter',
  'Global Leaderboard',
  'Ready to compete?'
]) {
  assert.ok(html.includes(required), 'Homepage is missing expected content: ' + required);
}

assert.ok(html.includes('Homepage Cup'), 'Live tournament data should render on the homepage.');
assert.ok(html.includes('@PlayerTwo'), 'Real leaderboard player data should render on the homepage.');
assert.ok(!html.includes('134,539'), 'Homepage must not use fake reference player counts.');
assert.ok(!html.includes('4,647,547'), 'Homepage must not use fake reference match counts.');

// A brand-new site has no tournaments. The empty box must render, and its final CSS must keep
// it in normal flow: once it was absolutely positioned against nothing and covered the whole
// page in a dark layer that blocked every click.
const emptyDb = normalizeDb({ ...db, tournaments: [] });
const emptyHtml = dashboardPage(emptyDb, owner, '');
assert.ok(emptyHtml.includes('No live tournaments right now'), 'empty tournament state should render');
assert.ok(emptyHtml.includes('href="/terms"') && emptyHtml.includes('href="/privacy"'), 'footer links to the Terms and Privacy Policy');
const css = require('fs').readFileSync(require('path').join(__dirname, '..', 'public', 'styles.css'), 'utf8');
const emptyRules = [...css.matchAll(/\.home-tournament-empty\{([^}]*)\}/g)].map((m) => m[1]).filter((body) => /position:/.test(body));
assert.match(emptyRules[emptyRules.length - 1] || '', /position:static/, 'the last .home-tournament-empty position rule must be static');

// Owner request (October 2026): no game name under ROBLOX on the home card while there is one game;
// the Rules page says "Game rules"; the rule lists are the current ones, and a stored copy of an
// older shipped list moves to them while a list staff edited stays as it is.
{
  const html = require('../lib/html');
  const rules = require('../lib/rules');
  const d = defaultDb(); normalizeDb(d);
  const home = html.dashboardPage(d, null);
  assert.ok(/<span class="home-game-copy"><b>ROBLOX<\/b><\/span>/.test(home), 'no game name under ROBLOX with one game');
  const page = html.rulesPage(d, null);
  assert.ok(page.includes('<h3>Game rules</h3>') && !/Frontier rules/.test(page), 'the rules card is called Game rules');
  assert.equal(rules.generalRules(d).length, 13, 'thirteen general rules');
  assert.ok(/staff are called/.test(rules.generalRules(d)[9]) && !/cancelled/.test(rules.generalRules(d)[9]), 'the ready rule matches the system (staff are called, nothing cancelled)');
  assert.equal(rules.gameRules(d, 'frontier').length, 10, 'ten game rules');
  assert.ok(/TokenBlox randomly selects the host/.test(rules.gameRules(d, 'frontier')[0]) && !/always the host/.test(page), 'the host rule matches random tournament hosts');
  assert.ok(!/you forfeit\./.test(rules.generalRules(d)[0]) && /7 minutes/.test(rules.generalRules(d)[0]), 'rule 1 matches what the system does (staff review, no automatic forfeit)');
  const old = defaultDb();
  old.settings.generalRules = rules.PREVIOUS_DEFAULTS.general[0].slice();
  old.settings.games[0].rules = rules.PREVIOUS_DEFAULTS.frontier[0].slice();
  normalizeDb(old);
  assert.equal(rules.generalRules(old).length, 13, 'a stored copy of the old general rules moves to the new list');
  assert.equal(rules.gameRules(old, 'frontier').length, 10, 'a stored copy of the old game rules moves to the new list');
  const edited = defaultDb(); edited.settings.games[0].rules = ['Our own rule']; normalizeDb(edited);
  assert.deepEqual(rules.gameRules(edited, 'frontier'), ['Our own rule'], 'a list staff edited is never replaced');
}

console.log('TokenBlox homepage smoke test passed');
