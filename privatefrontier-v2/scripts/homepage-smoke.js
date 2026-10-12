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

// Owner request (October 2026): the default game is shown as "Game". A saved copy of its old
// built-in name (the same word as its id, which never changes) becomes "Game"; a name staff chose
// stays. With two games the name is shown, so Home and Rules are checked that way too.
{
  const html = require('../lib/html');
  const fresh = defaultDb(); normalizeDb(fresh);
  const oldId = fresh.settings.games[0].id;
  assert.equal(fresh.settings.games[0].name, 'Game', 'a new site calls the default game "Game"');
  const saved = defaultDb();
  saved.settings.games = [{ id: oldId, name: oldId[0].toUpperCase() + oldId.slice(1), platform: 'Roblox', enabled: true }, { id: 'arsenal', name: 'Arsenal', platform: 'Roblox', enabled: true }];
  normalizeDb(saved);
  assert.deepEqual(saved.settings.games.map((g) => [g.id, g.name]), [[oldId, 'Game'], ['arsenal', 'Arsenal']], 'the saved old name becomes "Game"; the id and other games stay');
  const chosen = defaultDb(); chosen.settings.games[0].name = 'Battle Royale'; normalizeDb(chosen);
  assert.equal(chosen.settings.games[0].name, 'Battle Royale', 'a name staff chose is kept');
  const shown = (h) => h.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ') + ' ' + [...h.matchAll(/\b(?:title|aria-label|alt|placeholder)="([^"]*)"/gi)].map((m) => m[1]).join(' ');
  for (const [where, page] of [['Home', html.dashboardPage(saved, null)], ['Rules', html.rulesPage(saved, null)]]) assert.ok(!new RegExp(oldId, 'i').test(shown(page)), where + ': the old game name is not shown');
  assert.ok(/Game · Roblox/.test(shown(html.rulesPage(saved, null))), 'with two games the Rules page names the game "Game"');
}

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
  assert.ok(/press Ready within 4 minutes, or they are removed from the match[\s\S]*the player who joined can leave and the host can cancel/.test(rules.generalRules(d)[9]), 'the ready rule matches the system (removed after 4 minutes)');
  assert.equal(rules.gameRules(d, 'frontier').length, 11, 'eleven game rules');
  assert.ok(/may use a public server[\s\S]*unless both sides agree otherwise in the match chat/.test(rules.gameRules(d, 'frontier')[10]), 'the public server rule');
  assert.ok(/TokenBlox randomly selects the host/.test(rules.gameRules(d, 'frontier')[0]) && !/always the host/.test(page), 'the host rule matches random tournament hosts');
  assert.ok(!/paused|6 minutes/.test(rules.generalRules(d).join(' ')) && /no pause or extra time/.test(rules.generalRules(d)[1]), 'no AFK pause: a started match must be finished');
  assert.ok(!/you forfeit\./.test(rules.generalRules(d)[0]) && /7 minutes/.test(rules.generalRules(d)[0]), 'rule 1 matches what the system does (staff review, no automatic forfeit)');
  const old = defaultDb();
  old.settings.generalRules = rules.PREVIOUS_DEFAULTS.general[0].slice();
  old.settings.games[0].rules = rules.PREVIOUS_DEFAULTS.frontier[0].slice();
  normalizeDb(old);
  assert.equal(rules.generalRules(old).length, 13, 'a stored copy of the old general rules moves to the new list');
  assert.equal(rules.gameRules(old, 'frontier').length, 11, 'a stored copy of the old game rules moves to the new list');
  const edited = defaultDb(); edited.settings.games[0].rules = ['Our own rule']; normalizeDb(edited);
  assert.deepEqual(rules.gameRules(edited, 'frontier'), ['Our own rule'], 'a list staff edited is never replaced');
}

// Owner pick F1 (S1 stat tiles + H1 steps), October 2026: every step opens the How it
// works tab inside Legal; step 1 links to Roblox verification (guests are asked to log in first).
{
  const html = require('../lib/html');
  const legal = require('../lib/legal');
  const d = defaultDb(); normalizeDb(d);
  d.tournaments = [{ id: 'trn_live', title: 'Live Cup', status: 'open', playerIds: [] }, { id: 'trn_cxl', title: 'Cancelled Cup', status: 'cancelled', playerIds: [] }, { id: 'trn_del', title: 'Deleted Cup', status: 'open', deletedAt: now, playerIds: [] }];
  const guest = html.dashboardPage(d, null);
  assert.ok(guest.includes('Live Cup') && !guest.includes('Cancelled Cup') && !guest.includes('Deleted Cup'), 'no cancelled or deleted tournaments on Home');
  assert.ok(/data-guest="1"/.test(guest), 'guests get the same Home, as a guest page');
  assert.equal((guest.match(/class="home-stat-tiles"/g) || []).length, 1);
  for (const label of ['Players Online', 'Matches Played', 'Tokens Won', 'Active Matches']) assert.ok(guest.includes('<small>' + label + '</small>'), label + ' tile');
  assert.equal((guest.match(/class="hw-step /g) || []).length, 3, 'three steps');
  // Owner decision (October 2026): the four feature cards were removed so Home fits one screen.
  assert.equal((guest.match(/hw-feature/g) || []).length, 0, 'no feature cards');
  const links = [...guest.matchAll(/class="hw-more" href="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(links, ['/how-it-works#verify', '/how-it-works#play', '/how-it-works#tokens'], 'every step opens its How it works section');
  assert.ok(/<a class="hw-verify" href="\/connections\/roblox" data-login-required>Verify now<\/a>/.test(guest), 'guests: Verify now asks them to log in');
  assert.ok(/class="home-primary-button" href="\/matches" data-login-required/.test(guest), 'guests: Play Now asks them to log in');
  const player = { id: 'usr_p', username: 'Pl', displayName: 'Pl', discordId: '1', connections: {}, streamerMode: {}, notificationPreferences: {} };
  const signed = html.dashboardPage(d, player);
  assert.ok(/<a class="hw-verify" href="\/connections\/roblox">Verify now<\/a>/.test(signed) && !/data-login-required/.test(signed), 'signed in without Roblox: Verify now opens verification');
  const linked = html.dashboardPage(d, { ...player, connections: { roblox: { connected: true } } });
  assert.ok(/class="hw-verified"/.test(linked) && !/hw-verify"/.test(linked), 'already verified: no button');
  assert.ok(!/how-it-works/.test(linked.replace(/<main[\s\S]*<\/main>/, '')), 'How it works is not in the menu, sidebar or footer');
  const page = legal.howItWorksPage(null);
  for (const id of ['verify', 'play', 'tokens', 'fair', 'disputes', 'about']) assert.ok(page.includes('<section class="legal-section" id="' + id + '">'), 'section ' + id);
  assert.ok(/class="active" href="\/how-it-works" aria-current="page">How it works</.test(page), 'fourth Legal tab, active');
  assert.ok(/href="\/how-it-works">How it works</.test(legal.termsPage(null)) && /href="\/how-it-works"[^>]*>How it works</.test(html.rulesPage(d, null)), 'the tab is on Terms and Rules too');
  assert.ok(/binding documents/.test(page), 'says the Terms, Privacy Policy and Rules are binding');
}

console.log('TokenBlox homepage smoke test passed');
