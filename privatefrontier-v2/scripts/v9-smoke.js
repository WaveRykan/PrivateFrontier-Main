const assert = require('node:assert/strict');
const {
  defaultDb, normalizeDb, appendLedger, userBalance, userLockedBalance, notify, snapshotSupportTranscript, matchPlayerIds, userStats
} = require('../lib/store');
const { _test } = require('../lib/v9');
const html = require('../lib/html');
const v9html = require('../lib/v9html');
const adminhtml = require('../lib/adminhtml');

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
  for (const u of db.users) appendLedger(db, { legacySeed: true, userId:u.id,amountCents:10000,type:'test_credit',note:'Smoke test seed'});
  normalizeDb(db); db.settings.finance={...(db.settings.finance||{}),legacyTokensUsable:true}; // these tests cover the legacy Token-match mechanics
  return db;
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

// Live Matches like the owner's picture (October 2026, choices L1-L11): one bar with region
// buttons and drop-downs that keep each other's values, a Sort menu, picture cards.
(function testLiveMatchesPictureLayout() {
  const db = seed();
  const [a,b,c,d] = db.users;
  const mk=(u,entryCents,region)=>{const r=_test.createMatch(db,u,{mode:'1v1',region,ruleset:'Standard',firstTo:5,entryCents,platformPreference:'both',visibility:'public',spectatorVisible:'1'});assert.ok(r.match,JSON.stringify(r));return r.match;};
  const low=mk(b,50,'EU'),high=mk(c,500,'NA'),mid=mk(d,100,'EU');
  const order=(page,ids)=>ids.map(id=>page.indexOf('/matches/'+id+'"'));
  const newest=v9html.matchesPage(db,a,'',{});
  const [n1,n2,n3]=order(newest,[mid.id,high.id,low.id]);
  assert.ok(n1>0&&n1<n2&&n2<n3,'newest first by default');
  const [h1,h2,h3]=order(v9html.matchesPage(db,a,'',{sort:'high'}),[high.id,mid.id,low.id]);
  assert.ok(h1>0&&h1<h2&&h2<h3,'Sort: Highest entry');
  const [l1,l2,l3]=order(v9html.matchesPage(db,a,'',{sort:'low'}),[low.id,mid.id,high.id]);
  assert.ok(l1>0&&l1<l2&&l2<l3,'Sort: Lowest entry');
  const eu=v9html.matchesPage(db,a,'',{region:'EU',sort:'high'});
  assert.ok(!eu.includes('/matches/'+high.id+'"')&&eu.includes('/matches/'+low.id+'"'),'region button filters');
  assert.ok(/<a class="lm-pill on" href="[^"]*region=EU[^"]*">EU<\/a>/.test(eu),'the chosen region button is lit');
  assert.ok(/href="\/matches\?tab=available&amp;game=&amp;mode=&amp;region=NA&amp;platform=&amp;entry=&amp;sort=high"|href="\/matches\?tab=available&game=&mode=&region=NA&platform=&entry=&sort=high"/.test(eu),'another region button keeps the Sort choice');
  assert.ok(/<select name="sort" aria-label="Sort" data-autosubmit>/.test(eu)&&/<option value="high" selected>Sort: Highest entry<\/option>/.test(eu),'Sort is a drop-down that applies at once');
  assert.ok(/<input type="hidden" name="region" value="EU">/.test(eu),'the drop-downs keep the region');
  assert.ok(/class="lm-badge">PC \+ Mobile</.test(newest)&&/class="lm-game"/.test(newest)&&/First to 5/.test(newest),'cards: platform badge, Roblox icon, First to');
  assert.ok(newest.includes('class="lm-bottom'),'recent opponents and last 5 sit together at the bottom');
  _test.refund(db,low,'cleanup');_test.refund(db,high,'cleanup');_test.refund(db,mid,'cleanup');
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
  appendLedger(db, { legacySeed: true, userId:'usr_3',amountCents:-100,type:'match_lock',matchId:m.id,note:'Entry locked'});
  appendLedger(db, { legacySeed: true, userId:'usr_2',amountCents:-100,type:'match_lock',matchId:m.id,note:'Entry locked on Ready'});
  appendLedger(db, { legacySeed: true, userId:'usr_4',amountCents:-100,type:'match_lock',matchId:m.id,note:'Entry locked on Ready'});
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
  appendLedger(db, { legacySeed: true, userId:'usr_3',amountCents:-50,type:'match_lock',matchId:m.id,note:'Entry locked'});
  assert.equal(_test.settle(db,m,'usr_1','players','1v1 fee test'),true);
  assert.equal(m.feeCents,10,'10% of a 1.00 Token pool is 0.10 Token');
  assert.equal(m.prizeCents,90,'winner receives 0.90 Token from two 0.5 entries');
})();

(function testPersonalEntryLimitRemoved() {
  // Match preferences were removed (owner decision): an old saved personal maximum no longer
  // blocks anyone, and only the platform maximum applies.
  const db=seed(),a=db.users.find(u=>u.id==='usr_1'),mate=db.users.find(u=>u.id==='usr_2');
  mate.maxEntryCents=75;
  const allowed=_test.createMatch(db,a,{mode:'2v2',region:'EU',ruleset:'Standard',firstTo:5,entryCents:100,platformPreference:'both',visibility:'public',spectatorVisible:'1',rosterChoice:'team_a|usr_2'});
  assert.ok(allowed.match, allowed.error);
})();

(function testRematchAndDoubleOffers() {
  const db=seed(),a=db.users.find(u=>u.id==='usr_1'),b=db.users.find(u=>u.id==='usr_3');
  const created=_test.createMatch(db,a,{mode:'1v1',region:'EU',ruleset:'Standard',firstTo:5,entryCents:100,platformPreference:'both',visibility:'public',spectatorVisible:'1'});
  assert.ok(created.match);
  const old=created.match;
  old.joinerId=b.id;old.joinerPlayerIds=[b.id];old.status='active';
  appendLedger(db, { legacySeed: true, userId:b.id,amountCents:-100,type:'match_lock',matchId:old.id,note:'Entry locked'});
  assert.equal(_test.settle(db,old,a.id,'players','Offer smoke result'),true);

  const offered=_test.createMatchOffer(db,old,a,'double');
  assert.ok(offered.offer);
  assert.equal(offered.offer.status,'pending');
  assert.equal(offered.offer.entryCents,200);
  assert.equal(offered.offer.toUserId,b.id);

  const accepted=_test.acceptMatchOffer(db,offered.offer,b);
  assert.ok(accepted.match);
  assert.equal(offered.offer.status,'accepted');
  assert.equal(accepted.match.source,'double');
  assert.equal(accepted.match.doubleStake,true);
  assert.equal(accepted.match.entryCents,200);
  assert.equal(accepted.match.status,'ready');
  assert.equal(accepted.match.rematchOf,old.id);
  assert.ok(userLockedBalance(db,a.id)>=200);
  assert.ok(userLockedBalance(db,b.id)>=200);
})();

// Rematch / Double: every player picks within 2 minutes; no offer is sent. Double doubles the
// entry of the match it follows, so it keeps doubling.
(function testRematchDoubleVotes() {
  const db=seed(),a=db.users.find(u=>u.id==='usr_1'),b=db.users.find(u=>u.id==='usr_3');
  const play=(entry)=>{
    const created=_test.createMatch(db,a,{mode:'1v1',region:'EU',ruleset:'Standard',firstTo:5,entryCents:entry,platformPreference:'both',visibility:'public',spectatorVisible:'1'});
    assert.ok(created.match,created.error);
    const m=created.match;m.joinerId=b.id;m.joinerPlayerIds=[b.id];m.status='active';
    appendLedger(db, { legacySeed: true, userId:b.id,amountCents:-entry,type:'match_lock',matchId:m.id,note:'Entry locked'});
    assert.equal(_test.settle(db,m,a.id,'players','Vote smoke result'),true);
    return m;
  };
  const old=play(100);
  const offersBefore=(db.matchOffers||[]).length,notesBefore=(db.notifications||[]).length;
  const first=_test.voteNextMatch(db,old,a,'double');
  assert.ok(!first.error&&!first.match,'one vote does not start anything');
  assert.deepEqual(old.nextVotes.double,[a.id]);
  assert.equal((db.matchOffers||[]).length,offersBefore,'no offer is created');
  assert.equal((db.notifications||[]).length,notesBefore,'nobody is sent an offer');
  // Switching: a player has one pick at a time.
  _test.voteNextMatch(db,old,a,'rematch');
  assert.deepEqual(old.nextVotes.double,[]);assert.deepEqual(old.nextVotes.rematch,[a.id]);
  _test.voteNextMatch(db,old,a,'double');
  // Someone outside the match cannot vote.
  const outsider=db.users.find(u=>u.id==='usr_2');
  assert.ok(_test.voteNextMatch(db,old,outsider,'double').error);
  const second=_test.voteNextMatch(db,old,b,'double');
  assert.ok(second.match&&second.created,'the last vote starts the Double');
  assert.equal(second.match.entryCents,200);assert.equal(second.match.doubleStake,true);assert.equal(second.match.status,'ready');
  assert.equal(old.nextMatchId,second.match.id);
  assert.ok(_test.voteNextMatch(db,old,a,'rematch').already,'only one follow-up match per match');
  // Double of a Double: 200 -> 400.
  const nm=second.match;nm.status='active';
  assert.equal(_test.settle(db,nm,b.id,'players','Double result'),true);
  _test.voteNextMatch(db,nm,a,'double');
  const third=_test.voteNextMatch(db,nm,b,'double');
  assert.ok(third.match);assert.equal(third.match.entryCents,400,'Double keeps doubling');
  _test.refund(db,third.match,'Smoke: clear the open match');
  // Closed after 2 minutes.
  const late=play(100);
  late.settledAt=new Date(Date.now()-_test.NEXT_MATCH_WINDOW_MS-1).toISOString();
  assert.match(_test.voteNextMatch(db,late,a,'rematch').error||'',/2 minutes/);
  // Not enough Tokens for the Double: refused, nothing changes.
  const poor=play(100);
  const bal=require('../lib/store').userBalance(db,b.id);
  appendLedger(db, { legacySeed: true, userId:b.id,amountCents:-(bal-150),type:'test_debit',note:'Smoke: leave 1.5 Tokens'});
  assert.match(_test.voteNextMatch(db,poor,b,'double').error||'',/available/);
  assert.ok(!poor.nextVotes||!(poor.nextVotes.double||[]).includes(b.id));
})();

