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

// Prizes are backed Tokens: the owner sets the prize money aside from business funds first.
const OWNER = { id: 'usr_owner', staffRole: 'owner', isAdmin: true };
function fundTournament(db, t) {
  if (!db._funded) { require('./helpers/fund').fundBusiness(db, 100000); db._funded = true; }
  tournaments.ensureTournament(t);
  const r = tournaments.fundPrize(db, t, OWNER);
  if (r.error) throw new Error(r.error);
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
  db.tournaments.push(t); fundTournament(db, t);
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
  db.tournaments.push(t); fundTournament(db, t);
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
  db.tournaments.push(t); fundTournament(db, t);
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
  db.tournaments.push(t); fundTournament(db, t);
  for (const u of db.users.slice(0,6)) tournaments.registerEntrant(db,t,u);
  tournaments.startTournament(db,t,'usr_admin');
  const first=t.bracketStages[0];
  assert.equal(first.matches.filter(m=>m.status==='bye').length,2,'six entrants should receive two first-round byes into an eight-slot bracket');
  assert.equal(first.matches.filter(m=>m.matchId).length,2,'remaining four entrants should play two first-round matches');
})();

(function testForcedBracketWinner() {
  const db=seed();
  const t=baseTournament('trn_force',{prizeCents:0});
  db.tournaments.push(t); fundTournament(db, t);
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
  db.tournaments.push(t); fundTournament(db, t);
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
  db.tournaments.push(t); fundTournament(db, t);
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
  db.tournaments.push(t); fundTournament(db, t);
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
  db.tournaments.push(t); fundTournament(db, t);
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
  db.tournaments.push(t); fundTournament(db, t);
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
  db.tournaments.push(t); fundTournament(db, t);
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
  db.tournaments.push(t); fundTournament(db, t);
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
  db.tournaments.push(t); fundTournament(db, t);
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
  db.tournaments.push(t); fundTournament(db, t);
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
  db.tournaments.push(solo); fundTournament(db, solo);
  tournaments.registerEntrant(db,solo,db.users[0]);
  tournaments.registerEntrant(db,solo,db.users[1]);
  assert.equal(solo.status,'full');
  assert.ok(tournaments.withdrawEntrant(db,solo,db.users[0]).entrant);
  assert.equal(solo.status,'open','leaving a full event reopens registration');
  assert.deepEqual(solo.playerIds,['usr_2']);
  assert.equal(solo.entrants[0].registrationIndex,0);
  assert.match(tournaments.withdrawEntrant(db,solo,db.users[0]).error,/not registered/i);

  const duo=baseTournament('trn_leave_2v2',{mode:'2v2',maxEntrants:4,maxPlayers:4,prizeCents:0});
  db.tournaments.push(duo); fundTournament(db, duo);
  assert.ok(tournaments.registerEntrant(db,duo,db.users[0],'team_a').entrant);
  assert.ok(tournaments.withdrawEntrant(db,duo,db.users[1]).entrant,'either teammate can withdraw the team');
  assert.equal(duo.entrants.length,0);
  assert.ok(db.notifications.some(n=>n.userId==='usr_1'&&n.title==='Tournament entry withdrawn'),'the other teammate is told');

  tournaments.registerEntrant(db,solo,db.users[2]);
  tournaments.startTournament(db,solo,'usr_admin');
  assert.match(tournaments.withdrawEntrant(db,solo,db.users[2]).error,/before it starts/i);
})();


// ---------- Piece 9: bracket tree, odd player counts, prizes by place, no-shows ----------
(function testBracketOrderAndFirstTo() {
  assert.deepEqual(tournaments.bracketOrder(8),[1,8,4,5,2,7,3,6],'standard seeding: 1v8, 4v5, 2v7, 3v6');
  assert.deepEqual(tournaments.bracketOrder(4),[1,4,2,3]);
  assert.deepEqual(tournaments.parseFirstTo('3+2'),{value:3,label:'3+2'});
  assert.deepEqual(tournaments.parseFirstTo(' 5 '),{value:5,label:'5'});
  assert.match(tournaments.parseFirstTo('abc').error,/5 or 3\+2/);
  assert.equal(tournaments.roundLabel(1,5),'Round 1');
  assert.equal(tournaments.roundLabel(3,5),'Quarter-Finals');
  assert.equal(tournaments.roundLabel(4,5),'Semi-Finals');
  assert.equal(tournaments.roundLabel(5,5),'Final');
})();

(function testLateJoinersFillWaitingPlayers() {
  // 5 players start; seeds 1-3 wait (byes). A 6th player joins after the start: they take the
  // slot opposite the lowest waiting seed and their match starts right away as a Tournament
  // match. Round 2 waits while late joins are open and somebody is still waiting.
  const db=seed();
  while(db.users.length<7)db.users.push(user('usr_'+(db.users.length+1),'Extra'+db.users.length));
  const t=baseTournament('trn_late',{lateJoinMinutes:10,maxEntrants:8,maxPlayers:8});
  db.tournaments.push(t); fundTournament(db, t);
  for(const u of db.users.slice(0,5)) assert.ok(tournaments.registerEntrant(db,t,u).entrant);
  assert.ok(tournaments.startTournament(db,t,'usr_admin').tournament);
  assert.ok(tournaments.lateJoinOpen(t),'late joins are open while someone waits');
  assert.equal(tournaments.waitingNodes(t).length,3);
  settleAllActiveAsCreator(db,t);tournaments.syncTournament(db,t);
  assert.equal(t.bracketStages.length,1,'round 2 waits for late joiners');
  const sixth=tournaments.registerEntrant(db,t,db.users[5]);
  assert.ok(sixth.lateJoin&&sixth.match,sixth.error);
  assert.equal(sixth.match.status,'active','a late joiner\'s match starts right away');
  assert.ok(sixth.match.resultAvailableAt&&sixth.match.startedAt);
  const seedOf=(id)=>t.entrants.find(e=>e.id===id).seed;
  const opp=[sixth.match.creatorId,sixth.match.joinerId].find(id=>id!==db.users[5].id);
  assert.equal(seedOf(opp),3,'the lowest waiting seed meets the newcomer');
  assert.equal(tournaments.waitingNodes(t).length,2);
  assert.match(tournaments.registerEntrant(db,t,db.users[5]).error,/already registered/);
  // No-show claim: the waiting player says the newcomer never came; nobody answers in time.
  const lm=sixth.match;
  lm.noShowClaim={byUserId:opp,at:new Date(Date.now()-240000).toISOString(),answerBy:new Date(Date.now()-1000).toISOString(),answeredAt:null,resolvedAt:null};
  const v9=require('../lib/v9');
  const staffer={...user('usr_staff1','StaffMod'),isAdmin:true,staffRole:'mod'};db.users.push(staffer);
  const staffNotes=db.notifications.length;
  v9.applyDeadlines(db,lm);
  // Owner answer (October 2026): a tournament match is never awarded automatically; it waits for staff.
  assert.equal(lm.status,'staff_review','an unanswered tournament no-show claim goes to staff review');
  assert.ok(!lm.winnerId&&lm.noShowClaim.outcome==='staff_review'&&lm.noShowClaim.resolvedAt,'nobody was awarded the win');
  assert.equal(lm.case&&lm.case.kind,'no_show','a staff case is opened');
  assert.ok(db.notifications.slice(staffNotes).some(n=>n.type==='staff_dispute'&&n.userId==='usr_staff1'),'staff are notified');
  for(let i=0;i<3;i++){v9.applyDeadlines(db,lm);tournaments.syncTournament(db,t);}
  assert.equal(lm.status,'staff_review','it stays with staff however long it waits');
  const side=lm.creatorId===opp?'award_creator':'award_joiner';
  const decided=v9.staffMatchAction(db,staffer,lm,side,'Opponent never joined; checked the chat');
  assert.ok(decided.ok,decided.error);
  assert.equal(lm.status,'settled','the staff decision settles the match');
  assert.equal(lm.winnerId,opp,'staff gave the win to the side that claimed');
  tournaments.closeLateJoins(db,t,{id:'usr_admin'});
  assert.ok(!tournaments.lateJoinOpen(t));
  assert.match(tournaments.registerEntrant(db,t,db.users[6]).error,/closed/i);
  settleAllActiveAsCreator(db,t);tournaments.syncTournament(db,t);
  assert.equal(t.bracketStages.length,2,'round 2 starts once late joins close');
  for(let guard=0;guard<10&&t.status!=='completed';guard++){settleAllActiveAsCreator(db,t);tournaments.syncTournament(db,t);}
  assert.equal(t.status,'completed');
})();

