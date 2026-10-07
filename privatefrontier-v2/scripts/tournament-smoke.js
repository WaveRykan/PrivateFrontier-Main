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

(function testStartTimeParsing() {
  const nowMs=Date.parse('2026-10-08T12:00:00Z');
  assert.equal(tournaments.parseStartsAt({},nowMs).startsAt,null,'an empty start time means a manual start');
  assert.equal(tournaments.parseStartsAt({startsAt:'2026-10-08T18:30:00.000Z'},nowMs).startsAt,'2026-10-08T18:30:00.000Z');
  // Without JavaScript the raw local value plus the browser offset is used (UTC+3 reports -180).
  assert.equal(tournaments.parseStartsAt({startsAtLocal:'2026-10-08T21:30',startsAtTz:'-180'},nowMs).startsAt,'2026-10-08T18:30:00.000Z');
  assert.match(tournaments.parseStartsAt({startsAt:'2026-10-08T11:00:00.000Z'},nowMs).error,/future/i);
  assert.match(tournaments.parseStartsAt({startsAt:'2027-06-01T11:00:00.000Z'},nowMs).error,/days ahead/i);
  assert.match(tournaments.parseStartsAt({startsAtLocal:'not a date'},nowMs).error,/valid start/i);
})();

(function testScheduledStartOpensCheckInRemindsAndStarts() {
  const db=seed();
  const start=Date.parse('2026-10-08T20:00:00Z');
  const t=baseTournament('trn_sched',{maxEntrants:4,maxPlayers:4,prizeCents:0,checkInRequired:true,checkInLeadMinutes:30,startsAt:new Date(start).toISOString()});
  db.tournaments.push(t);
  for(const u of db.users.slice(0,4)) assert.ok(tournaments.registerEntrant(db,t,u).entrant);

  assert.equal(tournaments.syncAllTournaments(db,start-60*60000),false,'nothing happens an hour before');
  assert.equal(t.status,'full');

  tournaments.syncAllTournaments(db,start-30*60000);
  assert.equal(t.status,'checkin','check-in opens at the configured lead time');

  tournaments.syncAllTournaments(db,start-10*60000);
  assert.ok(t.startReminderSentAt,'a single starting-soon reminder is sent');
  const reminders=db.notifications.filter(n=>n.title==='Tournament starting soon').length;
  assert.equal(reminders,4);
  tournaments.syncAllTournaments(db,start-5*60000);
  assert.equal(db.notifications.filter(n=>n.title==='Tournament starting soon').length,4,'the reminder is not repeated');

  for(const u of db.users.slice(0,3)) assert.ok(tournaments.checkInEntrant(db,t,u).entrant.checkedInAt);
  tournaments.syncAllTournaments(db,start+1000);
  assert.equal(t.status,'running','the tournament starts itself at the scheduled time');
  assert.equal(t.startedBySchedule,true);
  assert.equal(t.entrants.find(e=>e.id==='usr_4').status,'no_show','entrants who skipped check-in lose their slot');
})();

(function testScheduledStartWaitsForStaffWhenTooFewPlayers() {
  const db=seed();
  db.users.push({...user('usr_admin','Admin'),isAdmin:true});
  const start=Date.parse('2026-10-08T20:00:00Z');
  const t=baseTournament('trn_short',{maxEntrants:4,maxPlayers:4,prizeCents:0,startsAt:new Date(start).toISOString()});
  db.tournaments.push(t);
  assert.ok(tournaments.registerEntrant(db,t,db.users[0]).entrant);

  tournaments.syncAllTournaments(db,start+1000);
  assert.equal(t.status,'open','a single entrant cannot start');
  assert.ok(t.scheduleMissedAt,'the missed start is recorded once');
  assert.ok(t.needsAdmin);
  assert.ok(db.notifications.some(n=>n.userId==='usr_admin'&&n.title==='Tournament did not start'),'staff are told');
  const count=db.notifications.length;
  assert.equal(tournaments.syncAllTournaments(db,start+60000),false,'no retry spam after a missed start');
  assert.equal(db.notifications.length,count);

  const later=new Date(start+2*3600000).toISOString();
  assert.ok(tournaments.rescheduleTournament(db,t,later,'usr_admin').tournament);
  assert.equal(t.scheduleMissedAt,null,'rescheduling re-arms the automatic start');
  assert.equal(t.startsAt,later);
  assert.equal(t.needsAdmin,false);
})();

(function testPlayersCanLeaveBeforeStart() {
  const db=seed();
  const solo=baseTournament('trn_leave',{maxEntrants:2,maxPlayers:2,prizeCents:0});
  db.tournaments.push(solo);
  tournaments.registerEntrant(db,solo,db.users[0]);
  tournaments.registerEntrant(db,solo,db.users[1]);
  assert.equal(solo.status,'full');
  assert.ok(tournaments.withdrawEntrant(db,solo,db.users[0]).entrant);
  assert.equal(solo.status,'open','leaving a full event reopens registration');
  assert.deepEqual(solo.playerIds,['usr_2']);
  assert.equal(solo.entrants[0].registrationIndex,0);
  assert.match(tournaments.withdrawEntrant(db,solo,db.users[0]).error,/not registered/i);

  const duo=baseTournament('trn_leave_2v2',{mode:'2v2',maxEntrants:4,maxPlayers:4,prizeCents:0});
  db.tournaments.push(duo);
  assert.ok(tournaments.registerEntrant(db,duo,db.users[0],'team_a').entrant);
  assert.ok(tournaments.withdrawEntrant(db,duo,db.users[1]).entrant,'either teammate can withdraw the team');
  assert.equal(duo.entrants.length,0);
  assert.ok(db.notifications.some(n=>n.userId==='usr_1'&&n.title==='Tournament entry withdrawn'),'the other teammate is told');

  tournaments.registerEntrant(db,solo,db.users[2]);
  tournaments.startTournament(db,solo,'usr_admin');
  assert.match(tournaments.withdrawEntrant(db,solo,db.users[2]).error,/before it starts/i);
})();

console.log('PrivateFrontier tournament Piece 5A + 5B + 6A smoke tests passed');