// Tickets link to their own Discord room, and an unclaimed ticket can be cancelled by its player.
(function testTicketDiscordLinkAndCancel() {
  const db=seed(),a=db.users.find(u=>u.id==='usr_1');a.discordId='100000000000000001';
  const prev=process.env.DISCORD_GUILD_ID;process.env.DISCORD_GUILD_ID='900000000000000001';
  const r={id:'sup_aa11',userId:a.id,category:'other',categoryLabel:'Other',status:'open',messages:[],createdAt:new Date().toISOString(),discordChannelId:'800000000000000123'};
  db.supportRequests.push(r);
  let out=v9html.supportThreadPage(db,a,r,'');
  assert.ok(out.includes('href="https://discord.com/channels/900000000000000001/800000000000000123"'),'the ticket opens its Discord room');
  assert.ok(out.includes('/support/sup_aa11/cancel'),'an unclaimed ticket can be cancelled');
  r.claimedByDiscordId='200000000000000002';
  out=v9html.supportThreadPage(db,a,r,'');
  assert.ok(!out.includes('/support/sup_aa11/cancel'),'a claimed ticket cannot be cancelled');
  r.discordChannelId=null;
  assert.ok(!v9html.supportThreadPage(db,a,r,'').includes('discord.com/channels/'),'no link before the room exists');
  if(prev===undefined)delete process.env.DISCORD_GUILD_ID;else process.env.DISCORD_GUILD_ID=prev;
})();

// Hidden opponents stay hidden after a rename to the Roblox username: events written with the
// old name are masked too.
(function testHiddenOpponentOldNames() {
  const identity=require('../lib/identity');
  const db={settings:{},users:[{id:'u1',username:'VortexRBX',previousUsernames:[{username:'Vortex'}]},{id:'u2',username:'Nyx'}]};
  const m={creatorId:'u1',creatorPlayerIds:['u1'],joinerId:'u2',joinerPlayerIds:['u2'],status:'ready'};
  const out=identity.maskText(db,m,{id:'u2'},'@Vortex is ready. @VortexRBX joined.');
  assert.ok(!/Vortex/.test(out),'old and new names of a hidden opponent are masked: '+out);
  m.startedAt=new Date().toISOString();
  assert.match(identity.maskText(db,m,{id:'u2'},'@Vortex is ready.'),/@Vortex/,'names show once the match started');
})();

// Tickets nobody claims close by themselves after 30 minutes.
(function testUnclaimedTicketsClose() {
  const { expireUnclaimedTickets }=require('../lib/v9');
  const db=seed(),ago=(min)=>new Date(Date.now()-min*60000).toISOString();
  const mk=(id,extra)=>{const r={id,userId:'usr_1',category:'other',status:'open',messages:[],createdAt:ago(31),claimedByDiscordId:null,discordStateVersion:0,...extra};db.supportRequests.push(r);return r;};
  const old=mk('sup_e1',{}),fresh=mk('sup_e2',{createdAt:ago(10)}),claimed=mk('sup_e3',{claimedByDiscordId:'200000000000000002'}),reopened=mk('sup_e4',{claimClockAt:ago(5)}),escalated=mk('sup_e5',{status:'escalated'});
  assert.equal(expireUnclaimedTickets(db),true);
  assert.equal(old.status,'resolved');assert.equal(old.resolutionCategory,'Not claimed in time');assert.equal(old.discordStateVersion,1,'the bot is told to close the room');
  assert.ok(db.notifications.some(n=>n.userId==='usr_1'&&/30 minutes/.test(n.body||n.message||n.text||JSON.stringify(n))),'the player is told why');
  for(const r of [fresh,claimed,reopened,escalated])assert.notEqual(r.status,'resolved',r.id+' must stay open');
  assert.equal(expireUnclaimedTickets(db),false,'nothing else to close');
})();

// Ticket queue rooms by category, and on hold stops the 30-minute timer.
(function testTicketQueueGroups() {
  const support=require('../lib/support');
  for(const c of ['not_marking','cheating','match_issue','rules'])assert.equal(support.ticketGroup(c),'matchmaking',c);
  assert.equal(support.ticketGroup('tournament'),'tournament');
  for(const c of ['bugs','payment','general','account'])assert.equal(support.ticketGroup(c),'system',c);
  const r={status:'open',createdAt:new Date(Date.now()-40*60000).toISOString()};
  assert.ok(support.unclaimedClosesAt(r)>0);
  r.onHoldAt=new Date().toISOString();
  assert.equal(support.unclaimedClosesAt(r),0,'a ticket on hold does not close by itself');
  const { expireUnclaimedTickets }=require('../lib/v9');
  const db=seed();r.id='sup_hold1';r.userId='usr_1';r.messages=[];db.supportRequests.push(r);
  assert.equal(expireUnclaimedTickets(db),false);assert.equal(r.status,'open');
})();

// Opponents stay hidden until the match starts in every kind of match.
(function testHiddenInEveryMatchType() {
  const identity=require('../lib/identity');
  const db={settings:{}};
  for(const extra of [{},{challenge:true,invitedUserId:'u2'},{rematchOf:'mat_x',source:'double'},{tournamentId:'trn_x',source:'tournament'}]){
    const m={creatorId:'u1',creatorPlayerIds:['u1'],joinerId:'u2',joinerPlayerIds:['u2'],status:'ready',...extra};
    assert.equal(identity.hiddenMatch(db,m),true,'hidden before the start: '+JSON.stringify(extra));
    m.startedAt=new Date().toISOString();
    assert.equal(identity.hiddenMatch(db,m),false,'shown once started');
  }
})();

// Teammate cover: the captain pays the teammate's entry; the teammate Readies for free; the
// prize follows what each player put in, and a cancel gives the captain both entries back.
(function testTeammateCover() {
  const mk=()=>{const db=seed(),a=db.users.find(u=>u.id==='usr_1');
    const m=_test.createMatch(db,a,{mode:'2v2',region:'EU',ruleset:'Standard',firstTo:5,entryCents:100,platformPreference:'both',visibility:'public',spectatorVisible:'1',rosterChoice:'team_a|usr_2'}).match;
    return {db,a,m};};
  {
    const {db,a,m}=mk();
    const b=db.users.find(u=>u.id==='usr_2'),c=db.users.find(u=>u.id==='usr_3');
    assert.ok(_test.coverTeammate(db,m,b,'usr_1').error,'only the captain can cover');
    assert.ok(_test.coverTeammate(db,m,c,'usr_2').error,'nobody outside the team can cover');
    const before=userBalance(db,'usr_1'),mateBefore=userBalance(db,'usr_2');
    assert.ok(_test.coverTeammate(db,m,a,'usr_2').ok);
    assert.equal(userBalance(db,'usr_1'),before-100,'captain pays the second entry');
    assert.equal(userBalance(db,'usr_2'),mateBefore,'teammate pays nothing');
    assert.ok(_test.coverTeammate(db,m,a,'usr_2').error,'cannot cover twice');
    assert.equal(_test.expectedEntry(m,'usr_1'),200);assert.equal(_test.expectedEntry(m,'usr_2'),0);
    // Opponents join and pay normally; the covered teammate's Ready is free.
    m.joinerId='usr_3';m.joinerPlayerIds=['usr_3','usr_4'];m.joinerTeamId='team_b';m.status='active';
    appendLedger(db, { legacySeed: true, userId:'usr_3',amountCents:-100,type:'match_lock',matchId:m.id,note:'Entry locked'});
    appendLedger(db, { legacySeed: true, userId:'usr_4',amountCents:-100,type:'match_lock',matchId:m.id,note:'Entry locked on Ready'});
    assert.equal(_test.settle(db,m,'usr_1','players','Cover smoke'),true);
    assert.equal(m.prizeCents,360);
    assert.equal(m.winnerPayouts.find(x=>x.userId==='usr_1').amountCents,360,'the captain who covered gets the whole team prize');
    assert.equal(m.winnerPayouts.find(x=>x.userId==='usr_2').amountCents,0);
    assert.equal(userBalance(db,'usr_1'),before-100+360-100+100,'captain: paid 2 entries, got 3.6 Tokens');
    assert.equal(userBalance(db,'usr_2'),mateBefore,'covered teammate neither pays nor gets paid');
  }
  {
    const {db,a,m}=mk();
    const before=userBalance(db,'usr_1');
    _test.coverTeammate(db,m,a,'usr_2');
    _test.refund(db,m,'Smoke: cancelled');
    assert.equal(userBalance(db,'usr_1'),before+100,'a cancel returns both entries to the captain (own entry was already locked at create)');
  }
})();