(function testLateJoinSkipsUnavailableAndRespectsCapacity() {
  const db=seed();
  while(db.users.length<7)db.users.push(user('usr_'+(db.users.length+1),'Extra'+db.users.length));
  const t=baseTournament('trn_late2',{lateJoinMinutes:60,maxEntrants:6,maxPlayers:8});
  db.tournaments.push(t); fundTournament(db, t);
  for(const u of db.users.slice(0,5)) assert.ok(tournaments.registerEntrant(db,t,u).entrant);
  assert.ok(tournaments.startTournament(db,t,'usr_admin').tournament);
  const waiting=tournaments.waitingNodes(t).map(n=>n.winnerEntrantId);
  const lowest=waiting.slice().sort((x,y)=>t.entrants.find(e=>e.id===y).seed-t.entrants.find(e=>e.id===x).seed)[0];
  assert.ok(tournaments.disqualifyEntrant(db,t,lowest,'Left the event','usr_admin').entrant||true);
  assert.ok(!tournaments.waitingNodes(t).some(n=>n.winnerEntrantId===lowest),'a disqualified waiting player is not offered to late joiners');
  const sixth=tournaments.registerEntrant(db,t,db.users[5]);
  assert.ok(sixth.match,sixth.error);
  assert.ok(![sixth.match.creatorId,sixth.match.joinerId].includes(lowest),'the late joiner meets an available player');
  assert.ok(!tournaments.lateJoinOpen(t),'late joins close once the tournament is full');
  assert.match(tournaments.registerEntrant(db,t,db.users[6]).error,/closed|full/i);
})();

(function testFivePlayersNobodyWaitsAlone() {
  // 5 players: an 8-slot bracket. Seeds 1-3 get byes, only 4 v 5 plays round 1. The bye
  // players wait for that one match, never for a new player, and never meet someone who is out.
  const db=seed();
  const t=baseTournament('trn_five',{prizeCents:3000,prizeSplit:tournaments.presetSplit('top8',3000),lateJoinMinutes:0});
  db.tournaments.push(t); fundTournament(db, t);
  for(const u of db.users.slice(0,5)) assert.ok(tournaments.registerEntrant(db,t,u).entrant);
  assert.ok(tournaments.startTournament(db,t,'usr_admin').tournament);
  const r1=t.bracketStages[0];
  assert.equal(r1.bracketRound,1);assert.equal(r1.bracketRounds,3);assert.equal(r1.label,'Quarter-Finals');
  assert.equal(r1.matches.length,4,'an 8-slot bracket has 4 first-round slots');
  assert.equal(r1.matches.filter(m=>m.status==='bye').length,3,'the top three seeds get byes');
  const played=r1.matches.filter(m=>m.matchId);
  assert.equal(played.length,1,'only seeds 4 and 5 play round one');
  assert.deepEqual([played[0].entrantAId,played[0].entrantBId].sort(),['usr_4','usr_5']);
  assert.ok(r1.matches.every((m,i)=>m.slot===i),'slots are in bracket order');
  settleAllActiveAsCreator(db,t);tournaments.syncTournament(db,t);
  const r2=t.bracketStages[1];
  assert.equal(r2.label,'Semi-Finals');
  assert.equal(r2.matches.length,2);
  // Each semi-final is "winner of slot 0 v winner of slot 1" and "winner of slot 2 v winner of slot 3".
  const winners=r1.matches.map(m=>m.winnerEntrantId);
  assert.deepEqual([r2.matches[0].entrantAId,r2.matches[0].entrantBId],[winners[0],winners[1]]);
  assert.deepEqual([r2.matches[1].entrantAId,r2.matches[1].entrantBId],[winners[2],winners[3]]);
  const out=t.entrants.find(e=>e.status==='eliminated');
  assert.ok(!r2.matches.some(m=>[m.entrantAId,m.entrantBId].includes(out.id)),'an eliminated player never comes back');
  for(let guard=0;guard<10&&t.status!=='completed';guard++){settleAllActiveAsCreator(db,t);tournaments.syncTournament(db,t);}
  assert.equal(t.status,'completed');
  assert.equal(t.bracketStages.slice(-1)[0].label,'Final');
  const places=t.entrants.map(e=>e.placement).sort((a,b)=>a-b);
  assert.deepEqual(places,[1,2,3,3,5],'final 1st/2nd, semi-final losers share 3rd-4th, round-one loser 5th-8th');
  // Prizes: 30 Tokens split 12 / 6 / 4+4 / 1 per place for 5th-8th (only one player got there).
  const paid=(uid)=>db.ledger.filter(e=>e.type==='tournament_prize'&&e.tournamentId===t.id&&e.userId===uid).reduce((s,e)=>s+e.amountCents,0);
  const by=(place)=>t.entrants.filter(e=>e.placement===place);
  assert.equal(paid(by(1)[0].id),1200);
  assert.equal(paid(by(2)[0].id),600);
  assert.deepEqual(by(3).map(e=>paid(e.id)),[400,400]);
  assert.equal(paid(by(5)[0].id),100);
  assert.equal(db.ledger.filter(e=>e.type==='tournament_prize'&&e.tournamentId===t.id).reduce((s,e)=>s+e.amountCents,0),2700,'places nobody reached are not paid');
})();

