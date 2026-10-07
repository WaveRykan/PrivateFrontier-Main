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
    user('usr_6','Foxtrot'),
    user('usr_7','Golf'),
    user('usr_8','Hotel')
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


(function testRoundRobinLifecycle() {
  const db=seed();
  const t=baseTournament('trn_round_robin',{format:'round_robin',maxEntrants:4,maxPlayers:4,prizeCents:0,pointsPerWin:3,pointsPerLoss:0});
  db.tournaments.push(t);
  for(const u of db.users.slice(0,4)) tournaments.registerEntrant(db,t,u);
  tournaments.startTournament(db,t,'usr_admin');
  assert.equal(t.phase,'round_robin');
  for(let guard=0; guard<20 && t.status!=='completed'; guard++){
    settleAllActiveAsCreator(db,t);
    tournaments.syncTournament(db,t);
  }
  assert.equal(t.status,'completed');
  assert.equal(t.matchIds.length,6,'four-player round robin should schedule six matches');
  for(const entrant of t.entrants) assert.equal(entrant.matchesPlayed,3,'every entrant should play three matches');
  assert.ok(t.championEntrantId);
})();

(function testSwissLifecycle() {
  const db=seed();
  const t=baseTournament('trn_swiss',{format:'swiss',maxEntrants:4,maxPlayers:4,prizeCents:0,swissRounds:3,pointsPerWin:3,pointsPerLoss:0});
  db.tournaments.push(t);
  for(const u of db.users.slice(0,4)) tournaments.registerEntrant(db,t,u);
  tournaments.startTournament(db,t,'usr_admin');
  assert.equal(t.phase,'swiss');
  for(let guard=0; guard<20 && t.status!=='completed'; guard++){
    settleAllActiveAsCreator(db,t);
    tournaments.syncTournament(db,t);
  }
  assert.equal(t.status,'completed');
  assert.equal(t.bracketStages.length,3,'Swiss should generate the configured round count');
  assert.ok(t.championEntrantId);
  assert.ok(t.opponentHistory.length>=4,'Swiss should remember opponents for repeat avoidance');
})();

(function testMostWinsOpenQueueAndAntiFarm() {
  const db=seed();
  const t=baseTournament('trn_most_wins',{format:'most_wins',maxEntrants:4,maxPlayers:4,prizeCents:0,openDurationMinutes:0,maxOpponentRepeats:1,repeatCooldownMinutes:0});
  db.tournaments.push(t);
  for(const u of db.users.slice(0,3)) tournaments.registerEntrant(db,t,u);
  tournaments.startTournament(db,t,'usr_admin');
  assert.equal(t.endsAt,null,'manual finish should not create an automatic end time');

  assert.equal(tournaments.queueLadderEntrant(db,t,db.users[0]).queued,true);
  const first=tournaments.queueLadderEntrant(db,t,db.users[1]);
  assert.equal(first.matched,true);
  const firstMatch=db.matches.find(m=>m.id===first.node.matchId);
  firstMatch.status='settled';firstMatch.winnerId=firstMatch.creatorId;firstMatch.winnerPlayerIds=[...firstMatch.creatorPlayerIds];firstMatch.settledAt=new Date().toISOString();
  tournaments.syncTournament(db,t);
  assert.equal(t.entrants.find(e=>e.id==='usr_1').wins,1);

  assert.equal(tournaments.queueLadderEntrant(db,t,db.users[0]).queued,true);
  const repeat=tournaments.queueLadderEntrant(db,t,db.users[1]);
  assert.equal(repeat.queued,true,'repeat pair should remain queued after reaching anti-farm limit');
  tournaments.leaveLadderQueue(db,t,db.users[1]);
  const third=tournaments.queueLadderEntrant(db,t,db.users[2]);
  assert.equal(third.matched,true,'queued player should be able to match a different opponent');
  const secondMatch=db.matches.find(m=>m.id===third.node.matchId);
  secondMatch.status='settled';secondMatch.winnerId=secondMatch.creatorId;secondMatch.winnerPlayerIds=[...secondMatch.creatorPlayerIds];secondMatch.settledAt=new Date().toISOString();
  tournaments.syncTournament(db,t);

  const final=tournaments.finalizeTournament(db,t,'Manual ladder close','usr_admin');
  assert.ok(final.tournament);
  assert.equal(t.status,'completed');
  assert.equal(t.championEntrantId,'usr_1');
})();

