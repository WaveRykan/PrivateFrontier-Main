const assert = require('node:assert/strict');
const { defaultDb, normalizeDb } = require('../lib/store');
const tournaments = require('../lib/tournaments');

function user(id, username) {
  return {
    id, username, displayName: username, discordId: '10000000000000' + id.replace(/\D/g,'').padStart(4,'0'),
    accountStanding: 'good', platformPreference: 'both', mainRegion: 'EU', acceptableRegions: [],
    connections: {}, streamerMode: {}, notificationPreferences: {}
  };
}

function baseTournament(id, overrides = {}) {
  return {
    id,
    title: 'Smoke Cup',
    format: 'single_elimination',
    mode: '1v1',
    region: 'EU',
    ruleset: 'Standard',
    firstTo: 5,
    maxEntrants: 16,
    maxPlayers: 16,
    prizeCents: 1000,
    seeding: 'registration',
    checkInRequired: false,
    spectatorVisible: true,
    status: 'open',
    playerIds: [],
    teamIds: [],
    entrants: [],
    bracketStages: [],
    matchIds: [],
    prizeTransactionIds: [],
    createdAt: new Date().toISOString(),
    ...overrides
  };
}

function seed() {
  const db = defaultDb();
  db.users = [
    user('usr_1','Alpha'),
    user('usr_2','Bravo'),
    user('usr_3','Charlie'),
    user('usr_4','Delta'),
    user('usr_5','Echo'),
    user('usr_6','Foxtrot')
  ];
  db.teams = [
    { id:'team_a', name:'Alpha Duo', ownerId:'usr_1', memberIds:['usr_1','usr_2'], roles:{usr_1:'owner',usr_2:'member'}, activity:[], maxMembers:2 },
    { id:'team_b', name:'Charlie Duo', ownerId:'usr_3', memberIds:['usr_3','usr_4'], roles:{usr_3:'owner',usr_4:'member'}, activity:[], maxMembers:2 },
    { id:'team_legacy', name:'Legacy Trio', ownerId:'usr_5', memberIds:['usr_5','usr_6','usr_2'], roles:{usr_5:'owner'}, activity:[], maxMembers:2 }
  ];
  return normalizeDb(db);
}

function settleAllActiveAsCreator(db, tournament) {
  for (const matchId of tournament.matchIds || []) {
    const match = db.matches.find((item) => item.id === matchId);
    if (!match || match.status === 'settled') continue;
    match.status = 'settled';
    match.winnerId = match.creatorId;
    match.winnerPlayerIds = [...match.creatorPlayerIds];
    match.settledAt = new Date().toISOString();
  }
}

(function testSingleEliminationLifecycle() {
  const db = seed();
  const t = baseTournament('trn_single');
  db.tournaments.push(t);
  for (const u of db.users.slice(0,4)) assert.ok(tournaments.registerEntrant(db,t,u).entrant);
  assert.ok(tournaments.startTournament(db,t,'usr_admin').tournament);
  assert.equal(t.status,'running');
  assert.equal(t.bracketStages.length,1);
  assert.equal(t.bracketStages[0].matches.filter(m=>m.matchId).length,2);

  settleAllActiveAsCreator(db,t);
  assert.equal(tournaments.syncTournament(db,t),true);
  assert.equal(t.bracketStages.length,2);
  settleAllActiveAsCreator(db,t);
  tournaments.syncTournament(db,t);

  assert.equal(t.status,'completed');
  assert.ok(t.championEntrantId);
  assert.equal(t.entrants.filter(e=>e.status==='champion').length,1);
  assert.equal(t.entrants.filter(e=>e.status==='eliminated').length,3);
  assert.equal(db.ledger.filter(e=>e.type==='tournament_prize'&&e.tournamentId===t.id).reduce((s,e)=>s+e.amountCents,0),1000);
})();

(function testDoubleEliminationRequiresTwoLosses() {
  const db = seed();
  const t = baseTournament('trn_double',{format:'double_elimination',prizeCents:0});
  db.tournaments.push(t);
  for (const u of db.users.slice(0,4)) tournaments.registerEntrant(db,t,u);
  tournaments.startTournament(db,t,'usr_admin');

  for (let guard=0; guard<30 && t.status!=='completed'; guard++) {
    settleAllActiveAsCreator(db,t);
    tournaments.syncTournament(db,t);
  }

  assert.equal(t.status,'completed');
  const champion=t.entrants.find(e=>e.status==='champion');
  assert.ok(champion);
  for (const entrant of t.entrants.filter(e=>e.id!==champion.id)) {
    assert.ok(entrant.losses>=2,'double-elimination loser must receive two losses');
  }
})();

(function testTeamRegistrationAndCheckIn() {
  const db = seed();
  const t = baseTournament('trn_teams',{mode:'2v2',checkInRequired:true,maxEntrants:4,maxPlayers:4});
  db.tournaments.push(t);
  const owner=db.users.find(u=>u.id==='usr_1');
  const join=tournaments.registerEntrant(db,t,owner,'team_a');
  assert.ok(join.entrant);
  assert.equal(join.entrant.type,'team');
  assert.match(tournaments.registerEntrant(db,t,db.users.find(u=>u.id==='usr_5'),'team_legacy').error,/exactly two/i);

  assert.ok(tournaments.openCheckIn(db,t,'usr_admin').tournament);
  const first=tournaments.checkInEntrant(db,t,owner);
  assert.equal(first.entrant.checkedInAt,null);
  const second=tournaments.checkInEntrant(db,t,db.users.find(u=>u.id==='usr_2'));
  assert.ok(second.entrant.checkedInAt);
})();

(function testProperFirstRoundByes() {
  const db=seed();
  const t=baseTournament('trn_byes',{maxEntrants:8,maxPlayers:8,prizeCents:0});
  db.tournaments.push(t);
  for (const u of db.users.slice(0,6)) tournaments.registerEntrant(db,t,u);
  tournaments.startTournament(db,t,'usr_admin');
  const first=t.bracketStages[0];
  assert.equal(first.matches.filter(m=>m.status==='bye').length,2,'six entrants should receive two first-round byes into an eight-slot bracket');
  assert.equal(first.matches.filter(m=>m.matchId).length,2,'remaining four entrants should play two first-round matches');
})();

(function testForcedBracketWinner() {
  const db=seed();
  const t=baseTournament('trn_force',{prizeCents:0});
  db.tournaments.push(t);
  tournaments.registerEntrant(db,t,db.users[0]);
  tournaments.registerEntrant(db,t,db.users[1]);
  tournaments.startTournament(db,t,'usr_admin');
  const node=t.bracketStages[0].matches.find(m=>m.entrantBId);
  const result=tournaments.forceBracketWinner(db,t,node.id,node.entrantAId,'Opponent no-show','usr_admin');
  assert.ok(result.bracketMatch.winnerEntrantId);
  assert.equal(t.status,'completed');
})();

console.log('PrivateFrontier tournament bracket smoke tests passed');