(function testPrizePresetsAddUp() {
  for(const key of Object.keys(tournaments.PRIZE_PRESETS)){
    for(const pool of [0,100,3000,9999,123456]){
      assert.equal(tournaments.prizeSplitTotal(tournaments.presetSplit(key,pool)),pool,key+' must add up to the pool exactly');
    }
  }
  assert.deepEqual(tournaments.presetSplit('top8',3000).map(r=>r.amountCents),[1200,600,400,100]);
  const rows=tournaments.prizeRows({prizeCents:500,prizeSplit:[]});
  assert.deepEqual(rows.map(r=>[r.label,r.amountCents]),[['1st',500]],'no split means winner takes all');
  assert.equal(tournaments.placeLabel(3,4),'3rd-4th');
  assert.equal(tournaments.ordinal(12),'12th');
})();

(function testSharedPlacesSplitPrizes() {
  // 4 players with separate 3rd and 4th prizes: the two semi-final losers share 3rd-4th.
  const db=seed();
  const t=baseTournament('trn_split',{prizeCents:1000,prizeSplit:[{from:1,to:1,amountCents:500},{from:2,to:2,amountCents:300},{from:3,to:3,amountCents:150},{from:4,to:4,amountCents:50}]});
  db.tournaments.push(t); fundTournament(db, t);
  for(const u of db.users.slice(0,4)) tournaments.registerEntrant(db,t,u);
  tournaments.startTournament(db,t,'usr_admin');
  for(let guard=0;guard<10&&t.status!=='completed';guard++){settleAllActiveAsCreator(db,t);tournaments.syncTournament(db,t);}
  const thirds=t.entrants.filter(e=>e.placement===3);
  assert.equal(thirds.length,2);
  assert.deepEqual(thirds.map(e=>e.prizeCents),[100,100],'(150 + 50) / 2 each');
  assert.equal(db.ledger.filter(e=>e.type==='tournament_prize'&&e.tournamentId===t.id).reduce((s,e)=>s+e.amountCents,0),1000);
})();

(function testGroupMatesNeverMeetInFirstPlayoffRound() {
  const db=seed();
  const t=baseTournament('trn_apart',{format:'groups_bracket',maxEntrants:8,maxPlayers:8,prizeCents:0,groupSize:4,advancePerGroup:2,firstToGroups:3,firstToGroupsLabel:'3+2',firstTo:5,firstToLabel:'5'});
  db.tournaments.push(t); fundTournament(db, t);
  for(const u of db.users.slice(0,8)) tournaments.registerEntrant(db,t,u);
  tournaments.startTournament(db,t,'usr_admin');
  const groupMatch=db.matches.find(m=>m.tournamentId===t.id);
  assert.equal(groupMatch.firstTo,3);assert.equal(groupMatch.firstToLabel,'3+2','group matches use the group first-to');
  for(let guard=0;guard<50&&t.phase!=='bracket';guard++){settleAllActiveAsCreator(db,t);tournaments.syncTournament(db,t);}
  const r1=t.bracketStages.find(s=>s.kind==='elimination');
  assert.ok(r1);
  for(const node of r1.matches){
    const a=t.entrants.find(e=>e.id===node.entrantAId),b=t.entrants.find(e=>e.id===node.entrantBId);
    assert.ok(a&&b);
    assert.notEqual(a.groupId,b.groupId,'two players from one group do not meet in the first playoff round');
  }
  const bracketMatch=db.matches.find(m=>m.id===r1.matches[0].matchId);
  assert.equal(bracketMatch.firstToLabel,'5','playoff matches use the bracket first-to');
  for(let guard=0;guard<20&&t.status!=='completed';guard++){settleAllActiveAsCreator(db,t);tournaments.syncTournament(db,t);}
  assert.equal(t.status,'completed');
  const places=t.entrants.map(e=>e.placement).sort((a,b)=>a-b);
  assert.deepEqual(places,[1,2,3,3,5,6,7,8],'playoff places first, then the group-stage players in order');
})();

(function testGroupTieBrokenByHeadToHead() {
  const db=seed();
  // One group of three needs at least 2 qualifiers to reach the playoffs (a single qualifier is refused at start).
  const t=baseTournament('trn_h2h',{format:'groups_bracket',maxEntrants:3,maxPlayers:3,groupSize:3,advancePerGroup:2});
  db.tournaments.push(t); fundTournament(db, t);
  for(const u of db.users.slice(0,3)) tournaments.registerEntrant(db,t,u);
  tournaments.startTournament(db,t,'usr_admin');
  // Round robin of three: everyone wins once. The tie is broken by who beat whom.
  t.entrants.forEach(e=>{e.groupWins=1;e.groupLosses=1;e.groupPoints=3});
  t.bracketStages=[{kind:'group',matches:[{entrantAId:'usr_2',entrantBId:'usr_1',winnerEntrantId:'usr_2'}]}];
  const rows=tournaments.standings(db,t,{groupId:t.groups[0].id});
  assert.ok(rows.findIndex(r=>r.entrant.id==='usr_2')<rows.findIndex(r=>r.entrant.id==='usr_1'),'head-to-head winner ranks higher');
})();

(function testNoShowForfeitAndStaffFallback() {
  const v9=require('../lib/v9');
  const db=seed();
  const t=baseTournament('trn_noshow',{readyMinutes:5});
  db.tournaments.push(t); fundTournament(db, t);
  for(const u of db.users.slice(0,2)) tournaments.registerEntrant(db,t,u);
  tournaments.startTournament(db,t,'usr_admin');
  const match=db.matches.find(m=>m.tournamentId===t.id);
  assert.ok(Date.parse(match.readyExpiresAt)-Date.now()>4*60000&&Date.parse(match.readyExpiresAt)-Date.now()<=5*60000,'tournament ready check uses its own time');
  match.readyUserIds=[match.joinerId];
  match.readyExpiresAt=new Date(Date.now()-1000).toISOString();
  assert.equal(v9.applyDeadlines(db,match),true);
  assert.equal(match.status,'cancelled');
  tournaments.syncTournament(db,t);
  // Owner decision (final): with no fair replacement (single elimination, no reserve list) the
  // pairing waits for a staff decision with no time limit; nothing is decided automatically.
  const node=t.bracketStages[0].matches.find(n=>n.matchId===match.id);
  assert.equal(node.status,'staff_review','no replacement: the pairing waits for staff');
  assert.equal(t.status,'running');
  node.reviewOpenedAt=new Date(Date.now()-86400000).toISOString();
  tournaments.syncTournament(db,t);tournaments.syncTournament(db,t);
  assert.equal(t.status,'running','a day later it still waits for staff');
  assert.ok(!node.winnerEntrantId);
  assert.ok(!tournaments.forceBracketWinner(db,t,node.id,match.joinerId,'Opponent did not show up','usr_admin').error);
  tournaments.syncTournament(db,t);
  assert.equal(t.status,'completed','staff decided: the ready player goes through');
  assert.equal(t.championEntrantId,match.joinerId);

  const db2=seed();
  const t2=baseTournament('trn_noshow2',{noShowForfeit:false});
  db2.tournaments.push(t2);
  for(const u of db2.users.slice(0,2)) tournaments.registerEntrant(db2,t2,u);
  tournaments.startTournament(db2,t2,'usr_admin');
  const m2=db2.matches.find(m=>m.tournamentId===t2.id);
  m2.readyUserIds=[m2.creatorId];m2.readyExpiresAt=new Date(Date.now()-1000).toISOString();
  v9.applyDeadlines(db2,m2);tournaments.syncTournament(db2,t2);
  assert.equal(t2.status,'running');
  assert.equal(t2.needsAdmin,true,'with forfeits switched off, staff decide');
})();

