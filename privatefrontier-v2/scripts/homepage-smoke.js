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

console.log('TokenBlox homepage smoke test passed');