// Cover is chosen when creating or joining a 2v2: a teammate without Tokens can still play when
// the captain covers; Split needs both players to have the entry.
(function testCoverAtCreateAndJoin() {
  const db=seed(),a=db.users.find(u=>u.id==='usr_1');
  appendLedger(db, { legacySeed: true, userId:'usr_2',amountCents:-userBalance(db,'usr_2'),type:'test_debit',note:'Smoke: teammate has nothing'});
  const base={mode:'2v2',region:'EU',ruleset:'Standard',firstTo:5,entryCents:100,platformPreference:'both',visibility:'public',spectatorVisible:'1',rosterChoice:'team_a|usr_2'};
  const split=_test.createMatch(db,a,{...base,teammateEntry:'split'});
  assert.match(split.error||'',/Choose Cover/,'split needs the teammate to have the entry');
  const before=userBalance(db,'usr_1');
  const made=_test.createMatch(db,a,{...base,teammateEntry:'cover'});
  assert.ok(made.match,made.error);
  assert.equal(made.match.coveredBy.usr_2,'usr_1');
  assert.equal(userBalance(db,'usr_1'),before-200,'captain pays both entries at create');
  assert.equal(userBalance(db,'usr_2'),0);
  // Too little for two entries: refused, nothing taken.
  const poor=db.users.find(u=>u.id==='usr_3');
  appendLedger(db, { legacySeed: true, userId:'usr_3',amountCents:-(userBalance(db,'usr_3')-150),type:'test_debit',note:'Smoke: 1.5 Tokens left'});
  const tooPoor=_test.createMatch(db,poor,{...base,rosterChoice:'team_b|usr_4',teammateEntry:'cover'});
  assert.match(tooPoor.error||'',/both entries/);
  assert.equal(userBalance(db,'usr_3'),150);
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


(function testCriticalPagesRenderWithMatchData() {
  const db=seed();
  const owner=db.users[0], opponent=db.users[2];
  owner.isAdmin=true;
  owner.onboarding={completedAt:new Date().toISOString(),platform:'both',region:'EU'};
  owner.notificationPreferences={matches:true,support:true,teams:true,referrals:true,tournaments:true,announcements:true};
  owner.connections={discord:{connected:true,username:'Alpha',id:owner.discordId},roblox:{connected:false},twitch:{connected:false},x:{connected:false}};
  owner.streamerMode={enabled:false,hideBalance:true,hideEarnings:true,hideUsername:false,hideMatchDetails:false};
  db.sessions.push({id:'ses_smoke',token:'smoke',userId:owner.id,ip:'127.0.0.1',userAgent:'Smoke Browser',createdAt:new Date().toISOString(),lastSeenAt:new Date().toISOString()});

  const created=_test.createMatch(db,owner,{
    mode:'1v1',region:'EU',ruleset:'Standard',firstTo:5,entryCents:100,
    platformPreference:'both',visibility:'public',spectatorVisible:'1'
  });
  assert.ok(created.match);
  created.match.joinerId=opponent.id;
  created.match.joinerPlayerIds=[opponent.id];
  created.match.status='active';

  const pages=[
    ['dashboard',()=>html.dashboardPage(db,owner,'')],
    ['matches',()=>v9html.matchesPage(db,owner,'',{})],
    ['create match',()=>v9html.createMatchPage(db,owner,'',null)],
    ['profile',()=>v9html.profilePage(db,owner,owner,'')],
    ['settings',()=>v9html.settingsPage(db,owner,'')],
    ['streamer',()=>v9html.streamerSettingsPage(db,owner,'')],
    ['wallet',()=>v9html.walletPage(db,owner,'','all')],
    ['leaderboard',()=>html.leaderboardPage(db,owner,'earned')],
    ['admin',()=>adminhtml.overviewPage(db,owner,'')],
    ['admin players',()=>adminhtml.playersPage(db,owner,'',{})],
    ['admin support',()=>adminhtml.supportQueuePage(db,owner,'',{})],
    ['admin tournaments',()=>adminhtml.tournamentsAdminPage(db,owner,'')],
    ['tournaments',()=>html.tournamentsPage(db,owner,'',{})],
    ['support',()=>html.supportPage(db,owner,'','','')]
  ];
  for(const [name,render] of pages){
    const output=render();
    assert.equal(typeof output,'string',name+' should return HTML');
    assert.ok(output.includes('<!doctype html>'),name+' should render a full page');
    assert.ok(!output.includes('undefined is not defined'),name+' should not expose a missing helper');
  }

  const dashboard=html.dashboardPage(db,owner,'');
  assert.ok(!dashboard.includes('href="/players">Players</a>'),'Players must not appear in primary navigation');
  assert.ok(dashboard.includes('id="globalPlayerSearch"'),'topbar player search should be present');
  assert.ok(dashboard.includes('pf-token-icon'),'PF Token mark should be used in the authenticated shell');
})();


(function testPiece4TwoPlayerTeams() {
  const db=seed();
  assert.equal(db.teams[0].maxMembers,2,'normalized teams must have a two-player capacity');
  assert.equal(db.teams[1].maxMembers,2,'all persistent teams are 2v2 rosters');

  const member=db.users.find(u=>u.id==='usr_2');
  const roster=_test.resolveRosterChoice(db,member,'team_a|usr_1');
  assert.ok(!roster.error,'either member of a complete two-player team may captain 2v2');
  assert.equal(roster.teammate.id,'usr_1');

  const legacy=normalizeDb({
    ...defaultDb(),
    users:[user('usr_1','A'),user('usr_2','B'),user('usr_3','C')],
    teams:[{id:'team_legacy',name:'Legacy',ownerId:'usr_1',memberIds:['usr_1','usr_2','usr_3'],roles:{usr_1:'owner'},activity:[],maxMembers:5}],
    teamInvites:[{id:'tinv_legacy',teamId:'team_legacy',invitedUserId:'usr_3',invitedByUserId:'usr_1',status:'pending',createdAt:new Date().toISOString()}]
  });
  assert.equal(legacy.teams[0].maxMembers,2,'legacy team capacity is migrated to two');
  assert.equal(legacy.teams[0].memberIds.length,3,'normalization must not silently delete legacy members');
})();

(function testPiece4MatchWorkspaceAndPostMatchActions() {
  const db=seed(),a=db.users.find(u=>u.id==='usr_1'),b=db.users.find(u=>u.id==='usr_3');
  const created=_test.createMatch(db,a,{mode:'1v1',region:'EU',ruleset:'Standard',firstTo:5,entryCents:100,platformPreference:'both',visibility:'public',spectatorVisible:'1'});
  assert.ok(created.match);
  const m=created.match;
  m.joinerId=b.id;m.joinerPlayerIds=[b.id];m.status='active';
  appendLedger(db, { legacySeed: true, userId:b.id,amountCents:-100,type:'match_lock',matchId:m.id,note:'Entry locked'});
  assert.equal(_test.settle(db,m,a.id,'players','Piece 4 settled result'),true);

  const output=v9html.matchPage(db,a,m,'');
  assert.ok(output.includes('class="mr-grid"'),'match page has the match on the left and the chat on the right');
  assert.ok(output.includes('class="mr-details"'),'match details are a strip of tiles at the top');
  assert.ok(output.includes('id="match-controls"')&&!output.includes('WHAT TO DO NOW')&&output.includes('class="mr-progress'),'the match room explains the next step and shows progress');
  assert.ok(output.indexOf('class="mr-progress') < output.indexOf('id="match-controls"'),'progress line comes before what to do now');
  assert.ok(output.indexOf('class="mr-main"') < output.indexOf('class="panel mr-chat"'),'chat has its own column after the main content');
  assert.ok(output.includes('Victory')&&output.includes('Defeat'),'team cards show Victory and Defeat');
  assert.ok(output.includes('class="rules-tabs"')&&output.includes('data-tab="game"')&&output.includes('data-tab="general"'),'rules panel has a game tab and a General tab');
  // Owner's picture (October 2026, choices R5/R8): host server and folded rules in a right column
  // that comes first in the page, so on phones Join Server shows before the teams.
  assert.ok(output.includes('mr-fit')&&output.includes('<aside class="mr-side">')&&output.includes('class="mr-fold mr-rules-fold"')&&!output.includes('class="panel mr-dock"'),'host server and folded rules sit in the right column');
  assert.ok(output.indexOf('<aside class="mr-side">')<output.indexOf('class="mr-progress')&&output.indexOf('class="mr-progress')<output.indexOf('class="mr-teams"'),'right column, then the steps, then the teams');
  // Call staff: reasons are cards, not a native drop-down
  // Call staff is only there while the match is being played.
  assert.ok(!output.includes('id="callStaffDialog"'),'no Call staff after the match ended');
  const liveOutput=v9html.matchPage(db,a,{...m,status:'active',startedAt:new Date().toISOString(),staffCall:null,staffCallUsedBy:[]},'');
  assert.ok(liveOutput.includes('id="callStaffDialog"')&&liveOutput.includes('class="mr-reasons"')&&!/<select name="reason"/.test(liveOutput),'Call staff lists the reasons as cards');
  assert.equal((liveOutput.match(/class="mr-reason"/g)||[]).length,7,'all seven Call staff reasons are shown');
  assert.ok(!/Standard rules|>Ruleset</.test(output),'no ruleset in the match room');
  assert.ok(output.includes('VICTORY'),'winner should get an explicit victory result');
  assert.ok(/Rematch <span class="next-count">0\/2<\/span>/.test(output),'settled player has Rematch with a 0/2 counter');
  assert.ok(/Double · [^<]*<span class="next-count">0\/2<\/span>/.test(output),'settled player has Double with a 0/2 counter');
  assert.ok(!output.includes('Double the stakes?')&&!output.includes('/offer"'),'no offer is sent any more');
  assert.ok(output.indexOf('class="mr-teams"')<output.indexOf('id="match-controls"'),'what to do now sits under the team cards');
  assert.ok(output.indexOf('class="mr-board"')<output.indexOf('class="mr-bar" id="match-controls"'),'the buttons come last');
  // R11: something that needs this viewer (the result here) takes the VS spot between the teams.
  assert.ok(/class="mr-team creator[^"]*"[\s\S]*class="mr-vs mr-mid"[\s\S]*class="mr-team joiner[\s\S]*class="panel mr-status mr-note card"/.test(output),'a small VS sits between the teams and the result card sits under them');
  // R3: eight tiles, Share copies the link and Support is red; R12: Match Evidence Submit opens the chat upload.
  assert.ok(/<small>SHARE<\/small><b>Copy Link<\/b>/.test(output)&&/class="mr-tile staff"[^>]*href="\/support\?match=/.test(output),'Share and Support tiles (Support opens a ticket once Call staff is not available)');
  assert.ok(/class="mr-bar" id="match-controls"[\s\S]*Rematch <span class="next-count">/.test(output),'Rematch and Double are in the action bar');
  assert.ok(!output.includes('class="match-state'),'the status pill left the header');
  assert.ok(/class="mr-bar"[\s\S]*Vote cancel/.test(liveOutput)&&/class="mr-tile staff" type="button" data-open-dialog="callStaffDialog"/.test(liveOutput)&&!(()=>{const at=liveOutput.indexOf('id="match-controls"');return liveOutput.slice(at,liveOutput.indexOf('</section>',at)).includes('Call staff')})(),'a live match has Vote cancel in the buttons and Call staff as the red Support tile');
  assert.ok(/<label class="mr-evidence-btn" for="mrEvidenceFiles"/.test(liveOutput)&&/<input type="file" id="mrEvidenceFiles"/.test(liveOutput),'Match Evidence Submit opens the chat upload');
  {
    // Waiting for an opponent: no big box; the countdown and Cancel are in the bar; the tip stays.
    const w=_test.createMatch(db,a,{mode:'1v1',region:'EU',ruleset:'Standard',firstTo:5,entryCents:100,platformPreference:'both',visibility:'public',spectatorVisible:'1'}).match;
    assert.ok(w,'waiting match created');
    const page=v9html.matchPage(db,a,w,'');
    assert.ok(!/Your match is listed|come back automatically|WAITING FOR AN OPPONENT/i.test(page.replace(/Waiting for opponent/g,'')),'no big waiting box or explanation');
    assert.ok(/class="mr-bar" id="match-controls"[\s\S]*Waiting for opponent · closes in <span class="countdown"[\s\S]*>Cancel match</.test(page),'countdown and Cancel match are in the action bar');
    assert.ok(page.indexOf('pf-record-match')>0&&page.indexOf('pf-record-match')<page.indexOf('class="mr-teams"')&&page.indexOf('class="mr-details"')<page.indexOf('pf-record-match'),'the recording tip is a strip under the info chips');
    assert.ok(/<li class=" current "><span><svg[^]*?<\/svg><\/span><b>Waiting for opponent<\/b>/.test(page),'timeline step 1 says Waiting for opponent, with an icon');
    assert.ok(/<div class="mr-seat-line">[^]*?Waiting for opponent…/.test(page)&&!page.includes('match-open-seat'),'the open seat is one thin line');
    assert.ok(/class="mr-result host"/.test(page)&&/class="mr-result looking"/.test(page),'Host and Looking for player tags on the team cards');
    const other=v9html.matchPage(db,b,w,'');
    assert.ok(!/>Cancel match</.test(other)&&/form="matchJoinForm"/.test(other),'another player sees Join, never Cancel');
    _test.refund(db,w,'cleanup');
  }

  const loserOutput=v9html.matchPage(db,b,m,'');
  assert.ok(loserOutput.includes('DEFEAT'),'loser should get an explicit defeat result');
  assert.ok(loserOutput.includes('next-count">0/2<'),'losing player also has Rematch and Double');
  // After 2 minutes the buttons are gone.
  m.settledAt=new Date(Date.now()-_test.NEXT_MATCH_WINDOW_MS-1000).toISOString();
  assert.ok(!v9html.matchPage(db,a,m,'').includes('next-count'),'Rematch and Double close after 2 minutes');
})();

(function testPiece4TeamPagesExplainTwoPlayerLimit() {
  const db=seed(),owner=db.users[0];
  const createHtml=html.createTeamPage(db,owner,'');
  const teamsHtml=html.teamsPage(db,owner,'');
  assert.ok(createHtml.includes('2 players maximum'),'Create Team must explain the 2-player limit');
  assert.ok(teamsHtml.includes('2V2 ROSTERS'),'Teams page should describe teams as 2v2 rosters');
  assert.ok(!createHtml.includes('Up to 5 members'),'legacy five-member copy must be gone');
})();


(function testOpenPublicMatchesExpireAndRefund() {
  const db=seed(),a=db.users.find(u=>u.id==='usr_1');
  db.settings.openMatchExpiryMinutes=30;
  const before=userBalance(db,'usr_1');
  const created=_test.createMatch(db,a,{mode:'1v1',region:'EU',ruleset:'Standard',firstTo:5,entryCents:100,platformPreference:'both',visibility:'public',spectatorVisible:'1'});
  assert.ok(created.match.openExpiresAt,'public matches get an expiry time');
  assert.equal(userBalance(db,'usr_1'),before-100);
  const { applyDeadlines }=require('../lib/v9');
  assert.equal(applyDeadlines(db,created.match),false,'nothing happens before the expiry');
  created.match.openExpiresAt=new Date(Date.now()-1000).toISOString();
  assert.equal(applyDeadlines(db,created.match),true);
  assert.equal(created.match.status,'cancelled','an open match nobody joined is cancelled');
  assert.equal(userBalance(db,'usr_1'),before,'and the creator gets the entry back');
  const legacy=_test.createMatch(db,a,{mode:'1v1',region:'EU',ruleset:'Standard',firstTo:5,entryCents:100,platformPreference:'both',visibility:'public',spectatorVisible:'1'});
  delete legacy.match.openExpiresAt;legacy.match.createdAt=new Date(Date.now()-31*60000).toISOString();
  assert.ok(_test.openMatchExpiryMs(db,legacy.match)<Date.now(),'older matches without the field expire from their creation time');
})();

(function testSameNetworkGuard() {
  const db=seed();
  db.users[0].lastIp='203.0.113.5';db.users[2].lastIp='203.0.113.5';db.users[1].lastIp='203.0.113.9';
  assert.ok(_test.sharedNetworkConflict(db,['usr_1'],['usr_3']),'same current connection on both sides is blocked');
  assert.equal(_test.sharedNetworkConflict(db,['usr_1'],['usr_2']),null,'different connections are fine');
  db.users[2].allowSharedNetwork=true;
  assert.equal(_test.sharedNetworkConflict(db,['usr_1'],['usr_3']),null,'staff can exempt a player');
  db.users[2].allowSharedNetwork=false;db.settings.blockSameNetworkMatches=false;
  assert.equal(_test.sharedNetworkConflict(db,['usr_1'],['usr_3']),null,'the platform switch turns the check off');
})();


(function testPiece9LockerStartsWithNewbieOnly() {
  const db=defaultDb();
  db.users=[{id:'usr_fresh',username:'Fresh',discordId:'1'},{id:'usr_old',username:'Old',discordId:'2',ownedTitles:['competitor','rookie'],ownedBorders:['none','steel'],profileCosmetics:{title:'competitor',border:'steel'}},{id:'usr_boss',username:'Boss',discordId:'3',isAdmin:true,ownedTitles:['competitor','challenger','veteran'],ownedBorders:['none','cyan','gold'],achievements:[{id:'ten_wins'}]}];
  normalizeDb(db);
  const [fresh,old,boss]=db.users;
  assert.deepEqual(fresh.ownedTitles,['newbie'],'new players only have the Newbie title');
  assert.deepEqual(fresh.ownedBorders,[],'new players have no borders');
  assert.equal(fresh.profileCosmetics.title,'newbie');
  assert.deepEqual(old.ownedTitles,['newbie','rookie'],'bought titles stay, the old free title goes');
  assert.equal(old.profileCosmetics.title,'newbie','wearing the removed free title falls back to Newbie');
  assert.deepEqual(old.ownedBorders,['steel'],'bought borders stay');
  assert.equal(old.profileCosmetics.border,'steel');
  const shopItems=require('../lib/shop').ITEMS;
  for(const item of shopItems){const field={avatar:'ownedAvatars',title:'ownedTitles',border:'ownedBorders',background:'ownedBackgrounds'}[item.type];assert.ok(boss[field].includes(item.id),'the owner owns every Shop item: '+item.id);}
  assert.ok(['challenger','veteran','champion','elite'].every(t=>boss.ownedTitles.includes(t))&&['cyan','scarlet','gold','diamond'].every(b=>boss.ownedBorders.includes(b)),'the owner owns every title and border');
})();
(function testPiece10OneMatchLimitAndVip() {
  const db=seed(),[a,b]=db.users;
  const first=_test.createMatch(db,a,{mode:'1v1',region:'EU',ruleset:'Standard',firstTo:5,entryCents:100});
  assert.ok(first.match,first.error);
  const second=_test.createMatch(db,a,{mode:'1v1',region:'EU',ruleset:'Standard',firstTo:5,entryCents:100});
  assert.ok(second.limit&&/unfinished match/i.test(second.error),'a player without VIP can only have one unfinished match');
  assert.equal(second.limit.match.id,first.match.id,'the pop-up links to the match they already have');
  a.vipUntil=new Date(Date.now()+86400000).toISOString();
  assert.ok(_test.createMatch(db,a,{mode:'1v1',region:'EU',ruleset:'Standard',firstTo:5,entryCents:100}).match,'VIP players can have more matches at once');
  first.match.status='settled';
  assert.ok(_test.createMatch(db,b,{mode:'1v1',region:'EU',ruleset:'Standard',firstTo:'3+2',entryCents:100}).match.firstToLabel==='3+2','3+2 is a First to choice');
  assert.match(_test.createMatch(db,b,{mode:'1v1',region:'EU',ruleset:'Standard',firstTo:'9+3',entryCents:100}).error||'',/First to|unfinished/,'only listed First to choices are allowed');
})();

(function testPiece10WinByScores() {
  const score=require('../lib/score'),m={firstTo:3,firstToLabel:'3+2'};
  for(const [a,b] of [[3,0],[3,1],[4,2],[5,3],[9,7]])assert.equal(score.checkScore(m,a,b),'',a+'-'+b+' ends a first to 3, win by 2');
  for(const [a,b] of [[3,2],[4,1],[4,3],[6,3],[2,0]])assert.ok(score.checkScore(m,a,b),a+'-'+b+' is not a finished 3+2 match');
  assert.equal(score.checkScore({firstTo:5},5,4),'');
  assert.ok(score.checkScore({firstTo:5},6,4),'a normal first to 5 never goes past 5');
  assert.equal(score.describe(m),'First to 3, win by 2');
})();

(function testPiece10HiddenOpponentAndStickers() {
  const db=seed(),[a,b,c]=db.users,identity=require('../lib/identity'),shop=require('../lib/shop');
  const m=_test.createMatch(db,a,{mode:'1v1',region:'EU',ruleset:'Standard',firstTo:5,entryCents:100}).match;
  m.joinerId=b.id;m.joinerPlayerIds=[b.id];m.status='ready';
  assert.ok(identity.isHidden(db,m,a,b.id)&&identity.isHidden(db,m,b,a.id),'both players are hidden from each other before the start');
  assert.ok(identity.isHidden(db,m,c,a.id),'spectators cannot see names either');
  assert.equal(identity.maskText(db,m,a,'@Bravo is ready.'),'@Opponent is ready.');
  const page=v9html.matchPage(db,a,m,'');
  assert.ok(!page.includes('Bravo'),'the match room never prints the hidden name');
  // Chat faces (review, October 2026): keyed like /live, so the hidden player's real ID is not in
  // the page, and a player who joined and left before the start shows "?", never their initials.
  assert.ok(!page.includes('"'+b.id+'"'),'the chat faces never carry a hidden player\'s real ID');
  m.formerJoinerIds=[c.id];m.chat=[{id:'mch_left',userId:c.id,content:'hi',createdAt:new Date().toISOString()}];
  const withLeaver=v9html.matchPage(db,a,m,'');
  assert.ok(!/<span class="avatar sm"><span>CH<\/span>/.test(withLeaver)&&/match-chat-message[^"]*"><span class="avatar sm mr-hidden-avatar"><span>\?<\/span><\/span><b>Opponent/.test(withLeaver),'a player who left before the start is "?" in the chat, not their initials');
  m.formerJoinerIds=[];m.chat=[];
  m.startedAt=new Date().toISOString();m.status='active';
  assert.ok(!identity.isHidden(db,m,a,b.id),'names show once both sides are ready');
  db.settings.hideOpponentNames=false;m.startedAt=null;
  assert.ok(!identity.isHidden(db,m,a,b.id),'staff can switch hiding off');
  assert.equal(shop.ownedStickers(a).length,0,'players start without stickers');
  assert.ok(shop.buySticker(db,a,'gg').ok);
  assert.deepEqual(shop.ownedStickers(a).map(x=>x.id),['gg']);
  assert.ok(shop.buySticker(db,a,'gg').error,'a sticker is bought once');
})();
(function testPiece10OwnerChangesMatchDecision() {
  const db=seed(),[a,b]=db.users;
  db.users.push({...user('usr_9','Boss'),isAdmin:true,staffRole:'owner'});const owner=db.users[db.users.length-1];
  const start={a:userBalance(db,a.id),b:userBalance(db,b.id)};
  const m=_test.createMatch(db,a,{mode:'1v1',region:'EU',ruleset:'Standard',firstTo:5,entryCents:1000}).match;
  m.joinerId=b.id;m.joinerPlayerIds=[b.id];m.status='active';
  appendLedger(db, { legacySeed: true, userId:b.id,amountCents:-1000,type:'match_lock',matchId:m.id,note:'Entry locked'});
  assert.equal(_test.settle(db,m,a.id,'staff','test'),true);
  assert.equal(userBalance(db,a.id),start.a+800,'winner got the 18 Token prize for a 10 Token entry');
  const flip=_test.changeMatchDecision(db,owner,m,'award_joiner','Wrong side was awarded');
  assert.ok(flip.ok,flip.error);
  assert.equal(m.winnerId,b.id);
  assert.equal(userBalance(db,a.id),start.a-1000,'the old winner loses the prize and their entry');
  assert.equal(userBalance(db,b.id),start.b+800,'the new winner gets the prize');
  assert.ok(!(a.ratingHistory||[]).some(h=>h.matchId===m.id&&h.delta>0),'the old rating gain is undone');
  const refund=_test.changeMatchDecision(db,owner,m,'no_contest','Nobody should win this');
  assert.ok(refund.ok,refund.error);
  assert.equal(userBalance(db,a.id),start.a,'no contest gives everyone their entry back');
  assert.equal(userBalance(db,b.id),start.b);
  const again=_test.changeMatchDecision(db,owner,m,'award_creator','Creator was right after all');
  assert.ok(again.ok,again.error);
  assert.equal(userBalance(db,a.id),start.a+800,'entries are locked again and the prize paid');
  assert.equal(userBalance(db,b.id),start.b-1000);
  const roles=require('../lib/roles');
  assert.ok(roles.canActOn(owner,a)&&!roles.canActOn(a,owner),'nobody acts on the owner');
  const mod={id:'m1',staffRole:'mod'},adm={id:'a1',staffRole:'admin'};
  assert.ok(roles.canActOn(mod,adm)&&!roles.canActOn(adm,mod)&&!roles.canActOn(adm,{id:'a2',staffRole:'admin'}),'Admin < Mod, equals cannot act on each other');
  assert.ok(roles.can(db,mod,'tokens')&&!roles.can(db,adm,'tokens'),'Mods can give money by default, Admins cannot');
  adm.permissionOverrides={grant:['tokens'],deny:[]};
  assert.ok(roles.can(db,adm,'tokens'),'the owner can let one Admin give money');
  adm.permissionOverrides={grant:['roles'],deny:[]};
  assert.ok(!roles.can(db,adm,'roles'),'owner-only permissions never reach anyone else');
})();
(function testPiece10ReviewFixes() {
  // A payout never exceeds the entries actually locked (a 2v2 teammate who never readied).
  const db=seed(),[a,b,c,d]=db.users;
  const m=_test.createMatch(db,a,{mode:'2v2',region:'EU',ruleset:'Standard',firstTo:5,entryCents:1000,rosterChoice:'team_a|usr_2'}).match;
  assert.ok(m,'2v2 created');
  m.joinerId=c.id;m.joinerPlayerIds=[c.id,d.id];m.status='active';
  appendLedger(db, { legacySeed: true, userId:c.id,amountCents:-1000,type:'match_lock',matchId:m.id,note:'Entry locked'});
  appendLedger(db, { legacySeed: true, userId:d.id,amountCents:-1000,type:'match_lock',matchId:m.id,note:'Entry locked'});
  const locked=-db.ledger.filter(e=>e.matchId===m.id&&e.type==='match_lock').reduce((s,e)=>s+e.amountCents,0);
  assert.equal(locked,3000,'only three entries were locked (teammate b never readied)');
  _test.settle(db,m,c.id,'staff','test');
  const paid=db.ledger.filter(e=>e.matchId===m.id&&['match_prize','platform_fee'].includes(e.type)).reduce((s,e)=>s+e.amountCents,0);
  assert.equal(paid,3000,'prize plus fee equals what was locked, nothing is created');
  // Changing a refunded match that never fully started to a win is refused.
  const db2=seed(),[a2,b2,c2,d2]=db2.users;
  const owner={...user('usr_9','Boss'),isAdmin:true,staffRole:'owner'};db2.users.push(owner);
  const m2=_test.createMatch(db2,a2,{mode:'2v2',region:'EU',ruleset:'Standard',firstTo:5,entryCents:200,rosterChoice:'team_a|usr_2'}).match;
  m2.joinerId=c2.id;m2.joinerPlayerIds=[c2.id,d2.id];m2.status='ready';
  appendLedger(db2, { legacySeed: true, userId:c2.id,amountCents:-200,type:'match_lock',matchId:m2.id,note:'Entry locked'});
  _test.refund(db2,m2,'Ready check expired before both players confirmed');
  assert.match(_test.changeMatchDecision(db2,owner,m2,'award_creator','x').error||'',/only stay refunded/);
  // Spectators see which side a hidden player is on; players see "Opponent".
  const identity=require('../lib/identity');
  const db3=seed(),[p1,p2,p3]=db3.users;
  const m3=_test.createMatch(db3,p1,{mode:'1v1',region:'EU',ruleset:'Standard',firstTo:5,entryCents:100}).match;m3.joinerId=p2.id;m3.joinerPlayerIds=[p2.id];m3.status='ready';
  assert.equal(identity.alias(m3,p1.id,p2),'Opponent');
  assert.equal(identity.alias(m3,p1.id,p3),'Creator');
  assert.equal(identity.alias(m3,p2.id,p3),'Joiner');
  assert.equal(identity.maskText(db3,m3,p2,'@Alpha ready up'),'@Opponent ready up','chat text mentioning a hidden player is masked');
})();
(function testPiece11UnansweredReportWins() {
  const db=seed(),[a,b]=db.users,{applyDeadlines}=require('../lib/v9');
  // The other host has 5 minutes; 3 when anyone in the match has VIP (October 2026 rules).
  const disputes=require('../lib/disputes');
  const m=_test.createMatch(db,a,{mode:'1v1',region:'EU',ruleset:'Standard',firstTo:5,entryCents:100}).match;
  m.joinerId=b.id;m.joinerPlayerIds=[b.id];
  assert.equal(disputes.resultWaitMs(db,m),5*60000,'5 minutes without VIP');
  b.vipUntil=new Date(Date.now()+86400000).toISOString();
  assert.equal(disputes.resultWaitMs(db,m),3*60000,'3 minutes when anyone in the match has VIP');
  m.status='confirming';m.startedAt=new Date(Date.now()-900000).toISOString();
  appendLedger(db, { legacySeed: true, userId:b.id,amountCents:-100,type:'match_lock',matchId:m.id,note:'Entry locked'});
  m.reports=[{reporterId:a.id,winnerId:a.id,createdAt:new Date().toISOString()}];
  m.reportAnswerBy=new Date(Date.now()+60000).toISOString();
  applyDeadlines(db,m);assert.equal(m.status,'confirming','still waiting for the other captain');
  m.reportAnswerBy=new Date(Date.now()-1000).toISOString();
  applyDeadlines(db,m);
  assert.equal(m.status,'settled','the only report wins when the other captain never answers');
  assert.equal(m.winnerId,a.id);
})();
(function testPiece11StarterAvatars() {
  const db=defaultDb();db.users=[{id:'usr_n1',username:'New1',discordId:'5'},{id:'usr_n2',username:'Worn',discordId:'6',ownedAvatars:['default','blox_king'],profileCosmetics:{avatar:'blox_king'}}];
  normalizeDb(db);
  const shop=require('../lib/shop'),starters=shop.STARTER_AVATARS.map(x=>x.id);
  assert.equal(starters.length,5,'five starter avatars');
  const [n1,n2]=db.users;
  assert.ok(starters.includes(n1.starterAvatar)&&n1.ownedAvatars.includes(n1.starterAvatar),'a new player gets a random starter avatar');
  assert.equal(n1.profileCosmetics.avatar,n1.starterAvatar,'and wears it');
  assert.ok(starters.every(id=>shop.avatarArt(id).includes('<svg')),'every starter has artwork');
  assert.equal(n2.profileCosmetics.avatar,'blox_king','a player who already chose an avatar keeps it');
  const before=n1.starterAvatar;normalizeDb(db);assert.equal(n1.starterAvatar,before,'the starter is given once');
})();
// Free matches: no entry, no prize, no Tokens or money moved; the result counts for ranks. They
// work with legacy Tokens frozen and real money off (the default production state).
(function testFreeMatches() {
  const db = seed();
  db.settings.finance = { ...(db.settings.finance || {}), legacyTokensUsable: false }; // frozen, as in production
  const progression = require('../lib/progression');
  const a = db.users.find((u) => u.id === 'usr_1'), b = db.users.find((u) => u.id === 'usr_3');
  const opts = { mode: '1v1', region: 'EU', ruleset: 'Standard', firstTo: 5, platformPreference: 'both', visibility: 'public', spectatorVisible: '1' };
  const ledgerBefore = db.ledger.length, balA = userBalance(db, a.id), balB = userBalance(db, b.id);
  // A paid match is not possible: legacy Tokens are frozen and real money is off.
  assert.match(_test.createMatch(db, a, { ...opts, entryCents: 500 }).error, /Real money is not available/);
  const created = _test.createMatch(db, a, { ...opts, entryPreset: 'free' });
  assert.ok(created.match, created.error);
  const m = created.match;
  assert.equal(m.free, true); assert.equal(m.entryCents, 0); assert.ok(!m.prizeCurrency, 'not a cash match');
  assert.equal(db.ledger.length, ledgerBefore, 'creating a free match moves nothing');
  m.joinerId = b.id; m.joinerPlayerIds = [b.id]; m.status = 'active';
  const ratingBefore = progression.ratingOf ? progression.ratingOf(a) : null;
  assert.equal(_test.settle(db, m, a.id, 'players', 'Free match result'), true);
  assert.equal(m.status, 'settled'); assert.equal(m.prizeCents, 0); assert.equal(m.feeCents, 0);
  assert.equal(db.ledger.length, ledgerBefore, 'settling a free match writes no ledger entry (no prize, no fee)');
  assert.equal(userBalance(db, a.id), balA); assert.equal(userBalance(db, b.id), balB);
  assert.equal(m.ratingApplied, true, 'the result counts for ratings and ranks');
  if (ratingBefore !== null) assert.ok(progression.ratingOf(a) > ratingBefore, 'the winner gains rating');
  assert.equal(userStats(db, a.id).wins >= 1, true, 'the win is in the stats');
  assert.ok(m.events.some((e) => /Free match/.test(e.text || e.message || '')), 'the room says it is a free match');
  // Rematch stays free; Double is not offered for free matches.
  assert.match(_test.voteNextMatch(db, m, a, 'double').error, /not available in free matches/);
  _test.voteNextMatch(db, m, a, 'rematch');
  const next = _test.voteNextMatch(db, m, b, 'rematch');
  assert.ok(next.match && next.created, next.error);
  assert.equal(next.match.free, true); assert.equal(next.match.entryCents, 0);
  assert.equal(db.ledger.length, ledgerBefore, 'a free rematch locks nothing');
  // Cancelling a free match refunds nothing because nothing was taken.
  _test.refund(db, next.match, 'Free match cancelled');
  assert.equal(next.match.status, 'cancelled'); assert.equal(db.ledger.length, ledgerBefore);
  // Quick Match after a free match makes another free match.
  assert.equal(a.lastMatchSettings.free, true);
  const quick = _test.createMatch(db, a, a.lastMatchSettings);
  assert.ok(quick.match && quick.match.free, quick.error);
  _test.refund(db, quick.match, 'cleanup');
  // Owner switch: free matches can be turned off.
  db.settings.freeMatches = false;
  assert.match(_test.createMatch(db, a, { ...opts, entryPreset: 'free' }).error, /switched off/);
  // A Rematch of a free match is a new free match: refused too, and the room offers no Rematch.
  {
    db.settings.freeMatches = true;
    const old = _test.createMatch(db, a, { ...opts, entryPreset: 'free' }).match;
    old.joinerId = b.id; old.joinerPlayerIds = [b.id]; old.status = 'active';
    assert.equal(_test.settle(db, old, a.id, 'players', 'Free match result'), true);
    db.settings.freeMatches = false;
    assert.match(_test.voteNextMatch(db, old, a, 'rematch').error || '', /switched off/, 'Rematch of a free match follows the Free matches switch');
    assert.ok(!v9html.matchPage(db, a, old, '').includes('next-count'), 'no Rematch button while free matches are off');
    db.settings.freeMatches = true;
    assert.ok(v9html.matchPage(db, a, old, '').includes('next-count'), 'Rematch is back when free matches are on');
  }
  db.settings.freeMatches = true;
  // The create page offers Free and hides paid entries while they cannot work.
  const page = v9html.createMatchPage(db, a);
  assert.match(page, /value="free" checked/, 'Free is preselected');
  assert.match(page, /Paid matches return when payments open/);
  // Staff decisions on a free match move nothing either.
  const disputed = _test.createMatch(db, a, { ...opts, entryPreset: 'free' }).match;
  disputed.joinerId = b.id; disputed.joinerPlayerIds = [b.id];
  const owner0 = { ...user('usr_8', 'Boss0'), isAdmin: true, staffRole: 'owner' }; db.users.push(owner0);
  assert.match(_test.staffDecideMatch(db, owner0, disputed, 'award_creator', 'Never started') .error, /ready check is not done/, 'a free match that never started can only be cancelled');
  disputed.status = 'disputed'; disputed.startedAt = new Date().toISOString();
  const owner = { ...user('usr_9', 'Boss'), isAdmin: true, staffRole: 'owner' }; db.users.push(owner);
  const decided = _test.staffDecideMatch(db, owner, disputed, 'award_creator', 'Clear video evidence');
  assert.ok(!decided?.error, decided?.error);
  assert.equal(disputed.status, 'settled'); assert.equal(db.ledger.length, ledgerBefore);
})();
// Bug fix: a player who left or was removed before the start stays hidden for good (events and
// chat they wrote keep "Opponent"), also after the match starts with someone else.
(function testFormerJoinerStaysHidden() {
  const identity=require('../lib/identity'),v9=require('../lib/v9');
  const db=seed(),[a,b,c]=db.users;
  const m=_test.createMatch(db,a,{mode:'1v1',region:'EU',ruleset:'Standard',firstTo:5,entryPreset:'free',platformPreference:'both',visibility:'public',spectatorVisible:'1'}).match;
  m.joinerId=c.id;m.joinerPlayerIds=[c.id];m.status='ready';m.readyUserIds=[c.id];
  const text='@Charlie joined the match. @Charlie is ready.';
  assert.equal(identity.maskText(db,m,a,text),'@Opponent joined the match. @Opponent is ready.');
  assert.equal(v9.removeJoiners(db,m,{left:true,actor:c.id}),true);
  assert.deepEqual(m.formerJoinerIds,[c.id]);
  assert.equal(identity.maskText(db,m,a,text),'@Opponent joined the match. @Opponent is ready.','still hidden after leaving');
  assert.equal(identity.alias(m,c.id,a),'Opponent');
  // Bravo joins and the match starts: Bravo is shown, Charlie (who left) stays hidden.
  m.joinerId=b.id;m.joinerPlayerIds=[b.id];m.status='active';m.startedAt=new Date().toISOString();
  assert.equal(identity.maskText(db,m,a,text+' @Bravo joined the match.'),'@Opponent joined the match. @Opponent is ready. @Bravo joined the match.','the new opponent shows once started, the former one never');
  assert.equal(identity.maskText(db,m,b,text),'@Opponent joined the match. @Opponent is ready.','also for the next opponent');
  assert.equal(identity.maskText(db,m,c,text),text,'a player always sees their own name');
  assert.equal(identity.maskText(db,m,{...a,id:'usr_staff',isAdmin:true},text),text,'staff see names');
  // Back in the match: shown like any player once it started.
  const d=db.users[3],m2=_test.createMatch(db,d,{mode:'1v1',region:'EU',ruleset:'Standard',firstTo:5,entryPreset:'free',platformPreference:'both',visibility:'public',spectatorVisible:'1'}).match;
  m2.joinerId=c.id;m2.joinerPlayerIds=[c.id];m2.status='ready';v9.removeJoiners(db,m2,{left:true});
  m2.joinerId=c.id;m2.joinerPlayerIds=[c.id];m2.status='active';m2.startedAt=new Date().toISOString();
  assert.equal(identity.maskText(db,m2,d,'@Charlie is ready.'),'@Charlie is ready.','a former joiner who is back in the started match is shown');
})();

// Bug fix: a private match where the joiner is Ready and the host is not ends when its code's
// time runs out (it used to stay in the ready check forever).
(function testPrivateReadyCheckEnds() {
  const v9=require('../lib/v9');
  for(const kind of ['free','token']){
    const db=seed(),[a,,c]=db.users;
    const m=_test.createMatch(db,a,{mode:'1v1',region:'EU',ruleset:'Standard',firstTo:5,platformPreference:'both',visibility:'private',...(kind==='free'?{entryPreset:'free'}:{prizeType:'legacy',entryCents:100})}).match;
    assert.ok(m&&m.privateExpiresAt,kind);
    m.joinerId=c.id;m.joinerPlayerIds=[c.id];m.status='ready';m.readyUserIds=[c.id];
    if(kind==='token')appendLedger(db,{legacySeed:true,userId:c.id,amountCents:-100,type:'match_lock',matchId:m.id,note:'Entry locked'});
    m.readyExpiresAt=new Date(Date.now()-1000).toISOString();
    assert.equal(v9.applyDeadlines(db,m),false,kind+': the ready joiner waits while the code is still valid');
    assert.equal(m.status,'ready');
    m.privateExpiresAt=new Date(Date.now()-1000).toISOString();
    assert.equal(v9.applyDeadlines(db,m),true,kind+': ends when the code time runs out');
    assert.equal(m.status,'cancelled');assert.match(m.cancelReason,/time ran out/);
    assert.equal(userBalance(db,'usr_1'),10000,kind+': host entry back');assert.equal(userBalance(db,'usr_3'),10000,kind+': joiner entry back');
    assert.equal(v9.liveMatchesFor(db,c.id).length,0,kind+': the joiner is free to play again');
  }
})();

// Bug fix: the winner's message and the match event fit the kind of match (free, cash prize,
// Token, covered teammate), and match history shows a cash match's real result.
(function testSettleMessagesByKind() {
  const journal=require('../lib/journal'),cash=require('../lib/cash');
  const won=(db,uid)=>db.notifications.filter(n=>n.userId===uid&&n.title==='Match won').map(n=>n.message);
  const settledText=(m)=>(m.events||[]).filter(e=>e.type==='settled').pop().text;
  { // Free 1v1
    const db=seed(),[a,b]=db.users;
    const m=_test.createMatch(db,a,{mode:'1v1',region:'EU',ruleset:'Standard',firstTo:5,entryPreset:'free',platformPreference:'both',visibility:'public'}).match;
    m.joinerId=b.id;m.joinerPlayerIds=[b.id];m.status='active';m.startedAt=new Date().toISOString();
    assert.equal(_test.settle(db,m,a.id,'players','test'),true);
    assert.deepEqual(won(db,a.id),['You won. Free match: no prize; the result counts for your rating and rank.']);
    assert.match(settledText(m),/Free match: no prize/);
  }
  { // Cash-prize 1v1 ($5 each, 10% fee)
    const db=seed(),[a,,c]=db.users;
    for(const uid of [a.id,c.id])journal.post(db,{kind:'test_cash',lines:[{account:'provider:testpay:settled',currency:'USD',amount:1000},{account:'player:'+uid+':cash:available',currency:'USD',amount:-1000}]});
    const m=_test.createMatch(db,a,{mode:'1v1',region:'EU',ruleset:'Standard',firstTo:5,prizeType:'cash',cashEntryDollars:'5'},{testCash:true}).match;
    m.joinerId=c.id;m.joinerPlayerIds=[c.id];m.status='active';m.startedAt=new Date().toISOString();
    assert.ok(cash.lockStake(db,m,c,m.entryCents,{testOverride:true}).ok);
    assert.equal(_test.settle(db,m,a.id,'players','test'),true);
    assert.deepEqual(won(db,a.id),['You won $9.00 Real Money. See your Wallet.']);
    assert.match(settledText(m),/\$9\.00 Real Money paid across the winning side/);
    assert.equal(v9html.matchOutcomeFor(db,m,a.id).net,400,'history: winner +$4 (prize $9, stake $5)');
    assert.equal(v9html.matchOutcomeFor(db,m,c.id).net,-500,'history: loser -$5');
    assert.match(v9html.matchHistoryPage(db,a),/\+\$4\.00/,'history row shows the cash result');
  }
  { // Token 2v2 Cover: the captain is paid, the covered teammate is told why they got nothing.
    const db=seed(),[a,b]=db.users;
    const m=_test.createMatch(db,a,{mode:'2v2',region:'EU',ruleset:'Standard',firstTo:5,entryCents:100,platformPreference:'both',visibility:'public',rosterChoice:'team_a|usr_2',teammateEntry:'cover'}).match;
    m.joinerId='usr_3';m.joinerPlayerIds=['usr_3','usr_4'];m.joinerTeamId='team_b';m.status='active';
    for(const uid of ['usr_3','usr_4'])appendLedger(db,{legacySeed:true,userId:uid,amountCents:-100,type:'match_lock',matchId:m.id,note:'Entry locked'});
    assert.equal(_test.settle(db,m,a.id,'players','test'),true);
    assert.deepEqual(won(db,a.id),[require('../lib/store').money(360)+' was added to your available Token balance.']);
    assert.deepEqual(won(db,b.id),['Your captain covered your entry, so your share of the prize went to them.']);
  }
})();

// Bug fix: a Rematch / Double of a cash-prize match checks the cash balance even while legacy
// Tokens are usable.
(function testCashRematchEligibility() {
  const journal=require('../lib/journal'),cash=require('../lib/cash');
  const db=seed(),[a,,c]=db.users; // legacy Tokens usable (seed)
  for(const uid of [a.id,c.id]){
    journal.post(db,{kind:'test_cash',lines:[{account:'provider:testpay:settled',currency:'USD',amount:1000},{account:'player:'+uid+':cash:available',currency:'USD',amount:-1000}]});
    appendLedger(db,{legacySeed:true,userId:uid,amountCents:-userBalance(db,uid),type:'test_debit',note:'Smoke: no legacy Tokens'});
  }
  const m=_test.createMatch(db,a,{mode:'1v1',region:'EU',ruleset:'Standard',firstTo:5,prizeType:'cash',cashEntryDollars:'2'},{testCash:true}).match;
  m.joinerId=c.id;m.joinerPlayerIds=[c.id];m.status='active';m.startedAt=new Date().toISOString();
  assert.ok(cash.lockStake(db,m,c,m.entryCents,{testOverride:true}).ok);
  assert.equal(_test.settle(db,m,a.id,'players','test'),true);
  const v1=_test.voteNextMatch(db,m,a,'rematch');assert.ok(!v1.error,v1.error);
  const v2=_test.voteNextMatch(db,m,c,'rematch');assert.ok(v2.match&&!v2.error,v2.error);
  assert.equal(v2.match.prizeCurrency,'USD','the rematch is a cash-prize match too');
})();
(function testShopFormsAndTipPopupSendWhatThePlayerConfirmed() {
  const fs = require('fs'), path = require('path');
  // Money bug I: the player-card tip pop-up asks "tips are final" and says so in the request
  // (the server refuses every VIP tip without acceptFinal=1).
  const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  const tip = app.slice(app.indexOf('async function confirmTip'), app.indexOf('window.TokenBloxTips = true'));
  assert.match(tip, /<input type="checkbox" name="acceptFinal" value="1" data-tip-final>/, 'the confirm step has the tick box');
  assert.match(tip, /if \(!final \|\| !final\.checked\)/, 'nothing is sent until it is ticked');
  assert.match(tip, /new URLSearchParams\(\{[^}]*acceptFinal: '1'/, 'the tip request carries acceptFinal=1');
  // Social bug B9: every shop form posts the price it shows (the buy pop-up fills it in).
  assert.match(app, /field\(f, 'priceCents'\)\.value = d\.buyPrice/);
  assert.match(html.layout({ title: 'x', user: { id: 'usr_1', username: 'Alpha', profileCosmetics: {} }, body: '' }), /\/app\.js\?v=(?:3[6-9]|[4-9]\d|\d{3,})"/, 'app.js is fetched again after the change (version 36 or later)');
  const db = seed(); const vipUser = db.users[0], plain = db.users[1];
  vipUser.vipUntil = new Date(Date.now() + 5 * 86400000).toISOString();
  for (const tab of ['titles', 'stickers', 'tools']) {
    const page = v9html.shopPage(db, vipUser, tab);
    const forms = page.match(/<form method="post" action="\/shop\/(buy|sticker|tool|gift)"[^>]*>[\s\S]*?<\/form>/g) || [];
    assert.ok(forms.length, tab + ' has purchase forms');
    for (const f of forms) assert.match(f, /name="priceCents" value="\d+"/, tab + ': every purchase form posts its price');
  }
  assert.match(v9html.shopPage(db, vipUser, 'titles'), /id="buyPop"[\s\S]*?<input type="hidden" name="priceCents" value="">/, 'the buy pop-up has the price field');
  // Social bug B2: the renewal switch is offered only to an active VIP, with a confirm.
  const vipPage = v9html.vipPage(db, vipUser), plainPage = v9html.vipPage(db, plain);
  assert.match(vipPage, /action="\/shop\/vip\/autorenew" data-confirm="[^"]+" data-confirm-title="Turn on automatic renewal\?"/);
  assert.doesNotMatch(plainPage, /\/shop\/vip\/autorenew/, 'a player without VIP is not offered automatic renewal');
  assert.match(plainPage, /action="\/shop\/vip"[^>]*>[\s\S]*?name="priceCents" value="300"/, 'buying VIP posts the price shown');
})();


// Bug fix: with spectators off, any signed-in player may open a public match that waits for an
// opponent (to press Join), but not its room: what the host and a joiner who left wrote, and the
// match events, stay out of the page and of /live. Runs the real routes (lib/v9.js handle) with a
// small fake request, as scripts/disputes-smoke.js does.
async function testOpponentOnlyViewerSeesNoRoom() {
  const v9=require('../lib/v9');
  const db=seed(),[a,b,c,d]=db.users;
  const route=async(actor,method,pathname,body={})=>{
    const out={};
    const handled=await v9.handle({req:{method,headers:{},socket:{}},res:{},url:new URL('http://x'+pathname),pathname,db,saveDb(){},
      send(r,status,html){out.status=status;out.body=html;},sendJson(r,status,json){out.status=status;out.json=json;},redirect(r,location){out.location=location;},
      parseBody:async()=>body,requireUser:()=>({user:actor}),requireAdmin:()=>null,requirePermission:()=>null,botApiAuthorized:()=>false});
    assert.ok(handled,method+' '+pathname);
    return out;
  };
  const m=_test.createMatch(db,a,{mode:'1v1',region:'EU',ruleset:'Standard',firstTo:5,entryPreset:'free',platformPreference:'both',visibility:'public'}).match;
  assert.equal(m.spectatorVisible,false,'spectators off');
  const view='/matches/'+m.id,secret=/HOST-SECRET|JOINER-SECRET|joined the match/;
  assert.match((await route(b,'POST',view+'/join')).location,/Joined/);
  await route(a,'POST',view+'/chat',{message:'HOST-SECRET: our server code is 4477'});
  await route(b,'POST',view+'/chat',{message:'JOINER-SECRET: my discord is hunter#1'});
  assert.equal(m.chat.length,2);
  await route(b,'POST',view+'/cancel-before-start');
  assert.equal(m.status,'waiting','the joiner left: the match waits for an opponent again');
  // Charlie, an outsider: the match and its Join button, no events or chat.
  const page=await route(c,'GET',view);
  assert.equal(page.status,200);
  assert.ok(page.body.includes('action="'+view+'/join"'),'the outsider can press Join');
  assert.ok(!secret.test(page.body),'no chat or events on the page');
  assert.ok(!page.body.includes('id="matchFeed"'),'no match feed');
  const live=await route(c,'GET',view+'/live');
  assert.equal(live.status,200);assert.ok(live.json.controls,'controls (to reload when the match changes)');
  assert.deepEqual([live.json.events,live.json.chat],[[],[]],'/live: no events or chat');
  assert.ok(!secret.test(JSON.stringify(live.json)),'/live: nothing written in the room');
  // The host still reads the room, and with spectators on everyone does, as before.
  {const host=(await route(a,'GET',view)).body;assert.ok(/HOST-SECRET/.test(host)&&/JOINER-SECRET/.test(host)&&/joined the match/.test(host),'the host reads the chat and events');}
  m.spectatorVisible=true;
  {const watched=(await route(c,'GET',view)).body;assert.ok(watched.includes('id="matchFeed"')&&/HOST-SECRET/.test(watched),'spectators on: the room as before');}
  assert.equal((await route(c,'GET',view+'/live')).json.chat.length,2);
  m.spectatorVisible=false;
  // Join still works; then Charlie plays and reads the room, and watchers stay out.
  assert.match((await route(c,'POST',view+'/join')).location,/Joined/);
  assert.equal(m.joinerId,c.id);assert.equal(m.status,'ready');
  assert.ok(/HOST-SECRET/.test((await route(c,'GET',view)).body),'a player reads the chat');
  assert.equal((await route(d,'GET',view)).status,403,'no outsiders once it has an opponent');
  assert.equal((await route(d,'GET',view+'/live')).status,403);
}
testOpponentOnlyViewerSeesNoRoom().then(()=>console.log('TokenBlox V9 smoke tests passed'),(err)=>{console.error(err);process.exit(1);});