(function testDisqualifiedWinnerGivesWalkover() {
  const db=seed();
  const t=baseTournament('trn_walkover');
  db.tournaments.push(t); fundTournament(db, t);
  for(const u of db.users.slice(0,4)) tournaments.registerEntrant(db,t,u);
  tournaments.startTournament(db,t,'usr_admin');
  // usr_1 (seed 1) plays usr_4; usr_2 v usr_3. usr_1 wins, then is disqualified before the final.
  const r1=t.bracketStages[0];
  const first=db.matches.find(m=>m.id===r1.matches[0].matchId);
  first.status='settled';first.winnerId=first.creatorId;first.winnerPlayerIds=[...first.creatorPlayerIds];
  tournaments.syncTournament(db,t);
  tournaments.disqualifyEntrant(db,t,first.creatorId,'Smurf account confirmed','usr_admin');
  const second=db.matches.find(m=>m.id===r1.matches[1].matchId);
  second.status='settled';second.winnerId=second.creatorId;second.winnerPlayerIds=[...second.creatorPlayerIds];
  tournaments.syncTournament(db,t);
  assert.equal(t.status,'completed','the final is a walkover');
  assert.equal(t.championEntrantId,second.creatorId);
  assert.equal(t.bracketStages.slice(-1)[0].matches[0].status,'bye');
})();

// ---------- Fixes from the October 2026 tournament bug hunt ----------
(function testStaffToolsOnlyWhileRunning() {
  // B1: Finalize, Record result and Disqualify act only on a running tournament.
  const db=seed();
  const t=baseTournament('trn_b1',{format:'round_robin',maxEntrants:4,maxPlayers:4,prizeCents:1000});
  db.tournaments.push(t); fundTournament(db,t);
  for(const u of db.users.slice(0,4)) tournaments.registerEntrant(db,t,u);
  assert.match(tournaments.finalizeTournament(db,t,'Finalizing early','usr_admin').error,/running/,'a tournament that has not started cannot be finalized');
  assert.match(tournaments.disqualifyEntrant(db,t,'usr_1','Rule break before the start','usr_admin').error,/running/,'nor can its entrants be disqualified');
  assert.equal(t.status,'full');
  assert.equal(t.entrants.find(e=>e.id==='usr_1').status,'registered');
  assert.ok(tournaments.startTournament(db,t,'usr_admin').tournament);
  const node=t.bracketStages[0].matches.find(n=>n.matchId);
  assert.ok(tournaments.cancelTournament(db,t,'Server outage','usr_admin').tournament);
  const m=db.matches.find(x=>x.id===node.matchId);
  assert.match(tournaments.forceBracketWinner(db,t,node.id,node.entrantAId,'Late decision','usr_admin').error,/running/,'no result on a cancelled tournament');
  assert.equal(m.status,'cancelled','the cancelled match stays cancelled');
  assert.ok(!node.winnerEntrantId);
  assert.match(tournaments.disqualifyEntrant(db,t,'usr_2','Late disqualification','usr_admin').error,/running/);
  assert.match(tournaments.finalizeTournament(db,t,'Finalize the cancelled one','usr_admin').error,/running/,'a cancelled tournament cannot be finalized');
  assert.equal(t.status,'cancelled');
  assert.ok(!(t.unpaidPrizes||[]).length,'no prize is promised');
  assert.equal(db.ledger.filter(e=>e.type==='tournament_prize'&&e.tournamentId===t.id).length,0,'nobody is paid');
})();

(function testStaffConflictRules() {
  // B9 and staff B2: staff who play leave decisions to others; rank rules as for regular matches.
  const db=seed();
  const boss={...user('usr_own','Boss'),isAdmin:true,staffRole:'owner'}, mod={...user('usr_mod','Moddy'),isAdmin:true,staffRole:'mod'}, helper={...user('usr_hlp','Helper'),isAdmin:true,staffRole:'admin'};
  db.users.push(boss,mod,helper);
  const t=baseTournament('trn_conflict',{prizeCents:0});
  db.tournaments.push(t); tournaments.ensureTournament(t);
  for(const u of [mod,db.users[0],boss]) assert.ok(tournaments.registerEntrant(db,t,u).entrant);
  assert.match(tournaments.staffConflict(db,t,mod,['usr_1'],'remove entrants'),/You play in this tournament, so another staff member has to remove entrants/,'a playing Mod cannot remove a rival');
  assert.match(tournaments.staffConflict(db,t,mod,[],'set the seeds'),/You play in this tournament/,'nor set seeds');
  assert.equal(tournaments.staffConflict(db,t,helper,['usr_1'],'remove entrants'),'','staff may act on players');
  assert.match(tournaments.staffConflict(db,t,helper,['usr_mod'],'remove entrants'),/ranked the same as you or higher/,'the lowest role cannot remove a Moderator');
  assert.match(tournaments.staffConflict(db,t,helper,['usr_own'],'disqualify players'),/ranked the same as you or higher/,'nobody acts on the owner');
  assert.match(tournaments.staffConflict(db,t,helper,['usr_1','usr_mod'],'decide its matches'),/this tournament match/,'a match with a higher-ranked player is refused');
  assert.equal(tournaments.staffConflict(db,t,boss,['usr_mod'],'disqualify players'),'','the owner may act, even while playing');
  // A2: cancelling (or changing a running tournament) touches every player in it.
  assert.match(tournaments.staffConflict(db,t,helper,'all','cancel it'),/A player in this tournament is ranked the same as you or higher/,'an Admin cannot cancel a tournament a Moderator plays in');
  assert.match(tournaments.staffConflict(db,t,mod,'all','cancel it'),/You play in this tournament, so another staff member has to cancel it/);
  assert.equal(tournaments.staffConflict(db,t,boss,'all','cancel it'),'','the owner may cancel it');
  assert.equal(tournaments.staffConflict(db,t,helper,[],'pause it'),'','pausing has no rank rule');
})();

