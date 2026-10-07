const assert = require('node:assert/strict');
const {
  defaultDb, normalizeDb, appendLedger, userBalance, userLockedBalance, notify, snapshotSupportTranscript, matchPlayerIds, userStats
} = require('../lib/store');
const { _test } = require('../lib/v9');

function user(id, username) {
  return {
    id,
    username,
    displayName: username,
    discordId: '10000000000000000' + id.slice(-1),
    discordUsername: username,
    platformPreference: 'both',
    mainRegion: 'EU',
    acceptableRegions: [],
    accountStanding: 'good',
    connections: {},
    streamerMode: {},
    notificationPreferences: {}
  };
}

function seed() {
  const db = defaultDb();
  db.users = [user('usr_1','Alpha'), user('usr_2','Bravo'), user('usr_3','Charlie'), user('usr_4','Delta')];
  db.teams = [
    { id:'team_a', name:'Alpha Team', ownerId:'usr_1', memberIds:['usr_1','usr_2'], roles:{usr_1:'owner',usr_2:'member'}, activity:[], maxMembers:5 },
    { id:'team_b', name:'Charlie Team', ownerId:'usr_3', memberIds:['usr_3','usr_4'], roles:{usr_3:'owner',usr_4:'member'}, activity:[], maxMembers:5 }
  ];
  for (const u of db.users) appendLedger(db,{userId:u.id,amountCents:10000,type:'test_credit',note:'Smoke test seed'});
  return normalizeDb(db);
}

(function testLegacyNormalization() {
  const db = normalizeDb({
    users:[user('usr_1','Legacy')],
    matches:[{id:'mat_legacy',creatorId:'usr_1',joinerId:null,status:'waiting',entryCents:100}],
    teams:[],teamInvites:[],supportRequests:[],ledger:[],sessions:[],adminActions:[],auditLog:[],notifications:[],referrals:[],playerMarkers:[],announcements:[],inviteCodes:[],tournaments:[],bannedIps:[],settings:{platformFeePercent:5}
  });
  assert.deepEqual(db.matches[0].creatorPlayerIds,['usr_1']);
  assert.deepEqual(db.matches[0].joinerPlayerIds,[]);
  assert.equal(db.schemaVersion,9);
  assert.equal(db.settings.platformFeePercent,10,'legacy settings cannot lower the required 10% platform fee');
})();

(function testTwoVsTwoEconomy() {
  const db = seed();
  const a = db.users.find(u=>u.id==='usr_1');
  const beforeA=userBalance(db,'usr_1'),beforeB=userBalance(db,'usr_2');
  const created=_test.createMatch(db,a,{
    mode:'2v2',region:'EU',ruleset:'Standard',firstTo:5,entryCents:100,
    platformPreference:'both',visibility:'public',spectatorVisible:'1',
    rosterChoice:'team_a|usr_2'
  });
  assert.ok(created.match);
  const m=created.match;
  assert.deepEqual(m.creatorPlayerIds,['usr_1','usr_2']);
  assert.equal(userBalance(db,'usr_1'),beforeA-100,'captain entry locks on create');
  assert.equal(userBalance(db,'usr_2'),beforeB,'teammate is not charged before Ready');
  assert.equal(userLockedBalance(db,'usr_1'),100);
  assert.equal(userLockedBalance(db,'usr_2'),0);

  m.joinerId='usr_3';
  m.joinerPlayerIds=['usr_3','usr_4'];
  m.joinerTeamId='team_b';
  m.status='ready';
  appendLedger(db,{userId:'usr_3',amountCents:-100,type:'match_lock',matchId:m.id,note:'Entry locked'});
  appendLedger(db,{userId:'usr_2',amountCents:-100,type:'match_lock',matchId:m.id,note:'Entry locked on Ready'});
  appendLedger(db,{userId:'usr_4',amountCents:-100,type:'match_lock',matchId:m.id,note:'Entry locked on Ready'});
  m.readyUserIds=['usr_1','usr_2','usr_3','usr_4'];
  m.status='active';

  assert.deepEqual(matchPlayerIds(m),['usr_1','usr_2','usr_3','usr_4']);
  assert.equal(_test.settle(db,m,'usr_1','players','Smoke settlement'),true);
  assert.equal(m.status,'settled');
  assert.deepEqual(m.winnerPlayerIds,['usr_1','usr_2']);
  assert.equal(m.feeCents,40,'10% of 4 Token pool cents');
  assert.equal(m.prizeCents,360);
  assert.equal(userBalance(db,'usr_1'),10080);
  assert.equal(userBalance(db,'usr_2'),10080);
  assert.equal(userBalance(db,'usr_3'),9900);
  assert.equal(userBalance(db,'usr_4'),9900);
  assert.equal(userLockedBalance(db,'usr_1'),0);
  assert.equal(userStats(db,'usr_2').wins,1,'2v2 teammate receives win in stats');
  assert.equal(db.users.find(u=>u.id==='usr_1').lastMatchSettings.rosterChoice,'team_a|usr_2','creator captain can Quick Match the settled 2v2 roster');
  assert.equal(db.users.find(u=>u.id==='usr_3').lastMatchSettings.rosterChoice,'team_b|usr_4','joining captain can Quick Match the settled 2v2 roster');
})();