(function testPointsRaceScoring() {
  const db=seed();
  const t=baseTournament('trn_points',{format:'points_race',maxEntrants:4,maxPlayers:4,prizeCents:0,openDurationMinutes:0,maxOpponentRepeats:2,repeatCooldownMinutes:0,pointsPerWin:5,pointsPerLoss:1});
  db.tournaments.push(t);
  for(const u of db.users.slice(0,2)) tournaments.registerEntrant(db,t,u);
  tournaments.startTournament(db,t,'usr_admin');
  tournaments.queueLadderEntrant(db,t,db.users[0]);
  const result=tournaments.queueLadderEntrant(db,t,db.users[1]);
  const match=db.matches.find(m=>m.id===result.node.matchId);
  match.status='settled';match.winnerId=match.creatorId;match.winnerPlayerIds=[...match.creatorPlayerIds];match.settledAt=new Date().toISOString();
  tournaments.syncTournament(db,t);
  const winner=t.entrants.find(e=>e.id===match.creatorId);
  const loser=t.entrants.find(e=>e.id===match.joinerId);
  assert.equal(winner.points,5);
  assert.equal(loser.points,1);
})();

(function testGroupsToBracketLifecycle() {
  const db=seed();
  const t=baseTournament('trn_groups',{format:'groups_bracket',maxEntrants:8,maxPlayers:8,prizeCents:0,groupSize:4,advancePerGroup:2,pointsPerWin:3,pointsPerLoss:0});
  db.tournaments.push(t);
  for(const u of db.users.slice(0,8)) tournaments.registerEntrant(db,t,u);
  tournaments.startTournament(db,t,'usr_admin');
  assert.equal(t.phase,'groups');
  assert.equal(t.groups.length,2);
  let sawBracket=false;
  for(let guard=0; guard<50 && t.status!=='completed'; guard++){
    settleAllActiveAsCreator(db,t);
    tournaments.syncTournament(db,t);
    if(t.phase==='bracket') sawBracket=true;
  }
  assert.equal(sawBracket,true,'group stage should promote qualifiers into a playoff bracket');
  assert.equal(t.status,'completed');
  assert.ok(t.championEntrantId);
  assert.equal(t.entrants.filter(e=>e.eliminatedStage==='groups').length,4);
})();

(function testPauseResumeAndDisqualification() {
  const db=seed();
  const t=baseTournament('trn_ops',{format:'single_elimination',maxEntrants:4,maxPlayers:4,prizeCents:0});
  db.tournaments.push(t);
  for(const u of db.users.slice(0,4)) tournaments.registerEntrant(db,t,u);
  tournaments.startTournament(db,t,'usr_admin');
  assert.ok(tournaments.pauseTournament(db,t,'usr_admin').tournament);
  assert.ok(t.pausedAt);
  assert.ok(tournaments.resumeTournament(db,t,'usr_admin').tournament);
  assert.equal(t.pausedAt,null);
  const entrant=t.entrants[0];
  const dq=tournaments.disqualifyEntrant(db,t,entrant.id,'Staff rule violation','usr_admin');
  assert.ok(dq.entrant);
  assert.equal(entrant.status,'disqualified');
})();


(function testManualSeedingAndPreStartRosterControls() {
  const db=seed();
  const t=baseTournament('trn_manual',{seeding:'manual',maxEntrants:4,maxPlayers:4,prizeCents:0});
  db.tournaments.push(t);
  for(const u of db.users.slice(0,4)) tournaments.registerEntrant(db,t,u);
  assert.ok(tournaments.setManualSeed(db,t,'usr_4',1,'usr_admin').entrant);
  assert.ok(tournaments.setManualSeed(db,t,'usr_1',4,'usr_admin').entrant);
  assert.match(tournaments.setManualSeed(db,t,'usr_2',1,'usr_admin').error,/already assigned/i);

  const removed=tournaments.removeEntrantBeforeStart(db,t,'usr_3','Roster replacement requested','usr_admin');
  assert.ok(removed.tournament);
  assert.equal(t.entrants.some(e=>e.id==='usr_3'),false);
  assert.equal(t.status,'open');

  tournaments.registerEntrant(db,t,db.users.find(u=>u.id==='usr_5'));
  assert.ok(tournaments.openCheckIn(db,t,'usr_admin').tournament);
  assert.equal(t.status,'checkin');
  assert.ok(tournaments.reopenRegistration(db,t,'usr_admin').tournament);
  assert.ok(['open','full'].includes(t.status));
  assert.equal(t.entrants.every(e=>!e.checkedInAt),true);

  // Reopening registration intentionally clears check-ins but keeps the
  // tournament's check-in requirement. Re-open check-in and confirm every
  // remaining entrant before starting.
  assert.ok(tournaments.openCheckIn(db,t,'usr_admin').tournament);
  for (const entrant of t.entrants) {
    const entrantUser=db.users.find(u=>u.id===entrant.id);
    assert.ok(entrantUser);
    assert.ok(tournaments.checkInEntrant(db,t,entrantUser).entrant.checkedInAt);
  }

  assert.ok(tournaments.startTournament(db,t,'usr_admin').tournament);
  assert.equal(t.entrants.slice().sort((a,b)=>a.seed-b.seed)[0].id,'usr_4','manual #1 seed should stay first when bracket starts');
})();

console.log('PrivateFrontier tournament Piece 5A + 5B smoke tests passed');