(function testDoubleEliminationDisqualifiedHoldsNoPrizePlace() {
  // B5: a player disqualified late in a double-elimination event does not take 3rd place.
  const db=seed();
  const t=baseTournament('trn_de_dq',{format:'double_elimination',maxEntrants:4,maxPlayers:4,prizeCents:10000,prizeSplit:[{from:1,to:1,amountCents:5000},{from:2,to:2,amountCents:3000},{from:3,to:3,amountCents:2000}]});
  db.tournaments.push(t); fundTournament(db,t);
  for(const u of db.users.slice(0,4)) tournaments.registerEntrant(db,t,u);
  tournaments.startTournament(db,t,'usr_admin');
  const play=(winners)=>{ for(const stage of t.bracketStages) for(const n of stage.matches){ if(!n.matchId||n.winnerEntrantId) continue; const m=db.matches.find(x=>x.id===n.matchId); if(m.status==='settled') continue; const w=winners.find(uid=>[...m.creatorPlayerIds,...m.joinerPlayerIds].includes(uid)); const side=m.creatorPlayerIds.includes(w)?m.creatorPlayerIds:m.joinerPlayerIds; m.status='settled';m.winnerId=side[0];m.winnerPlayerIds=[...side];m.settledAt=new Date().toISOString(); } tournaments.syncTournament(db,t); };
  play(['usr_1','usr_2']);
  play(['usr_1','usr_3']);
  assert.ok(tournaments.disqualifyEntrant(db,t,'usr_3','Cheating in stage 3','usr_admin').entrant);
  play(['usr_1']);
  assert.equal(t.status,'completed');
  const paid=(uid)=>db.ledger.filter(e=>e.type==='tournament_prize'&&e.tournamentId===t.id&&e.userId===uid).reduce((s,e)=>s+e.amountCents,0);
  const e=(id)=>t.entrants.find(x=>x.id===id);
  assert.equal(e('usr_4').placement,3,'the best eligible non-finalist is 3rd');
  assert.equal(paid('usr_4'),2000,'and gets the 3rd-place prize');
  assert.ok(e('usr_3').placement>3&&paid('usr_3')===0,'the disqualified player is placed after everyone and paid nothing');
  assert.equal(paid('usr_1')+paid('usr_2')+paid('usr_4'),10000,'the whole pool is paid');
})();

(function testGroupsNeedTwoQualifiers() {
  // B6: one group with one qualifier is refused by the settings and at start; a tournament that is
  // already stuck can be finalized by the group standings.
  const settings=require('../lib/tournamentSettings');
  const html=require('../lib/tournamenthtml');
  const db=seed();
  const form={title:'One Group Cup',format:'groups_bracket',mode:'1v1',region:'EU',maxEntrants:'4',groupSize:'4',advancePerGroup:'1',firstTo:'5',prizeTokens:'10'};
  assert.match(settings.parseTournamentSettings(db,form,null).error||'',/at least 2 players must advance/,'the settings refuse a single qualifier');
  assert.ok(settings.parseTournamentSettings(db,{...form,advancePerGroup:'2'},null).values,'2 per group is fine');
  assert.ok(settings.parseTournamentSettings(db,{...form,maxEntrants:'8'},null).values,'two possible groups is fine');
  const t0=baseTournament('trn_g0',{format:'groups_bracket',maxEntrants:8,maxPlayers:8,groupSize:4,advancePerGroup:1,prizeCents:0});
  db.tournaments.push(t0); fundTournament(db,t0);
  for(const u of db.users.slice(0,4)) tournaments.registerEntrant(db,t0,u);
  assert.match(tournaments.startTournament(db,t0,'usr_admin').error||'',/at least 2 players must advance/,'start refuses one group with one qualifier');
  assert.equal(t0.status,'open');
  assert.ok(t0.entrants.every(e=>e.status==='registered'),'nothing changed');
  for(const u of db.users.slice(4,6)) tournaments.registerEntrant(db,t0,u);
  assert.ok(tournaments.startTournament(db,t0,'usr_admin').tournament,'with two groups it starts');
  // Already stuck (started before the check existed).
  const t=baseTournament('trn_g1',{format:'groups_bracket',maxEntrants:4,maxPlayers:4,groupSize:4,advancePerGroup:2,prizeCents:1000});
  db.tournaments.push(t); fundTournament(db,t);
  for(const u of db.users.slice(0,4)) tournaments.registerEntrant(db,t,u);
  assert.ok(tournaments.startTournament(db,t,'usr_admin').tournament);
  t.advancePerGroup=1;
  for(let guard=0;guard<10&&!t.phaseIssue;guard++){
    for(const id of t.matchIds){ const m=db.matches.find(x=>x.id===id); if(m.status==='settled') continue; const w=[...m.creatorPlayerIds,...m.joinerPlayerIds].includes('usr_1')?'usr_1':m.creatorId; const side=m.creatorPlayerIds.includes(w)?m.creatorPlayerIds:m.joinerPlayerIds; m.status='settled';m.winnerId=side[0];m.winnerPlayerIds=[...side];m.settledAt=new Date().toISOString(); }
    tournaments.syncTournament(db,t);
  }
  assert.equal(t.status,'running'); assert.equal(t.phase,'groups'); assert.ok(t.phaseIssue&&tournaments.groupStageStuck(t),'stuck after the group stage');
  const owner={...user('usr_owner','Owner'),isAdmin:true,staffRole:'owner'};db.users.push(owner);
  assert.ok(html.tournamentDetailPage(db,owner,t,'').includes('/admin/tournaments/trn_g1/finalize'),'staff are offered Finalize');
  assert.match(tournaments.finalizeTournament(db,t0,'Not stuck at all','usr_admin').error,/bracket flow/,'a healthy Groups → Bracket still cannot be finalized');
  assert.ok(tournaments.finalizeTournament(db,t,'Group winner takes it','usr_admin').tournament);
  assert.equal(t.status,'completed');
  assert.equal(t.championEntrantId,'usr_1','the unbeaten group winner is champion');
  assert.deepEqual(t.entrants.map(e=>e.placement).sort(),[1,2,3,4],'places follow the group table');
  assert.equal(db.ledger.filter(e=>e.type==='tournament_prize'&&e.tournamentId===t.id&&e.userId==='usr_1').reduce((s,e)=>s+e.amountCents,0),1000,'and the funded prize is paid');
  assert.equal(t.needsAdmin,false);
})();