(function testRefundDoesNotMintForUnreadyTeammate() {
  const db=seed(),a=db.users.find(u=>u.id==='usr_1');
  const beforeA=userBalance(db,'usr_1'),beforeB=userBalance(db,'usr_2');
  const created=_test.createMatch(db,a,{
    mode:'2v2',region:'EU',ruleset:'Standard',firstTo:5,entryCents:100,
    platformPreference:'both',visibility:'private',spectatorVisible:'1',
    rosterChoice:'team_a|usr_2'
  });
  assert.ok(created.match);
  _test.refund(db,created.match,'Smoke cancellation');
  assert.equal(userBalance(db,'usr_1'),beforeA,'captain gets locked entry back');
  assert.equal(userBalance(db,'usr_2'),beforeB,'unready teammate receives no free refund');
  assert.equal(db.ledger.filter(e=>e.userId==='usr_2'&&e.matchId===created.match.id&&e.type==='match_refund').length,0);
})();

(function testOneVsOneFeeMath() {
  const db=seed(),a=db.users.find(u=>u.id==='usr_1');
  const created=_test.createMatch(db,a,{mode:'1v1',region:'EU',ruleset:'Standard',firstTo:5,entryCents:50,platformPreference:'both',visibility:'public',spectatorVisible:'1'});
  assert.ok(created.match);
  const m=created.match;
  m.joinerId='usr_3';m.joinerPlayerIds=['usr_3'];m.status='active';
  appendLedger(db,{userId:'usr_3',amountCents:-50,type:'match_lock',matchId:m.id,note:'Entry locked'});
  assert.equal(_test.settle(db,m,'usr_1','players','1v1 fee test'),true);
  assert.equal(m.feeCents,10,'10% of a 1.00 Token pool is 0.10 Token');
  assert.equal(m.prizeCents,90,'winner receives 0.90 Token from two 0.5 entries');
})();

(function testPersonalEntryLimit() {
  const db=seed(),a=db.users.find(u=>u.id==='usr_1'),mate=db.users.find(u=>u.id==='usr_2');
  mate.maxEntryCents=75;
  const blocked=_test.createMatch(db,a,{mode:'2v2',region:'EU',ruleset:'Standard',firstTo:5,entryCents:100,platformPreference:'both',visibility:'public',spectatorVisible:'1',rosterChoice:'team_a|usr_2'});
  assert.match(blocked.error,/personal maximum/i);
  const allowed=_test.createMatch(db,a,{mode:'2v2',region:'EU',ruleset:'Standard',firstTo:5,entryCents:50,platformPreference:'both',visibility:'public',spectatorVisible:'1',rosterChoice:'team_a|usr_2'});
  assert.ok(allowed.match);
})();

(function testSupportTranscriptSnapshot() {
  const db=seed();
  const request={
    id:'sup_smoke',
    userId:'usr_1',
    category:'general',
    status:'resolved',
    resolvedAt:new Date().toISOString(),
    resolvedByDiscordId:'100000000000000001',
    resolutionCategory:'Solved',
    resolutionReason:'Issue verified and solved.',
    messages:[{id:'smsg_1',authorUserId:'usr_1',authorName:'Alpha',authorRole:'user',source:'website',kind:'message',content:'Help',attachments:[],createdAt:new Date().toISOString()}],
    transcriptSnapshots:[]
  };
  db.supportRequests.push(request);
  const snap=snapshotSupportTranscript(db,request);
  assert.equal(request.transcriptSnapshots.length,1);
  assert.equal(snap.resolutionCategory,'Solved');
  request.messages[0].content='Changed later';
  assert.equal(snap.messages[0].content,'Help','snapshot stays immutable after later ticket changes');
})();

(function testNotificationPreferences() {
  const db=seed(),u=db.users[0];
  u.notificationPreferences.matches=false;
  const count=db.notifications.length;
  assert.equal(notify(db,u.id,'match_ready','Match','Hidden by preference','/matches/x'),null);
  assert.equal(db.notifications.length,count);
  const security=notify(db,u.id,'security','Security','Always delivered','/settings');
  assert.ok(security);
})();

console.log('PrivateFrontier V9 smoke tests passed');