(function testLadderQueuePairsAfterCooldown() {
  // B7: two players who queued during the rematch cooldown are paired by the server tick.
  const db=seed();
  const t=baseTournament('trn_lq',{format:'most_wins',maxEntrants:4,maxPlayers:4,prizeCents:0,openDurationMinutes:120,repeatCooldownMinutes:10,maxOpponentRepeats:5,autoStartMatches:true});
  db.tournaments.push(t); fundTournament(db,t);
  for(const u of db.users.slice(0,2)) tournaments.registerEntrant(db,t,u);
  tournaments.startTournament(db,t,'usr_admin');
  tournaments.queueLadderEntrant(db,t,db.users[0]);
  const first=tournaments.queueLadderEntrant(db,t,db.users[1]);
  assert.ok(first.matched);
  const m=db.matches.find(x=>x.id===first.node.matchId);
  m.status='settled';m.winnerId=m.creatorId;m.winnerPlayerIds=[...m.creatorPlayerIds];m.settledAt=new Date().toISOString();
  tournaments.syncTournament(db,t);
  assert.ok(tournaments.queueLadderEntrant(db,t,db.users[0]).queued&&tournaments.queueLadderEntrant(db,t,db.users[1]).queued,'both wait during the cooldown');
  tournaments.syncTournament(db,t);
  assert.equal(t.ladderQueue.length,2,'the tick does not pair them inside the cooldown');
  for(const h of t.opponentHistory) h.playedAt=new Date(Date.now()-11*60000).toISOString();
  assert.equal(tournaments.syncTournament(db,t),true);
  assert.deepEqual(t.ladderQueue,[],'paired once the cooldown is over');
  assert.equal(db.matches.filter(x=>x.tournamentId===t.id&&!['settled','cancelled'].includes(x.status)).length,1,'one new match');
})();

(function testTeamSizeLockedOnceEntrantsRegister() {
  // B8: 1v1 <-> 2v2 cannot change while players, teams or reserves are registered.
  const settings=require('../lib/tournamentSettings');
  const db=seed();
  const form=(mode)=>({title:'Size Cup',format:'single_elimination',mode,region:'EU',maxEntrants:'4',firstTo:'5',prizeTokens:'0'});
  const t1=baseTournament('trn_size1',{maxEntrants:4,maxPlayers:4,prizeCents:0}); db.tournaments.push(t1); tournaments.ensureTournament(t1);
  assert.ok(settings.parseTournamentSettings(db,form('2v2'),t1).values,'an empty tournament can change its team size');
  tournaments.registerEntrant(db,t1,db.users[0]);
  assert.match(settings.parseTournamentSettings(db,form('2v2'),t1).error||'',/team size cannot change/,'not with a player registered');
  assert.ok(settings.parseTournamentSettings(db,form('1v1'),t1).values,'other edits still work');
  const t2=baseTournament('trn_size2',{mode:'2v2',maxEntrants:4,maxPlayers:4,prizeCents:0}); db.tournaments.push(t2); tournaments.ensureTournament(t2);
  tournaments.registerEntrant(db,t2,db.users[0],'team_a');
  assert.match(settings.parseTournamentSettings(db,form('1v1'),t2).error||'',/team size cannot change/,'not with a team registered');
  const t3=baseTournament('trn_size3',{maxEntrants:2,maxPlayers:2,prizeCents:0}); db.tournaments.push(t3); tournaments.ensureTournament(t3);
  tournaments.registerEntrant(db,t3,db.users[0]); tournaments.registerEntrant(db,t3,db.users[1]);
  assert.ok(tournaments.joinReserve(db,t3,db.users[2]).reserve);
  tournaments.withdrawEntrant(db,t3,db.users[0]); tournaments.withdrawEntrant(db,t3,db.users[1]);
  assert.match(settings.parseTournamentSettings(db,{...form('2v2'),maxEntrants:'2'},t3).error||'',/team size cannot change/,'not with a reserve waiting');
})();

(function testCancelClearsNeedsStaff() {
  // B11: a cancelled tournament has nothing left for staff to decide.
  const html=require('../lib/tournamenthtml');
  const db=seed();
  const owner={...user('usr_owner','Owner'),isAdmin:true,staffRole:'owner'};db.users.push(owner);
  const t=baseTournament('trn_cx',{maxEntrants:4,maxPlayers:4,prizeCents:0});
  db.tournaments.push(t); fundTournament(db,t);
  for(const u of db.users.slice(0,4)) tournaments.registerEntrant(db,t,u);
  tournaments.startTournament(db,t,'usr_admin');
  const m=db.matches.find(x=>x.id===t.bracketStages[0].matches.find(n=>n.matchId).matchId);
  m.status='cancelled';m.cancelReason='Cancelled by staff tools';
  tournaments.syncTournament(db,t);
  assert.equal(t.needsAdmin,true);
  assert.ok(html.tournamentDetailPage(db,owner,t,'').includes('NEEDS STAFF'));
  tournaments.cancelTournament(db,t,'Server outage, cancelling','usr_admin');
  assert.equal(t.needsAdmin,false);
  const page=html.tournamentDetailPage(db,owner,t,'');
  assert.ok(!page.includes('NEEDS STAFF')&&!page.includes('td-alert'),'no NEEDS STAFF banner or red dot once cancelled');
  t.needsAdmin=true; // saved before this fix
  assert.ok(!html.tournamentDetailPage(db,owner,t,'').includes('NEEDS STAFF'),'not for older cancelled tournaments either');
})();

(function testReopenResetsReserveCheckIns() {
  // B12: Reopen registration resets the reserves' check-ins too.
  const db=seed();
  const t=baseTournament('trn_reopen',{maxEntrants:2,maxPlayers:2,checkInRequired:true,prizeCents:0});
  db.tournaments.push(t); fundTournament(db,t);
  for(const u of db.users.slice(0,2)) tournaments.registerEntrant(db,t,u);
  assert.ok(tournaments.joinReserve(db,t,db.users[2]).reserve);
  tournaments.openCheckIn(db,t,'usr_admin');
  for(const u of db.users.slice(0,3)) tournaments.checkInEntrant(db,t,u);
  assert.equal(t.reserves[0].status,'checked_in');
  tournaments.reopenRegistration(db,t,'usr_admin');
  assert.equal(t.reserves[0].status,'reserve','the reserve must check in again');
  assert.deepEqual(t.reserves[0].checkedInUserIds,[]);
  assert.equal(t.reserves[0].checkedInAt,null);
  tournaments.openCheckIn(db,t,'usr_admin');
  for(const u of db.users.slice(0,2)) tournaments.checkInEntrant(db,t,u);
  tournaments.startTournament(db,t,'usr_admin');
  assert.equal(tournaments.replacementFor(db,t,t.bracketStages[0],t.bracketStages[0].matches[0],'usr_1'),null,'a reserve who did not check in again is not used');
})();

(function testChampionRosterStored() {
  // Social B4: the winning roster is kept with the tournament.
  const db=seed();
  const t=baseTournament('trn_roster',{mode:'2v2',maxEntrants:2,maxPlayers:2,prizeCents:0});
  db.tournaments.push(t); fundTournament(db,t);
  tournaments.registerEntrant(db,t,db.users[0],'team_a');
  tournaments.registerEntrant(db,t,db.users[2],'team_b');
  tournaments.startTournament(db,t,'usr_admin');
  settleAllActiveAsCreator(db,t);tournaments.syncTournament(db,t);
  assert.equal(t.status,'completed');
  assert.deepEqual(t.championPlayerIds.slice().sort(),['usr_1','usr_2']);
  db.teams[0].memberIds=['usr_1','usr_7'];
  assert.deepEqual(tournaments.championPlayerIds(db,t).slice().sort(),['usr_1','usr_2'],'a later roster change does not change the champions');
  delete t.championPlayerIds;
  assert.deepEqual(tournaments.championPlayerIds(db,t).slice().sort(),['usr_1','usr_2'],'older tournaments use the roster that played its matches');
})();

// ---------- HTTP: the staff routes and the reserve check-in on the real server ----------
(async () => {
  const fs = require('fs');
  const path = require('path');
  const harness = require('./perf/harness');
  const box = harness.sandbox('pf-trn-smoke-');
  let server;
  try {
    const { db, sessions, ids } = require('../preview/seed.js')(box.dir);
    const engine = require(path.join(box.dir, 'lib', 'tournaments.js'));
    const byName = (n) => db.users.find((u) => u.username === n);
    const at = new Date().toISOString();
    const ent = (id, i) => ({ id, type: 'user', registeredAt: at, registrationIndex: i, checkedInUserIds: [], checkedInAt: null, seed: null, losses: 0, wins: 0, status: 'registered', eliminatedAt: null, eliminatedStage: null });
    const cup = (id, title, over) => ({ id, title, format: 'single_elimination', mode: '1v1', region: 'EU', maxEntrants: 8, maxPlayers: 8, prizeCents: 0, status: 'open', playerIds: [], teamIds: [], entrants: [], bracketStages: [], matchIds: [], prizeTransactionIds: [], createdAt: at, ...over });
    // A check-in with a reserve (Jinx); an open cup with the Moderator entered; a running cup with the owner.
    const nyx = byName('Nyx').id, halcyon = byName('Halcyon').id, talon = byName('Talon').id;
    db.tournaments.push(cup('trn_' + 'ab'.repeat(8), 'Reserve Check Cup', { maxEntrants: 2, maxPlayers: 2, status: 'checkin', checkInRequired: true, checkInOpenedAt: at, playerIds: [nyx, halcyon], entrants: [ent(nyx, 0), ent(halcyon, 1)], reserves: [{ id: ids.jinx.id, type: 'user', registeredAt: at, checkedInUserIds: [], checkedInAt: null, status: 'reserve' }] }));
    db.tournaments.push(cup('trn_' + 'ac'.repeat(8), 'Rank Cup', { playerIds: [ids.mod.id, talon], entrants: [ent(ids.mod.id, 0), ent(talon, 1)] }));
    const run = cup('trn_' + 'ad'.repeat(8), 'Owner Cup', { maxEntrants: 2, maxPlayers: 2 });
    engine.ensureTournament(run); db.tournaments.push(run);
    for (const u of [ids.admin, ids.jinx]) assert.ok(engine.registerEntrant(db, run, db.users.find((x) => x.id === u.id)).entrant);
    assert.ok(engine.startTournament(db, run, ids.admin.id).tournament);
    // A2: a running cup the Moderator plays in, and a running cup with players only.
    const modCup = cup('trn_' + 'ae'.repeat(8), 'Mod Cup', { maxEntrants: 2, maxPlayers: 2 }), plainCup = cup('trn_' + 'af'.repeat(8), 'Plain Cup', { maxEntrants: 2, maxPlayers: 2 });
    for (const [t, names] of [[modCup, ['Sentinel', 'Wraith']], [plainCup, ['Orbit', 'Ember']]]) {
      engine.ensureTournament(t); db.tournaments.push(t);
      for (const n of names) assert.ok(engine.registerEntrant(db, t, byName(n)).entrant, n + ' registers');
      assert.ok(engine.startTournament(db, t, ids.admin.id).tournament);
    }
    for (const e of db.finance?.journal || []) delete e.seal;
    fs.writeFileSync(box.dbFile, JSON.stringify(db));
    const port = harness.randomPort();
    server = await harness.startServer(box.dir, port, { PF_TEST_NO_COOLDOWNS: '1' });
    const req = harness.client(port);
    const msg = (r) => decodeURIComponent((r.location.match(/msg=([^#&]*)/) || [])[1] || '');
    const saved = (id) => JSON.parse(fs.readFileSync(box.dbFile, 'utf8')).tournaments.find((x) => x.id === id);

    // B2: a refused settings edit changes nothing, not even after another request saves.
    const brawl = db.tournaments.find((x) => x.title === 'NA Night Brawl');
    const edit = await req('POST', '/admin/tournaments/' + brawl.id + '/settings', sessions.mod, { title: 'EDITED WHILE REFUSED', format: 'double_elimination', mode: '1v1', region: 'NA', maxEntrants: '8', seeding: 'registration', firstTo: '5', readyMinutes: '10', lateJoinMinutes: '10', prizeType: 'bonus', prizeTokens: '25' });
    assert.match(msg(edit), /Only the owner can create Bonus Token prize pools/);
    assert.ok(!(await req('GET', '/tournaments/' + brawl.id, sessions.player)).body.includes('EDITED WHILE REFUSED'), 'the page still shows the old settings');

    // B3: a reserve's check-in answers with a redirect, not a server error.
    const ci = await req('POST', '/tournaments/trn_' + 'ab'.repeat(8) + '/check-in', sessions.rival, { x: '1' });
    assert.equal(ci.status, 303, 'reserve check-in redirects');
    assert.match(msg(ci), /Check-in complete/);
    assert.equal(saved('trn_' + 'ab'.repeat(8)).reserves[0].status, 'checked_in');
    const afterEdit = saved(brawl.id);
    assert.equal(afterEdit.title, 'NA Night Brawl', 'the refused title was not saved by the next request');
    assert.notEqual(afterEdit.prizeType, 'bonus', 'nor the refused prize type');
    assert.equal(afterEdit.format || 'single_elimination', 'single_elimination');

    // B9: a Moderator who plays cannot remove a rival or set seeds.
    const rm = await req('POST', '/admin/tournaments/trn_' + 'ac'.repeat(8) + '/entrants/' + talon + '/remove', sessions.mod, { reason: 'I do not want to face you' });
    assert.match(msg(rm), /You play in this tournament/);
    const sd = await req('POST', '/admin/tournaments/trn_' + 'ac'.repeat(8) + '/entrants/' + talon + '/seed', sessions.mod, { seed: '1' });
    assert.match(msg(sd), /You play in this tournament/);
    // Staff B2: the lowest role cannot remove a Moderator or disqualify the owner.
    const rm2 = await req('POST', '/admin/tournaments/trn_' + 'ac'.repeat(8) + '/entrants/' + ids.mod.id + '/remove', sessions.helper, { reason: 'Removed by a lower-ranked staff member' });
    assert.match(msg(rm2), /ranked the same as you or higher/);
    assert.ok(saved('trn_' + 'ac'.repeat(8)).entrants.some((e) => e.id === talon) && saved('trn_' + 'ac'.repeat(8)).entrants.some((e) => e.id === ids.mod.id), 'both entrants are still registered');
    const dq = await req('POST', '/admin/tournaments/' + run.id + '/entrants/' + ids.admin.id + '/disqualify', sessions.helper, { reason: 'Disqualified by a lower-ranked staff member' });
    assert.match(msg(dq), /ranked the same as you or higher/);
    const node = run.bracketStages[0].matches.find((n) => n.matchId);
    const fw = await req('POST', '/admin/tournaments/' + run.id + '/bracket/' + node.id + '/winner', sessions.helper, { winnerEntrantId: ids.jinx.id, reason: 'Owner did not show up' });
    assert.match(msg(fw), /ranked the same as you or higher/);
    assert.equal(saved(run.id).entrants.find((e) => e.id === ids.admin.id).status, 'active', 'the owner is still in');
    // B1: Finalize only while running, and never by a staff member who plays.
    assert.match(msg(await req('POST', '/admin/tournaments/trn_' + 'ac'.repeat(8) + '/finalize', sessions.mod, { reason: 'Finalizing early' })), /You play in this tournament/);
    assert.match(msg(await req('POST', '/admin/tournaments/trn_' + 'ac'.repeat(8) + '/finalize', sessions.admin, { reason: 'Finalizing early' })), /Only a running tournament/);
    assert.equal(saved('trn_' + 'ac'.repeat(8)).status, 'open');
    // A2: staff who play cannot pause, resume, cancel or change the settings of their tournament,
    // nor open check-in, reopen registration, reschedule or start it. Refusals change nothing.
    const mc = modCup.id, rc = 'trn_' + 'ac'.repeat(8);
    const settingsBody = (title, prizeTokens) => ({ title, format: 'single_elimination', mode: '1v1', region: 'EU', maxEntrants: '8', seeding: 'registration', firstTo: '5', readyMinutes: '10', lateJoinMinutes: '10', prizeTokens });
    assert.match(msg(await req('POST', '/admin/tournaments/' + mc + '/pause', sessions.mod, { x: '1' })), /You play in this tournament, so another staff member has to pause it/);
    assert.match(msg(await req('POST', '/admin/tournaments/' + mc + '/cancel', sessions.mod, { reason: 'I am about to lose, cancel it' })), /You play in this tournament, so another staff member has to cancel it/);
    assert.match(msg(await req('POST', '/admin/tournaments/' + mc + '/settings', sessions.mod, settingsBody('Mod Cup re-priced', '0'))), /You play in this tournament, so another staff member has to change its settings/);
    for (const [route, doing] of [['open-checkin', 'open check-in'], ['reopen-registration', 'reopen registration'], ['start', 'start it']]) assert.match(msg(await req('POST', '/admin/tournaments/' + rc + '/' + route, sessions.mod, { x: '1' })), new RegExp('another staff member has to ' + doing), route);
    assert.match(msg(await req('POST', '/admin/tournaments/' + rc + '/schedule', sessions.mod, { clear: '1' })), /has to change the start time/);
    assert.match(msg(await req('POST', '/admin/tournaments/' + rc + '/settings', sessions.mod, settingsBody('Rank Cup by the Mod', '0'))), /has to change its settings/);
    // Lower-ranked staff who do not play cannot cancel or re-price a running tournament a Moderator plays in.
    assert.match(msg(await req('POST', '/admin/tournaments/' + mc + '/cancel', sessions.helper, { reason: 'Cancelled by a lower-ranked staff member' })), /A player in this tournament is ranked the same as you or higher/);
    assert.match(msg(await req('POST', '/admin/tournaments/' + mc + '/settings', sessions.helper, settingsBody('Mod Cup by the Admin', '0'))), /A player in this tournament is ranked the same as you or higher/);
    let mcSaved = saved(mc);
    assert.ok(mcSaved.status === 'running' && !mcSaved.pausedAt && !mcSaved.cancelledByUserId && mcSaved.title === 'Mod Cup', 'every refusal left the Mod Cup as it was');
    assert.equal(saved(rc).status, 'open', 'and the Rank Cup');
    assert.equal(saved(rc).title, 'Rank Cup');
    // Before the start only the "you play" rule applies: an Admin may edit a cup a Moderator registered for.
    assert.match(msg(await req('POST', '/admin/tournaments/' + rc + '/settings', sessions.helper, settingsBody('Rank Cup edited', '0'))), /Tournament settings saved/);
    assert.equal(saved(rc).title, 'Rank Cup edited');
    // Pausing has no rank rule; the playing Moderator still cannot resume it; the owner can.
    assert.match(msg(await req('POST', '/admin/tournaments/' + mc + '/pause', sessions.helper, { x: '1' })), /Tournament paused/);
    assert.match(msg(await req('POST', '/admin/tournaments/' + mc + '/resume', sessions.mod, { x: '1' })), /has to resume it/);
    assert.ok(saved(mc).pausedAt, 'still paused');
    assert.match(msg(await req('POST', '/admin/tournaments/' + mc + '/resume', sessions.admin, { x: '1' })), /Tournament resumed/);
    assert.match(msg(await req('POST', '/admin/tournaments/' + mc + '/cancel', sessions.admin, { reason: 'Owner cancels the Mod Cup' })), /Tournament cancelled/);
    mcSaved = saved(mc);
    assert.equal(mcSaved.status, 'cancelled');
    assert.equal(mcSaved.cancelledByUserId, ids.admin.id);
    // The owner may act while playing; staff who do not play run a tournament of players as before.
    assert.match(msg(await req('POST', '/admin/tournaments/' + run.id + '/pause', sessions.admin, { x: '1' })), /Tournament paused/);
    assert.match(msg(await req('POST', '/admin/tournaments/' + run.id + '/resume', sessions.admin, { x: '1' })), /Tournament resumed/);
    assert.match(msg(await req('POST', '/admin/tournaments/' + plainCup.id + '/pause', sessions.helper, { x: '1' })), /Tournament paused/);
    assert.match(msg(await req('POST', '/admin/tournaments/' + plainCup.id + '/resume', sessions.helper, { x: '1' })), /Tournament resumed/);
    assert.match(msg(await req('POST', '/admin/tournaments/' + plainCup.id + '/settings', sessions.helper, settingsBody('Plain Cup renamed', '0'))), /Tournament settings saved/);
    assert.match(msg(await req('POST', '/admin/tournaments/' + plainCup.id + '/cancel', sessions.helper, { reason: 'Server outage tonight' })), /Tournament cancelled/);
    assert.equal(saved(plainCup.id).status, 'cancelled');
    // A Moderator may still disqualify a player (rank allows it).
    assert.match(msg(await req('POST', '/admin/tournaments/' + run.id + '/entrants/' + ids.jinx.id + '/disqualify', sessions.mod, { reason: 'No-show confirmed by staff' })), /Entrant disqualified/);
    assert.equal(saved(run.id).status, 'completed');
  } finally {
    await harness.stopServer(server).catch(() => {});
    box.cleanup();
  }
  console.log('TokenBlox tournament Piece 5A + 5B + 6A + 9 smoke tests passed');
})().catch((err) => { console.error(err); process.exit(1); });
