const fs=require('fs');
const path=require('path');
const crypto=require('crypto');
const {
  DATA_DIR,id,now,money,userBalance,userStats,appendLedger,audit,notify,snapshotSupportTranscript,addMatchEvent,MAINTENANCE_FEATURES,featurePaused,enabledGames,gameName,matchesOf
}=require('./store');
const v=require('./v9html');
const errorView=(opts)=>require('./html').errorPage(opts);
const giftCards=require('./giftcards');
const supportHelpers=require('./support');
const moderation=require('./moderation');
const linkedAccounts=require('./connections');
const onboarding=require('./onboarding');
const progression=require('./progression');
const playerCard=require('./playercard');
const shop=require('./shop');
const disputes=require('./disputes');
// The case engine (lib/disputes.js) uses these helpers; they are function declarations, so they exist already.
disputes.use({addSystem,message:messageForMatch,settle,refund,matchPlayerIds,sideIds});

const activeStatuses=new Set(['waiting','ready','active','confirming','disputed','staff_review']);
const DISPLAY_NAME_COOLDOWN_MS=7*24*60*60*1000;
const safeSupportTypes=new Map([
  ['image/png','png'],['image/jpeg','jpg'],['image/webp','webp'],['image/gif','gif'],
  ['application/pdf','pdf'],['text/plain','txt']
]);
const supportResolutionCategories=['Solved','Refunded','Rule Explained','Player Warned','No Action Required','Duplicate','Other'];
const tokenPurchaseOptions=new Set([500,1000,2000,5000,10000]);
const cosmeticCatalog={
  avatar:new Set(['default','cyan','scarlet','violet','gold','emerald']),
  title:new Set(['newbie','competitor','challenger','veteran','champion','elite']),
  border:new Set(['none','cyan','scarlet','gold','diamond']),
  background:new Set(['none'])
};
for(const item of require('./shop').ITEMS)cosmeticCatalog[item.type].add(item.id);
cosmeticCatalog.sticker=new Set(require('./stickers').STICKERS.map(x=>x.id));
for(const [type,list] of Object.entries(require('./shop').allCosmetics()))for(const [itemId] of list)cosmeticCatalog[type].add(itemId);
const cosmeticField={avatar:'ownedAvatars',title:'ownedTitles',border:'ownedBorders',background:'ownedBackgrounds',sticker:'ownedStickers'};
// Uploaded backgrounds are added after start-up, so they are checked against the live catalog.
const knownCosmetic=(type,itemId)=>Boolean(cosmeticCatalog[type]&&cosmeticCatalog[type].has(itemId))||(type==='background'&&Boolean(require('./shop').findItem('background',itemId)));
// Private matches: staff who handle matches (support, decisions, match control, tournaments).
const staffSeesMatches=(db,user)=>['support','disputes','match_control','tournaments'].some(k=>require('./roles').can(db,user,k));
// Spectators off hides a match from watchers, never from a possible opponent: an open public
// match waiting for one can be opened (to press Join) by any signed-in player.
const openForOpponents=(m)=>m.visibility!=='private'&&!m.invitedUserId&&m.status==='waiting';
// Who may watch the match room (its events and chat): anyone while spectators are on, otherwise
// the players, the invited player, code holders and staff who handle matches. Someone let in only
// by openForOpponents sees the match and Join, never what was said or done in it.
const watchesMatch=(db,m,user)=>Boolean(m.spectatorVisible)||participant(m,user.id)||m.invitedUserId===user.id||(m.codeAccessUserIds||[]).includes(user.id)||staffSeesMatches(db,user);
const matchOfferTtlMs=5*60*1000;

// Only this player's notifications, written with the next save (lib/store.js): the match room
// calls this on every live poll.
const markNotificationsRead=(db,userId,test)=>require('./store').markNotificationsRead(db,userId,test);
function formValues(body,key){
  const value=body?.[key];
  if(Array.isArray(value))return value.map(String);
  return value===undefined?[]:[String(value)];
}
function generatePrivateCode(){
  return crypto.randomBytes(4).toString('hex').toUpperCase();
}
function messageForMatch(match,userId,text,staff=false){
  match.chat=Array.isArray(match.chat)?match.chat:[];
  // Slurs and very bad words are masked (***) in match chat. The original is kept (never shown)
  // so staff still have the evidence when someone reports it.
  const raw=String(text||'').trim().slice(0,500),content=require('./badwords').maskText(raw);
  const msg={id:id('mmsg'),userId,content,createdAt:now(),...(staff?{staff:true}:{}),...(content!==raw?{maskedFrom:raw}:{})};
  match.chat.push(msg);return msg;
}
// Match problems are handled inside the match chat: calling staff marks the match, posts the
// player's explanation into the chat, and alerts every staff member (website + Discord DM).
const STAFF_CALL_LABELS={not_marking:'Opponent is not reporting the right result',cheating:'Opponent is cheating',rules:'Rules or settings were broken',host_server:'Problem with the host server',left:'A player left or is AFK',technical:'Technical problem',match_issue:'Match issue',other:'Something else'};
// "@name", or "Your opponent" while that player is still hidden from the recipient.
const codeAttempts=new Map();
const NO_SHOW_ANSWER_MINUTES=3;
function nameFor(db,match,recipientId,actor){
  const identity=require('./identity');
  const recipient=db.users.find(u=>u.id===recipientId);
  return identity.isHidden(db,match,recipient,actor.id)?'Your opponent':'@'+actor.username;
}
const STAFF_CALL_STATUSES=new Set(['active','confirming','disputed','staff_review']);
function callStaff(db,match,user,{reason='other',details=''}={}){
  if(match.staffCall&&match.staffCall.open){
    // Staff are already here: the text is an ordinary chat message, so it follows the chat
    // rules (no posting while the chat is restricted, at most 6 messages per 10 seconds).
    const text=String(details||'').trim();if(!text)return {already:true};
    if(user.chatRestrictedUntil&&Date.parse(user.chatRestrictedUntil)>Date.now())return {already:true,restricted:true};
    if((match.chat||[]).filter(x=>x.userId===user.id&&Date.now()-new Date(x.createdAt).getTime()<10000).length>=6)return {already:true,slowDown:true};
    messageForMatch(match,user.id,text);return {already:true,posted:true};
  }
  // Call staff is for a match being played right now: not before it starts, not after it ends
  // (then players open a ticket). Each player can call staff once per match.
  if(!user.isAdmin&&!STAFF_CALL_STATUSES.has(String(match.status)))return {notLive:true};
  const usedBy=Array.isArray(match.staffCallUsedBy)?match.staffCallUsedBy:(match.staffCall?.byUserId?[match.staffCall.byUserId]:[]);
  if(!user.isAdmin&&usedBy.includes(user.id))return {used:true};
  match.staffCallUsedBy=[...new Set([...usedBy,user.id])];
  const key=STAFF_CALL_LABELS[reason]?reason:'other',label=STAFF_CALL_LABELS[key];
  match.staffCall={open:true,reason:key,byUserId:user.id,at:now(),staffUserId:null};
  addSystem(match,'@'+user.username+' called staff: '+label+'. Staff will join this chat.','staff_call',user.id);
  const text=String(details||'').trim().slice(0,500);
  if(text)messageForMatch(match,user.id,text);
  for(const admin of require('./roles').staffWith(db,'support'))notify(db,admin.id,'staff_call','Staff needed in a match','@'+user.username+' called staff in '+match.mode+' '+match.region+': '+label+'.','/matches/'+match.id);
  for(const uid of matchPlayerIds(match).filter(uid=>uid!==user.id))notify(db,uid,'match_chat','Staff were called',nameFor(db,match,uid,user)+' called staff into your match chat.','/matches/'+match.id);
  audit(db,{actorUserId:user.id,action:'match_staff_called',targetType:'match',targetId:match.id,after:{reason:key}});
  return {ok:true};
}
// Tournament host links: only a standard Roblox private server link for a place Roblox confirmed
// belongs to the tournament's game (lib/robloxGames.js). Share links are refused.
function tournamentServerUrl(db,m,value){return require('./robloxGames').checkTournamentLink(db,m,value);}
function sideIds(match,side){
  const key=side==='creator'?'creatorPlayerIds':'joinerPlayerIds';
  const captain=side==='creator'?match.creatorId:match.joinerId;
  const list=Array.isArray(match[key])&&match[key].length?match[key]:(captain?[captain]:[]);
  return [...new Set(list.filter(Boolean))];
}
function matchPlayerIds(match){return [...new Set([...sideIds(match,'creator'),...sideIds(match,'joiner')])];}
// Players without VIP may have one unfinished match at a time; VIP players a few more
// (Admin → Platform → Shop & VIP). Tournament matches never count.
const LIVE_MATCH_STATUSES=['waiting','ready','active','confirming','disputed'];
function liveMatchesFor(db,userId,exceptId=null){
  return db.matches.filter(m=>m.id!==exceptId&&!m.tournamentId&&m.source!=='tournament'&&LIVE_MATCH_STATUSES.includes(m.status)&&matchPlayerIds(m).includes(userId)&&(applyDeadlines(db,m),LIVE_MATCH_STATUSES.includes(m.status)));
}
function matchLimitBlock(db,userIds,exceptId=null){
  const shop=require('./shop');
  for(const uid of userIds){
    const u=db.users.find(x=>x.id===uid);if(!u)continue;
    const live=liveMatchesFor(db,uid,exceptId),limit=shop.matchLimitFor(db,u);
    if(live.length>=limit)return {user:u,match:live[0],limit};
  }
  return null;
}
function matchLimitMessage(block,selfId){
  const own=block.user.id===selfId;
  return own?(block.limit>1?'You already have '+block.limit+' unfinished matches. Finish one first.':'You already have an unfinished match. Finish or cancel it first, or get VIP to play several matches at once.')
    :'@'+block.user.username+' already has an unfinished match. They need to finish it first.';
}
function matchLimitQuery(block,selfId){
  return 'msg='+encodeURIComponent(matchLimitMessage(block,selfId))+(block.user.id===selfId?'&popup=match_limit&popupRef='+encodeURIComponent('/matches/'+block.match.id):'');
}
function participant(match,userId){return matchPlayerIds(match).includes(userId);}
function regionAccepted(user,region){
  if(!user||!region||!user.mainRegion)return true;
  return user.mainRegion===region||(Array.isArray(user.acceptableRegions)&&user.acceptableRegions.includes(region));
}
function isCaptain(match,userId){return [match.creatorId,match.joinerId].includes(userId);}
function sideForUser(match,userId){
  if(sideIds(match,'creator').includes(userId))return 'creator';
  if(sideIds(match,'joiner').includes(userId))return 'joiner';
  return null;
}
function opponentIds(match,userId){
  const side=sideForUser(match,userId);
  return side==='creator'?sideIds(match,'joiner'):side==='joiner'?sideIds(match,'creator'):[];
}
function opponentId(match,userId){
  const side=sideForUser(match,userId);
  return side==='creator'?match.joinerId:side==='joiner'?match.creatorId:null;
}
function resolveRosterChoice(db,user,value){
  const raw=String(value||'');
  const split=raw.split('|');
  if(split.length!==2)return {error:'Choose a valid 2v2 teammate.'};
  const [teamId,teammateId]=split;
  const team=db.teams.find(t=>t.id===teamId&&(t.memberIds||[]).includes(user.id)&&(t.memberIds||[]).includes(teammateId));
  const teammate=db.users.find(u=>u.id===teammateId);
  if(!team||!teammate||teammate.id===user.id)return {error:'Choose your teammate from one of your 2-player teams.'};
  if((team.memberIds||[]).length!==2)return {error:'A 2v2 team must contain exactly 2 players before it can enter matches.'};
  if(teammate.bannedAt||['restricted','suspended'].includes(String(teammate.accountStanding||'good')))return {error:'That teammate is not eligible for competitive matches.'};
  return {team,teammate,rosterChoice:team.id+'|'+teammate.id};
}

// cash: which balance pays the entry. A Rematch / Double passes the old match's kind (a cash
// match is replayed as a cash match even while legacy Tokens are usable).
function eligibleCompetitiveUser(user,entryCents,db,cash=backedMatchesNow(db)){
  if(!user||user.bannedAt||['restricted','suspended'].includes(String(user.accountStanding||'good')))return false;
  const globalMax=Number(db.settings.maximumEntryCents||100000);
  const personalMax=globalMax; // personal maximum entries were removed with Match preferences (owner decision)
  return Number(entryCents)<=Math.min(globalMax,personalMax)&&entryBalance(db,user.id,Boolean(cash))>=Number(entryCents);
}
function queuePlatformCompatible(a,b){
  const x=String(a||'both'),y=String(b||'both');
  return x==='both'||y==='both'||x===y;
}
function validateQueueEntry(db,q){
  const captain=db.users.find(u=>u.id===q.userId);
  if(!captain)return {error:'Queued captain no longer exists.'};
  const playerIds=Array.isArray(q.playerIds)&&q.playerIds.length?q.playerIds:[q.userId];
  if(q.mode==='2v2'){
    if(playerIds.length!==2||!q.teamId)return {error:'2v2 queue roster is incomplete.'};
    const team=db.teams.find(t=>t.id===q.teamId);
    if(!team||playerIds.length!==2||(team.memberIds||[]).length!==2||!playerIds.every(uid=>(team.memberIds||[]).includes(uid)))return {error:'2v2 queue roster changed.'};
  }
  for(const uid of playerIds){
    const player=db.users.find(u=>u.id===uid);
    if(!eligibleCompetitiveUser(player,q.entryCents,db))return {error:'A queued player is no longer eligible or does not have enough Tokens.'};
  }
  return {captain,playerIds,teamId:q.teamId||null};
}
function expireMatchOffers(db){
  let changed=false;
  const ts=Date.now();
  for(const offer of db.matchOffers||[]){
    if(offer.status==='pending'&&offer.expiresAt&&ts>new Date(offer.expiresAt).getTime()){
      offer.status='expired';offer.expiredAt=now();changed=true;
    }
  }
  return changed;
}
function createMatchOffer(db,old,fromUser,type='rematch'){
  if(!old||old.status!=='settled'||!isCaptain(old,fromUser.id))return {error:'Only a captain from a settled match can send this offer.'};
  if(old.source==='tournament'||old.tournamentId)return {error:'Tournament matches advance the bracket and cannot create rematch or Double offers.'};
  {const wd=windDownBlock(db);if(wd)return {error:wd};}
  type=type==='double'?'double':'rematch';
  const toUserId=opponentId(old,fromUser.id);
  if(!toUserId)return {error:'The opposing captain could not be found.'};
  const pending=(db.matchOffers||[]).find(o=>o.sourceMatchId===old.id&&o.status==='pending'&&new Date(o.expiresAt||0).getTime()>Date.now());
  if(pending)return {error:'A rematch offer for this match is already pending.'};
  const entryCents=type==='double'?Number(old.entryCents||0)*2:Number(old.entryCents||0);
  const globalMax=Number(db.settings.maximumEntryCents||100000);
  if(entryCents>globalMax)return {error:'Double would exceed the platform maximum entry.'};
  const fromSide=sideForUser(old,fromUser.id),fromPlayers=sideIds(old,fromSide);
  for(const uid of fromPlayers){
    const u=db.users.find(x=>x.id===uid);
    if(!eligibleCompetitiveUser(u,entryCents,db,isCashMatch(old)))return {error:'Your side is not currently eligible for '+money(entryCents)+' per player.'};
  }
  const offer={
    id:id('mof'),sourceMatchId:old.id,type,fromUserId:fromUser.id,toUserId,
    entryCents,status:'pending',createdAt:now(),expiresAt:new Date(Date.now()+matchOfferTtlMs).toISOString(),
    acceptedAt:null,declinedAt:null,createdMatchId:null
  };
  db.matchOffers.push(offer);
  const receiver=db.users.find(u=>u.id===toUserId);
  notify(db,toUserId,'rematch',type==='double'?'Double offer':'Rematch offer',
    '@'+fromUser.username+' offered '+(type==='double'?'a rematch at double entry ('+money(entryCents)+' / player).':'a rematch with the same settings.'),
    '/matches/'+old.id);
  audit(db,{actorUserId:fromUser.id,action:type==='double'?'double_offer_sent':'rematch_offer_sent',targetType:'match_offer',targetId:offer.id,after:{sourceMatchId:old.id,toUserId,entryCents}});
  return {offer,receiver};
}
function acceptMatchOffer(db,offer,user){
  if(!offer||offer.status!=='pending')return {error:'This offer is no longer pending.'};
  if(offer.toUserId!==user.id)return {error:'This offer is for the opposing captain.'};
  if(offer.expiresAt&&Date.now()>new Date(offer.expiresAt).getTime()){offer.status='expired';offer.expiredAt=now();return {error:'This offer expired.'};}
  {const wd=windDownBlock(db);if(wd)return {error:wd};}
  const old=db.matches.find(m=>m.id===offer.sourceMatchId);
  const result=buildFollowUpMatch(db,old,{type:offer.type,creatorCaptainId:offer.fromUserId,joinerCaptainId:offer.toUserId,entryCents:Number(offer.entryCents||old?.entryCents||0),offerId:offer.id,actor:user,
    lockedText:(offer.type==='double'?'Double':'Rematch')+' offer accepted. Both captains are locked in; every rostered player must Ready.',notifyText:'Both captains accepted. Complete the ready check.'});
  if(result.error)return result;
  offer.status='accepted';offer.acceptedAt=now();offer.createdMatchId=result.match.id;
  audit(db,{actorUserId:user.id,action:offer.type==='double'?'double_offer_accepted':'rematch_offer_accepted',targetType:'match_offer',targetId:offer.id,after:{createdMatchId:result.match.id,entryCents:result.match.entryCents}});
  return result;
}
// The new match after a Rematch or Double: same players, sides and settings. Captains' entries
// are locked now; teammates' entries lock when they press Ready (as in every 2v2).
function buildFollowUpMatch(db,old,{type,creatorCaptainId,joinerCaptainId,entryCents,offerId=null,actor,lockedText,notifyText}){
  if(!old||old.status!=='settled')return {error:'The original match is not available for a rematch.'};
  const fromSide=sideForUser(old,creatorCaptainId),toSide=sideForUser(old,joinerCaptainId);
  if(!fromSide||!toSide||fromSide===toSide)return {error:'The original captains could not be verified.'};
  const creatorPlayers=sideIds(old,fromSide),joinerPlayers=sideIds(old,toSide);
  const all=[...creatorPlayers,...joinerPlayers];
  if(old.mode==='2v2'&&(creatorPlayers.length!==2||joinerPlayers.length!==2))return {error:'The original 2v2 roster is incomplete.'};
  const offerLimit=matchLimitBlock(db,all);
  if(offerLimit)return {error:matchLimitMessage(offerLimit,actor.id),limit:offerLimit};
  for(const uid of all){
    const p=db.users.find(x=>x.id===uid);
    if(!eligibleCompetitiveUser(p,entryCents,db,isCashMatch(old)))return {error:'Every player must still be eligible and have '+money(entryCents)+' available.'};
  }
  const creatorTeamId=fromSide==='creator'?old.creatorTeamId:old.joinerTeamId;
  const joinerTeamId=toSide==='creator'?old.creatorTeamId:old.joinerTeamId;
  if(old.mode==='2v2'){
    const creatorTeam=db.teams.find(t=>t.id===creatorTeamId),joinerTeam=db.teams.find(t=>t.id===joinerTeamId);
    if(!creatorTeam||!joinerTeam||!creatorPlayers.every(uid=>(creatorTeam.memberIds||[]).includes(uid))||!joinerPlayers.every(uid=>(joinerTeam.memberIds||[]).includes(uid)))return {error:'One of the original 2v2 teams changed. Create a new match instead.'};
  }
  const double=type==='double';
  const match={
    id:id('mat'),gameId:old.gameId||null,source:double?'double':'rematch',rematchOf:old.id,offerId,doubleStake:double,
    mode:old.mode,region:old.region,ruleset:old.ruleset,firstTo:Number(old.firstTo||5),firstToLabel:old.firstToLabel||String(Number(old.firstTo||5)),entryCents,
    creatorId:creatorCaptainId,joinerId:joinerCaptainId,
    creatorPlayerIds:[...creatorPlayers],joinerPlayerIds:[...joinerPlayers],
    creatorTeamId:creatorTeamId||null,joinerTeamId:joinerTeamId||null,
    status:'ready',readyUserIds:[],reports:[],chat:[],events:[],cancelVotes:[],evidence:[],evidenceRound:0,
    platformPreference:old.platformPreference||'both',strictPlatformLock:Boolean(old.strictPlatformLock),
    visibility:'private',spectatorVisible:old.spectatorVisible!==false,
    privateCode:null,privateExpiresAt:null,
    readyExpiresAt:new Date(Date.now()+Number(db.settings.readyTimeoutSeconds||240)*1000).toISOString(),
    resultAvailableAt:null,resultSubmissionDeadlineAt:null,disputeDeadlineAt:null,disputePausedAt:null,
    createdAt:now(),joinedAt:now()
  };
  if(isCashMatch(old)){match.prizeCurrency='USD';if(old.cashTest)match.cashTest=true;}
  if(isFreeMatch(old))match.free=true;
  db.matches.push(match);
  const note=double?'Double rematch entry locked':'Rematch entry locked';
  // Each captain's country was checked with their own request when they voted (voteNextMatch).
  const checked=(uid)=>Boolean(old.nextVoteChecks&&old.nextVoteChecks[uid]&&Date.now()-Date.parse(old.nextVoteChecks[uid])<=NEXT_MATCH_WINDOW_MS);
  const a=lockEntry(db,match,db.users.find(u=>u.id===match.creatorId),entryCents,note,{countryChecked:checked(match.creatorId)});
  const b=a.error?a:lockEntry(db,match,db.users.find(u=>u.id===match.joinerId),entryCents,note,{countryChecked:checked(match.joinerId)});
  if(a.error||b.error){refund(db,match,'Rematch could not start: '+(a.error||b.error));return {error:a.error||b.error};}
  addSystem(match,lockedText,'rematch_offer',actor.id,{sourceMatchId:old.id,offerId});
  for(const uid of all)notify(db,uid,'match_found',double?'Double rematch ready':'Rematch ready',notifyText,'/matches/'+match.id);
  return {match};
}

// Rematch / Double after a settled match: open for 2 minutes. Every player in the match clicks
// one of them (shown as 1/2 or 3/4); when all players picked the same one, the new match starts
// right away. Nothing is sent as an offer. Double is twice this match's entry, so a Double of a
// Double keeps doubling.
const NEXT_MATCH_WINDOW_MS=2*60*1000;
function nextMatchClosesAt(m){const at=Date.parse(m?.settledAt||0);return at?at+NEXT_MATCH_WINDOW_MS:0;}
function nextMatchOpen(m,nowMs=Date.now()){
  return Boolean(m)&&m.status==='settled'&&!m.tournamentId&&m.source!=='tournament'&&!m.nextMatchId&&nowMs<nextMatchClosesAt(m);
}
function nextMatchEntry(m,type){return type==='double'?Number(m.entryCents||0)*2:Number(m.entryCents||0);}
function voteNextMatch(db,old,user,type,req=null){
  type=type==='double'?'double':'rematch';
  if(!old||!matchPlayerIds(old).includes(user.id))return {error:'Only players from this match can pick Rematch or Double.'};
  if(old.source==='tournament'||old.tournamentId)return {error:'Tournament matches advance the bracket and cannot be replayed.'};
  if(old.nextMatchId)return {match:db.matches.find(x=>x.id===old.nextMatchId)||null,already:true};
  if(!nextMatchOpen(old))return {error:'Rematch and Double are open for 2 minutes after a match. Create a new match instead.'};
  if(isFreeMatch(old)&&type==='double')return {error:'Double is not available in free matches. Pick Rematch.'};
  // A Rematch of a free match is a new free match, so it follows the Free matches switch (owner decision, October 2026).
  if(isFreeMatch(old)&&!freeMatchesOn(db))return {error:'Free matches are switched off right now.'};
  if(featurePaused(db,'matchCreate'))return {error:'Creating matches is paused for maintenance right now.'};
  {const wd=windDownBlock(db);if(wd)return {error:wd};}
  const entryCents=nextMatchEntry(old,type);
  if(entryCents>Number(db.settings.maximumEntryCents||100000))return {error:'Double would go over the highest allowed entry ('+money(Number(db.settings.maximumEntryCents||100000))+').'};
  if(!eligibleCompetitiveUser(user,entryCents,db,isCashMatch(old)))return {error:'You need '+money(entryCents)+' available to play this '+(type==='double'?'Double':'Rematch')+'.'};
  if(isCashMatch(old)){const problem=require('./cash').stakeProblem(db,user,entryCents,{req,testOverride:Boolean(old.cashTest)});if(problem)return {error:problem};old.nextVoteChecks={...(old.nextVoteChecks||{}),[user.id]:now()};}
  const votes=old.nextVotes=old.nextVotes&&typeof old.nextVotes==='object'?old.nextVotes:{rematch:[],double:[]};
  for(const k of ['rematch','double'])votes[k]=(Array.isArray(votes[k])?votes[k]:[]).filter(uid=>uid!==user.id);
  votes[type].push(user.id);
  const all=matchPlayerIds(old);
  addSystem(old,'@'+user.username+' picked '+(type==='double'?'Double':'Rematch')+' ('+votes[type].length+'/'+all.length+').','next_vote',user.id,{type});
  if(!all.every(uid=>votes[type].includes(uid)))return {votes};
  const result=buildFollowUpMatch(db,old,{type,creatorCaptainId:old.creatorId,joinerCaptainId:old.joinerId,entryCents,actor:user,
    lockedText:(type==='double'?'Double':'Rematch')+': every player picked it. Captains\' entries are locked; every player presses Ready.',notifyText:'Every player picked '+(type==='double'?'Double':'Rematch')+'. Complete the ready check.'});
  if(result.error)return result;
  old.nextMatchId=result.match.id;old.nextMatchType=type;old.nextMatchAt=now();
  addSystem(old,(type==='double'?'Double':'Rematch')+' started. Everyone picked it.','next_match',user.id,{matchId:result.match.id});
  audit(db,{actorUserId:user.id,action:type==='double'?'double_started':'rematch_started',targetType:'match',targetId:old.id,after:{createdMatchId:result.match.id,entryCents}});
  return {match:result.match,created:true};
}

// Teammate cover (2v2): a captain can pay their teammate's entry. match.coveredBy[mateId] =
// captainId. The covered teammate pays nothing; the captain holds both entries, and the prize
// and refunds follow what each player actually put in.
function coveredBy(m,uid){return (m&&m.coveredBy&&m.coveredBy[uid])||null;}
function expectedEntry(m,uid){
  if(coveredBy(m,uid))return 0;
  const covers=Object.values(m.coveredBy||{}).filter(x=>x===uid).length;
  return Number(m.entryCents||0)*(1+covers);
}
// A free match has no entry: a player is in once the match started or they pressed Ready.
function entryPaid(db,m,uid){if(isFreeMatch(m))return Boolean(m.startedAt)||(m.readyUserIds||[]).includes(uid);const c=coveredBy(m,uid);return c?hasEntryLock(db,m.id,c):hasEntryLock(db,m.id,uid);}
function coverTeammate(db,m,captain,mateId,req=null){
  if(!m||m.mode!=='2v2')return {error:'Only 2v2 matches have teammates to cover.'};
  if(m.source==='tournament'||m.tournamentId)return {error:'Tournament matches are free, so there is nothing to cover.'};
  if(!['waiting','ready'].includes(String(m.status)))return {error:'You can cover your teammate only when you create or join the match.'};
  const side=captain.id===m.creatorId?'creator':captain.id===m.joinerId?'joiner':null;
  if(!side)return {error:'Only a team captain can cover a teammate.'};
  if(mateId===captain.id||!sideIds(m,side).includes(mateId))return {error:'You can only cover a teammate on your own team.'};
  if(coveredBy(m,mateId))return {error:'This teammate is already covered.'};
  if(hasEntryLock(db,m.id,mateId))return {error:'Your teammate already paid their entry.'};
  const entry=Number(m.entryCents||0);
  if(entryBalance(db,captain.id,isCashMatch(m))<entry)return {error:'You need '+money(entry)+' available to cover your teammate.'};
  const mate=db.users.find(u=>u.id===mateId);
  const locked=lockEntry(db,m,captain,entry,'Covered entry for @'+(mate?.username||'teammate'),{req});
  if(locked.error)return {error:locked.error};
  m.coveredBy={...(m.coveredBy||{}),[mateId]:captain.id};
  addSystem(m,'@'+captain.username+' covers @'+(mate?.username||'teammate')+'\'s entry.','cover',captain.id,{mateId});
  notify(db,mateId,'match_joined','Your entry is covered','@'+captain.username+' paid your '+money(entry)+' entry. Press Ready without paying.','/matches/'+m.id);
  audit(db,{actorUserId:captain.id,action:'match_teammate_covered',targetType:'match',targetId:m.id,after:{mateId,entryCents:entry}});
  return {ok:true};
}
function hasEntryLock(db,matchId,userId){
  const m=db.matches.find(x=>x.id===matchId);
  if(isCashMatch(m))return Boolean(m.cashStakes?.[userId]);
  // Entries given back when the joining side left or was removed before the start
  // (removeJoiners) no longer count: a side that joins again pays again.
  const voided=new Set(m?.voidedLockIds||[]);
  return db.ledger.some(e=>e.matchId===matchId&&e.userId===userId&&e.type==='match_lock'&&!voided.has(e.id));
}
function hasEntryRefund(db,matchId,userId){
  return db.ledger.some(e=>e.matchId===matchId&&e.userId===userId&&e.type==='match_refund');
}
function addSystem(match,text,type='system',actorUserId=null,meta=null){return addMatchEvent(match,type,text,actorUserId,meta);}
function supportMessage(request,{user=null,role='user',content='',attachments=[],kind='message',source='website'}={}){
  request.messages=Array.isArray(request.messages)?request.messages:[];
  const m={id:id('smsg'),authorUserId:user?.id||null,authorDiscordId:user?.discordId||null,authorName:user?.username||'TokenBlox',authorRole:role,source,kind,content:String(content||'').trim().slice(0,2000),attachments:Array.isArray(attachments)?attachments:[],createdAt:now(),discordDeliveredAt:null};
  request.messages.push(m);request.updatedAt=m.createdAt;return m;
}
// What a player can put into a Token match: legacy Tokens only (backed Tokens play for Real
// Money in cash-prize matches), and nothing while the owner has frozen legacy Tokens.
function matchBalance(db,userId){return require('./finance').spendable(db,userId,['promo'])}
// With legacy Tokens frozen (owner decision), every paid match is a backed match: entries come
// from backed Tokens or Real Money (the player chooses) and the prize is Real Money (lib/cash.js).
function backedMatchesNow(db){return !require('./finance').legacyUsable(db)}
function isCashMatch(m){return m?.prizeCurrency==='USD'}
// Free match: no entry and no prize (no Tokens or money move at all); it still counts for rating,
// ranks, streaks and history. On unless the owner switches it off (settings.freeMatches=false).
function isFreeMatch(m){return m?.free===true}
// Wind-down (lib/financeAdmin.js, owner decision October 2026): no new match of any kind (create,
// Quick Match, join, Rematch/Double, offers); matches already running finish, settle and refund as usual.
function windDownBlock(db){return require('./financeAdmin').windDownOn(db)?'TokenBlox is winding down: new matches are closed. Matches already running finish as usual; your balance, withdrawals and refunds are not affected.':'';}
function freeMatchesOn(db){return db.settings?.freeMatches!==false}
// What a player can put into a match of this kind.
function entryBalance(db,userId,cash){if(!cash)return matchBalance(db,userId);const c=require('./cash');return c.cashBalances(db,userId).available+c.tokenStakeCents(db,userId);}
// Locks one entry (or a covered teammate's) for any kind of match. Returns {error} or {ok}.
function lockEntry(db,m,user,cents,note,opts={}){
  if(isFreeMatch(m))return {ok:true};
  require('./store').markCritical('entry locked');
  // Owner decision, October 2026: players no longer pick the wallet. Every entry is taken the same
  // way (Real Money first, then purchased backed Tokens); a posted stakeSource is ignored.
  if(isCashMatch(m))return require('./cash').lockStake(db,m,user,cents,{testOverride:Boolean(m.cashTest),req:opts.req||null,source:'auto',countryChecked:Boolean(opts.countryChecked)});
  if(matchBalance(db,user.id)<cents)return {error:'You need '+money(cents)+' available.'};
  require('./finance').debit(db,{userId:user.id,amountCents:cents,type:'match_lock',matchId:m.id,note});
  return {ok:true};
}
function settle(db,match,winnerId,by='players',reason='Confirmed result'){
  require('./store').markCritical('match result');
  if(['settled','cancelled','no_contest'].includes(match.status))return false;
  if(![match.creatorId,match.joinerId].includes(winnerId))return false;
  const winningSide=winnerId===match.creatorId?'creator':'joiner';
  const winners=sideIds(match,winningSide);
  const players=matchPlayerIds(match);
  if(!winners.length||players.length<2)return false;
  const tournamentMatch=match.source==='tournament'||Boolean(match.tournamentId);
  const cashMatch=match.prizeCurrency==='USD';
  if(cashMatch){const r=require('./cash').settleCash(db,match,winners);if(r.error)return false;}
  // The pool is what the players actually have locked in this match, so a payout can never
  // be bigger than the entries that were paid.
  const pool=tournamentMatch||cashMatch?0:players.reduce((sum,uid)=>sum+Math.max(0,entryHeld(db,match.id,uid)),0);
  const fee=tournamentMatch||cashMatch?0:Math.round(pool*Number(db.settings.platformFeePercent||10)/100);
  const prize=tournamentMatch||cashMatch?0:pool-fee;
  const winnerPayouts=[];
  if(!tournamentMatch&&!cashMatch){
    // Each winner gets the prize in proportion to the entry they put in (a captain who covered
    // a teammate gets that teammate's share); equal entries split equally as before.
    const shares=winners.map(uid=>Math.max(0,entryHeld(db,match.id,uid))),shareTotal=shares.reduce((a,b)=>a+b,0);
    const parts=shareTotal>0?shares.map(x=>Math.floor(prize*x/shareTotal)):winners.map(()=>Math.floor(prize/winners.length));
    let remainder=prize-parts.reduce((a,b)=>a+b,0);
    for(const [i,uid] of winners.entries()){
      const extra=remainder>0&&(shareTotal===0||shares[i]>0)?1:0;remainder-=extra;
      const payout=parts[i]+extra;
      if(payout<=0){winnerPayouts.push({userId:uid,amountCents:0,covered:Boolean(coveredBy(match,uid))});continue;}
      // Own stake back in its own funding pools, the rest (won from opponents) as promo.
      const paid=require('./finance').payPrize(db,{matchId:match.id,userId:uid,payout,note:'Match prize'});
      winnerPayouts.push({userId:uid,amountCents:payout,pools:paid.pools});
    }
    if(!isFreeMatch(match))appendLedger(db,{userId:null,amountCents:fee,type:'platform_fee',matchId:match.id,note:'10% TokenBlox platform fee'});
  }
  match.status='settled';match.winnerId=winnerId;match.winnerPlayerIds=[...winners];match.winnerPayouts=winnerPayouts;match.prizeCents=prize;match.feeCents=fee;match.settledBy=by;match.settledAt=now();
  const label=match.mode==='2v2'?'Winning team':'Winner';
  // Cash-prize matches pay Real Money (match.cashPayouts, lib/cash.js); Token matches pay winnerPayouts.
  const usd=(c)=>'$'+(Number(c||0)/100).toFixed(2);
  const cashPrize=cashMatch?(match.cashPayouts||[]).reduce((sum,x)=>sum+Number(x.amountCents||0),0):0;
  addSystem(match,tournamentMatch
    ?'Tournament match settled. '+label+': '+winners.map(uid=>'@'+(db.users.find(u=>u.id===uid)?.username||'player')).join(' + ')+'. The bracket will advance automatically.'
    :'Match settled. '+label+': '+winners.map(uid=>'@'+(db.users.find(u=>u.id===uid)?.username||'player')).join(' + ')+'. '+(isFreeMatch(match)?'Free match: no prize, the result counts for ranks.':cashMatch?usd(cashPrize)+' Real Money paid across the winning side.':money(prize)+' paid across the winning side.'),
    'settled',winnerId,{feeCents:fee,reason,tournamentId:match.tournamentId||null});
  // A staff decision on a case names that staff member, so the row is theirs (and the owner's change reaches them) (audit review, October 2026).
  const staffBy=by==='staff'&&match.case?.decision?.outcome===(winningSide==='creator'?'award_creator':'award_joiner')?(match.case.decision.byUserId||null):null;
  audit(db,{actorUserId:by==='players'?winnerId:staffBy,action:tournamentMatch?'tournament_match_settled':'match_settled',targetType:'match',targetId:match.id,after:{winnerId,winnerPlayerIds:winners,winnerPayouts,prizeCents:prize,feeCents:fee,by,reason,tournamentId:match.tournamentId||null}});
  progression.onMatchSettled(db,match);
  const wonText=(uid)=>{
    if(isFreeMatch(match))return 'You won. Free match: no prize; the result counts for your rating and rank.';
    const paid=Number(((cashMatch?match.cashPayouts:winnerPayouts)||[]).find(x=>x.userId===uid)?.amountCents||0);
    if(paid>0)return cashMatch?'You won '+usd(paid)+' Real Money. See your Wallet.':money(paid)+' was added to your available Token balance.';
    if(coveredBy(match,uid))return 'Your captain covered your entry, so your share of the prize went to them.';
    return 'You won this match.';
  };
  for(const uid of winners)notify(db,uid,tournamentMatch?'tournament':'match_result',tournamentMatch?'Tournament match won':'Match won',tournamentMatch?'Your result was confirmed. The bracket will advance shortly.':wonText(uid),tournamentMatch?'/tournaments/'+match.tournamentId:'/matches/'+match.id);
  for(const uid of players.filter(uid=>!winners.includes(uid)))notify(db,uid,tournamentMatch?'tournament':'match_result',tournamentMatch?'Tournament match settled':'Match settled',tournamentMatch?'Your tournament result was confirmed.':'The result for '+match.id+' has been settled.',tournamentMatch?'/tournaments/'+match.tournamentId:'/matches/'+match.id);
  if(!tournamentMatch){
    for(const captainId of [match.creatorId,match.joinerId].filter(Boolean)){
      const captain=db.users.find(u=>u.id===captainId);if(!captain)continue;
      const side=captainId===match.creatorId?'creator':'joiner';
      const teammateId=match.mode==='2v2'?sideIds(match,side).find(uid=>uid!==captainId):null;
      const teamId=side==='creator'?match.creatorTeamId:match.joinerTeamId;
      captain.lastMatchSettings={
        mode:match.mode,region:match.region,ruleset:match.ruleset,firstTo:match.firstToLabel||match.firstTo,entryCents:match.entryCents,free:isFreeMatch(match),
        platformPreference:match.platformPreference,strictPlatformLock:Boolean(match.strictPlatformLock),
        visibility:match.visibility,spectatorVisible:match.spectatorVisible!==false,
        rosterChoice:match.mode==='2v2'&&teamId&&teammateId?teamId+'|'+teammateId:null
      };
    }
    for(const uid of players)qualifyReferrals(db,uid);
  }
  // Any decided match closes its staff case at once (results, staff, owner or tournament tools).
  disputes.reconcile(db,match);
  return true;
}
// Blocks playing against an account on the same current internet connection, the usual way
// people farm wins, referrals and leaderboard spots with a second account. Staff can exempt a
// player (for example family members sharing Wi-Fi) or switch the check off in Platform.
function sharedNetworkConflict(db,sideA,sideB){
  if(db.settings?.blockSameNetworkMatches===false)return null;
  // Only real public addresses count: Railway's internal 100.64.x.x hops are shared by everyone.
  const ipOf=(uid)=>{const u=db.users.find(x=>x.id===uid);return u&&!u.allowSharedNetwork&&u.lastIp&&!require('./security').isPrivateAddress(String(u.lastIp))?String(u.lastIp):null};
  for(const a of sideA){const ip=ipOf(a);if(!ip)continue;for(const b of sideB){if(ipOf(b)===ip)return {a,b,ip}}}
  return null;
}
// Optional platform rule: every rostered player must have linked Roblox. Only enforced once
// Roblox linking is actually switched on, so nobody gets locked out before then.
function robloxLinkMissing(db,playerIds){
  if(!db.settings?.requireRobloxForMatches||!linkedAccounts.configured('roblox'))return false;
  return playerIds.some(uid=>!db.users.find(u=>u.id===uid)?.connections?.roblox?.connected);
}
// When an open public match stops waiting for an opponent (admin setting, default 60 minutes).
function openMatchExpiryMs(db,match){
  const minutes=Math.max(5,Math.min(1440,Number(db.settings?.openMatchExpiryMinutes||20)));
  const fromField=Date.parse(match.openExpiresAt||'');
  if(Number.isFinite(fromField))return fromField;
  return Date.parse(match.createdAt||0)+minutes*60000;
}
function refund(db,match,reason='Match cancelled',status='cancelled'){
  require('./store').markCritical('match refund');
  if(['settled','cancelled','no_contest'].includes(match.status))return false;
  const players=matchPlayerIds(match),refunded=[];
  if(match.prizeCurrency==='USD'){require('./cash').refundCash(db,match);refunded.push(...Object.keys(match.cashStakes||{}));}
  for(const uid of players){
    // Returns exactly what is still held for this player (an entry locked again by an owner
    // decision change included), never more than was taken.
    const held=entryHeld(db,match.id,uid);
    if(held>0){
      // Back into exactly the funding pools the entry came from.
      require('./finance').refundHeld(db,{matchId:match.id,userId:uid,note:reason});
      refunded.push(uid);
    }
  }
  match.status=status;match.cancelledAt=now();match.cancelReason=reason;
  addSystem(match,reason+'. Locked Tokens were returned to every player who had committed an entry.',status,null);
  audit(db,{actorUserId:status==='no_contest'&&match.case?.decision?.outcome==='no_contest'?(match.case.decision.byUserId||null):null,action:'match_refund',targetType:'match',targetId:match.id,after:{reason,status,refundedPlayerIds:refunded}});
  for(const uid of players)notify(db,uid,'match_cancelled','Match cancelled',reason+(refunded.includes(uid)?' Your locked entry was refunded.':' No Token entry had been locked from your account.'),'/matches/'+match.id);
  disputes.reconcile(db,match);
  return true;
}
// Tokens a player owes after an owner decision change took back a prize they had already
// spent. Recorded for staff (Admin → Analytics); balances never go below zero.
function owed(db,userId,cents,matchId,reason){
  const f=require('./financeAdmin').ensure(db);f.receivables=Array.isArray(f.receivables)?f.receivables:[];
  f.receivables.push({id:id('rcv'),userId,amountCents:cents,matchId,reason,createdAt:now(),settledAt:null});
}
// Referrals qualify after a Roblox link and 3 finished matches; prizes at 5/10/20/30 friends (lib/referrals.js).
function qualifyReferrals(db,userId){return require('./referrals').qualify(db,userId);}
// Tickets nobody claimed within 30 minutes close by themselves (TokenBlox Bot closes the
// Discord room as for any resolved ticket). Returns true when something changed.
// Staff tools for a ticket waiting in the queue (website and TokenBlox Bot share them).
// On hold: the ticket stays in the queue, but the 30-minute timer stops until the hold is removed.
// Close without claiming: closes it with a reason the player sees (staff and mods must explain).
function holdTicket(db,r,{hold,actorUserId=null,actorDiscordId=null,actorName='Staff'}){
  if(!r||String(r.status)!=='open'||r.claimedByDiscordId)return {error:'Only open tickets nobody has claimed can be put on hold.'};
  if(Boolean(hold)===Boolean(r.onHoldAt))return {ok:true,unchanged:true};
  if(hold){r.onHoldAt=now();r.onHoldBy=actorDiscordId||(actorUserId?'web:'+actorUserId:null);}
  else{r.onHoldAt=null;r.onHoldBy=null;r.claimClockAt=now();}
  r.discordQueueVersion=Number(r.discordQueueVersion||0)+1;r.updatedAt=now();
  supportMessage(r,{role:'staff',kind:'system',content:hold?'Ticket put on hold by '+actorName+'. It stays open until staff pick it up.':'Hold removed by '+actorName+'. The 30-minute timer starts again.'});
  audit(db,{actorUserId,actorDiscordId,action:hold?'support_on_hold':'support_hold_removed',targetType:'support',targetId:r.id});
  return {ok:true};
}
function closeUnclaimedTicket(db,r,{reason,actorUserId=null,actorDiscordId=null,actorName='Staff'}){
  reason=String(reason||'').trim();
  if(!r||String(r.status)!=='open'||r.claimedByDiscordId)return {error:'Only open tickets nobody has claimed can be closed this way.'};
  if(reason.length<8||reason.length>1500)return {error:'Explain why you are closing this ticket (at least 8 characters). The player sees it.'};
  r.status='resolved';r.resolvedAt=now();r.resolvedByDiscordId=actorDiscordId||null;r.resolutionCategory='Closed without claim';r.resolutionReason=reason;
  r.closedUnclaimedAt=now();r.onHoldAt=null;r.discordStateVersion=Number(r.discordStateVersion||0)+1;r.discordQueueVersion=Number(r.discordQueueVersion||0)+1;r.updatedAt=now();
  supportMessage(r,{role:'staff',kind:'system',content:'Ticket closed by '+actorName+' without claiming it: '+reason});
  notify(db,r.userId,'ticket_resolved','Support ticket closed',reason,'/support/'+r.id);
  audit(db,{actorUserId,actorDiscordId,action:'support_closed_unclaimed',targetType:'support',targetId:r.id,after:{reason}});
  snapshotSupportTranscript(db,r);
  return {ok:true};
}

function expireUnclaimedTickets(db,nowMs=Date.now()){
  const support=require('./support');let changed=false;
  for(const r of db.supportRequests||[]){
    const at=support.unclaimedClosesAt(r);
    if(!at||nowMs<at)continue;
    r.status='resolved';r.resolvedAt=now();r.resolvedByDiscordId=null;r.resolutionCategory='Not claimed in time';
    r.resolutionReason='Nobody claimed this ticket within 30 minutes, so it closed. Open a new ticket if you still need help.';
    r.expiredUnclaimedAt=now();r.discordStateVersion=Number(r.discordStateVersion||0)+1;
    supportMessage(r,{role:'staff',kind:'system',content:'Ticket closed: nobody claimed it within 30 minutes.'});
    notify(db,r.userId,'ticket_resolved','Support ticket closed','Nobody claimed your ticket within 30 minutes, so it closed. Open a new ticket if you still need help.','/support/'+r.id);
    audit(db,{actorUserId:null,action:'support_expired_unclaimed',targetType:'support',targetId:r.id});
    snapshotSupportTranscript(db,r);changed=true;
  }
  return changed;
}

const isTournamentMatch=(m)=>Boolean(m&&(m.tournamentId||m.source==='tournament'));
// Regular matches (the creator hosts): no Roblox server link 7 minutes after the start alerts staff
// once (owner decision, October 2026). Nothing else changes: no forfeit, no new host, no timer.
// Tournament matches have their own alert (lib/tournaments.js hostLinkWatch).
const HOST_LINK_STAFF_MS=7*60000;
function regularHostLinkWatch(db,nowMs=Date.now()){
  let changed=false;
  for(const m of db.matches||[]){
    if(isTournamentMatch(m)||(m.hostServerUrl&&require('./robloxGames').regularServerLink(m.hostServerUrl).url)||m.hostLinkAlertAt||m.status!=='active'||!m.startedAt)continue;
    if(nowMs-Date.parse(m.startedAt)<HOST_LINK_STAFF_MS)continue;
    m.hostLinkAlertAt=new Date(nowMs).toISOString();
    const host=db.users.find(u=>u.id===(m.hostUserId||m.creatorId));
    addSystem(m,'The host has not posted the Roblox server link 7 minutes after the start. Staff were alerted.','host_link_missing');
    for(const s of require('./roles').staffWith(db,'support'))notify(db,s.id,'staff_call','Host link missing','@'+(host?.username||'The host')+' has not posted the Roblox server link 7 minutes after the start of a '+(m.mode||'')+' match.','/matches/'+m.id);
    changed=true;
  }
  return changed;
}
// Regular match before the start (owner decisions, October 2026). The host's match lives until
// its open-match time runs out (openMatchExpiryMs, counted from creation; players joining or
// leaving do not change it). The side that joins has 4 minutes (readyTimeoutSeconds) to press
// Ready; if it has not, it is removed. It can also leave by itself at any time before the start.
// Either way its locked entries go back and the host's match is open again. Matches with no open
// slot to give back (challenges, Rematch / Double, cash-prize matches) keep the old behaviour:
// cancelled and refunded when the ready timer ends.
const NO_OPEN_SLOT=(match)=>Boolean(match.invitedUserId||match.challenge||match.rematchOf||isCashMatch(match));
function removeJoiners(db,match,{left=false,actor=null}={}){
  const joiners=sideIds(match,'joiner');
  if(match.status!=='ready'||!joiners.length)return false;
  // Their locks are given back below, so they no longer count as paid (hasEntryLock).
  const voided=db.ledger.filter(e=>e.matchId===match.id&&joiners.includes(e.userId)&&e.type==='match_lock').map(e=>e.id);
  if(voided.length)match.voidedLockIds=[...new Set([...(match.voidedLockIds||[]),...voided])];
  for(const uid of joiners)if(entryHeld(db,match.id,uid)>0)require('./finance').refundHeld(db,{matchId:match.id,userId:uid,note:left?'Left the match before the start':'Removed: did not press Ready in time'});
  if(match.coveredBy)for(const uid of joiners)delete match.coveredBy[uid];
  // Only the players who had not pressed Ready count as no-shows (lib/progression.js reliability).
  const noShows=joiners.filter(uid=>!(match.readyUserIds||[]).includes(uid));
  if(!left&&noShows.length)match.readyKicks=[...(match.readyKicks||[]),{userIds:noShows,at:now()}];
  // A side that left before the start stays hidden for good (lib/identity.js), so leaving cannot be used to peek.
  match.formerJoinerIds=[...new Set([...(match.formerJoinerIds||[]),...joiners])];
  match.joinerId=null;match.joinerPlayerIds=[];match.joinerTeamId=null;match.status='waiting';match.readyExpiresAt=null;
  match.readyUserIds=(match.readyUserIds||[]).filter(uid=>!joiners.includes(uid));
  addSystem(match,left?'The opponent left before the start. Their entry was returned and the match is open for a new opponent.':'The opponent did not press Ready in time and was removed. Their entry was returned and the match is open for a new opponent.',left?'opponent_left':'ready_kick');
  for(const uid of sideIds(match,'creator'))notify(db,uid,'match_joined',left?'Opponent left':'Opponent removed',(left?'Your opponent left before the start.':'Your opponent did not press Ready in time and was removed.')+' The match stays open until its time runs out; you can wait for a new opponent or cancel it.','/matches/'+match.id);
  for(const uid of joiners)notify(db,uid,'match_joined',left?'You left the match':'Removed from the match',left?'You left the match before the start. Your entry was returned.':'You did not press Ready in time, so you were removed from the match. Your entry was returned.','/matches');
  audit(db,{actorUserId:actor,action:left?'match_left_before_start':'match_ready_kick',targetType:'match',targetId:match.id,after:{removed:joiners}});
  return true;
}
function readyTimerEnded(db,match){
  const ready=new Set(match.readyUserIds||[]),joiners=sideIds(match,'joiner');
  const allReady=matchPlayerIds(match).every(uid=>ready.has(uid));
  if(allReady)return false;
  if(NO_OPEN_SLOT(match))return refund(db,match,'Ready check expired before both players confirmed');
  // The joining side is ready and only the host is not: nothing happens; the opponent can leave,
  // and the match ends when its open-match time runs out.
  if(joiners.length&&joiners.every(uid=>ready.has(uid)))return false;
  return removeJoiners(db,match);
}
function applyDeadlines(db,match){
  let changed=false;
  if(match.visibility==='private'&&match.status==='waiting'&&match.privateExpiresAt&&Date.now()>new Date(match.privateExpiresAt).getTime()){
    changed=refund(db,match,'Private match code expired')||changed;
  }
  // Public matches nobody joined used to wait forever with the creator's entry locked.
  if(match.visibility!=='private'&&match.status==='waiting'&&!match.tournamentId&&Date.now()>openMatchExpiryMs(db,match)){
    changed=refund(db,match,'Nobody joined in time, so the match expired')||changed;
  }
  // The host's match time also runs while someone sits in the ready check: a match that has not
  // started when its time runs out ends, and everyone gets their entry back. For a private match
  // that time is its code's time (privateExpiresAt).
  const hostTimeEnds=match.visibility==='private'?Date.parse(match.privateExpiresAt||''):openMatchExpiryMs(db,match);
  if(match.status==='ready'&&!match.tournamentId&&!NO_OPEN_SLOT(match)&&Date.now()>hostTimeEnds){
    changed=refund(db,match,'The match did not start before its time ran out')||changed;
  }
  if(match.status==='ready'&&match.readyExpiresAt&&Date.now()>new Date(match.readyExpiresAt).getTime()){
    // Regular matches remove a joining side that did not Ready (readyTimerEnded); tournament
    // matches keep their own no-show flow (the tournament engine reads the refund reason).
    if(isTournamentMatch(match))changed=refund(db,match,'Ready check expired before both players confirmed')||changed;
    else changed=readyTimerEnded(db,match)||changed;
  }
  // No-show claim (matches that started without a ready check): if the other side does not
  // press "I'm here" in time, the side that claimed wins. Tournament matches (owner answer,
  // October 2026) are never awarded automatically: the match waits for a staff decision.
  const claim=match.noShowClaim;
  if(['active','confirming'].includes(match.status)&&claim&&!claim.answeredAt&&!claim.resolvedAt&&Date.now()>Date.parse(claim.answerBy||0)){
    const claimSide=sideIds(match,'creator').includes(claim.byUserId)?'creator':'joiner';
    const winner=claimSide==='creator'?match.creatorId:match.joinerId;
    claim.resolvedAt=now();
    if(isTournamentMatch(match)){
      claim.outcome='staff_review';
      match.status='staff_review';
      addSystem(match,'The other side did not answer the no-show claim in time. Tournament matches are decided by staff, so nothing was awarded automatically. Stay in this chat: staff will decide.','staff_review');
      disputes.openCase(db,match,'no_show');
      for(const uid of matchPlayerIds(match))notify(db,uid,'match_started','Waiting for staff','The no-show claim was not answered in time. Staff will decide this tournament match.','/matches/'+match.id);
      changed=true;
    }
    else changed=settle(db,match,winner,'no-show','The opponent did not answer the no-show claim in time')||changed;
  }
  // Only one team host reported and the other never answered by the result deadline (5 minutes,
  // 3 when anyone in the match has VIP): the report stands, whether it was Victory or Defeat. If
  // staff were called in the meantime, staff decide instead (a case in Admin → Match Disputes).
  if(match.status==='confirming'&&(match.reports||[]).length===1&&match.reportAnswerBy&&Date.now()>Date.parse(match.reportAnswerBy)){
    if(match.staffCall&&match.staffCall.open){match.status='staff_review';addSystem(match,'The other team host did not report in time, but staff were called, so staff decide this match.','staff_review');disputes.openCase(db,match,'staff_call');changed=true;}
    else{const rep=match.reports[0],reporter=db.users.find(u=>u.id===rep.reporterId);match.finalScore=rep.score||null;
      changed=settle(db,match,rep.winnerId,'no-response','@'+(reporter?.username||'The team host')+' reported '+(rep.result==='defeat'?'Defeat':'Victory')+' and the other team host did not answer in time')||changed;}
  }
  // Nothing else decides a match by itself: no result after 25 minutes, the proof time after a
  // dispute, unclaimed cases, inactive staff and rematch votes are all handled as staff cases. A
  // regular match with no result and no staff decision 24 hours after its no-result case ends as
  // no contest with every entry returned (lib/disputes.js NO_RESULT_END_MS).
  if(disputes.tick(db,match))changed=true;
  // A deadline that changed a match (expiry, auto-win, dispute, no contest) is saved at once.
  if(changed)require('./store').markCritical('match deadline');
  return changed;
}
// Outages (owner decision, October 2026): while TokenBlox is down nobody can press Ready, report a
// result, answer a no-show claim or send proof. When it starts again, each of those timers that was
// still running moves on by the time TokenBlox was down, so no result comes from the outage itself
// (the 24-hour no-result end and a scheduled tournament's check-in start included).
// downMs: now minus the last heartbeat (server.js). Returns how many matches and tournaments were changed.
const OUTAGE_MIN_MS=20000;
function extendForOutage(db,downMs,nowMs=Date.now()){
  if(!(downMs>=OUTAGE_MIN_MS))return 0;
  const downSince=nowMs-downMs,mins=Math.max(1,Math.round(downMs/60000));
  // Only a timer that was still running when TokenBlox went down moves.
  const move=(obj,key)=>{const t=Date.parse(obj?.[key]||'');if(!t||t<=downSince)return false;obj[key]=new Date(t+downMs).toISOString();return true;};
  let count=0;
  for(const m of db.matches||[]){
    let moved=false;
    if(m.status==='ready')moved=move(m,'readyExpiresAt')||moved;
    // The open match time too (nobody joined yet, or the Ready check is running), or the outage
    // would end the match at restart (reviewer finding, October 2026).
    if(['waiting','ready'].includes(m.status)&&!m.tournamentId){
      if(m.visibility==='private')moved=move(m,'privateExpiresAt')||moved;
      else{const t=openMatchExpiryMs(db,m);if(t>downSince){m.openExpiresAt=new Date(t+downMs).toISOString();moved=true;}}
    }
    if(['active','confirming'].includes(m.status)&&m.noShowClaim&&!m.noShowClaim.answeredAt&&!m.noShowClaim.resolvedAt)moved=move(m.noShowClaim,'answerBy')||moved;
    if(m.status==='confirming'&&(m.reports||[]).length===1)moved=move(m,'reportAnswerBy')||moved;
    if(m.status==='disputed'&&!m.disputePausedAt)moved=move(m,'disputeDeadlineAt')||moved;
    if(m.status==='active'&&!(m.reports||[]).length)moved=move(m,'noResultEndsAt')||moved;
    if(!moved)continue;
    count++;
    addSystem(m,'TokenBlox was offline for about '+mins+' minute'+(mins===1?'':'s')+'. This match\'s timer was extended by the same time.','outage');
  }
  if(count)audit(db,{action:'match_timers_extended',targetType:'platform',targetId:'matches',after:{matches:count,downSeconds:Math.round(downMs/1000)}});
  // Scheduled tournaments whose check-in ran during the outage start later by the same time.
  return count+require('./tournaments').extendScheduleForOutage(db,downMs,nowMs);
}
// Staff tools for a match being reviewed (match room and Admin → Match Disputes). Staff never
// decide a match they play in or one with a player of their rank or higher; when the match has an
// open case, only its decision owner acts (an unowned case is claimed first, and a higher-ranked
// Moderator or Admin takes it over). Decisions go through disputes.resolve.
function staffMatchAction(db,actor,m,action,reason,{extendMinutes=3}={}){
  const roles=require('./roles');
  if(!['extend','pause','resume','request_evidence','award_creator','award_joiner','no_contest'].includes(action))return {error:'Invalid staff action.'};
  if(matchPlayerIds(m).includes(actor.id)&&!roles.isOwner(actor))return {error:'You cannot make staff decisions in a match you play in.'};
  if(matchPlayerIds(m).some(uid=>uid!==actor.id&&!roles.canActOn(actor,db.users.find(u=>u.id===uid))))return {error:'A player in this match is ranked the same as you or higher. Ask a higher-ranked staff member.'};
  {const inTournament=disputes.tournamentConflict(db,actor,m);if(inTournament)return {error:inTournament};}
  if(['settled','cancelled','no_contest'].includes(m.status))return {error:'This match is already decided. The owner can change it in the Owner window.'};
  if(['award_creator','award_joiner','no_contest'].includes(action)){
    if(['waiting','ready'].includes(m.status))return {error:'This match has not started yet, so there is nothing to decide.'};
    const r=disputes.resolve(db,actor,m,action,reason);
    return r.error?r:{ok:true,message:'Decision saved.'};
  }
  if(disputes.OPEN(m.case)){const who=disputes.ensureDecider(db,actor,m);if(who.error)return who;}
  const before={status:m.status,deadline:m.disputeDeadlineAt},c=disputes.OPEN(m.case)?m.case:null,who='@'+actor.username;
  if(['extend','pause','resume'].includes(action)&&m.status!=='disputed')return {error:'There is no proof timer running in this match.'};
  if(action==='extend'){const minutes=Math.max(1,Math.min(3,Number(extendMinutes||3)));m.disputeDeadlineAt=new Date(Math.max(Date.now(),new Date(m.disputeDeadlineAt||0).getTime())+minutes*60000).toISOString();addSystem(m,'Staff extended the proof time by '+minutes+' minute'+(minutes===1?'':'s')+'.','staff_action',actor.id);if(c)disputes.log(c,'proof_extended',who+' extended the proof time by '+minutes+' min: '+reason,actor.id);}
  else if(action==='pause'){if(!m.disputePausedAt)m.disputePausedAt=now();addSystem(m,'Staff paused the proof timer.','staff_action',actor.id);if(c)disputes.log(c,'proof_paused',who+' paused the proof timer: '+reason,actor.id);}
  else if(action==='resume'){if(m.disputePausedAt){const paused=Date.now()-new Date(m.disputePausedAt).getTime();m.disputeDeadlineAt=new Date(new Date(m.disputeDeadlineAt||Date.now()).getTime()+paused).toISOString();m.disputePausedAt=null}addSystem(m,'Staff resumed the proof timer.','staff_action',actor.id);if(c)disputes.log(c,'proof_resumed',who+' resumed the proof timer.',actor.id);}
  else if(action==='request_evidence'){
    if(['waiting','ready'].includes(m.status))return {error:'This match has not started yet.'};
    if(c&&c.status==='rematch'&&c.rematch&&!c.rematch.closedAt)return {error:'A rematch vote is open. Wait for it to finish.'};
    const cs=c||disputes.openCase(db,m,'dispute',actor.id);
    if(!cs.ownerId){const who2=disputes.ensureDecider(db,actor,m);if(who2.error)return who2;}
    m.status='disputed';m.disputePausedAt=null;m.evidenceRound=Number(m.evidenceRound||1)+1;m.disputeDeadlineAt=new Date(Date.now()+disputes.PROOF_MS).toISOString();
    cs.kinds=[...new Set([...(cs.kinds||[cs.kind]),'dispute'])];
    addSystem(m,'Staff asked for more proof. Send it in this chat within 5 minutes.','staff_action',actor.id);
    disputes.log(cs,'evidence_requested',who+' asked for more proof (round '+m.evidenceRound+'): '+reason,actor.id);
    for(const uid of matchPlayerIds(m))notify(db,uid,'match_dispute','More proof requested',reason,'/matches/'+m.id);
  }
  audit(db,{actorUserId:actor.id,action:'staff_match_'+action,targetType:'match',targetId:m.id,before,after:{status:m.status,deadline:m.disputeDeadlineAt,reason}});
  return {ok:true};
}
function createMatch(db,user,raw={},opts={}){
  // opts.testCash (code only, never from a request): lets the unit tests open cash matches while real money is off.
  const testCash=Boolean(opts.testCash)&&process.env.NODE_ENV!=='production';
  {const wd=windDownBlock(db);if(wd)return {error:wd};}
  const mode=String(raw.mode||'1v1'),region=String(raw.region||user.mainRegion||'EU'),ruleset=String(raw.ruleset||'Standard');
  const ftFormat=require('./score').parseLabel(raw.firstToLabel||raw.firstTo||5);
  const firstTo=ftFormat?ftFormat.firstTo:NaN,firstToLabel=ftFormat?ftFormat.label:'';
  const platformPreference=['pc','mobile','both'].includes(String(raw.platformPreference))?String(raw.platformPreference):'both';
  const strictPlatformLock=(raw.strictPlatformLock===true||String(raw.strictPlatformLock||'')==='1')&&platformPreference!=='both';
  // A challenge is a private match only the challenged player can join.
  const challengeName=String(raw.challenge||'').trim().replace(/^@/,'');
  const invited=challengeName?db.users.find(u=>String(u.username).toLowerCase()===challengeName.toLowerCase()):null;
  if(challengeName&&(!invited||invited.bannedAt||invited.isAdmin||['restricted','suspended'].includes(String(invited.accountStanding||''))))return {error:'That player cannot be challenged right now.'};
  if(invited&&invited.id===user.id)return {error:'You cannot challenge yourself.'};
  const visibility=invited||String(raw.visibility)==='private'?'private':'public';
  const spectatorVisible=raw.spectatorVisible===false?false:(raw.spectatorVisible===true||String(raw.spectatorVisible||'')==='1');
  let creatorPlayerIds=[user.id],creatorTeamId=null,rosterChoice=null,teammate=null;
  if(mode==='2v2'){
    const roster=resolveRosterChoice(db,user,raw.rosterChoice);
    if(roster.error)return {error:roster.error};
    creatorPlayerIds=[user.id,roster.teammate.id];creatorTeamId=roster.team.id;rosterChoice=roster.rosterChoice;teammate=roster.teammate;
    if(strictPlatformLock&&creatorPlayerIds.some(uid=>{const u=db.users.find(x=>x.id===uid);return u&&u.platformPreference!=='both'&&u.platformPreference!==platformPreference;}))return {error:'Every player on your 2v2 roster must be compatible with the strict platform lock.'};
  }
  // entryPreset is a preset amount in cents, "custom" (use customEntryTokens) or "allin".
  // Older forms sent only customEntryTokens / allIn, which still work.
  const entryChoice=String(raw.entryPreset||'');
  // Free match: chosen explicitly (entryPreset=free or prizeType=free).
  // (raw.free===true only comes from saved settings: Quick Match after a free match.)
  const free=entryChoice==='free'||String(raw.prizeType||'')==='free'||raw.free===true;
  if(free&&!freeMatchesOn(db))return {error:'Free matches are switched off right now.'};
  let entryCents=free?0:Number(raw.entryCents||(/^\d+$/.test(entryChoice)?entryChoice:0)||100);
  const customGiven=raw.customEntryTokens!==undefined&&String(raw.customEntryTokens).trim()!=='';
  if(free)entryCents=0;
  else if(entryChoice==='custom')entryCents=customGiven?Math.round(Number(raw.customEntryTokens)*100):NaN;
  else if(!entryChoice&&customGiven)entryCents=Math.round(Number(raw.customEntryTokens)*100);
  // 2v2 entry: "split" (each pays their own entry, prize split) or "cover" (the captain pays
  // both entries and takes the whole prize; the teammate needs no balance).
  const coverMate=!free&&mode==='2v2'&&String(raw.teammateEntry||'')==='cover'&&teammate;
  // Backed (cash-prize) match: chosen explicitly, or every paid match while legacy Tokens are
  // frozen. Entries are backed Tokens or Real Money (1 Token = $1); the prize is Real Money.
  const cashMatch=!free&&(String(raw.prizeType||'')==='cash'||(String(raw.prizeType||'')!=='legacy'&&backedMatchesNow(db)));
  const bal=(uid)=>entryBalance(db,uid,cashMatch);
  if(!free&&(entryChoice==='allin'||String(raw.allIn||'')==='1'))entryCents=coverMate?Math.floor(bal(user.id)/2):Math.min(...creatorPlayerIds.map(uid=>bal(uid)));
  if(entryChoice==='custom'&&!Number.isFinite(entryCents))return {error:'Type how many Tokens you want to put in.'};
  if(cashMatch){
    if(raw.cashEntryDollars!==undefined&&String(raw.cashEntryDollars).trim()!=='')entryCents=Math.round(Number(raw.cashEntryDollars)*100);
    const problem=require('./cash').stakeProblem(db,user,coverMate?entryCents*2:entryCents,{testOverride:testCash,req:opts.req||null});
    if(problem)return {error:problem};
  }
  const min=Number(db.settings.minimumEntryCents||50),globalMax=Number(db.settings.maximumEntryCents||100000);
  const rosterMax=globalMax;
  const max=Math.min(globalMax,rosterMax);
  const invalid=!db.settings.modes.includes(mode)?'Invalid mode.'
    :!db.settings.regions.includes(region)?'Invalid region.'
    :!db.settings.rulesets.includes(ruleset)?'Invalid ruleset.'
    :!ftFormat||!(db.settings.firstToOptions||[]).includes(firstToLabel)?'Pick one of the First to options.'
    :free?''
    :!Number.isInteger(entryCents)||entryCents<min?'Minimum entry is '+money(min)+'.'
    :entryCents>globalMax?'Entry exceeds the platform maximum.'
    :coverMate&&bal(user.id)<entryCents*2?'To cover your teammate you need '+money(entryCents*2)+' available (both entries).'
    :!coverMate&&creatorPlayerIds.some(uid=>bal(uid)<entryCents)?'Every player on your roster needs at least '+money(entryCents)+' available. Your teammate has too little? Choose Cover to pay both entries.'
    :'';
  if(invalid)return {error:invalid};
  const limitBlock=matchLimitBlock(db,creatorPlayerIds);
  if(limitBlock)return {error:matchLimitMessage(limitBlock,user.id),limit:limitBlock};
  const games=enabledGames(db),gameId=games.some(g=>g.id===String(raw.gameId||''))?String(raw.gameId):games[0].id;
  if(robloxLinkMissing(db,creatorPlayerIds))return {error:'Link your Roblox account first (Settings → Connections). Every player on your side needs one.'};
  if(invited&&creatorPlayerIds.includes(invited.id))return {error:'You cannot challenge your own teammate.'};
  const match={id:id('mat'),gameId,invitedUserId:invited?invited.id:null,challenge:Boolean(invited),mode,region,ruleset,firstTo,firstToLabel,entryCents,creatorId:user.id,joinerId:null,creatorPlayerIds,joinerPlayerIds:[],creatorTeamId,joinerTeamId:null,status:'waiting',readyUserIds:[],reports:[],chat:[],events:[],cancelVotes:[],evidence:[],evidenceRound:0,platformPreference,strictPlatformLock,visibility,spectatorVisible,privateCode:visibility==='private'?generatePrivateCode():null,privateExpiresAt:visibility==='private'?new Date(Date.now()+Number(db.settings.privateMatchExpiryMinutes||60)*60000).toISOString():null,openExpiresAt:visibility==='public'?new Date(Date.now()+Math.max(5,Math.min(1440,Number(db.settings.openMatchExpiryMinutes||20)))*60000).toISOString():null,resultAvailableAt:null,resultSubmissionDeadlineAt:null,disputeDeadlineAt:null,disputePausedAt:null,createdAt:now()};
  if(cashMatch){match.prizeCurrency='USD';match.cashTest=testCash||undefined;}
  if(free)match.free=true;
  db.matches.push(match);
  {const r=lockEntry(db,match,user,entryCents,'Entry locked',{source:raw.stakeSource,req:opts.req||null});if(r.error){db.matches=db.matches.filter(m=>m!==match);return {error:r.error};}}
  addSystem(match,'Match created by @'+user.username+(teammate?' with @'+teammate.username:'')+(free?'. Free match: no entry, no prize; the result counts for ranks.':'. Captain entry locked'+(coverMate?'.':'; teammates commit their own entry when they Ready.')),'created',user.id);
  if(coverMate){const c=coverTeammate(db,match,user,teammate.id,opts.req||null);if(c.error){refund(db,match,'Cover failed: '+c.error);return {error:c.error};}}
  if(invited){addSystem(match,'@'+user.username+' challenged @'+invited.username+'. Only @'+invited.username+' can join this match.','challenge',user.id);notify(db,invited.id,'match_found','You were challenged','A player challenged you to a '+mode+' match: '+money(entryCents)+' per player. Join or decline before it expires.','/matches/'+match.id);}
  else if(visibility==='private')addSystem(match,'Private join code created. It expires if nobody joins in time.','private_code',user.id);
  user.lastMatchSettings={mode,region,ruleset,firstTo:firstToLabel,entryCents,free,platformPreference,strictPlatformLock,visibility,spectatorVisible,rosterChoice};
  const presetName=String(raw.savePresetName||'').trim().slice(0,24);
  if(presetName){
    user.savedMatchPresets=Array.isArray(user.savedMatchPresets)?user.savedMatchPresets:[];
    const next={name:presetName,...user.lastMatchSettings};
    if(user.savedMatchPresets.length>=2){
      user.savedMatchPresets.shift();
      if(user.favoritePresetIndex===0)user.favoritePresetIndex=null;
      else if(Number.isInteger(user.favoritePresetIndex)&&user.favoritePresetIndex>0)user.favoritePresetIndex-=1;
    }
    user.savedMatchPresets.push(next);
  }
  audit(db,{actorUserId:user.id,action:'match_created',targetType:'match',targetId:match.id,after:{...user.lastMatchSettings,creatorPlayerIds,creatorTeamId}});
  if(!coverMate)for(const uid of creatorPlayerIds.filter(uid=>uid!==user.id))notify(db,uid,'match_joined','Added to 2v2 match','@'+user.username+' selected you as their teammate. Your '+money(entryCents)+' entry will only lock when you personally press Ready.','/matches/'+match.id);
  return {match};
}
// Support uploads. The body is normally read up front by the server's front door
// (req.preReadBody); the boundary must be a valid RFC 2046 one and at most 12 parts are read.
function splitMultipart(buf,boundary){
  const marker=Buffer.from('--'+boundary),parts=[];let pos=0;
  while(true){
    const start=buf.indexOf(marker,pos);if(start<0)break;
    const next=buf.indexOf(marker,start+marker.length);if(next<0)break;
    if(parts.length>=12)throw Object.assign(new Error('Too many parts in the upload'),{status:400});
    let part=buf.subarray(start+marker.length,next);pos=next;
    if(part.subarray(0,2).toString()==='\r\n')part=part.subarray(2);
    if(part.length>=2&&part.subarray(part.length-2).toString()==='\r\n')part=part.subarray(0,part.length-2);
    const sep=part.indexOf(Buffer.from('\r\n\r\n'));if(sep<0)continue;
    const header=part.subarray(0,sep).toString('utf8'),data=part.subarray(sep+4);
    const name=(header.match(/;\s*name="([^"]*)"/i)||[])[1]||'';
    const filename=(header.match(/;\s*filename="([^"]*)"/i)||[])[1]||'';
    const mime=(header.match(/content-type:\s*([^\r\n]+)/i)||[])[1]||'';
    parts.push({name,filename,mime,data});
  }
  return parts;
}
function parseMultipart(req,maxBytes){
  return new Promise((resolve,reject)=>{
    const type=String(req.headers['content-type']||'');
    const m=type.match(/boundary=(?:"([^"]+)"|([^;]+))/i);
    if(!m)return reject(new Error('Missing multipart boundary'));
    const boundary=(m[1]||m[2]).trim();
    if(!/^[A-Za-z0-9'()+_,.\/:=?-]{1,70}$/.test(boundary))return reject(Object.assign(new Error('Invalid multipart boundary'),{status:400}));
    const done=(buf)=>{try{resolve(splitMultipart(buf,boundary))}catch(e){reject(e)}};
    if(req.preReadBody){if(req.preReadBody.length>maxBytes)return reject(new Error('Attachments are too large'));return done(req.preReadBody)}
    let chunks=[],size=0;
    req.on('data',c=>{size+=c.length;if(size>maxBytes){reject(new Error('Attachments are too large'));req.destroy();return}chunks.push(c)});
    req.on('end',()=>done(Buffer.concat(chunks)));req.on('error',reject);
  });
}
function attachmentContentLooksSafe(mime,data){
  const type=String(mime||'').toLowerCase();
  if(type==='image/png')return data.length>=8&&data.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]));
  if(type==='image/jpeg')return data.length>=3&&data[0]===0xff&&data[1]===0xd8&&data[2]===0xff;
  if(type==='image/gif'){const h=data.subarray(0,6).toString('ascii');return h==='GIF87a'||h==='GIF89a'}
  if(type==='image/webp')return data.length>=12&&data.subarray(0,4).toString('ascii')==='RIFF'&&data.subarray(8,12).toString('ascii')==='WEBP';
  if(type==='application/pdf')return data.length>=5&&data.subarray(0,5).toString('ascii')==='%PDF-';
  if(type==='text/plain')return !data.includes(0);
  return false;
}
function saveSupportAttachments(parts,requestId){
  const files=parts.filter(x=>x.name==='attachments'&&x.filename);
  if(files.length>5)throw new Error('Maximum 5 attachments per message');
  const out=[],dir=path.join(DATA_DIR,'uploads');fs.mkdirSync(dir,{recursive:true});
  for(const file of files){
    const mime=String(file.mime||'').toLowerCase();
    const ext=safeSupportTypes.get(mime);
    if(!ext||!attachmentContentLooksSafe(mime,file.data))throw new Error('Attachment content does not match an allowed file type');
    const attachmentId=id('att'),storageName=crypto.randomBytes(18).toString('hex')+'.'+ext;
    fs.writeFileSync(path.join(dir,storageName),file.data);
    out.push({id:attachmentId,name:path.basename(file.filename).slice(0,120),mime,size:file.data.length,kind:mime.startsWith('image/')?'image':'file',url:'/support-files/'+attachmentId,storageName,createdAt:now(),requestId});
  }
  return out;
}
// Match chat proof: images (5 MB) and short MP4/WebM videos (up to the support upload limit,
// 15 MB by default). Longer videos go in as a Streamable link. Files are checked by their content.
const MATCH_IMAGE_MAX=5*1024*1024;
function matchUploadLimit(db){return Math.max(MATCH_IMAGE_MAX,Number(db.settings.supportUploadMaxBytes||15*1024*1024));}
function videoLooksSafe(mime,data){
  if(mime==='video/mp4')return data.length>=12&&data.subarray(4,8).toString('ascii')==='ftyp';
  if(mime==='video/webm')return data.length>=4&&data[0]===0x1a&&data[1]===0x45&&data[2]===0xdf&&data[3]===0xa3;
  return false;
}
function saveMatchAttachments(db,parts,matchId){
  const files=parts.filter(x=>x.name==='files'&&x.filename&&x.data.length);
  if(files.length>3)throw new Error('Send at most 3 files at once.');
  const types={'image/png':'png','image/jpeg':'jpg','image/webp':'webp','image/gif':'gif','video/mp4':'mp4','video/webm':'webm'};
  const checked=files.map(file=>{
    const mime=String(file.mime||'').toLowerCase(),ext=types[mime],video=mime.startsWith('video/');
    if(!ext||!(video?videoLooksSafe(mime,file.data):attachmentContentLooksSafe(mime,file.data)))throw new Error('Send pictures (PNG, JPG, WebP, GIF) or short videos (MP4, WebM). For long videos, send a Streamable link.');
    if(!video&&file.data.length>MATCH_IMAGE_MAX)throw new Error('Pictures can be up to 5 MB.');
    if(video&&file.data.length>matchUploadLimit(db))throw new Error('This video is too big. Upload it to Streamable and send the link.');
    return {file,mime,ext,video};
  });
  const out=[],dir=path.join(DATA_DIR,'uploads');if(checked.length)fs.mkdirSync(dir,{recursive:true});
  for(const {file,mime,ext,video} of checked){
    const attachmentId=id('mfile'),storageName=crypto.randomBytes(18).toString('hex')+'.'+ext;
    fs.writeFileSync(path.join(dir,storageName),file.data);
    out.push({id:attachmentId,name:path.basename(file.filename).slice(0,120),mime,size:file.data.length,kind:video?'video':'image',url:'/match-files/'+matchId+'/'+attachmentId,storageName,createdAt:now()});
  }
  return out;
}
// What a viewer gets of a chat message's files (players in the match and staff only; never the stored name).
function publicAttachments(list){return (Array.isArray(list)?list:[]).map(a=>({id:a.id,name:a.name,kind:a.kind,mime:a.mime,size:a.size,url:a.url}));}
function fieldFromParts(parts,name){const x=parts.find(p=>p.name===name&&!p.filename);return x?x.data.toString('utf8'):'';}

async function handle(ctx){
  const {req,res,url,pathname,db,saveDb,send,sendJson,redirect,parseBody,requireUser,requireAdmin,requirePermission,botApiAuthorized}=ctx;
  // View-only pages (lib/roles.js VIEWABLE). A caller without requireView gets the stricter old check.
  const requireView=ctx.requireView||requirePermission;

  const supportFile=pathname.match(/^\/support-files\/(att_[a-f0-9]+)$/);
  if(req.method==='GET'&&supportFile){
    const botAuthorized=typeof botApiAuthorized==='function'&&botApiAuthorized(req);
    const auth=botAuthorized?null:requireUser(req,res,db);
    if(!botAuthorized&&!auth)return true;
    let found=null,request=null;
    for(const candidate of db.supportRequests||[]){
      for(const message of candidate.messages||[]){
        const attachment=(message.attachments||[]).find(a=>a.id===supportFile[1]&&a.storageName);
        if(attachment){found=attachment;request=candidate;break}
      }
      if(found)break;
    }
    if(!found||!request){res.writeHead(404);res.end();return true}
    if(!botAuthorized&&!supportHelpers.websiteAccess(db,auth.user,request)){res.writeHead(404);res.end();return true}
    const file=path.join(DATA_DIR,'uploads',path.basename(found.storageName));
    if(!fs.existsSync(file)){res.writeHead(404);res.end();return true}
    res.writeHead(200,require('./security').attachmentHeaders(found,fs.statSync(file).size));fs.createReadStream(file).pipe(res);return true;
  }

  // Match chat files: only the players of that match and staff who handle matches.
  const matchFile=pathname.match(/^\/match-files\/(mat_[a-f0-9]+)\/(mfile_[a-f0-9]+)$/);
  if(req.method==='GET'&&matchFile){
    const auth=requireUser(req,res,db);if(!auth)return true;
    const m=db.matches.find(x=>x.id===matchFile[1]);
    const found=m&&(participant(m,auth.user.id)||staffSeesMatches(db,auth.user))?(m.chat||[]).flatMap(x=>x.attachments||[]).find(a=>a.id===matchFile[2]&&a.storageName):null;
    if(!found){res.writeHead(404);res.end();return true}
    const file=path.join(DATA_DIR,'uploads',path.basename(found.storageName));
    if(!fs.existsSync(file)){res.writeHead(404);res.end();return true}
    res.writeHead(200,require('./security').attachmentHeaders(found,fs.statSync(file).size));fs.createReadStream(file).pipe(res);return true;
  }

  const ref=pathname.match(/^\/r\/([A-Z0-9]{6,32})$/i);
  if(req.method==='GET'&&ref){
    const owner=db.users.find(u=>String(u.referralCode||'').toUpperCase()===ref[1].toUpperCase());
    if(!owner)return redirect(res,'/?msg='+encodeURIComponent('Referral link is invalid.')),true;
    const secure=require('./auth').secureFlag();
    res.writeHead(303,{Location:'/','Set-Cookie':`pf_referral=${encodeURIComponent(owner.referralCode)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=604800${secure}`});res.end();return true;
  }

  // ---------- Account setup and the Roblox (Bloxlink) confirmation ----------
  // Page for each place the Roblox step can be opened from.
  const robloxHome=(from)=>from==='setup'?'/onboarding?connect=1':'/connections/roblox?from='+from;
  // Where the player was going before the Roblox step (Create match, a tournament...); used once.
  const takeReturn=(user)=>{const r=onboarding.safeReturn(user.onboarding?.returnTo);if(user.onboarding)delete user.onboarding.returnTo;return r;};
  const robloxFrom=(value)=>['setup','settings','profile'].includes(String(value))?String(value):'settings';
  // Runs the Bloxlink check (a GET, so it may wait on Bloxlink) and stores the result on the
  // player. The database is read again after the network call, before anything is changed.
  const runRobloxCheck=async(auth)=>{
    if(!onboarding.checkAllowed(auth.user.id))return 'Wait a few seconds before checking again.';
    const result=await onboarding.lookup(db,auth.user);
    const live=require('./store').loadDb(),me=live.users.find(u=>u.id===auth.user.id);
    if(!me)return '';
    me.onboarding=me.onboarding||{};me.onboarding.roblox=result;
    if(result.state==='error'&&result.errorKind==='auth')require('./security').logEvent(live,{type:'bloxlink_key_refused',severity:'high',userId:me.id,detail:'Bloxlink refused the BLOXLINK_API_KEY (check the key and that it belongs to the TokenBlox server).'});
    saveDb(live);return '';
  };
  const robloxPage=async(auth,from,message,extra={})=>{
    const live=require('./store').loadDb(),me=live.users.find(u=>u.id===auth.user.id)||auth.user;
    Object.defineProperty(me,'_db',{value:live,enumerable:false,configurable:true,writable:true});
    return send(res,200,v.onboardingPage(live,me,{from,message,unlinkCents:shop.shopSettings(live).unlinkCents,...extra})),true;
  };

  if(req.method==='GET'&&(pathname==='/onboarding'||pathname==='/connections/roblox')){
    const auth=requireUser(req,res,db);if(!auth)return true;
    const from=pathname==='/onboarding'?'setup':(url.searchParams.get('from')==='profile'?'profile':'settings');
    // Remember where to go back to once Roblox is connected (or Later is chosen).
    const nextParam=onboarding.safeReturn(url.searchParams.get('next'));
    if(nextParam&&auth.user.onboarding?.returnTo!==nextParam){auth.user.onboarding={...(auth.user.onboarding||{}),returnTo:nextParam};saveDb(db)}
    if(from==='setup'&&!onboarding.needsSetup(auth.user)&&auth.user.onboarding?.completedAt){const back=takeReturn(auth.user);if(back)saveDb(db);return redirect(res,back||'/dashboard'),true}
    if(from!=='setup'&&onboarding.robloxConnected(auth.user)){const back=takeReturn(auth.user);if(back){saveDb(db);return redirect(res,back),true}return redirect(res,(from==='profile'?'/profile':'/settings')+'?msg='+encodeURIComponent('Your Roblox account is already connected.')+'#connections'),true}
    let message=url.searchParams.get('msg')||'';
    // A Roblox account verified before is remembered: setup completes without asking again.
    if(from==='setup'&&onboarding.maybeComplete(db,auth.user,now(),audit)){const back=takeReturn(auth.user);saveDb(db);return redirect(res,back||'/dashboard?msg='+encodeURIComponent('Setup complete. Welcome to TokenBlox!')),true}
    // First visit after Discord: Connect Now (recommended) or Later, before any Bloxlink check.
    if(from==='setup'&&url.searchParams.get('connect')!=='1'&&!url.searchParams.has('checked')&&url.searchParams.get('check')!=='1')return robloxPage(auth,from,message,{intro:true});
    const wantsRoblox=(from!=='setup'||onboarding.step(auth.user)===3)&&!linkedAccounts.activeBlock(auth.user,'roblox');
    if(wantsRoblox){
      const stored=onboarding.storedResult(auth.user);
      if(url.searchParams.get('check')==='1'){
        const wait=await runRobloxCheck(auth);
        return redirect(res,robloxHome(from)+(robloxHome(from).includes('?')?'&':'?')+(wait?'msg='+encodeURIComponent(wait):'checked=1')),true;
      }
      if(!stored||!stored.fresh){const wait=await runRobloxCheck(auth);if(wait&&!message)message=wait}
    }
    return robloxPage(auth,from,message);
  }

  // Confirm & Connect. Uses only the account Bloxlink returned to the server for this player's
  // Discord ID (stored above); the browser just names which one it confirmed. Never replaces a
  // connected Roblox account, refuses accounts linked elsewhere and keeps the relink wait.
  // Connecting costs nothing.
  if(req.method==='POST'&&pathname==='/onboarding/roblox/confirm'){
    const auth=requireUser(req,res,db);if(!auth)return true;const body=await parseBody(req);
    const from=robloxFrom(body.from),home=robloxHome(from),back=(msg)=>(redirect(res,home+(home.includes('?')?'&':'?')+'msg='+encodeURIComponent(msg)),true);
    if(featurePaused(db,'profileEdits'))return back('Account linking is paused for maintenance.');
    const current=auth.user.connections?.roblox;
    if(current?.connected){
      if(String(current.userId)!==String(body.robloxId||''))return back('You already have a different Roblox account connected. Disconnect it in Settings first.');
      if(onboarding.maybeComplete(db,auth.user,now(),audit))saveDb(db);
      return redirect(res,from==='setup'?'/dashboard':(from==='profile'?'/profile':'/settings')+'#connections'),true;
    }
    const blocked=linkedAccounts.activeBlock(auth.user,'roblox');
    if(blocked)return back(linkedAccounts.blockMessage(blocked,'Roblox'));
    const stored=onboarding.storedResult(auth.user);
    if(!stored||!stored.fresh||stored.state!=='found'||!stored.account||String(stored.account.userId)!==String(body.robloxId||''))return back('Please check your Roblox account again before connecting.');
    const result=linkedAccounts.applyLink(db,auth.user,'roblox',{...stored.account,verifiedVia:'bloxlink'});
    if(result.error){audit(db,{actorUserId:auth.user.id,action:'roblox_link_refused',targetType:'connection',targetId:auth.user.id,after:{accountId:stored.account.userId,reason:result.error,via:'bloxlink'}});saveDb(db);return back(result.error)}
    auth.user.onboarding.roblox={...stored,state:'connected'};delete auth.user.onboarding.roblox.fresh;
    audit(db,{actorUserId:auth.user.id,action:'roblox_linked',targetType:'connection',targetId:auth.user.id,after:{accountId:stored.account.userId,username:stored.account.username,via:'bloxlink'}});
    notify(db,auth.user.id,'security','Roblox account connected','@'+stored.account.username+' (verified with Bloxlink) is now linked to your TokenBlox account.','/settings#connections');
    const finished=onboarding.maybeComplete(db,auth.user,now(),audit);
    saveDb(db);
    const msg='Roblox account @'+stored.account.username+' connected.';
    // Back to what the player was trying to do before verifying, when there is one.
    const goBack=takeReturn(auth.user);if(goBack){saveDb(db);return redirect(res,goBack+(goBack.includes('?')?'&':'?')+'msg='+encodeURIComponent(msg)),true}
    if(from==='setup')return redirect(res,finished?'/dashboard?msg='+encodeURIComponent('Setup complete. '+msg+' Welcome to TokenBlox!'):'/onboarding?connect=1&msg='+encodeURIComponent(msg)),true;
    return redirect(res,(from==='profile'?'/profile':'/settings')+'?msg='+encodeURIComponent(msg)+'#connections'),true;
  }

  // Later: setup is finished without Roblox. The player can browse, see their profile and change
  // settings; playing, joining, tournaments and money features stay closed until Roblox is
  // verified (ROBLOX_FREE_ACTIONS), and a warning banner offers Connect on every page.
  if(req.method==='POST'&&pathname==='/onboarding/roblox/later'){
    const auth=requireUser(req,res,db);if(!auth)return true;
    if(onboarding.robloxConnected(auth.user))return redirect(res,'/dashboard'),true;
    auth.user.onboarding={...(auth.user.onboarding||{}),robloxDeferredAt:auth.user.onboarding?.robloxDeferredAt||now()};
    audit(db,{actorUserId:auth.user.id,action:'onboarding_roblox_deferred',targetType:'user',targetId:auth.user.id,after:{reason:'later'}});
    const finished=onboarding.maybeComplete(db,auth.user,now(),audit);const back=takeReturn(auth.user);saveDb(db);
    return redirect(res,back||(finished?'/dashboard?msg='+encodeURIComponent('Setup complete. Connect your Roblox account any time from the banner at the top.'):'/onboarding')),true;
  }


  if(req.method==='GET'&&pathname==='/settings'){
    const auth=requireUser(req,res,db);if(!auth)return true;return send(res,200,v.settingsPage(db,auth.user,url.searchParams.get('msg')||'')),true;
  }
  if(req.method==='GET'&&pathname==='/settings/streamer'){
    const auth=requireUser(req,res,db);if(!auth)return true;return send(res,200,v.streamerSettingsPage(db,auth.user,url.searchParams.get('msg')||'')),true;
  }
  // "Getting started" guide on the home page (lib/guide.js): hidden for good with one click.
  if(req.method==='POST'&&pathname==='/guide/dismiss'){
    const auth=requireUser(req,res,db);if(!auth)return true;
    if(!auth.user.guideDismissedAt){auth.user.guideDismissedAt=now();saveDb(db);}
    return redirect(res,'/dashboard'),true;
  }
  if(req.method==='POST'&&pathname==='/recent-opponents/clear'){
    const auth=requireUser(req,res,db);if(!auth)return true;
    auth.user.recentOpponentsClearedAt=now();saveDb(db);
    return redirect(res,'/matches?msg='+encodeURIComponent('Recent opponents cleared.')),true;
  }
  if(req.method==='POST'&&pathname==='/settings/identity'){
    const auth=requireUser(req,res,db);if(!auth)return true;
    if(featurePaused(db,'profileEdits'))return redirect(res,'/settings?msg='+encodeURIComponent('Profile edits are temporarily unavailable.')),true;
    const body=await parseBody(req);
    const displayName=String(body.displayName||'').trim();
    const vipNow=shop.isVip(auth.user);
    // VIP perk: a name style for the gold username. It is only applied once the name is accepted.
    let style=null,styleChanged=false;
    if(vipNow&&body.vipNameStyle!==undefined){style=shop.VIP_NAME_STYLES.some(([k])=>k===String(body.vipNameStyle))?String(body.vipNameStyle):'gold';styleChanged=style!==shop.vipNameStyle(auth.user);}
    if(displayName.length<2||displayName.length>28)return redirect(res,'/settings?msg='+encodeURIComponent('Display name must be 2–28 characters.')),true;
    if(require('./badwords').badName(displayName))return redirect(res,'/settings?msg='+encodeURIComponent('That name cannot be used. Pick another display name.')+'&popup=bad_name'),true;
    // No hidden or text-direction characters, no markup, and nothing that poses as staff.
    if(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2060-\u206f<>]/.test(displayName))return redirect(res,'/settings?msg='+encodeURIComponent('Display names cannot contain hidden characters or < >.')),true;
    {if(!auth.user.isAdmin&&require('./badwords').looksLikeStaff(displayName))return redirect(res,'/settings?msg='+encodeURIComponent('That display name looks like a staff or TokenBlox name. Pick another one.')),true;
     if(db.users.some(u=>u.id!==auth.user.id&&String(u.username||'').toLowerCase()===displayName.toLowerCase()))return redirect(res,'/settings?msg='+encodeURIComponent('That is another player\'s username. Pick another display name.')),true;}
    const before=auth.user.displayName||auth.user.username;
    if(displayName===before){if(styleChanged){auth.user.vipNameStyle=style;saveDb(db);return redirect(res,'/settings?msg='+encodeURIComponent('Name style saved.')),true;}return redirect(res,'/settings?msg='+encodeURIComponent('Display name is already set to that value.')),true;}
    const lastChange=new Date(auth.user.displayNameChangedAt||0).getTime();
    const cooldownMs=DISPLAY_NAME_COOLDOWN_MS;
    // VIP perk: no waiting between display name changes.
    if(!vipNow&&Number.isFinite(lastChange)&&lastChange>0&&Date.now()-lastChange<cooldownMs){
      const left=cooldownMs-(Date.now()-lastChange),days=Math.floor(left/86400000),hours=Math.max(1,Math.ceil((left%86400000)/3600000));
      return redirect(res,'/settings?msg='+encodeURIComponent('You can change your display name once every 7 days (VIP: any time). Try again in '+(days?days+' day(s) and ':'')+hours+' hour(s).')+'&popup=vip_only'),true;
    }
    if(style)auth.user.vipNameStyle=style;
    auth.user.displayName=displayName;auth.user.displayNameChangedAt=now();
    audit(db,{actorUserId:auth.user.id,action:'display_name_updated',targetType:'user',targetId:auth.user.id,before,after:displayName});
    notify(db,auth.user.id,'security','Display name changed','Your TokenBlox display name changed from '+before+' to '+displayName+'.','/settings');
    saveDb(db);return redirect(res,'/settings?msg='+encodeURIComponent('Display name saved.')),true;
  }
  // Match preferences (platform, regions, personal maximum entry) were removed from Settings
  // (owner decision, October 2026); saved values stay in the record but nothing uses them.
  if(req.method==='POST'&&pathname==='/settings/notifications'){
    const auth=requireUser(req,res,db);if(!auth)return true;const body=await parseBody(req);
    auth.user.notificationPreferences={
      matches:body.matches==='1',
      support:body.support==='1',
      teams:body.teams==='1',
      referrals:body.referrals==='1',
      tournaments:body.tournaments==='1',
      announcements:body.announcements==='1',
      discordDms:body.discordDms==='1'
    };
    audit(db,{actorUserId:auth.user.id,action:'notification_preferences_updated',targetType:'user',targetId:auth.user.id,after:auth.user.notificationPreferences});
    saveDb(db);return redirect(res,'/settings?msg='+encodeURIComponent('Notification preferences saved.')),true;
  }
  if(req.method==='POST'&&pathname==='/settings/streamer'){
    const auth=requireUser(req,res,db);if(!auth)return true;const body=await parseBody(req);
    auth.user.streamerMode={enabled:body.enabled==='1',hideBalance:body.hideBalance==='1',hideEarnings:body.hideEarnings==='1',hideUsername:body.hideUsername==='1',hideMatchDetails:body.hideMatchDetails==='1'};
    saveDb(db);return redirect(res,'/settings/streamer?msg='+encodeURIComponent('Streamer Mode saved.')),true;
  }
  if(req.method==='GET'&&pathname==='/settings/streamer-preview'){
    const auth=requireUser(req,res,db);if(!auth)return true;return send(res,200,v.streamerPreviewPage(db,auth.user)),true;
  }
  if(req.method==='POST'&&pathname==='/settings/sessions/signout-others'){
    const auth=requireUser(req,res,db);if(!auth)return true;db.sessions=db.sessions.filter(s=>s.userId!==auth.user.id||s===auth.session||(auth.session&&s.tokenHash&&s.tokenHash===auth.session.tokenHash));notify(db,auth.user.id,'security','Other sessions signed out','All other TokenBlox sessions were removed.','/settings');audit(db,{actorUserId:auth.user.id,action:'sessions_revoked',targetType:'user',targetId:auth.user.id});saveDb(db);return redirect(res,'/settings?msg='+encodeURIComponent('Other sessions signed out.')),true;
  }

  if(req.method==='GET'&&pathname==='/connections'){
    const auth=requireUser(req,res,db);if(!auth)return true;return redirect(res,'/settings#connections'),true;
  }
  // ---------- Linked accounts (Roblox through Bloxlink, Twitch, X) ----------
  const linkStart=pathname.match(/^\/connections\/(roblox|twitch|x)\/connect$/);
  if(linkStart&&(req.method==='GET'||req.method==='POST')){
    const auth=requireUser(req,res,db);if(!auth)return true;
    const key=linkStart[1],from=url.searchParams.get('from')==='profile'?'profile':'settings';
    const back=(msg)=>(redirect(res,(from==='profile'?'/profile':'/settings')+'?msg='+encodeURIComponent(msg)+'#connections'),true);
    if(featurePaused(db,'profileEdits'))return back('Account linking is paused for maintenance.');
    if(!linkedAccounts.configured(key))return back(linkedAccounts.provider(key).label+' linking is not switched on yet. Staff need to add the '+linkedAccounts.provider(key).label+(key==='roblox'?' (Bloxlink) key.':' app keys.'));
    const current=auth.user.connections?.[key];
    if(current?.connected)return back('Your '+linkedAccounts.provider(key).label+' account is already connected.');
    const blocked=linkedAccounts.activeBlock(auth.user,key);
    if(blocked)return back(linkedAccounts.blockMessage(blocked,linkedAccounts.provider(key).label));
    // Roblox is never linked straight from here: the player sees the account Bloxlink found and
    // confirms it first (/connections/roblox, shared with account setup).
    if(key==='roblox'){res.writeHead(303,{Location:'/connections/roblox?from='+from});res.end();return true}
    const started=linkedAccounts.startLink(key,req);
    res.writeHead(303,{Location:started.url,'Set-Cookie':linkedAccounts.linkCookie(started.cookieValue+'.'+from)});res.end();return true;
  }
  const linkDone=pathname.match(/^\/connections\/(twitch|x)\/callback$/);
  if(req.method==='GET'&&linkDone){
    const auth=requireUser(req,res,db);if(!auth)return true;
    const key=linkDone[1],label=linkedAccounts.provider(key).label;
    const raw=String(require('./auth').parseCookies(req).pf_link||'').split('.');
    const [cookieKey,cookieState,verifier,fromRaw]=raw,from=fromRaw==='profile'?'/profile':'/settings';
    const finish=(msg)=>{res.writeHead(303,{Location:from+'?msg='+encodeURIComponent(msg)+'#connections','Set-Cookie':linkedAccounts.linkCookie('',0)});res.end();return true};
    if(url.searchParams.get('error'))return finish(label+' linking was cancelled.');
    if(cookieKey!==key||!cookieState||cookieState!==url.searchParams.get('state'))return finish('That '+label+' sign-in expired. Try Connect again.');
    try{
      const account=await linkedAccounts.finishLink(key,req,String(url.searchParams.get('code')||''),verifier);
      // After the network wait: change and save the current copy of the data, not the one read before it.
      const live=require('./store').loadDb(),me=live.users.find(u=>u.id===auth.user.id);
      if(!me)return finish('Could not link your '+label+' account.');
      const blocked=linkedAccounts.activeBlock(me,key);
      if(blocked)return finish(linkedAccounts.blockMessage(blocked,label));
      const result=linkedAccounts.applyLink(live,me,key,account);
      if(result.error){audit(live,{actorUserId:me.id,action:key+'_link_refused',targetType:'connection',targetId:me.id,after:{accountId:account.userId,reason:result.error}});saveDb(live);return finish(result.error)}
      audit(live,{actorUserId:me.id,action:key+'_linked',targetType:'connection',targetId:me.id,after:{accountId:account.userId,username:account.username}});
      notify(live,me.id,'security',label+' account connected','@'+account.username+' is now linked to your TokenBlox account.',from);
      saveDb(live);return finish(label+' account @'+account.username+' connected.');
    }catch(err){return finish(err.message||('Could not link your '+label+' account.'))}
  }
  const linkRemove=pathname.match(/^\/connections\/(roblox|twitch|x)\/remove$/);
  if(req.method==='POST'&&linkRemove){
    const auth=requireUser(req,res,db);if(!auth)return true;
    const body=await parseBody(req),key=linkRemove[1],from=body.from==='profile'?'/profile':body.from==='shop'?'/shop':'/settings';
    const back=(msg)=>(redirect(res,from+'?'+(from==='/shop'?'tab=tools&':'')+'msg='+encodeURIComponent(msg)+(from==='/shop'?'':'#connections')),true);
    const c=auth.user.connections?.[key];
    // The Roblox unlink fee is the Shop's "Unlink Game Account" price (Admin → Platform → Shop & VIP).
    const p={...linkedAccounts.provider(key)};if(key==='roblox')p.unlinkFeeCents=shop.shopSettings(db).unlinkCents;
    if(!c?.connected)return back('No '+p.label+' account is connected.');
    if(key==='roblox'&&linkedAccounts.activeMatchFor(db,auth.user.id))return back('Finish or cancel your current match before disconnecting Roblox.');
    if(p.unlinkFeeCents){
      if(featurePaused(db,'transactions'))return back('Token account changes are temporarily unavailable.');
      const body=await parseBody(req);
      const paid=require('./economy').sell(db,auth.user,{sku:'service:unlink:'+key,name:p.label+' account unlink',priceCents:p.unlinkFeeCents,category:'services',type:'roblox_unlink',note:p.label+' account unlink fee',payWith:body.payWith==='cash'?'cash':'tokens',requestKey:body.requestKey||null,deliver:()=>{}});
      if(paid.error)return back(paid.error.replace(/^You need/,'You need')+' (to disconnect '+p.label+')');
    }
    const before={...c};
    auth.user.connections[key]={connected:false,username:null,userId:null,connectedAt:null,previousUserId:c.userId||null,relinkAvailableAt:p.relinkCooldownHours?new Date(Date.now()+p.relinkCooldownHours*3600000).toISOString():null};
    audit(db,{actorUserId:auth.user.id,action:key+'_unlinked',targetType:'connection',targetId:auth.user.id,before,after:auth.user.connections[key]});
    notify(db,auth.user.id,'security',p.label+' account disconnected',p.unlinkFeeCents?money(p.unlinkFeeCents)+' was charged and recorded in Transactions.':'@'+(c.username||'account')+' is no longer linked.',from);
    saveDb(db);return back(p.label+' account disconnected'+(p.unlinkFeeCents?' ('+money(p.unlinkFeeCents)+' fee).':'.'));
  }

  if(req.method==='GET'&&pathname==='/notifications'){
    const auth=requireUser(req,res,db);if(!auth)return true;return send(res,200,v.notificationsPage(db,auth.user,{tab:url.searchParams.get('tab')||'all',page:Number(url.searchParams.get('page')||1)},url.searchParams.get('msg')||'')),true;
  }
  if(req.method==='POST'&&pathname==='/notifications/read-all'){
    const auth=requireUser(req,res,db);if(!auth)return true;const body=await parseBody(req);
    // An explicit "mark all read" is saved at once.
    if(markNotificationsRead(db,auth.user.id))saveDb(db);
    // From the bell drop-down, stay on the page the player was on (same site only).
    const back=String(body.returnTo||'');
    let referer='';try{const u=new URL(String(req.headers.referer||''));if(u.host===req.headers.host&&u.pathname.startsWith('/')&&!u.pathname.startsWith('//'))referer=u.pathname+u.search}catch{}
    return redirect(res,/^\/notifications(\?[a-z0-9=&]*)?$/i.test(back)?back:referer||'/notifications'),true;
  }
  const notificationRead=pathname.match(/^\/notifications\/(ntf_[a-f0-9]+)\/read$/);
  if(req.method==='POST'&&notificationRead){
    const auth=requireUser(req,res,db);if(!auth)return true;const body=await parseBody(req);
    const n=db.notifications.find(x=>x.id===notificationRead[1]&&x.userId===auth.user.id);
    if(n&&!n.readAt){n.readAt=now();saveDb(db)}
    const back=String(body.returnTo||'');
    return redirect(res,/^\/notifications(\?[a-z0-9=&]*)?$/i.test(back)?back:'/notifications'),true;
  }
  const notificationOpen=pathname.match(/^\/notifications\/(ntf_[a-f0-9]+)\/open$/);
  if(req.method==='GET'&&notificationOpen){
    const auth=requireUser(req,res,db);if(!auth)return true;const n=db.notifications.find(x=>x.id===notificationOpen[1]&&x.userId===auth.user.id);if(!n)return redirect(res,'/notifications'),true;n.readAt=n.readAt||now();saveDb(db);return redirect(res,require('./security').isLocalPath(n.href)?n.href:'/notifications'),true;
  }

  if(req.method==='GET'&&pathname==='/referrals'){
    const auth=requireUser(req,res,db);if(!auth)return true;return send(res,200,v.referralsPage(db,auth.user,url.searchParams.get('msg')||'')),true;
  }
  if(req.method==='GET'&&pathname==='/api/search/players'){
    const auth=requireUser(req,res,db);if(!auth)return true;
    const players=playerCard.searchPlayers(db,url.searchParams.get('q')||'',{limit:8,includeHidden:auth.user.isAdmin}).map(r=>({username:r.user.username,displayName:r.user.displayName||r.user.username,wins:r.stats.wins,losses:r.stats.losses,matchedOn:r.matchedOn,vip:playerCard.isVip(r.user)}));
    return sendJson(res,200,{players}),true;
  }

  // Player card pop-up and Compare (JSON for the shared /app.js script).
  const cardRoute=pathname.match(/^\/api\/players\/([A-Za-z0-9_]{3,20})\/(card|compare)$/);
  if(req.method==='GET'&&cardRoute){
    const auth=requireUser(req,res,db);if(!auth)return true;
    const target=db.users.find(u=>u.username.toLowerCase()===decodeURIComponent(cardRoute[1]).toLowerCase());
    if(!target||((target.profileHiddenAt||target.bannedAt)&&!auth.user.isAdmin&&target.id!==auth.user.id))return sendJson(res,404,{message:'This player does not exist or their profile is hidden.'}),true;
    if(cardRoute[2]==='compare')return sendJson(res,200,playerCard.compareData(db,auth.user,target)),true;
    return sendJson(res,200,playerCard.cardData(db,auth.user,target,url.searchParams.get('period')==='month'?'month':'all')),true;
  }

  if(req.method==='GET'&&pathname==='/search'){
    const auth=requireUser(req,res,db);if(!auth)return true;return send(res,200,v.searchPage(db,auth.user,url.searchParams.get('q')||'')),true;
  }
  if(req.method==='POST'&&pathname==='/wallet/token-request'){
    const auth=requireUser(req,res,db);if(!auth)return true;
    if(featurePaused(db,'transactions')||featurePaused(db,'tokenRequests'))return redirect(res,'/wallet?msg='+encodeURIComponent('Token requests are temporarily unavailable.')+'#tokenPurchase'),true;
    if(auth.user.tokenPurchaseBlocked)return redirect(res,'/wallet?msg='+encodeURIComponent('Token requests are disabled for this account.')),true;
    const body=await parseBody(req),amountCents=Math.round(Number(body.amountTokens||0)*100),referralCode=String(body.referralCode||'').trim().toUpperCase().slice(0,32);
    if(!tokenPurchaseOptions.has(amountCents))return redirect(res,'/wallet?msg='+encodeURIComponent('Choose one of the available Token amounts.')),true;
    db.tokenPurchaseRequests=Array.isArray(db.tokenPurchaseRequests)?db.tokenPurchaseRequests:[];
    if(db.tokenPurchaseRequests.some(x=>x.userId===auth.user.id&&x.status==='pending'))return redirect(res,'/wallet?msg='+encodeURIComponent('You already have a Token request waiting for admin review.')),true;
    const request={id:id('tpr'),userId:auth.user.id,amountCents,referralCode:referralCode||null,status:'pending',createdAt:now(),handledAt:null,handledByUserId:null,decisionReason:null,transactionId:null};
    db.tokenPurchaseRequests.push(request);
    for(const admin of require('./roles').staffWith(db,'token_requests'))notify(db,admin.id,'admin','Token request pending','@'+auth.user.username+' requested '+money(amountCents)+'.','/admin');
    audit(db,{actorUserId:auth.user.id,action:'token_purchase_requested',targetType:'token_request',targetId:request.id,after:{amountCents,referralCode:request.referralCode}});
    saveDb(db);return redirect(res,'/wallet?msg='+encodeURIComponent('Token request submitted for admin review.')),true;
  }

  if(req.method==='POST'&&pathname==='/wallet/redeem'){
    const auth=requireUser(req,res,db);if(!auth)return true;
    const m=db.settings.maintenance||{};
    if(m.enabled||m.transactions||m.giftCards)return redirect(res,'/wallet?msg='+encodeURIComponent('Gift card redemption is temporarily unavailable.')+'#redeem'),true;
    {const cb=require('./countries').blockMessage(db,req,auth.user,'giftcard_redeem');if(cb)return redirect(res,'/wallet?msg='+encodeURIComponent(cb)+'#redeem'),true;}
    const body=await parseBody(req),result=giftCards.redeemGiftCard(db,auth.user,body.code);
    if(result.error){if(result.counted)saveDb(db);return redirect(res,'/wallet?msg='+encodeURIComponent(result.error)+'#redeem'),true}
    saveDb(db);return redirect(res,'/wallet?msg='+encodeURIComponent('Gift card redeemed: '+money(result.creditedCents??result.card.amountCents)+' added to your wallet.')),true;
  }

  if(req.method==='GET'&&pathname==='/admin/gift-cards'){
    const auth=requireView(req,res,db,'gift_cards');if(!auth)return true;
    return send(res,200,v.adminGiftCardsPage(db,auth.user,url.searchParams.get('msg')||'',{status:url.searchParams.get('status')||'all',q:url.searchParams.get('q')||'',created:url.searchParams.get('created')||''})),true;
  }
  if(req.method==='POST'&&pathname==='/admin/gift-cards'){
    const auth=requirePermission(req,res,db,'gift_cards');if(!auth)return true;
    const body=await parseBody(req);
    // Gift cards hold Tokens: a fresh two-step code and a reason, like a grant (security review, October 2026).
    const problem=freshCodeProblem(db,auth)||reasonProblem(body.reason);if(problem)return redirect(res,'/admin/gift-cards?msg='+encodeURIComponent(problem)),true;
    const result=giftCards.createGiftCards(db,auth.user,body);
    if(result.error)return redirect(res,'/admin/gift-cards?msg='+encodeURIComponent(result.error)),true;
    saveDb(db);
    const created=result.cards.map(c=>c.id).join(',');
    return redirect(res,'/admin/gift-cards?created='+encodeURIComponent(created)+'&msg='+encodeURIComponent(result.cards.length===1?'Gift card created.':result.cards.length+' gift cards created.')),true;
  }
  // Reseller gift card inventory (owner, fresh two-step code): create a batch, export its codes
  // for the reseller, and activate sold codes (backed from business funds). lib/giftcards.js.
  const resellerRoute=pathname==='/admin/gift-cards/reseller'?['create']:pathname.match(/^\/admin\/gift-cards\/batches\/(gfb_[a-f0-9]+)\/(activate|export\.csv)$/);
  if(resellerRoute&&(req.method==='POST'||(req.method==='GET'&&resellerRoute[2]==='export.csv'))){
    const auth=requirePermission(req,res,db,'gift_cards');if(!auth)return true;
    const back=(msg)=>(redirect(res,'/admin/gift-cards?msg='+encodeURIComponent(msg)+'#reseller'),true);
    if(!require('./roles').isOwner(auth.user))return back('Only the owner can manage reseller gift cards.');
    const mfa=require('./mfa');
    if(!mfa.enabled(auth.user)||!mfa.fresh(auth.session,require('./financeAdmin').settings(db).mfaWindowMinutes))return back('Enter your two-step code in Admin → Finance first.');
    if(resellerRoute[0]==='create'){
      const body=await parseBody(req),r=giftCards.createResellerBatch(db,auth.user,body);
      if(r.error)return back(r.error);
      saveDb(db);return back(r.quantity+' inactive codes created for '+String(body.reseller||'the reseller')+'. Export them, then activate the ones that sell.');
    }
    if(resellerRoute[2]==='activate'){
      const body=await parseBody(req),r=giftCards.activateResellerCards(db,auth.user,resellerRoute[1],body.count,body.saleRef);
      if(r.error)return back(r.error);
      saveDb(db);return back(r.activated+' codes activated, '+money(r.totalCents)+' set aside from business funds.');
    }
    const r=giftCards.exportResellerBatch(db,auth.user,resellerRoute[1]);
    if(r.error)return back(r.error);
    saveDb(db);
    res.writeHead(200,{'Content-Type':'text/csv; charset=utf-8','Content-Disposition':'attachment; filename="tokenblox-'+resellerRoute[1]+'.csv"','Cache-Control':'no-store'});
    res.end(r.csv);return true;
  }
  const giftCardToggle=pathname.match(/^\/admin\/gift-cards\/(gft_[a-f0-9]+)\/(disable|enable)$/);
  if(req.method==='POST'&&giftCardToggle){
    const auth=requirePermission(req,res,db,'gift_cards');if(!auth)return true;
    const body=await parseBody(req);
    if(giftCardToggle[2]==='enable'){const codeProblem=freshCodeProblem(db,auth);if(codeProblem)return redirect(res,'/admin/gift-cards?msg='+encodeURIComponent(codeProblem)),true;}
    const result=giftCards.setGiftCardDisabled(db,auth.user,giftCardToggle[1],giftCardToggle[2]==='disable',body.reason);
    if(result.error)return redirect(res,'/admin/gift-cards?msg='+encodeURIComponent(result.error)),true;
    saveDb(db);return redirect(res,'/admin/gift-cards?msg='+encodeURIComponent(giftCardToggle[2]==='disable'?'Gift card disabled.':'Gift card enabled again.')),true;
  }

  if(req.method==='POST'&&pathname==='/profile/customize'){
    const auth=requireUser(req,res,db);if(!auth)return true;
    const body=await parseBody(req),avatarId=String(body.avatar||'default'),titleId=String(body.title||'newbie'),borderId=String(body.border||'none'),backgroundId=String(body.background||auth.user.profileCosmetics?.background||'none');
    const ownedAvatars=Array.isArray(auth.user.ownedAvatars)?auth.user.ownedAvatars:['default'];
    const ownedTitles=Array.isArray(auth.user.ownedTitles)?auth.user.ownedTitles:['newbie'];
    // "none" means no border and is always allowed.
    const ownedBorders=['none',...(Array.isArray(auth.user.ownedBorders)?auth.user.ownedBorders:[])];
    if(!cosmeticCatalog.avatar.has(avatarId)||!ownedAvatars.includes(avatarId)||!cosmeticCatalog.title.has(titleId)||!ownedTitles.includes(titleId)||!cosmeticCatalog.border.has(borderId)||!ownedBorders.includes(borderId)||!(backgroundId==='none'||(knownCosmetic('background',backgroundId)&&(auth.user.ownedBackgrounds||[]).includes(backgroundId)))){
      return redirect(res,'/profile?msg='+encodeURIComponent('One or more selected profile items are not unlocked.')),true;
    }
    const before={...(auth.user.profileCosmetics||{})};
    auth.user.profileCosmetics={avatar:avatarId,title:titleId,border:borderId,background:backgroundId};
    audit(db,{actorUserId:auth.user.id,action:'profile_cosmetics_updated',targetType:'user',targetId:auth.user.id,before,after:auth.user.profileCosmetics});
    saveDb(db);return redirect(res,'/profile?msg='+encodeURIComponent('Profile customization saved.')),true;
  }

  const tokenRequestAction=pathname.match(/^\/admin\/token-requests\/(tpr_[a-f0-9]+)\/(approve|reject)$/);
  if(req.method==='POST'&&tokenRequestAction){
    const auth=requirePermission(req,res,db,'token_requests');if(!auth)return true;
    const request=(db.tokenPurchaseRequests||[]).find(x=>x.id===tokenRequestAction[1]);
    if(!request||request.status!=='pending')return redirect(res,'/admin?msg='+encodeURIComponent('Token request is no longer pending.')),true;
    const target=db.users.find(u=>u.id===request.userId);
    if(!target)return redirect(res,'/admin?msg='+encodeURIComponent('Request owner was not found.')),true;
    if(target.id===auth.user.id&&!require('./roles').isOwner(auth.user))return redirect(res,'/admin?msg='+encodeURIComponent('Another staff member has to decide your own Token request.')),true;
    const body=await parseBody(req),decision=tokenRequestAction[2],reason=String(body.reason||'').trim().slice(0,500);
    if(decision==='reject'&&reason.length<5)return redirect(res,'/admin?msg='+encodeURIComponent('A rejection reason of at least 5 characters is required.')),true;
    if(request.status!=='pending')return redirect(res,'/admin?msg='+encodeURIComponent('Token request is no longer pending.')),true;
    // 1 Token = $1 of real backing: a Token request can no longer add Tokens. Players buy Tokens
    // through a verified payment; requests can only be answered (rejected) here.
    if(decision==='approve')return redirect(res,'/admin?msg='+encodeURIComponent('Token requests can no longer add Tokens: every Token needs a verified payment. Reject it with a note pointing the player to Wallet → Buy Tokens.')),true;
    request.status=decision==='approve'?'approved':'rejected';request.handledAt=now();request.handledByUserId=auth.user.id;request.decisionReason=reason||null;
    if(decision==='approve'){
      const tx=appendLedger(db,{userId:target.id,amountCents:Number(request.amountCents||0),type:'test_purchase_credit',note:'Admin-approved test Token request',actorUserId:auth.user.id});
      request.transactionId=tx.id;
      notify(db,target.id,'security','Token request approved',money(request.amountCents)+' was added to your test Token balance.','/wallet');
    }else notify(db,target.id,'security','Token request rejected',reason||'Your Token request was not approved.','/wallet');
    audit(db,{actorUserId:auth.user.id,action:'token_request_'+decision,targetType:'token_request',targetId:request.id,after:{status:request.status,reason,transactionId:request.transactionId}});
    saveDb(db);return redirect(res,'/admin?msg='+encodeURIComponent('Token request '+request.status+'.')),true;
  }

  const tokenRequestBlock=pathname.match(/^\/admin\/users\/(usr_[a-f0-9]+)\/token-requests\/(block|unblock)$/);
  if(req.method==='POST'&&tokenRequestBlock){
    const auth=requirePermission(req,res,db,'token_requests');if(!auth)return true;const target=db.users.find(u=>u.id===tokenRequestBlock[1]);
    const body=await parseBody(req),back=moderation.adminReturn(body);
    if(!target)return redirect(res,moderation.withMsg(back,'Player not found.')),true;if(!require('./roles').canActOn(auth.user,target))return redirect(res,moderation.withMsg(back,'You can only do this to players ranked below you.')),true;
    const blocked=tokenRequestBlock[2]==='block';const before=Boolean(target.tokenPurchaseBlocked);target.tokenPurchaseBlocked=blocked;
    if(blocked){for(const request of db.tokenPurchaseRequests||[])if(request.userId===target.id&&request.status==='pending'){request.status='rejected';request.handledAt=now();request.handledByUserId=auth.user.id;request.decisionReason='Token requests disabled by staff.'}}
    moderation.addHistory(target,{action:blocked?'token_requests_blocked':'token_requests_restored',byUserId:auth.user.id});
    audit(db,{actorUserId:auth.user.id,action:blocked?'token_requests_blocked':'token_requests_unblocked',targetType:'user',targetId:target.id,before,after:blocked});
    notify(db,target.id,'security','Token request access updated',blocked?'Staff disabled Token requests for your account.':'Staff restored Token requests for your account.','/wallet');
    saveDb(db);return redirect(res,moderation.withMsg(back,blocked?'Token requests blocked for @'+target.username+'.':'Token requests restored for @'+target.username+'.')),true;
  }

  const sharedNetwork=pathname.match(/^\/admin\/users\/(usr_[a-f0-9]+)\/shared-network\/(allow|block)$/);
  if(req.method==='POST'&&sharedNetwork){
    const auth=requirePermission(req,res,db,'shared_network');if(!auth)return true;const target=db.users.find(u=>u.id===sharedNetwork[1]);
    const body=await parseBody(req),back=moderation.adminReturn(body);
    if(!target)return redirect(res,moderation.withMsg(back,'Player not found.')),true;if(!require('./roles').canActOn(auth.user,target))return redirect(res,moderation.withMsg(back,'You can only do this to players ranked below you.')),true;
    target.allowSharedNetwork=sharedNetwork[2]==='allow';
    moderation.addHistory(target,{action:target.allowSharedNetwork?'shared_network_allowed':'shared_network_blocked',reason:String(body.reason||'').trim().slice(0,300)||null,byUserId:auth.user.id});
    audit(db,{actorUserId:auth.user.id,action:target.allowSharedNetwork?'shared_network_allowed':'shared_network_blocked',targetType:'user',targetId:target.id,before:{allowSharedNetwork:!target.allowSharedNetwork},after:{allowSharedNetwork:target.allowSharedNetwork},reason:String(body.reason||'').trim().slice(0,300)||null});
    saveDb(db);return redirect(res,moderation.withMsg(back,target.allowSharedNetwork?'@'+target.username+' may now play against players on the same connection.':'Same-connection protection is back on for @'+target.username+'.')),true;
  }

  // Only staff can change a TokenBlox username. Old names are remembered so nobody else can
  // take one to impersonate the player, and old profile links redirect.
  const usernameAdmin=pathname.match(/^\/admin\/users\/(usr_[a-f0-9]+)\/username$/);
  if(req.method==='POST'&&usernameAdmin){
    const auth=requirePermission(req,res,db,'usernames');if(!auth)return true;const target=db.users.find(u=>u.id===usernameAdmin[1]);
    const body=await parseBody(req),back=moderation.adminReturn(body);
    if(!target)return redirect(res,moderation.withMsg(back,'Player not found.')),true;if(!require('./roles').canActOn(auth.user,target))return redirect(res,moderation.withMsg(back,'You can only do this to players ranked below you.')),true;
    const next=String(body.username||'').trim().replace(/^@/,''),reason=String(body.reason||'').trim().slice(0,300);
    const taken=(name)=>db.users.some(u=>u.id!==target.id&&(u.username.toLowerCase()===name.toLowerCase()||(u.previousUsernames||[]).some(x=>String(x.username||'').toLowerCase()===name.toLowerCase())));
    const invalid=!/^[A-Za-z0-9_]{3,20}$/.test(next)?'Usernames are 3–20 letters, numbers or underscores.'
      :require('./badwords').badName(next)?'That username cannot be used.'
      :next===target.username?'That is already their username.'
      :taken(next)?'That username is used (or was used) by another player.'
      :reason.length<3?'Add a short reason.':'';
    if(invalid)return redirect(res,moderation.withMsg(back,invalid)),true;
    const before=target.username;
    target.previousUsernames=[...(Array.isArray(target.previousUsernames)?target.previousUsernames:[]),{username:before,changedAt:now(),byUserId:auth.user.id}].slice(-10);
    target.username=next;
    moderation.addHistory(target,{action:'username_changed',reason:'@'+before+' → @'+next+(reason?' · '+reason:''),byUserId:auth.user.id});
    audit(db,{actorUserId:auth.user.id,action:'username_changed',targetType:'user',targetId:target.id,before,after:next,reason});
    notify(db,target.id,'security','Username changed','Staff changed your TokenBlox username from @'+before+' to @'+next+'.','/settings');
    saveDb(db);return redirect(res,moderation.withMsg(back,'@'+before+' is now @'+next+'.')),true;
  }

  // Chat restriction: the player can still play, but cannot write in match chats for a while.
  const chatRestrict=pathname.match(/^\/admin\/users\/(usr_[a-f0-9]+)\/chat-restrict$/);
  if(req.method==='POST'&&chatRestrict){
    const auth=requirePermission(req,res,db,'chat_restrict');if(!auth)return true;const target=db.users.find(u=>u.id===chatRestrict[1]);
    const body=await parseBody(req),back=moderation.adminReturn(body);
    if(!target)return redirect(res,moderation.withMsg(back,'Player not found.')),true;if(!require('./roles').canActOn(auth.user,target))return redirect(res,moderation.withMsg(back,'You can only do this to players ranked below you.')),true;
    const hours=[0,24,168,720].includes(Number(body.hours))?Number(body.hours):24,reason=String(body.reason||'').trim().slice(0,300);
    if(reason.length<3)return redirect(res,moderation.withMsg(back,'Add a short reason.')),true;
    const chatBefore=target.chatRestrictedUntil||null;
    target.chatRestrictedUntil=hours?new Date(Date.now()+hours*3600000).toISOString():null;
    moderation.addHistory(target,{action:hours?'chat_restricted':'chat_restriction_lifted',reason:(hours?hours+' hours · ':'')+reason,byUserId:auth.user.id});
    audit(db,{actorUserId:auth.user.id,action:hours?'chat_restricted':'chat_restriction_lifted',targetType:'user',targetId:target.id,before:chatBefore,after:target.chatRestrictedUntil,reason});
    notify(db,target.id,'moderation',hours?'Match chat restricted':'Match chat restored',hours?'You cannot write in match chats until '+new Date(target.chatRestrictedUntil).toUTCString().slice(5,22)+' UTC. Reason: '+reason:'You can write in match chats again.','/rules');
    saveDb(db);return redirect(res,moderation.withMsg(back,hours?'@'+target.username+' cannot use match chat for '+(hours>=168?hours/24+' days':hours+' hours')+'.':'@'+target.username+' can chat again.')),true;
  }

  const vipAdmin=pathname.match(/^\/admin\/users\/(usr_[a-f0-9]+)\/vip$/);
  if(req.method==='POST'&&vipAdmin){
    const auth=requirePermission(req,res,db,'vip');if(!auth)return true;const target=db.users.find(u=>u.id===vipAdmin[1]);
    const body=await parseBody(req),back=moderation.adminReturn(body);
    if(!target)return redirect(res,moderation.withMsg(back,'Player not found.')),true;if(!require('./roles').canActOn(auth.user,target))return redirect(res,moderation.withMsg(back,'You can only do this to players ranked below you.')),true;
    const days=[0,7,30].includes(Number(body.days))?Number(body.days):30,reason=String(body.reason||'').trim().slice(0,300);
    if(reason.length<3)return redirect(res,moderation.withMsg(back,'Add a short reason.')),true;
    const before=target.vipUntil||null;
    if(days===0){target.vipUntil=null;shop.stopVipRenewal(target,'VIP removed by staff');}
    else target.vipUntil=new Date(Math.max(Date.now(),Date.parse(target.vipUntil||0)||0)+days*86400000).toISOString();
    target.vipReminderFor=null;
    moderation.addHistory(target,{action:days?'vip_granted':'vip_removed',reason:(days?days+' days · ':'')+reason,byUserId:auth.user.id});
    audit(db,{actorUserId:auth.user.id,action:days?'vip_granted':'vip_removed',targetType:'user',targetId:target.id,before,after:target.vipUntil,reason});
    if(days)notify(db,target.id,'shop','You got VIP','Staff gave you '+days+' days of VIP. Your username is gold now.','/shop?tab=vip');
    saveDb(db);return redirect(res,moderation.withMsg(back,days?'@'+target.username+' has VIP until '+new Date(target.vipUntil).toUTCString().slice(5,22)+' UTC.':'VIP removed from @'+target.username+'.')),true;
  }

  // Profile background pictures (uploaded by the owner): only our own file names, from data/backgrounds.
  const bgFile=pathname.match(/^\/bg\/(bgc_[a-f0-9]{16}\.(png|jpg|webp))$/);
  if((req.method==='GET'||req.method==='HEAD')&&bgFile){
    const file=path.join(DATA_DIR,'backgrounds',bgFile[1]);
    let data;try{data=fs.readFileSync(file)}catch{res.writeHead(404);res.end();return true}
    res.writeHead(200,{'Content-Type':{png:'image/png',jpg:'image/jpeg',webp:'image/webp'}[bgFile[2]],'Content-Length':data.length,'Cache-Control':'public,max-age=86400','X-Content-Type-Options':'nosniff','Content-Security-Policy':"default-src 'none'; img-src 'self'; style-src 'none'; sandbox"});
    res.end(req.method==='HEAD'?undefined:data);return true;
  }
  // Owner: add a profile background from a picture (PNG, JPG or WebP up to 2 MB). The file
  // type is checked from its first bytes, never from its name, and it is saved under a new
  // random name.
  if(req.method==='POST'&&pathname==='/admin/shop/backgrounds'){
    const auth=requirePermission(req,res,db,'platform');if(!auth)return true;
    const back=(msg)=>(redirect(res,'/admin/platform?msg='+encodeURIComponent(msg)+'#backgrounds-admin'),true);
    if(!require('./roles').isOwner(auth.user))return back('Only the owner can add backgrounds.');
    let parts;try{parts=await parseMultipart(req,2*1024*1024+64*1024)}catch(e){return back(/too large/i.test(e.message)?'The picture is too big. Use one up to 2 MB.':'The upload could not be read.')}
    const field=(n)=>String((parts.find(x=>x.name===n&&!x.filename)||{}).data||'').trim();
    const name=field('name').slice(0,40),priceCents=Math.round(Number(field('priceTokens'))*100),rarity=shop.RARITIES[field('rarity')]?field('rarity'):'rare';
    const img=parts.find(x=>x.name==='image'&&x.filename);
    if(name.length<2)return back('Give the background a name (2 to 40 characters).');
    if(require('./badwords').badName(name))return back('That name cannot be used.');
    if(!Number.isInteger(priceCents)||priceCents<50||priceCents>100000)return back('The price must be between 0.5 and 1000 Tokens.');
    if(!img||!img.data?.length)return back('Choose a picture.');
    if(img.data.length>2*1024*1024)return back('The picture is too big. Use one up to 2 MB.');
    const ext=['image/png','image/jpeg','image/webp'].find(t=>attachmentContentLooksSafe(t,img.data));
    if(!ext)return back('Only PNG, JPG or WebP pictures can be used.');
    const id='bgc_'+require('crypto').randomBytes(8).toString('hex'),file=id+'.'+({'image/png':'png','image/jpeg':'jpg','image/webp':'webp'}[ext]);
    const dir=path.join(DATA_DIR,'backgrounds');fs.mkdirSync(dir,{recursive:true});fs.writeFileSync(path.join(dir,file),img.data,{flag:'wx'});
    db.settings.shop={...(db.settings.shop||{})};db.settings.shop.customBackgrounds=[...(db.settings.shop.customBackgrounds||[]),{id,file,name,priceCents,rarity,enabled:true,createdAt:now(),createdByUserId:auth.user.id}];
    shop.registerCustomBackgrounds(db);
    for(const u of db.users)if(require('./roles').isOwner(u)){u.ownedBackgrounds=[...new Set([...(u.ownedBackgrounds||[]),id])];}
    audit(db,{actorUserId:auth.user.id,action:'shop_background_added',targetType:'shop',targetId:id,after:{name,priceCents,rarity,bytes:img.data.length}});
    saveDb(db);return back('Background "'+name+'" added to the Shop.');
  }
  const bgToggle=pathname.match(/^\/admin\/shop\/backgrounds\/(bgc_[a-f0-9]{16})\/(enable|disable)$/);
  if(req.method==='POST'&&bgToggle){
    const auth=requirePermission(req,res,db,'platform');if(!auth)return true;
    if(!require('./roles').isOwner(auth.user))return redirect(res,'/admin/platform?msg='+encodeURIComponent('Only the owner can change backgrounds.')),true;
    const b=(db.settings.shop?.customBackgrounds||[]).find(x=>x.id===bgToggle[1]);
    if(!b)return redirect(res,'/admin/platform?msg='+encodeURIComponent('Background not found.')),true;
    b.enabled=bgToggle[2]==='enable';shop.registerCustomBackgrounds(db);
    audit(db,{actorUserId:auth.user.id,action:'shop_background_'+(b.enabled?'shown':'hidden'),targetType:'shop',targetId:b.id});
    saveDb(db);return redirect(res,'/admin/platform?msg='+encodeURIComponent(b.enabled?'Background is in the Shop again.':'Background hidden from the Shop. Players who bought it keep it.')+'#backgrounds-admin'),true;
  }

  const cosmeticAdmin=pathname.match(/^\/admin\/users\/(usr_[a-f0-9]+)\/cosmetics$/);
  if(req.method==='POST'&&cosmeticAdmin){
    const auth=requirePermission(req,res,db,'cosmetics');if(!auth)return true;const target=db.users.find(u=>u.id===cosmeticAdmin[1]);
    const body=await parseBody(req),back=moderation.adminReturn(body),combo=String(body.item||'').match(/^(avatar|title|border|background|sticker|all):(.+)$/),type=combo?combo[1]:String(body.type||''),item=combo?combo[2]:String(body.item||''),action=String(body.action||'grant');
    if(!target)return redirect(res,moderation.withMsg(back,'Player not found.')),true;if(!require('./roles').canActOn(auth.user,target))return redirect(res,moderation.withMsg(back,'You can only do this to players ranked below you.')),true;
    if(type==='all'){
      // Owner only: every item that exists, in one go.
      if(!require('./roles').isOwner(auth.user))return redirect(res,moderation.withMsg(back,'Only the owner can give everything at once.')),true;
      let added=0;
      for(const [t,list] of Object.entries(require('./shop').allCosmetics())){const f=cosmeticField[t];if(!f)continue;target[f]=Array.isArray(target[f])?target[f]:[];for(const [id] of list){if(id==='none'||target[f].includes(id))continue;target[f].push(id);added++;}}
      audit(db,{actorUserId:auth.user.id,action:'profile_cosmetic_granted_all',targetType:'user',targetId:target.id,after:{added}});
      notify(db,target.id,'shop','You got every item','The owner gave you every avatar, title, border, background and sticker.','/profile?customize=1');
      saveDb(db);return redirect(res,moderation.withMsg(back,'@'+target.username+' now owns everything ('+added+' new items).')),true;
    }
    const field=cosmeticField[type];
    if(!field||!knownCosmetic(type,item))return redirect(res,moderation.withMsg(back,'Invalid cosmetic item.')),true;
    target[field]=Array.isArray(target[field])?target[field]:[];
    const had=target[field].includes(item),wore=type!=='sticker'&&target.profileCosmetics?.[type]===item;
    const protectedItem=(type==='avatar'&&(item==='default'||item===target.starterAvatar))||(type==='title'&&item==='newbie')||(type==='border'&&item==='none');
    if(action==='revoke'&&!protectedItem){
      target[field]=target[field].filter(x=>x!==item);
      if(type!=='sticker'&&target.profileCosmetics?.[type]===item)target.profileCosmetics[type]=type==='avatar'?(target.starterAvatar||'default'):type==='title'?'newbie':'none';
    }else if(!target[field].includes(item))target[field].push(item);
    audit(db,{actorUserId:auth.user.id,action:'profile_cosmetic_'+(action==='revoke'?'revoked':'granted'),targetType:'user',targetId:target.id,before:{type,item,owned:had,equipped:wore},after:{type,item,owned:target[field].includes(item)}});
    notify(db,target.id,'security','Profile locker updated',(action==='revoke'?'Removed ':'Unlocked ')+type+' '+item+'.','/profile');
    saveDb(db);return redirect(res,moderation.withMsg(back,'Profile locker updated for @'+target.username+'.')),true;
  }


  // ---------- Shop, VIP and tips ----------
  if(req.method==='GET'&&pathname==='/shop'){
    const auth=requireUser(req,res,db);if(!auth)return true;
    return send(res,200,v.shopPage(db,auth.user,String(url.searchParams.get('tab')||'avatars'),url.searchParams.get('msg')||'')),true;
  }
  if(req.method==='POST'&&pathname==='/shop/buy'){
    const auth=requireUser(req,res,db);if(!auth)return true;const body=await parseBody(req);
    const type=['avatar','title','border','background'].includes(String(body.type))?String(body.type):'avatar',back='/shop?tab='+type+'s';
    if(featurePaused(db,'shop'))return redirect(res,back+'&msg='+encodeURIComponent('The shop is paused for maintenance.')),true;
    if(['restricted','suspended'].includes(String(auth.user.accountStanding||'')))return redirect(res,back+'&msg='+encodeURIComponent('Your account cannot buy items right now.')),true;
    const result=shop.buyItem(db,auth.user,type,String(body.itemId||''),Date.now(),{payWith:body.payWith,requestKey:body.requestKey,confirmedPriceCents:body.priceCents});
    if(result.error)return redirect(res,back+'&msg='+encodeURIComponent(result.error)),true;
    saveDb(db);return redirect(res,back+'&msg='+encodeURIComponent(result.item.name+' is yours. Equip it with Customize Profile.')),true;
  }
  if(req.method==='GET'&&pathname==='/vip'){
    const auth=requireUser(req,res,db);if(!auth)return true;return send(res,200,v.vipPage(db,auth.user,url.searchParams.get('msg')||'')),true;
  }
  // Stickers, Profile tools and gifts (VIP) in the Shop.
  if(req.method==='POST'&&['/shop/sticker','/shop/tool','/shop/gift'].includes(pathname)){
    const auth=requireUser(req,res,db);if(!auth)return true;const body=await parseBody(req);
    const back=pathname==='/shop/sticker'?'/shop?tab=stickers':pathname==='/shop/tool'?'/shop?tab=tools':'/shop?tab='+({avatar:'avatars',title:'titles',border:'borders',background:'backgrounds',sticker:'stickers'}[String(body.kind)]||'avatars');
    const go=(msg,extra='')=>redirect(res,back+'&msg='+encodeURIComponent(msg)+extra);
    if(featurePaused(db,'shop'))return go('The shop is paused for maintenance.'),true;
    if(['restricted','suspended'].includes(String(auth.user.accountStanding||'')))return go('Your account cannot buy items right now.'),true;
    let result;
    if(pathname==='/shop/sticker'){result=shop.buySticker(db,auth.user,String(body.stickerId||''),{payWith:body.payWith,requestKey:body.requestKey,confirmedPriceCents:body.priceCents});if(!result.error){saveDb(db);return go('The '+result.item.name+' sticker is yours. Send it from the sticker button next to Send in match chat.'),true;}}
    else if(pathname==='/shop/tool'){result=shop.useTool(db,auth.user,String(body.tool||''),Date.now(),{payWith:body.payWith,requestKey:body.requestKey,confirmedPriceCents:body.priceCents});if(!result.error){saveDb(db);return go(result.tool.name+' done.',result.tool.id==='streak_shield'?'&popup=streak_shield':''),true;}}
    else{
      const name=String(body.username||'').trim().replace(/^@/,'');const recipient=db.users.find(u=>String(u.username).toLowerCase()===name.toLowerCase());
      if(!recipient)return go('No player is called @'+name+'.'),true;
      result=shop.giftItem(db,auth.user,recipient,String(body.kind||''),String(body.itemId||''),{sharedNetwork:sharedNetworkConflict(db,[auth.user.id],[recipient.id]),payWith:body.payWith,requestKey:body.requestKey,confirmedPriceCents:body.priceCents});
      if(result.code==='vip')return go(result.error,'&popup=vip_only'),true;
      if(!result.error){saveDb(db);return go('Gift sent: @'+recipient.username+' got '+result.name+'.'),true;}
    }
    return go(result.error),true;
  }
  // Giveaways (a VIP perk when a giveaway is VIP only).
  if(req.method==='GET'&&pathname==='/giveaways'){
    const auth=requireUser(req,res,db);if(!auth)return true;
    if(require('./giveaways').syncGiveaways(db))saveDb(db);
    return send(res,200,v.giveawaysPage(db,auth.user,url.searchParams.get('msg')||'')),true;
  }
  const giveawayEnter=pathname.match(/^\/giveaways\/(gvw_[a-f0-9]+)\/enter$/);
  if(req.method==='POST'&&giveawayEnter){
    const auth=requireUser(req,res,db);if(!auth)return true;const g=(db.giveaways||[]).find(x=>x.id===giveawayEnter[1]);
    const result=g&&!g.deletedAt?require('./giveaways').enter(db,auth.user,g,{via:'website',req}):{error:'Giveaway not found.'};
    if(!result.error)saveDb(db);
    return redirect(res,'/giveaways?msg='+encodeURIComponent(result.error||'You are entered. Good luck! Stay eligible until it ends: the conditions are checked again at the draw.')+(result.vip?'&popup=vip_only':'')),true;
  }
  if(req.method==='POST'&&pathname==='/admin/giveaways'){
    const auth=requirePermission(req,res,db,'giveaways');if(!auth)return true;const body=await parseBody(req);
    const problem=freshCodeProblem(db,auth)||reasonProblem(body.reason);if(problem)return redirect(res,'/giveaways?msg='+encodeURIComponent(problem)),true;
    const result=require('./giveaways').create(db,auth.user,{title:body.title,description:body.description,prizeType:body.prizeType||'tokens',prizeTokens:body.prizeTokens,prizeUsd:body.prizeUsd,giftCardId:body.giftCardId,cardsPerWinner:body.cardsPerWinner,winners:body.winners,vipOnly:String(body.vipOnly||'1')==='1',minutes:body.minutes,reason:body.reason});
    if(!result.error)saveDb(db);
    return redirect(res,'/giveaways?msg='+encodeURIComponent(result.error||'Giveaway started.')),true;
  }
  // Owner: which prize types staff may use for new giveaways (audited).
  if(req.method==='POST'&&pathname==='/admin/giveaways/prize-types'){
    const auth=requirePermission(req,res,db,'giveaways');if(!auth)return true;const body=await parseBody(req);
    // Only the owner switches prize types (setPrizeTypes refuses anyone else), with a fresh code.
    const codeProblem=require('./roles').isOwner(auth.user)?freshCodeProblem(db,auth):'';if(codeProblem)return redirect(res,'/giveaways?msg='+encodeURIComponent(codeProblem)+'#gw-prize-types'),true;
    const result=require('./giveaways').setPrizeTypes(db,auth.user,body);
    if(!result.error)saveDb(db);
    return redirect(res,'/giveaways?msg='+encodeURIComponent(result.error||'Prize types saved.')+'#gw-prize-types'),true;
  }
  // Owner: a gift card prize the winner could not use (wrong region …): swap the code for
  // another one in stock, or record that it was fulfilled by hand. Only unrevealed codes.
  const giveawayPrizeFix=pathname.match(/^\/admin\/giveaways\/prizes\/(gcp_[a-f0-9]+)\/(swap|manual)$/);
  if(req.method==='POST'&&giveawayPrizeFix){
    const auth=requirePermission(req,res,db,'giveaways');if(!auth)return true;const body=await parseBody(req);const gs=require('./giftshop');
    const result=giveawayPrizeFix[2]==='swap'?gs.swapGiveawayCode(db,auth.user,giveawayPrizeFix[1],String(body.cardId||'')):gs.fulfilGiveawayByHand(db,auth.user,giveawayPrizeFix[1],body.note);
    if(!result.error)saveDb(db);
    return redirect(res,'/giveaways?msg='+encodeURIComponent(result.error||(giveawayPrizeFix[2]==='swap'?'Code swapped. The winner was told.':'Marked as fulfilled by hand. The code went back to stock.'))+'#gw-prizes'),true;
  }
  // Delete a finished or cancelled giveaway from the list. It is only hidden: prizes already
  // paid and their ledger entries stay exactly as they are.
  const giveawayDelete=pathname.match(/^\/admin\/giveaways\/(gvw_[a-f0-9]+)\/delete$/);
  if(req.method==='POST'&&giveawayDelete){
    const auth=requirePermission(req,res,db,'delete_content');if(!auth)return true;const g=(db.giveaways||[]).find(x=>x.id===giveawayDelete[1]&&!x.deletedAt);
    if(!g)return redirect(res,'/giveaways?msg='+encodeURIComponent('Giveaway not found.')),true;
    if(g.status==='open')return redirect(res,'/giveaways?msg='+encodeURIComponent('End or cancel the giveaway before you delete it.')),true;
    g.deletedAt=now();g.deletedByUserId=auth.user.id;
    audit(db,{actorUserId:auth.user.id,action:'giveaway_deleted',targetType:'giveaway',targetId:g.id,before:{title:g.title,status:g.status}});
    saveDb(db);return redirect(res,'/giveaways?msg='+encodeURIComponent('Giveaway deleted.')),true;
  }
  const giveawayLate=pathname.match(/^\/admin\/giveaways\/(gvw_[a-f0-9]+)\/pay-unpaid$/);
  if(req.method==='POST'&&giveawayLate){
    const auth=requirePermission(req,res,db,'giveaways');if(!auth)return true;const g=(db.giveaways||[]).find(x=>x.id===giveawayLate[1]);
    const codeProblem=freshCodeProblem(db,auth);if(codeProblem)return redirect(res,'/giveaways?msg='+encodeURIComponent(codeProblem)),true;
    const result=g?require('./giveaways').payUnpaid(db,g,auth.user):{error:'Giveaway not found.'};
    if(!result.error)saveDb(db);
    return redirect(res,'/giveaways?msg='+encodeURIComponent(result.error||'Unpaid winners paid from business funds.')),true;
  }
  const giveawayStaff=pathname.match(/^\/admin\/giveaways\/(gvw_[a-f0-9]+)\/(draw|cancel)$/);
  if(req.method==='POST'&&giveawayStaff){
    const auth=requirePermission(req,res,db,'giveaways');if(!auth)return true;const g=(db.giveaways||[]).find(x=>x.id===giveawayStaff[1]);
    const G=require('./giveaways');const result=!g?{error:'Giveaway not found.'}:giveawayStaff[2]==='draw'?G.draw(db,g,auth.user):G.cancel(db,g,auth.user);
    if(!result.error)saveDb(db);
    return redirect(res,'/giveaways?msg='+encodeURIComponent(result.error||(giveawayStaff[2]==='draw'?(result.winnerIds.length?'Winners drawn and paid.':'Nobody entered, so there is no winner.'):'Giveaway cancelled.'))),true;
  }
  if(req.method==='POST'&&pathname==='/shop/vip'){
    const auth=requireUser(req,res,db);if(!auth)return true;
    if(featurePaused(db,'shop'))return redirect(res,'/shop?tab=vip&msg='+encodeURIComponent('The shop is paused for maintenance.')),true;
    if(['restricted','suspended'].includes(String(auth.user.accountStanding||'')))return redirect(res,'/shop?tab=vip&msg='+encodeURIComponent('Your account cannot buy VIP right now.')),true;
    const body=await parseBody(req);
    const result=shop.buyVip(db,auth.user,Date.now(),{payWith:body.payWith,requestKey:body.requestKey,autoRenew:body.autoRenew==='1'?true:undefined,confirmedPriceCents:body.priceCents});
    if(result.error)return redirect(res,'/shop?tab=vip&msg='+encodeURIComponent(result.error)),true;
    saveDb(db);return redirect(res,'/shop?tab=vip&msg='+encodeURIComponent('VIP is active. Your username is gold now.')),true;
  }
  // VIP subscription: turn automatic renewal on or off (off keeps the period already paid).
  if(req.method==='POST'&&pathname==='/shop/vip/autorenew'){
    const auth=requireUser(req,res,db);if(!auth)return true;const body=await parseBody(req);
    const result=shop.setVipAutoRenew(db,auth.user,body.on==='1');
    if(result.error)return redirect(res,'/shop?tab=vip&msg='+encodeURIComponent(result.error)),true;
    saveDb(db);
    return redirect(res,'/shop?tab=vip&msg='+encodeURIComponent(body.on==='1'?'VIP will renew automatically from your wallet when it ends.':'Automatic VIP renewal is off. Your current VIP stays until it ends.')),true;
  }
  // Tips: VIP only, daily limit, never between accounts on the same internet connection.
  // Answers JSON for the player-card pop-up and redirects for the Wallet form.
  if(req.method==='POST'&&pathname==='/wallet/tip'){
    const auth=requireUser(req,res,db);if(!auth)return true;
    const wantsJson=String(req.headers.accept||'').includes('application/json');
    {const cb=require('./countries').blockMessage(db,req,auth.user,'tips');if(cb){if(wantsJson)return sendJson(res,403,{error:cb}),true;return redirect(res,'/wallet?msg='+encodeURIComponent(cb)+'#tip'),true;}}
    const body=await parseBody(req);
    const reply=(ok,message,status=200)=>wantsJson?sendJson(res,ok?200:status,{ok,message}):redirect(res,'/wallet?msg='+encodeURIComponent(message)+'#tip');
    if(featurePaused(db,'tips')||featurePaused(db,'transactions'))return reply(false,'Tips are paused for maintenance right now.',503),true;
    const recipient=db.users.find(u=>u.username.toLowerCase()===String(body.username||'').trim().replace(/^@/,'').toLowerCase());
    const preset=String(body.amountPreset||'');
    const cents=preset&&preset!=='custom'?Number(preset):Math.round(Number(body.amountTokens||0)*100);
    // Owner decision (October 2026): a tip is sent only after the player agrees that tips are
    // final and never refunded (the box in the Wallet pop-up).
    if(shop.isVip(auth.user)&&String(body.acceptFinal||'')!=='1')return reply(false,'Tick "I understand tips are final and can\'t be refunded" to send a tip.',400),true;
    const sameNet=Boolean(recipient&&!auth.user.allowSharedNetwork&&!recipient.allowSharedNetwork&&auth.user.lastIp&&!require('./security').isPrivateAddress(String(auth.user.lastIp))&&auth.user.lastIp===recipient.lastIp);
    const result=shop.sendTip(db,auth.user,recipient,cents,{sharedNetwork:sameNet,requestKey:String(body.requestKey||'').slice(0,80)||null});
    if(result.error)return reply(false,result.error,result.code==='vip'?403:400),true;
    if(!result.duplicate)saveDb(db);return reply(true,result.duplicate?'That tip was already sent.':'You tipped @'+recipient.username+' '+money(result.amountCents)+'.'),true;
  }

  if(req.method==='GET'&&(pathname==='/wallet'||pathname==='/transactions')){
    const auth=requireUser(req,res,db);if(!auth)return true;return send(res,200,v.walletPage(db,auth.user,url.searchParams.get('msg')||'',url.searchParams.get('type')||'all')),true;
  }

  if(req.method==='GET'&&pathname==='/profile'){
    const auth=requireUser(req,res,db);if(!auth)return true;return send(res,200,v.profilePage(db,auth.user,auth.user,url.searchParams.get('msg')||'')),true;
  }
  const publicProfile=pathname.match(/^\/players\/([A-Za-z0-9_]{3,20})$/);
  if(req.method==='GET'&&publicProfile){
    const auth=requireUser(req,res,db);if(!auth)return true;const wanted=decodeURIComponent(publicProfile[1]).toLowerCase();const target=db.users.find(u=>u.username.toLowerCase()===wanted);
    // Old links keep working after staff rename someone.
    const renamed=!target&&db.users.find(u=>(u.previousUsernames||[]).some(x=>String(x.username||'').toLowerCase()===wanted));
    if(renamed&&!renamed.profileHiddenAt&&!renamed.bannedAt)return redirect(res,'/players/'+encodeURIComponent(renamed.username)),true;
    if(!target||((target.profileHiddenAt||target.bannedAt)&&!auth.user.isAdmin&&target.id!==auth.user.id))return send(res,404,errorView({status:404,title:'Player not found',message:'This player does not exist or their profile is hidden.',user:auth.user})),true;
    return send(res,200,v.profilePage(db,auth.user,target,url.searchParams.get('msg')||'')),true;
  }
  const markerRoute=pathname.match(/^\/players\/([A-Za-z0-9_]{3,20})\/marker$/);
  if(req.method==='POST'&&markerRoute){
    const auth=requireUser(req,res,db);if(!auth)return true;const target=db.users.find(u=>u.username.toLowerCase()===decodeURIComponent(markerRoute[1]).toLowerCase());if(!target||target.id===auth.user.id)return redirect(res,'/players'),true;const body=await parseBody(req),action=String(body.action||'save'),existing=db.playerMarkers.find(x=>x.ownerUserId===auth.user.id&&x.targetUserId===target.id);
    if(action==='remove'){db.playerMarkers=db.playerMarkers.filter(x=>!(x.ownerUserId===auth.user.id&&x.targetUserId===target.id));audit(db,{actorUserId:auth.user.id,action:'player_marker_removed',targetType:'user',targetId:target.id});saveDb(db);return redirect(res,'/players/'+encodeURIComponent(target.username)+'?msg='+encodeURIComponent('Private marker removed.')),true}
    const note=String(body.note||'').trim().slice(0,120);if(existing){existing.note=note;existing.updatedAt=now()}else db.playerMarkers.push({id:id('mark'),ownerUserId:auth.user.id,targetUserId:target.id,note,createdAt:now(),updatedAt:now()});audit(db,{actorUserId:auth.user.id,action:'player_marked',targetType:'user',targetId:target.id});saveDb(db);return redirect(res,'/players/'+encodeURIComponent(target.username)+'?msg='+encodeURIComponent('Player marked privately.')),true;
  }

  // Automatic matchmaking was retired from the player UI: the open-match list, Quick Match
  // and Join by code cover the same ground without a hidden queue. Old links and forms land
  // on /matches, and any leftover queue entry for this player is dropped on the way.
  if(pathname==='/matchmaking'||pathname.startsWith('/matchmaking/')){
    const auth=requireUser(req,res,db);if(!auth)return true;
    const before=(db.matchmakingQueue||[]).length;
    db.matchmakingQueue=(db.matchmakingQueue||[]).filter(q=>!(q.playerIds||[q.userId]).includes(auth.user.id));
    if(before!==db.matchmakingQueue.length)saveDb(db);
    const msg=req.method==='POST'?'Matchmaking was replaced by Quick Match and the open match list.':'';
    return redirect(res,'/matches'+(msg?'?msg='+encodeURIComponent(msg):'')),true;
  }

  if(req.method==='GET'&&pathname==='/matches'){
    const auth=requireUser(req,res,db);if(!auth)return true;
    if(url.searchParams.get('reset')==='1'){
      auth.user.matchFilters={mode:'',region:'',platform:'',entry:'',game:'',sort:auth.user.matchFilters?.sort||''};
      saveDb(db);
      return redirect(res,'/matches'),true;
    }
    const hasFilter=['mode','region','platform','entry','game','sort'].some(k=>url.searchParams.has(k));
    if(hasFilter){
      auth.user.matchFilters={
        mode:String(url.searchParams.get('mode')||''),
        region:String(url.searchParams.get('region')||''),
        platform:String(url.searchParams.get('platform')||''),
        entry:String(url.searchParams.get('entry')||''),
        game:String(url.searchParams.get('game')||''),
        sort:String(url.searchParams.get('sort')||'')
      };
      saveDb(db);
    }
    const filters={...(hasFilter?auth.user.matchFilters:(auth.user.matchFilters||{})),tab:String(url.searchParams.get('tab')||'available')};
    return send(res,200,v.matchesPage(db,auth.user,url.searchParams.get('msg')||'',filters)),true;
  }

  if(req.method==='GET'&&pathname==='/history'){
    const auth=requireUser(req,res,db);if(!auth)return true;
    return send(res,200,v.matchHistoryPage(db,auth.user,{tab:url.searchParams.get('tab')||'all',message:url.searchParams.get('msg')||''})),true;
  }

  const deletePreset=pathname.match(/^\/matches\/presets\/(0|1)\/delete$/);
  if(req.method==='POST'&&deletePreset){
    const auth=requireUser(req,res,db);if(!auth)return true;const index=Number(deletePreset[1]);
    auth.user.savedMatchPresets=Array.isArray(auth.user.savedMatchPresets)?auth.user.savedMatchPresets:[];
    if(index<0||index>=auth.user.savedMatchPresets.length)return redirect(res,'/matches/create?msg='+encodeURIComponent('Preset not found.')),true;
    const removed=auth.user.savedMatchPresets.splice(index,1)[0];
    if(auth.user.favoritePresetIndex===index)auth.user.favoritePresetIndex=null;
    else if(Number.isInteger(auth.user.favoritePresetIndex)&&auth.user.favoritePresetIndex>index)auth.user.favoritePresetIndex-=1;
    audit(db,{actorUserId:auth.user.id,action:'match_preset_deleted',targetType:'user',targetId:auth.user.id,before:removed});
    saveDb(db);return redirect(res,'/matches/create?msg='+encodeURIComponent('Saved preset deleted.')),true;
  }

  const favoritePreset=pathname.match(/^\/matches\/presets\/(0|1)\/favorite$/);
  if(req.method==='POST'&&favoritePreset){
    const auth=requireUser(req,res,db);if(!auth)return true;const index=Number(favoritePreset[1]);
    auth.user.savedMatchPresets=Array.isArray(auth.user.savedMatchPresets)?auth.user.savedMatchPresets:[];
    if(index<0||index>=auth.user.savedMatchPresets.length)return redirect(res,'/matches/create?msg='+encodeURIComponent('Preset not found.')),true;
    const previous=auth.user.favoritePresetIndex;
    auth.user.favoritePresetIndex=previous===index?null:index;
    audit(db,{actorUserId:auth.user.id,action:auth.user.favoritePresetIndex===null?'match_preset_unfavorited':'match_preset_favorited',targetType:'user',targetId:auth.user.id,before:{favoritePresetIndex:previous},after:{favoritePresetIndex:auth.user.favoritePresetIndex}});
    saveDb(db);return redirect(res,'/matches/create?preset='+index+'&msg='+encodeURIComponent(auth.user.favoritePresetIndex===index?'Preset marked as favorite.':'Preset removed from favorites.')),true;
  }

  if(req.method==='GET'&&pathname==='/matches/create'){
    const auth=requireUser(req,res,db);if(!auth)return true;const pi=url.searchParams.has('preset')?Number(url.searchParams.get('preset')):null;const challenge=String(url.searchParams.get('challenge')||'').trim();return send(res,200,v.createMatchPage(db,auth.user,url.searchParams.get('msg')||'',Number.isInteger(pi)?pi:null,challenge?{challenge}:null)),true;
  }
  if(req.method==='POST'&&pathname==='/matches/create'){
    const auth=requireUser(req,res,db);if(!auth)return true;
    if(auth.user.accountStanding==='restricted')return send(res,403,v.createMatchPage(db,auth.user,'Your account is currently restricted from creating competitive matches.')),true;
    if(db.settings.maintenance?.enabled||db.settings.maintenance?.matchCreate)return send(res,503,v.createMatchPage(db,auth.user,'Match creation is temporarily unavailable.')),true;
    // On a mistake the form comes back with everything the player had picked.
    const body=await parseBody(req);if(body.acceptCashTerms==='1')require('./terms').accept(db,auth.user,'cash',req);const result=createMatch(db,auth.user,body,{req});if(result.limit)return redirect(res,'/matches/create?'+matchLimitQuery(result.limit,auth.user.id)),true;if(result.error)return send(res,400,v.createMatchPage(db,auth.user,result.error,null,{...body,spectatorVisible:body.spectatorVisible==='1',strictPlatformLock:body.strictPlatformLock==='1'})),true;saveDb(db);return redirect(res,'/matches/'+result.match.id+'?msg='+encodeURIComponent('Match created.')),true;
  }
  if(req.method==='POST'&&pathname==='/matches/quick'){
    const auth=requireUser(req,res,db);if(!auth)return true;
    if(auth.user.accountStanding==='restricted')return redirect(res,'/matches?msg='+encodeURIComponent('Your account is restricted from creating competitive matches.')),true;
    if(db.settings.maintenance?.enabled||db.settings.maintenance?.matchCreate)return redirect(res,'/matches?msg='+encodeURIComponent('Match creation is temporarily unavailable.')),true;
    if(!auth.user.lastMatchSettings)return redirect(res,'/matches/create?msg='+encodeURIComponent('Create one match first so Quick Match has settings to reuse.')),true;const result=createMatch(db,auth.user,auth.user.lastMatchSettings,{req});if(result.limit)return redirect(res,'/matches?'+matchLimitQuery(result.limit,auth.user.id)),true;if(result.error)return redirect(res,'/matches/create?msg='+encodeURIComponent(result.error)),true;saveDb(db);return redirect(res,'/matches/'+result.match.id+'?msg='+encodeURIComponent('Quick Match created with your previous settings.')),true;
  }
  // Join by code. The code only opens the match (so the player can check it); joining is the
  // normal Join button. Entering a valid code is remembered on the match, which lets that
  // player open and join it even with spectators switched off.
  if((req.method==='GET'||req.method==='POST')&&pathname==='/matches/code'){
    const auth=requireUser(req,res,db);if(!auth)return true;
    const body=req.method==='POST'?await parseBody(req):{};
    const raw=String(req.method==='POST'?body.code||'':url.searchParams.get('code')||'');
    const code=raw.toUpperCase().replace(/[\s-]/g,'');
    const page=(message,status=400)=>(send(res,status,v.joinCodePage(db,auth.user,{message,code:raw.slice(0,12)})),true);
    if(req.method==='GET'&&!raw)return page(String(url.searchParams.get('msg')||'').slice(0,200),200);
    if(!/^[0-9A-F]{8}$/.test(code))return page(code.length!==8?'A private code has 8 characters. Check that you copied all of it.':'Private codes only use the letters A–F and the numbers 0–9. Check for a mistyped letter (for example O instead of 0).');
    const tries=(codeAttempts.get(auth.user.id)||[]).filter(t=>Date.now()-t<60000);
    if(tries.length>=10)return page('Too many tries. Wait a minute and try again.');
    const match=db.matches.find(m=>m.visibility==='private'&&m.privateCode===code&&!m.invitedUserId);
    if(match)applyDeadlines(db,match);
    if(!match||match.status!=='waiting'){
      tries.push(Date.now());codeAttempts.set(auth.user.id,tries);
      const why=!match?'No private match has this code. Ask your friend to check it, or to send you the invite link.'
        :['cancelled','no_contest'].includes(match.status)&&!match.joinerId?'This code no longer works: it expired or the match was cancelled. Ask your friend for a new code.'
        :'Somebody already joined this match, so the code no longer works.';
      if(match)saveDb(db);
      return page(why);
    }
    if(match.creatorId===auth.user.id||participant(match,auth.user.id))return redirect(res,'/matches/'+match.id),true;
    match.codeAccessUserIds=[...new Set([...(match.codeAccessUserIds||[]),auth.user.id])].slice(-50);
    saveDb(db);return redirect(res,'/matches/'+match.id+'?msg='+encodeURIComponent('Code accepted. Check the match, then press Join.')),true;
  }

  const matchView=pathname.match(/^\/matches\/(mat_[a-f0-9]+)$/);
  if(req.method==='GET'&&matchView){
    const auth=requireUser(req,res,db);if(!auth)return true;const match=db.matches.find(m=>m.id===matchView[1]);if(!match)return send(res,404,errorView({status:404,title:'Match not found',message:'This match does not exist or the link is out of date.',user:auth.user,actions:'<a class="button primary" href="/matches">Browse matches</a>'})),true;const changed=applyDeadlines(db,match);markNotificationsRead(db,auth.user.id,n=>n.href==='/matches/'+match.id);if(changed)saveDb(db);const watcher=watchesMatch(db,match,auth.user);if(!watcher&&!openForOpponents(match))return send(res,403,errorView({status:403,title:'Private match',message:'Only the players in this match can open it.',user:auth.user,actions:'<a class="button primary" href="/matches">Browse matches</a>'})),true;return send(res,200,v.matchPage(db,auth.user,match,url.searchParams.get('msg')||'',{watcher})),true;
  }
  const matchLive=pathname.match(/^\/matches\/(mat_[a-f0-9]+)\/live$/);
  if(req.method==='GET'&&matchLive){
    const auth=requireUser(req,res,db);if(!auth)return true;
    const match=db.matches.find(m=>m.id===matchLive[1]);
    if(!match)return sendJson(res,404,{message:'Match not found'}),true;
    const watcher=watchesMatch(db,match,auth.user);
    if(!watcher&&!openForOpponents(match))return sendJson(res,403,{message:'Private match'}),true;
    // Deadlines that moved the match are saved at once; read marks go out with the next save.
    const changed=applyDeadlines(db,match);
    if(participant(match,auth.user.id))markNotificationsRead(db,auth.user.id,n=>n.href==='/matches/'+match.id);
    if(changed)saveDb(db);
    const identity=require('./identity'),viewer=auth.user,hid=identity.hiddenIds(db,match,viewer),fileViewer=participant(match,viewer.id)||staffSeesMatches(db,viewer);
    const author=(uid)=>require('./store').userById(db,uid)||undefined; // the player index, not a scan per message (performance, October 2026)
    const mask=identity.textMasker(db,match,viewer);
    const mapEvent=e=>({id:e.id,type:e.type,text:mask(e.text),createdAt:e.createdAt});
    const mapChat=m=>({id:m.id,userId:identity.maskId(db,match,viewer,m.userId),username:hid.has(m.userId)?identity.alias(match,m.userId,viewer):(author(m.userId)?.username||'Player'),hidden:hid.has(m.userId),role:m.staff&&!hid.has(m.userId)?require('./roles').roleOf(author(m.userId)):null,content:mask(m.content),attachments:fileViewer?publicAttachments(m.attachments):(m.attachments||[]).length?[{hidden:true}]:[],sticker:m.sticker||null,stickerArt:m.sticker?require('./stickers').stickerArt(m.sticker):null,createdAt:m.createdAt,staff:Boolean(m.staff)&&!hid.has(m.userId)});
    // Events and chat only ever grow, so a position in each list is the cursor (performance, October
    // 2026). ?ev=&ch= sends what came after those positions, ?before_ev=&before_ch= what came before
    // them ("Load earlier"); with neither the newest 500 of each, as before. Nothing is removed, so
    // every older message stays reachable. A possible opponent who is not allowed to watch gets the
    // controls only (Join), and no counts.
    const evAll=watcher?match.events||[]:[],chAll=watcher?match.chat||[]:[],q=url.searchParams;
    const at=k=>{const v=q.get(k);if(v===null||v==='')return null;const n=Number(v);return Number.isSafeInteger(n)&&n>=0?n:-1};
    // Changes when names may be shown differently (the match starts, a name changes, file access),
    // so the page redraws the whole feed instead of keeping lines masked the old way.
    const {feedWindow,viewKey}=require('./feedWindow');
    const view=viewKey(match,hid,fileViewer,uid=>author(uid)?.username);
    const base={id:match.id,evTotal:evAll.length,chTotal:chAll.length,view};
    const bEv=at('before_ev'),bCh=at('before_ch');
    if(bEv!==null||bCh!==null){
      const limit=Math.min(500,Math.max(1,Number.parseInt(q.get('limit'),10)||200));
      // Both lists end at the given positions (a missing or bad one: nothing more from that list)
      // and are cut at the same moment, so the older block is one unbroken stretch of the match.
      const endEv=bEv===null||bEv<0?0:Math.min(bEv,evAll.length),endCh=bCh===null||bCh<0?0:Math.min(bCh,chAll.length);
      const w=feedWindow(evAll,chAll,{endEv,endCh,limit});
      return sendJson(res,200,{...base,evFrom:w.evFrom,chFrom:w.chFrom,events:evAll.slice(w.evFrom,endEv).map(mapEvent),chat:chAll.slice(w.chFrom,endCh).map(mapChat)}),true;
    }
    const ev=at('ev'),ch=at('ch');
    const reset=(ev!==null&&(ev<0||ev>evAll.length))||(ch!==null&&(ch<0||ch>chAll.length));
    // No cursor (or a reset): the newest window, both lists cut at the same moment (feedWindow).
    const newest=feedWindow(evAll,chAll);
    const evFrom=ev===null||reset?newest.evFrom:ev,chFrom=ch===null||reset?newest.chFrom:ch;
    return sendJson(res,200,{
      ...base,
      controls:identity.liveControls(db,match,viewer),
      ...(reset?{reset:true}:{}),
      evFrom,chFrom,
      events:evAll.slice(evFrom,evFrom+500).map(mapEvent),
      chat:chAll.slice(chFrom,chFrom+500).map(mapChat)
    }),true;
  }

  const join=pathname.match(/^\/matches\/(mat_[a-f0-9]+)\/join$/);
  if(req.method==='POST'&&join){
    const auth=requireUser(req,res,db);if(!auth)return true;
    if(auth.user.accountStanding==='restricted')return redirect(res,'/matches?msg='+encodeURIComponent('Your account is restricted from joining competitive matches.')),true;
    if(db.settings.maintenance?.enabled||db.settings.maintenance?.matchJoin)return redirect(res,'/matches?msg='+encodeURIComponent('Match joining is temporarily unavailable.')),true;
    {const wd=windDownBlock(db);if(wd)return redirect(res,'/matches/'+join[1]+'?msg='+encodeURIComponent(wd)),true;}
    const match=db.matches.find(m=>m.id===join[1]);
    if(match?.invitedUserId&&match.invitedUserId!==auth.user.id)return redirect(res,'/matches/'+match.id+'?msg='+encodeURIComponent(match.challenge?'This challenge is only for the player who was challenged.':'This rematch invitation is reserved for the invited opponent.')),true;
    if(!match||match.status!=='waiting')return redirect(res,'/matches?msg='+encodeURIComponent('Match is not available.')),true;
    applyDeadlines(db,match);
    if(match.status!=='waiting'){saveDb(db);return redirect(res,'/matches/'+match.id+'?msg='+encodeURIComponent('Match expired.')),true}
    if(participant(match,auth.user.id))return redirect(res,'/matches/'+match.id),true;
    if(match.visibility==='private'&&!match.invitedUserId&&!(match.codeAccessUserIds||[]).includes(auth.user.id))return redirect(res,'/matches/code?msg='+encodeURIComponent('Enter the private code first.')),true;
    const body=await parseBody(req);if(body.acceptCashTerms==='1')require('./terms').accept(db,auth.user,'cash',req);
    let joinerPlayerIds=[auth.user.id],joinerTeamId=null,joinerTeammate=null;
    if(match.mode==='2v2'){
      const roster=resolveRosterChoice(db,auth.user,body.rosterChoice);
      if(roster.error)return redirect(res,'/matches/'+match.id+'?msg='+encodeURIComponent(roster.error)),true;
      joinerPlayerIds=[auth.user.id,roster.teammate.id];joinerTeamId=roster.team.id;joinerTeammate=roster.teammate;
      if(joinerPlayerIds.some(uid=>sideIds(match,'creator').includes(uid)))return redirect(res,'/matches/'+match.id+'?msg='+encodeURIComponent('A player cannot be rostered on both sides of the same match.')),true;
    }
    const joinLimit=matchLimitBlock(db,joinerPlayerIds,match.id);
    if(joinLimit)return redirect(res,'/matches/'+match.id+'?'+matchLimitQuery(joinLimit,auth.user.id)),true;
    // A free match has no entry, so there is nothing to cover.
    const coverMate=!isFreeMatch(match)&&match.mode==='2v2'&&String(body.teammateEntry||'')==='cover'&&joinerTeammate;
    if(isCashMatch(match)){const problem=require('./cash').stakeProblem(db,auth.user,Number(match.entryCents)*(coverMate?2:1),{req,testOverride:Boolean(match.cashTest)});if(problem)return redirect(res,'/matches/'+match.id+'?msg='+encodeURIComponent(problem)),true;}
    if(coverMate&&entryBalance(db,auth.user.id,isCashMatch(match))<Number(match.entryCents)*2)return redirect(res,'/matches/'+match.id+'?msg='+encodeURIComponent('To cover your teammate you need '+money(Number(match.entryCents)*2)+' available (both entries).')),true;
    if(!coverMate&&joinerPlayerIds.some(uid=>entryBalance(db,uid,isCashMatch(match))<match.entryCents))return redirect(res,'/matches/'+match.id+'?msg='+encodeURIComponent('Every player on your roster needs '+money(match.entryCents)+' available. Your teammate has too little? Choose Cover to pay both entries.')),true;
    const incompatible=joinerPlayerIds.filter(uid=>{const u=db.users.find(x=>x.id===uid);return match.platformPreference!=='both'&&u&&u.platformPreference!=='both'&&u.platformPreference!==match.platformPreference;});
    if(incompatible.length&&match.strictPlatformLock)return redirect(res,'/matches/'+match.id+'?msg='+encodeURIComponent('This match is strictly locked to '+match.platformPreference.toUpperCase()+' players. Everyone on your roster must be compatible.')),true;
    if(robloxLinkMissing(db,joinerPlayerIds))return redirect(res,'/matches/'+match.id+'?msg='+encodeURIComponent('Link your Roblox account first (Settings → Connections). Every player on your side needs one.')),true;
    if(sharedNetworkConflict(db,sideIds(match,'creator'),joinerPlayerIds)){
      audit(db,{actorUserId:auth.user.id,action:'match_join_blocked_same_network',targetType:'match',targetId:match.id});saveDb(db);
      return redirect(res,'/matches/'+match.id+'?msg='+encodeURIComponent('You cannot join a match against a player on the same internet connection. If this is a mistake (for example family members), ask staff to allow it.')),true;
    }
    if(match.status!=='waiting'||match.joinerId)return redirect(res,'/matches/'+match.id+'?msg='+encodeURIComponent('Someone else joined this match first.')),true;
    match.joinerId=auth.user.id;match.joinerPlayerIds=joinerPlayerIds;match.joinerTeamId=joinerTeamId;match.status='ready';match.readyExpiresAt=new Date(Date.now()+Number(db.settings.readyTimeoutSeconds||240)*1000).toISOString();
    {const r=lockEntry(db,match,auth.user,Number(match.entryCents),'Entry locked',{req,source:body.stakeSource});if(r.error){match.joinerId=null;match.joinerPlayerIds=[];match.joinerTeamId=null;match.status='waiting';return redirect(res,'/matches/'+match.id+'?msg='+encodeURIComponent(r.error)),true;}}
    addSystem(match,'@'+auth.user.username+(joinerTeammate?' + @'+joinerTeammate.username:'')+' joined the match. Joining captain entry locked'+(coverMate?'.':'; teammates commit their own entry when they Ready.'),'joined',auth.user.id);
    // If the cover fails after the join (rare: both entries were checked above), the teammate
    // simply pays their own entry when they press Ready.
    if(coverMate){const c=coverTeammate(db,match,auth.user,joinerTeammate.id,req);if(c.error)addSystem(match,'Cover failed ('+c.error+'). @'+joinerTeammate.username+' pays their own entry on Ready.','cover_failed',auth.user.id);}
    for(const uid of sideIds(match,'creator'))notify(db,uid,'match_joined','Opponent side joined','The opposing roster joined your match. Ready up when prepared.','/matches/'+match.id);
    for(const uid of joinerPlayerIds)notify(db,uid,'match_joined','Match joined',uid===auth.user.id?('Your '+money(match.entryCents)+' captain entry is locked. Every rostered player must Ready before play begins.'):('You were selected as a teammate. Your '+money(match.entryCents)+' entry will lock only when you personally press Ready.'),'/matches/'+match.id);
    audit(db,{actorUserId:auth.user.id,action:'match_joined',targetType:'match',targetId:match.id,after:{joinerPlayerIds,joinerTeamId}});
    saveDb(db);return redirect(res,'/matches/'+match.id+'?msg='+encodeURIComponent('Joined. Every rostered player must Ready.')),true;
  }

  const declineChallenge=pathname.match(/^\/matches\/(mat_[a-f0-9]+)\/decline-challenge$/);
  if(req.method==='POST'&&declineChallenge){
    const auth=requireUser(req,res,db);if(!auth)return true;
    const m=db.matches.find(x=>x.id===declineChallenge[1]);
    if(!m||m.invitedUserId!==auth.user.id||m.status!=='waiting')return redirect(res,'/matches?msg='+encodeURIComponent('This challenge is no longer open.')),true;
    refund(db,m,'@'+auth.user.username+' declined the challenge');
    audit(db,{actorUserId:auth.user.id,action:'match_challenge_declined',targetType:'match',targetId:m.id});
    saveDb(db);return redirect(res,'/matches?msg='+encodeURIComponent('Challenge declined. The creator got their entry back.')),true;
  }

  const cancelBeforeStart=pathname.match(/^\/matches\/(mat_[a-f0-9]+)\/cancel-before-start$/);
  if(req.method==='POST'&&cancelBeforeStart){
    const auth=requireUser(req,res,db);if(!auth)return true;
    const m=db.matches.find(x=>x.id===cancelBeforeStart[1]);
    // An ended ready timer counts first (no-show), the same as Ready and Join.
    if(m&&applyDeadlines(db,m)){saveDb(db)}
    if(!m||!participant(m,auth.user.id)||!['waiting','ready'].includes(m.status))return redirect(res,'/matches?msg='+encodeURIComponent('This match can no longer be cancelled before start.')),true;
    if(m.source==='tournament'||m.tournamentId)return redirect(res,'/matches/'+m.id+'?msg='+encodeURIComponent('Tournament matches cannot be cancelled by players. Staff can resolve a no-show or forfeit.')),true;
    if(m.status==='waiting'&&m.creatorId!==auth.user.id)return redirect(res,'/matches/'+m.id),true;
    // The side that joined leaves (entry back, the host's match stays open); the host cancels.
    if(m.status==='ready'&&sideIds(m,'joiner').includes(auth.user.id)&&!NO_OPEN_SLOT(m)){
      removeJoiners(db,m,{left:true,actor:auth.user.id});saveDb(db);
      return redirect(res,'/matches?msg='+encodeURIComponent('You left the match. Your entry was returned.')),true;
    }
    refund(db,m,m.status==='waiting'?'Host cancelled before an opponent joined':'A player cancelled during the ready check');
    audit(db,{actorUserId:auth.user.id,action:'match_cancelled_before_start',targetType:'match',targetId:m.id});
    saveDb(db);
    return redirect(res,'/matches/'+m.id+'?msg='+encodeURIComponent('Match cancelled. Locked Tokens were returned.')),true;
  }

  const readyRoute=pathname.match(/^\/matches\/(mat_[a-f0-9]+)\/ready$/);
  if(req.method==='POST'&&readyRoute){
    const auth=requireUser(req,res,db);if(!auth)return true;
    const m=db.matches.find(x=>x.id===readyRoute[1]);if(!m)return redirect(res,'/matches'),true;
    if(applyDeadlines(db,m)){saveDb(db)}
    if(m.status!=='ready'||!participant(m,auth.user.id))return redirect(res,'/matches/'+m.id+'?msg='+encodeURIComponent('The ready check is no longer active.')),true;
    m.readyUserIds=Array.isArray(m.readyUserIds)?m.readyUserIds:[];
    if(!m.readyUserIds.includes(auth.user.id)){
      if(m.source==='tournament'||m.tournamentId){
        addSystem(m,'@'+auth.user.username+' is ready for the tournament match.','ready',auth.user.id);
      }else if(!hasEntryLock(db,m.id,auth.user.id)&&!coveredBy(m,auth.user.id)){
        if(entryBalance(db,auth.user.id,isCashMatch(m))<Number(m.entryCents||0))return redirect(res,'/matches/'+m.id+'?msg='+encodeURIComponent('You need '+money(m.entryCents)+' available before you can Ready.')),true;
        {const r=lockEntry(db,m,auth.user,Number(m.entryCents||0),'Entry locked on Ready',{req});if(r.error)return redirect(res,'/matches/'+m.id+'?msg='+encodeURIComponent(r.error)),true;}
        addSystem(m,'@'+auth.user.username+(isFreeMatch(m)?' is ready.':' committed '+money(m.entryCents)+' and is ready.'),'ready',auth.user.id);
      }else addSystem(m,'@'+auth.user.username+' is ready.','ready',auth.user.id);
      m.readyUserIds.push(auth.user.id);
      for(const uid of matchPlayerIds(m).filter(uid=>uid!==auth.user.id))notify(db,uid,'match_ready','Player ready',nameFor(db,m,uid,auth.user)+' is ready.','/matches/'+m.id);
    }
    const required=matchPlayerIds(m);
    if(required.length>=2&&required.every(uid=>m.readyUserIds.includes(uid))){
      m.status='active';m.startedAt=now();m.resultAvailableAt=new Date(Date.now()+Number(db.settings.resultDelaySeconds||120)*1000).toISOString();m.resultSubmissionDeadlineAt=null;
      addSystem(m,disputes.START_MESSAGE,'started');
      for(const uid of required)notify(db,uid,'match_started','Match started','Victory and Defeat unlock after 2 minutes. Each team host reports the result.','/matches/'+m.id);
    }
    saveDb(db);return redirect(res,'/matches/'+m.id+'?msg='+encodeURIComponent(m.status==='active'?'Everyone ready. Match started.':'Ready submitted.')),true;
  }

  const chatRoute=pathname.match(/^\/matches\/(mat_[a-f0-9]+)\/chat$/);
  if(req.method==='POST'&&chatRoute){
    const auth=requireUser(req,res,db);if(!auth)return true;const m=db.matches.find(x=>x.id===chatRoute[1]);
    if(!m)return redirect(res,'/matches'),true;
    const isPlayer=participant(m,auth.user.id),staffOpen=Boolean(m.staffCall&&m.staffCall.open);
    // Staff powers in match chat come from Support or Match decisions; staff who play in the
    // match chat as an ordinary player (so nothing marks a hidden opponent as staff).
    const roles=require('./roles'),staffHere=!isPlayer&&(roles.can(db,auth.user,'support')||roles.can(db,auth.user,'disputes'));
    if(!staffHere&&!(isPlayer&&(activeStatuses.has(m.status)||staffOpen)))return redirect(res,'/matches/'+m.id+'?msg='+encodeURIComponent('Chat is closed for this match.')),true;
    if(!staffHere&&auth.user.chatRestrictedUntil&&Date.parse(auth.user.chatRestrictedUntil)>Date.now())return redirect(res,'/matches/'+m.id+'?msg='+encodeURIComponent('Your chat is restricted right now.')),true;
    // Text, or proof files (screenshots and short videos) sent from the chat's attach button.
    // Files are written only after every check passed, so a refused message leaves nothing on disk.
    let text='',attachments=[],parts=null;
    if(String(req.headers['content-type']||'').startsWith('multipart/form-data')){
      try{parts=await parseMultipart(req,matchUploadLimit(db)+1024*1024);text=fieldFromParts(parts,'message').trim();}
      catch(err){return redirect(res,'/matches/'+m.id+'?msg='+encodeURIComponent(String(err.message||'The file could not be sent.'))),true;}
    }else{const body=await parseBody(req);text=String(body.message||'').trim();}
    const fileCount=parts?parts.filter(x=>x.name==='files'&&x.filename&&x.data.length).length:0;
    if((!text&&!fileCount)||text.length>500)return redirect(res,'/matches/'+m.id+'?msg='+encodeURIComponent('Message must be 1–500 characters.')),true;
    const recent=(m.chat||[]).filter(x=>x.userId===auth.user.id&&Date.now()-new Date(x.createdAt).getTime()<10000);
    if(recent.length>=6)return redirect(res,'/matches/'+m.id+'?msg='+encodeURIComponent('Slow down for a moment.')),true;
    if(fileCount){
      try{attachments=saveMatchAttachments(db,parts,m.id);}
      catch(err){return redirect(res,'/matches/'+m.id+'?msg='+encodeURIComponent(String(err.message||'The file could not be sent.'))),true;}
    }
    const asStaff=staffHere;
    const sent=messageForMatch(m,auth.user.id,text,asStaff);
    if(attachments.length)sent.attachments=attachments;
    // A player's file or link in a match staff are handling is saved as evidence (never decides anything).
    if(isPlayer)disputes.recordEvidence(db,m,auth.user,sent);
    if(asStaff)disputes.touch(m,auth.user);
    if(asStaff&&staffOpen&&!m.staffCall.staffUserId&&roles.can(db,auth.user,'support')){m.staffCall.staffUserId=auth.user.id;addSystem(m,'Staff member @'+auth.user.username+' joined the chat.','staff_join',auth.user.id);}
    for(const uid of matchPlayerIds(m).filter(uid=>uid!==auth.user.id))notify(db,uid,'match_chat',asStaff?'Staff replied in your match':'New match message',(asStaff?'@'+auth.user.username+' (staff)':nameFor(db,m,uid,auth.user))+' sent a message.','/matches/'+m.id);
    if(!asStaff&&staffOpen){const helper=m.staffCall.staffUserId;for(const admin of require('./roles').staffWith(db,'support').filter(u=>!helper||u.id===helper))notify(db,admin.id,'match_chat','Player replied in a staff call','@'+auth.user.username+' replied in the match chat.','/matches/'+m.id);}
    saveDb(db);return redirect(res,'/matches/'+m.id),true;
  }

  // No-show claim for matches that start right away (late joins and tournaments without a
  // ready check). Usable NO_SHOW_CLAIM_MINUTES after the start; the other side then has
  // NO_SHOW_ANSWER_MINUTES to press "I'm here", otherwise the claiming side wins.
  const noShowRoute=pathname.match(/^\/matches\/(mat_[a-f0-9]+)\/(no-show|here)$/);
  if(req.method==='POST'&&noShowRoute){
    const auth=requireUser(req,res,db);if(!auth)return true;const m=db.matches.find(x=>x.id===noShowRoute[1]);
    if(!m)return redirect(res,'/matches'),true;
    applyDeadlines(db,m);
    const back=(msg)=>redirect(res,'/matches/'+m.id+'?msg='+encodeURIComponent(msg));
    const side=sideForUser(m,auth.user.id);
    if(!side)return back('Only players in this match can do this.'),true;
    if(!m.autoStarted||!['active','confirming'].includes(m.status))return back('No-show claims are only for matches that started without a ready check.'),true;
    const tourn=require('./tournaments');
    if(noShowRoute[2]==='no-show'){
      if(!isCaptain(m,auth.user.id))return back('Only your captain can claim a no-show.'),true;
      if(m.status!=='active'||(m.reports||[]).length)return back('A result was already reported, so a no-show can no longer be claimed. Use Call staff if something is wrong.'),true;
      if(m.noShowClaim&&!m.noShowClaim.resolvedAt&&!m.noShowClaim.answeredAt)return back('A no-show claim is already running.'),true;
      if(m.noShowClaim&&m.noShowClaim.answeredAt)return back('A no-show claim was already answered in this match. Play the match, or press Call staff if someone still is not there.'),true;
      const openAt=Date.parse(m.startedAt||0)+tourn.NO_SHOW_CLAIM_MINUTES*60000;
      if(Date.now()<openAt)return back('You can claim a no-show '+tourn.NO_SHOW_CLAIM_MINUTES+' minutes after the start.'),true;
      m.noShowClaim={byUserId:auth.user.id,at:now(),answerBy:new Date(Date.now()+NO_SHOW_ANSWER_MINUTES*60000).toISOString(),answeredAt:null,resolvedAt:null};
      const staffDecide=isTournamentMatch(m);
      addSystem(m,'@'+auth.user.username+' says the other side did not show up. They have '+NO_SHOW_ANSWER_MINUTES+' minutes to press "I\'m here"'+(staffDecide?', or staff decide this match.':', or they lose this match.'),'no_show_claim',auth.user.id);
      for(const uid of sideIds(m,side==='creator'?'joiner':'creator'))notify(db,uid,'match_started','Are you there?','Your opponent says you did not show up. Press "I\'m here" within '+NO_SHOW_ANSWER_MINUTES+' minutes'+(staffDecide?' or staff decide the match.':' or you lose the match.'),'/matches/'+m.id);
      saveDb(db);return back('No-show claimed. If they do not answer in '+NO_SHOW_ANSWER_MINUTES+' minutes, '+(staffDecide?'staff decide the match.':'you win.')),true;
    }
    const c=m.noShowClaim;
    if(!c||c.answeredAt||c.resolvedAt)return back('There is no open no-show claim.'),true;
    if(sideIds(m,side).includes(c.byUserId))return back('Your own side made this claim.'),true;
    c.answeredAt=now();c.answeredByUserId=auth.user.id;
    addSystem(m,'@'+auth.user.username+' is here. The no-show claim is closed; play the match.','no_show_answered',auth.user.id);
    notify(db,c.byUserId,'match_started','Opponent is here','Your opponent answered the no-show claim. Play the match now.','/matches/'+m.id);
    saveDb(db);return back('Thanks. The claim is closed; play the match now.'),true;
  }

  // Stickers: only in match chat, only ones the player owns, and not too often.
  const stickerRoute=pathname.match(/^\/matches\/(mat_[a-f0-9]+)\/sticker$/);
  if(req.method==='POST'&&stickerRoute){
    const auth=requireUser(req,res,db);if(!auth)return true;const m=db.matches.find(x=>x.id===stickerRoute[1]);
    if(!m)return redirect(res,'/matches'),true;
    const shop=require('./shop'),stickers=require('./stickers');
    const isPlayer=participant(m,auth.user.id),staffOpen=Boolean(m.staffCall&&m.staffCall.open);
    const roles=require('./roles'),staffHere=!isPlayer&&(roles.can(db,auth.user,'support')||roles.can(db,auth.user,'disputes'));
    if(!staffHere&&!(isPlayer&&(activeStatuses.has(m.status)||staffOpen)))return redirect(res,'/matches/'+m.id+'?msg='+encodeURIComponent('Chat is closed for this match.')),true;
    if(!staffHere&&auth.user.chatRestrictedUntil&&Date.parse(auth.user.chatRestrictedUntil)>Date.now())return redirect(res,'/matches/'+m.id+'?msg='+encodeURIComponent('Your chat is restricted right now.')),true;
    const body=await parseBody(req),item=stickers.sticker(body.sticker);
    if(!item)return redirect(res,'/matches/'+m.id+'?msg='+encodeURIComponent('That sticker does not exist.')),true;
    if(!shop.ownsSticker(auth.user,item.id))return redirect(res,'/matches/'+m.id+'?msg='+encodeURIComponent('You do not own the '+item.name+' sticker.')+'&popup=sticker_locked'),true;
    const wait=Number(shop.shopSettings(db).stickerSendSeconds||0)*1000;
    const last=(m.chat||[]).filter(x=>x.userId===auth.user.id&&x.sticker).map(x=>Date.parse(x.createdAt)).sort((a,b)=>b-a)[0]||0;
    if(wait&&Date.now()-last<wait)return redirect(res,'/matches/'+m.id+'?msg='+encodeURIComponent('Wait '+Math.ceil((wait-(Date.now()-last))/1000)+' seconds before sending another sticker.')),true;
    const msg=messageForMatch(m,auth.user.id,'['+item.name+' sticker]',staffHere);msg.sticker=item.id;
    for(const uid of matchPlayerIds(m).filter(uid=>uid!==auth.user.id))notify(db,uid,'match_chat','New match message',nameFor(db,m,uid,auth.user)+' sent a sticker.','/matches/'+m.id);
    saveDb(db);return redirect(res,'/matches/'+m.id),true;
  }

  const hostServer=pathname.match(/^\/matches\/(mat_[a-f0-9]+)\/host-server$/);
  if(req.method==='POST'&&hostServer){
    const auth=requireUser(req,res,db);if(!auth)return true;const m=db.matches.find(x=>x.id===hostServer[1]);
    if(!m||(m.hostUserId||m.creatorId)!==auth.user.id)return redirect(res,m?'/matches/'+m.id+'?msg='+encodeURIComponent(m.hostUserId?'Only the host TokenBlox picked for this match can post the server link.':'Only the host (the match creator) can post the server link.'):'/matches'),true;
    if(['settled','cancelled','no_contest'].includes(m.status))return redirect(res,'/matches/'+m.id+'?msg='+encodeURIComponent('This match has ended.')),true;
    const body=await parseBody(req),checked=m.source==='tournament'?tournamentServerUrl(db,m,body.link):require('./robloxGames').regularServerLink(body.link),link=checked.url;
    if(!link)return redirect(res,'/matches/'+m.id+'?msg='+encodeURIComponent(checked.error)),true;
    const first=!m.hostServerUrl;m.hostServerUrl=link;m.hostServerSetAt=now();if(checked.placeId)m.hostServerPlaceId=checked.placeId;
    addSystem(m,first?'The host posted the private server link.':'The host updated the private server link.','host_server',auth.user.id);
    for(const uid of matchPlayerIds(m).filter(uid=>uid!==auth.user.id))notify(db,uid,'match_found','Host server is ready',(nameFor(db,m,uid,auth.user)==='Your opponent'?'The host':'@'+auth.user.username)+' posted the private server link. Join within 7 minutes of the start.','/matches/'+m.id);
    saveDb(db);return redirect(res,'/matches/'+m.id+'?msg='+encodeURIComponent('Server link saved. Everyone in the match can now join.')),true;
  }

  const staffCallRoute=pathname.match(/^\/matches\/(mat_[a-f0-9]+)\/call-staff$/);
  if(req.method==='POST'&&staffCallRoute){
    const auth=requireUser(req,res,db);if(!auth)return true;const m=db.matches.find(x=>x.id===staffCallRoute[1]);
    if(!m||!participant(m,auth.user.id))return redirect(res,'/matches'),true;
    const body=await parseBody(req),details=String(body.details||'').trim();
    if(details.length<5)return redirect(res,'/matches/'+m.id+'?msg='+encodeURIComponent('Explain the problem in a few words so staff can help.')),true;
    const result=callStaff(db,m,auth.user,{reason:String(body.reason||'other'),details});
    if(result.already){
      if(result.posted)saveDb(db);
      return redirect(res,'/matches/'+m.id+'?msg='+encodeURIComponent(result.restricted?'Staff are already called. Your chat is restricted right now, so your message was not posted.':result.slowDown?'Slow down for a moment.':'Staff are already called. Keep talking in the match chat.')),true;
    }
    if(result.used)return redirect(res,'/matches/'+m.id+'?msg='+encodeURIComponent('You already called staff once in this match. You can call staff only once per match.')),true;
    if(result.notLive)return redirect(res,'/matches/'+m.id+'?msg='+encodeURIComponent('Call staff works only while the match is being played. For anything else, open a ticket on the Support page.')),true;
    saveDb(db);return redirect(res,'/matches/'+m.id+'?msg='+encodeURIComponent('Staff have been called. They will reply in the match chat.')),true;
  }

  const staffCallClose=pathname.match(/^\/matches\/(mat_[a-f0-9]+)\/staff-call\/close$/);
  if(req.method==='POST'&&staffCallClose){
    const auth=requirePermission(req,res,db,'support');if(!auth)return true;const m=db.matches.find(x=>x.id===staffCallClose[1]);
    if(!m||!m.staffCall||!m.staffCall.open)return redirect(res,m?'/matches/'+m.id:'/admin'),true;
    // The same two checks as every staff decision (staffMatchAction): never in a match you play
    // in, never over a player ranked the same as you or higher.
    const roles=require('./roles');
    if(matchPlayerIds(m).includes(auth.user.id)&&!roles.isOwner(auth.user))return redirect(res,'/matches/'+m.id+'?msg='+encodeURIComponent('You cannot close the staff call in a match you play in.')),true;
    if(matchPlayerIds(m).some(uid=>uid!==auth.user.id&&!roles.canActOn(auth.user,db.users.find(u=>u.id===uid))))return redirect(res,'/matches/'+m.id+'?msg='+encodeURIComponent('A player in this match is ranked the same as you or higher. Ask a higher-ranked staff member.')),true;
    m.staffCall.open=false;m.staffCall.closedAt=now();m.staffCall.closedByUserId=auth.user.id;
    addSystem(m,'Staff member @'+auth.user.username+' closed the staff call.','staff_close',auth.user.id);
    for(const uid of matchPlayerIds(m))notify(db,uid,'match_chat','Staff call closed','@'+auth.user.username+' closed the staff call in your match.','/matches/'+m.id);
    audit(db,{actorUserId:auth.user.id,action:'match_staff_call_closed',targetType:'match',targetId:m.id});
    saveDb(db);return redirect(res,'/matches/'+m.id+'?msg='+encodeURIComponent('Staff call closed.')),true;
  }

  const cancelVote=pathname.match(/^\/matches\/(mat_[a-f0-9]+)\/cancel-vote$/);
  if(req.method==='POST'&&cancelVote){
    const auth=requireUser(req,res,db);if(!auth)return true;const m=db.matches.find(x=>x.id===cancelVote[1]);
    // Every player in the match votes (1v1: 2 votes, 2v2: 4); it is cancelled and refunded
    // only when all of them voted.
    if(!m||!matchPlayerIds(m).includes(auth.user.id)||!['active','confirming','disputed'].includes(m.status))return redirect(res,'/matches'),true;
    if(m.source==='tournament'||m.tournamentId)return redirect(res,'/matches/'+m.id+'?msg='+encodeURIComponent('Tournament matches cannot be cancelled by player vote. Contact staff for a forfeit or no-show.')),true;
    const voters=matchPlayerIds(m);
    m.cancelVotes=(Array.isArray(m.cancelVotes)?m.cancelVotes:[]).filter(uid=>voters.includes(uid));
    if(!m.cancelVotes.includes(auth.user.id)){
      m.cancelVotes.push(auth.user.id);addSystem(m,'@'+auth.user.username+' voted to cancel the match ('+m.cancelVotes.length+'/'+voters.length+').','cancel_vote',auth.user.id);
      for(const other of voters)if(other!==auth.user.id&&!m.cancelVotes.includes(other))notify(db,other,'match_cancel_vote','A player voted to cancel','@'+auth.user.username+' voted to cancel the match ('+m.cancelVotes.length+'/'+voters.length+'). It is cancelled only if every player votes.','/matches/'+m.id);
    }
    if(voters.every(uid=>m.cancelVotes.includes(uid)))refund(db,m,'Every player voted to cancel');
    saveDb(db);return redirect(res,'/matches/'+m.id+'?msg='+encodeURIComponent(m.status==='cancelled'?'Match cancelled: every player voted.':'Cancel vote submitted ('+m.cancelVotes.length+'/'+voters.length+').')),true;
  }

  const report=pathname.match(/^\/matches\/(mat_[a-f0-9]+)\/report$/);
  if(req.method==='POST'&&report){
    const auth=requireUser(req,res,db);if(!auth)return true;const m=db.matches.find(x=>x.id===report[1]);if(!m)return redirect(res,'/matches'),true;
    if(applyDeadlines(db,m)){saveDb(db)}
    const back=(msg)=>(redirect(res,'/matches/'+m.id+'?msg='+encodeURIComponent(msg)),true);
    if(!isCaptain(m,auth.user.id))return back('Only each team\'s host can report the result.');
    if(!['active','confirming'].includes(m.status))return back(m.status==='disputed'||m.status==='staff_review'?'Staff are handling this match now. Talk to them in the match chat.':'This match is not waiting for a result.');
    // Victory and Defeat unlock 2 minutes after the start, the same for everyone.
    const opensAt=Date.parse(m.resultAvailableAt||0)||(Date.parse(m.startedAt||0)+Number(db.settings.resultDelaySeconds||120)*1000);
    if(Date.now()<opensAt)return back('Victory and Defeat unlock in '+Math.ceil((opensAt-Date.now())/1000)+' seconds.');
    if((m.reports||[]).some(x=>x.reporterId===auth.user.id))return back('You already reported. Results cannot be changed; open a support ticket if this was a mistake.');
    const body=await parseBody(req);
    // Checked again after reading the form: one report per team host, whatever arrives at once.
    if((m.reports||[]).some(x=>x.reporterId===auth.user.id)||!['active','confirming'].includes(m.status))return back('You already reported. Results cannot be changed; open a support ticket if this was a mistake.');
    const mySide=auth.user.id===m.creatorId?'creator':'joiner',myHost=auth.user.id,otherHost=mySide==='creator'?m.joinerId:m.creatorId;
    if(!otherHost)return back('This match has no opponent.');
    // Victory (By Score or By Time) or Defeat. Older pages sent winnerId; it means the same.
    let result=String(body.result||'').toLowerCase(),method=String(body.method||'score').toLowerCase();
    if(!result&&body.winnerId)result=String(body.winnerId)===myHost?'victory':String(body.winnerId)===otherHost?'defeat':'';
    if(!['victory','defeat'].includes(result))return back('Choose Victory or Defeat.');
    if(result==='victory'&&!['score','time'].includes(method))return back('Choose how you won: By Score or By Time.');
    if(result==='defeat')method=null;
    // By Time: the other team did not join the host server within the join time (7 minutes).
    if(method==='time'){
      const joinEnds=Date.parse(m.startedAt||0)+disputes.JOIN_MS;
      if(Date.now()<joinEnds)return back('By Time is for an opponent who did not join in time. It can be chosen '+Math.ceil((joinEnds-Date.now())/60000)+' more minute'+(Math.ceil((joinEnds-Date.now())/60000)===1?'':'s')+' from now.');
    }
    const winnerId=result==='victory'?myHost:otherHost;
    // Reporting a result also answers a no-show claim against your side: you were clearly there.
    const openClaim=m.noShowClaim&&!m.noShowClaim.answeredAt&&!m.noShowClaim.resolvedAt?m.noShowClaim:null;
    if(openClaim&&!sideIds(m,mySide).includes(openClaim.byUserId)){openClaim.answeredAt=now();openClaim.answeredByUserId=auth.user.id;addSystem(m,'@'+auth.user.username+' reported a result, which answers the no-show claim.','no_show_answered',auth.user.id);}
    m.reports=Array.isArray(m.reports)?m.reports:[];
    m.reports.push({reporterId:auth.user.id,winnerId,result,method,score:null,createdAt:now()});
    const teamName=mySide==='creator'?'Team A':'Team B',label=result==='victory'?'Victory'+(method==='time'?' (By Time)':' (By Score)'):'Defeat';
    addSystem(m,teamName+' host @'+auth.user.username+' reported '+label+'.','result_submitted',auth.user.id,{result,method});
    if(m.case&&disputes.OPEN(m.case))disputes.log(m.case,'result',teamName+' host @'+auth.user.username+' reported '+label+'.',auth.user.id);
    let msg='Result submitted.';
    if(m.reports.length===1){
      // The other host has 5 minutes to report (3 when anyone in the match has VIP); after that this report counts.
      const wait=disputes.resultWaitMs(db,m);m.reportAnswerBy=new Date(Date.now()+wait).toISOString();m.status='confirming';
      notify(db,otherHost,'match_result','Report your result','The other team reported '+(result==='victory'?'Victory':'Defeat')+'. Report within '+Math.round(wait/60000)+' minutes, or their result counts.','/matches/'+m.id);
      msg='Result submitted. If the other team does not report within '+Math.round(wait/60000)+' minutes, your result counts.';
    }else{
      const [r1,r2]=m.reports;
      if(new Set(m.reports.map(r=>r.reporterId)).size!==2){m.reports=m.reports.filter((r,i,all)=>all.findIndex(x=>x.reporterId===r.reporterId)===i);saveDb(db);return back('You already reported.');}
      m.reportAnswerBy=null;
      if(r1.winnerId===r2.winnerId){
        settle(db,m,r1.winnerId,'players','Both team hosts reported the same result');
        msg='Both teams agree. The match is settled.';
      }else if(r1.result==='victory'&&r2.result==='victory'){
        // Both say they won: a dispute. Prize, rankings and the bracket wait; proof goes in the chat.
        m.status='disputed';m.disputeReason='both_victory';m.evidenceRound=Math.max(1,Number(m.evidenceRound||0));m.disputePausedAt=null;
        m.disputeDeadlineAt=new Date(Date.now()+disputes.PROOF_MS).toISOString();
        disputes.openCase(db,m,'dispute');
        addSystem(m,'Both teams reported Victory. Dispute opened: send your proof in this chat within 5 minutes (screenshots, videos or a Streamable link). Staff decide the match.','disputed');
        for(const uid of matchPlayerIds(m))notify(db,uid,'match_dispute','Dispute: send your proof','Both teams reported Victory. Send proof in the match chat within 5 minutes.','/matches/'+m.id);
        msg='Both teams reported Victory. Send your proof in the match chat within 5 minutes.';
      }else{
        // Both say they lost: staff decide.
        m.status='staff_review';
        disputes.openCase(db,m,'both_defeat');
        addSystem(m,'Both teams reported Defeat. Staff have been notified and will decide the match.','staff_review');
        for(const uid of matchPlayerIds(m))notify(db,uid,'match_dispute','Staff will decide your match','Both teams reported Defeat. Staff will decide the match.','/matches/'+m.id);
        msg='Both teams reported Defeat. Staff will decide the match.';
      }
    }
    saveDb(db);return back(msg);
  }

  // Older pages posted a proof link here. Proof now goes in the match chat, so a link sent here is
  // posted in the chat and saved as evidence the same way.
  const evidence=pathname.match(/^\/matches\/(mat_[a-f0-9]+)\/evidence$/);
  if(req.method==='POST'&&evidence){
    const auth=requireUser(req,res,db);if(!auth)return true;const m=db.matches.find(x=>x.id===evidence[1]);if(!m)return redirect(res,'/matches'),true;
    if(applyDeadlines(db,m)){saveDb(db)}
    if(!participant(m,auth.user.id)||!disputes.OPEN(m.case))return redirect(res,'/matches/'+m.id+'?msg='+encodeURIComponent('Proof can only be sent while staff are handling this match.')),true;
    const body=await parseBody(req),proofUrl=String(body.proofUrl||'').trim(),notes=String(body.notes||'').trim();
    if(!/^https:\/\/\S+$/i.test(proofUrl)||proofUrl.length>400)return redirect(res,'/matches/'+m.id+'?msg='+encodeURIComponent('Send a full https link (for example a Streamable link).')),true;
    const msg=messageForMatch(m,auth.user.id,(notes?notes.slice(0,90)+' ':'')+proofUrl);
    disputes.recordEvidence(db,m,auth.user,msg);
    saveDb(db);return redirect(res,'/matches/'+m.id+'?msg='+encodeURIComponent('Proof sent in the match chat.')),true;
  }

  const regen=pathname.match(/^\/matches\/(mat_[a-f0-9]+)\/regenerate-code$/);
  if(req.method==='POST'&&regen){
    const auth=requireUser(req,res,db);if(!auth)return true;const m=db.matches.find(x=>x.id===regen[1]);if(!m||m.creatorId!==auth.user.id||m.visibility!=='private'||m.status!=='waiting')return redirect(res,'/matches'),true;const before=m.privateCode;m.privateCode=generatePrivateCode();m.privateExpiresAt=new Date(Date.now()+Number(db.settings.privateMatchExpiryMinutes||60)*60000).toISOString();addSystem(m,'Private match code regenerated. The old code no longer works.','private_code',auth.user.id);audit(db,{actorUserId:auth.user.id,action:'private_code_regenerated',targetType:'match',targetId:m.id,before:{code:before},after:{code:m.privateCode}});saveDb(db);return redirect(res,'/matches/'+m.id+'?msg='+encodeURIComponent('Private code regenerated.')),true;
  }
  // Rematch / Double (older pages posted to /offer or /rematch; they use the same vote).
  const matchOfferRoute=pathname.match(/^\/matches\/(mat_[a-f0-9]+)\/(offer|rematch|next)$/);
  if(req.method==='POST'&&matchOfferRoute){
    const auth=requireUser(req,res,db);if(!auth)return true;
    const old=db.matches.find(x=>x.id===matchOfferRoute[1]);
    const body=await parseBody(req),type=matchOfferRoute[2]!=='rematch'&&String(body.type||'rematch')==='double'?'double':'rematch';
    const result=voteNextMatch(db,old,auth.user,type,req);
    if(result.limit){saveDb(db);return redirect(res,'/matches/'+matchOfferRoute[1]+'?'+matchLimitQuery(result.limit,auth.user.id)),true}
    if(result.error){saveDb(db);return redirect(res,'/matches/'+matchOfferRoute[1]+'?msg='+encodeURIComponent(result.error)),true}
    saveDb(db);
    if(result.match)return redirect(res,'/matches/'+result.match.id+'?msg='+encodeURIComponent((result.match.doubleStake?'Double':'Rematch')+' started. Complete the ready check.')),true;
    return redirect(res,'/matches/'+old.id),true;
  }

  const offerDecision=pathname.match(/^\/match-offers\/(mof_[a-f0-9]+)\/(accept|decline)$/);
  if(req.method==='POST'&&offerDecision){
    const auth=requireUser(req,res,db);if(!auth)return true;
    const offer=(db.matchOffers||[]).find(x=>x.id===offerDecision[1]);
    if(!offer)return redirect(res,'/matches?msg='+encodeURIComponent('Match offer not found.')),true;
    if(offer.toUserId!==auth.user.id)return redirect(res,'/matches/'+offer.sourceMatchId+'?msg='+encodeURIComponent('Only the invited captain can respond to this offer.')),true;
    if(offer.status!=='pending'||Date.now()>new Date(offer.expiresAt||0).getTime()){
      if(offer.status==='pending'){offer.status='expired';offer.expiredAt=now();saveDb(db)}
      return redirect(res,'/matches/'+offer.sourceMatchId+'?msg='+encodeURIComponent('This offer is no longer active.')),true;
    }
    if(offerDecision[2]==='decline'){
      offer.status='declined';offer.declinedAt=now();
      const from=db.users.find(u=>u.id===offer.fromUserId);
      if(from)notify(db,from.id,'rematch','Match offer declined','@'+auth.user.username+' declined your '+(offer.type==='double'?'Double':'rematch')+' offer.','/matches/'+offer.sourceMatchId);
      audit(db,{actorUserId:auth.user.id,action:offer.type==='double'?'double_offer_declined':'rematch_offer_declined',targetType:'match_offer',targetId:offer.id});
      saveDb(db);return redirect(res,'/matches/'+offer.sourceMatchId+'?msg='+encodeURIComponent('Offer declined.')),true;
    }
    const result=acceptMatchOffer(db,offer,auth.user);
    if(result.limit){saveDb(db);return redirect(res,'/matches/'+offer.sourceMatchId+'?'+matchLimitQuery(result.limit,auth.user.id)),true}
    if(result.error){saveDb(db);return redirect(res,'/matches/'+offer.sourceMatchId+'?msg='+encodeURIComponent(result.error)),true}
    saveDb(db);return redirect(res,'/matches/'+result.match.id+'?msg='+encodeURIComponent(offer.type==='double'?'Double accepted. Complete the ready check.':'Rematch accepted. Complete the ready check.')),true;
  }

  // Match history → Delete old matches: hides the finished matches still listed, once every 24
  // hours. Nothing else changes (the matches, the ledger, stats and the download stay).
  if(req.method==='POST'&&pathname==='/history/clear'){
    const auth=requireUser(req,res,db);if(!auth)return true;
    if(v.historyClearAgainMs(auth.user))return redirect(res,'/history?msg='+encodeURIComponent('You can delete old matches again 24 hours after the last time.')),true;
    auth.user.matchHistoryClearedBefore=new Date().toISOString();
    saveDb(db);return redirect(res,'/history?msg='+encodeURIComponent('Your finished matches were deleted from your match history. They are still in your download.')),true;
  }
  // Match history and Transactions → Download: everything the player has ever had (the pages
  // show the last 24 hours), as CSV. Only the signed-in player's own data; hidden opponents stay
  // hidden; formulas are neutralised (analytics.csv).
  if(req.method==='GET'&&(pathname==='/history/download.csv'||pathname==='/transactions/download.csv')){
    const auth=requireUser(req,res,db);if(!auth)return true;
    const csv=require('./analytics').csv,me=auth.user,tokens=c=>(Number(c||0)/100).toFixed(2);
    let name,rows;
    if(pathname==='/history/download.csv'){
      name='match-history';
      const mine=matchesOf(db,me.id).filter(m=>matchPlayerIds(m).includes(me.id)).slice().sort((x,y)=>Date.parse(y.createdAt||0)-Date.parse(x.createdAt||0));
      rows=[['created_utc','ended_utc','match_id','game','mode','region','result','details','tokens_net','status'],...mine.map(m=>{const o=v.matchOutcomeFor(db,m,me.id);return [m.createdAt||'',m.settledAt||m.cancelledAt||'',m.id,(require('./store').playerGameName(db,m.game||m.gameId)||'Roblox'),m.mode||'',m.region||'',o.tag,o.label,o.finished?tokens(o.net):'',m.status||'']})];
    }else{
      name='transactions';
      const mine=(db.ledger||[]).filter(e=>e.userId===me.id).slice().reverse();
      rows=[['time_utc','transaction_id','type','description','pool','amount_tokens','match_id','tournament_id'],...mine.map(e=>[e.createdAt||'',e.id,e.type,e.note||v.TX_LABELS[e.type]||String(e.type).replaceAll('_',' '),e.pool||'',tokens(e.amountCents),e.matchId||'',e.tournamentId||''])];
    }
    res.writeHead(200,{'Content-Type':'text/csv; charset=utf-8','Content-Disposition':'attachment; filename="tokenblox-'+name+'-'+new Date().toISOString().slice(0,10)+'.csv"','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});
    res.end(csv(rows));return true;
  }
  // Admin → Matches: every match, with cancel / give the win (reason required).
  if(req.method==='GET'&&pathname==='/admin/matches'){
    const auth=requireView(req,res,db,'match_control');if(!auth)return true;
    return send(res,200,require('./adminhtml').matchesAdminPage(db,auth.user,url.searchParams.get('msg')||'',{tab:url.searchParams.get('tab')||'',q:url.searchParams.get('q')||''})),true;
  }
  const adminDecide=pathname.match(/^\/admin\/matches\/(mat_[a-f0-9]+)\/decide$/);
  if(req.method==='POST'&&adminDecide){
    const auth=requirePermission(req,res,db,'match_control');if(!auth)return true;
    const body=await parseBody(req),m=db.matches.find(x=>x.id===adminDecide[1]);
    const back=(msg)=>(redirect(res,'/admin/matches?tab='+(m&&['settled','cancelled','no_contest'].includes(m.status)?'finished':m&&m.status==='waiting'?'waiting':'live')+'&msg='+encodeURIComponent(msg)),true);
    if(m&&['settled','cancelled','no_contest'].includes(m.status)&&require('./roles').isOwner(auth.user)){const codeProblem=freshCodeProblem(db,auth);if(codeProblem)return back(codeProblem);}
    const result=staffDecideMatch(db,auth.user,m,String(body.outcome||''),String(body.reason||'').trim());
    if(result.error)return back(result.error);
    saveDb(db);return back(result.message);
  }
  const adminMatch=pathname.match(/^\/admin\/matches\/(mat_[a-f0-9]+)\/v9-action$/);
  if(req.method==='POST'&&adminMatch){
    const auth=requirePermission(req,res,db,'disputes');if(!auth)return true;const m=db.matches.find(x=>x.id===adminMatch[1]);if(!m)return redirect(res,'/admin'),true;const body=await parseBody(req),action=String(body.action||''),reason=String(body.reason||'').trim();
    const back=(msg)=>(redirect(res,(String(body.back||'')==='case'?'/admin/disputes/':'/matches/')+m.id+'?msg='+encodeURIComponent(msg)),true);
    if(reason.length<5)return back('Staff reason is required.');
    const r=staffMatchAction(db,auth.user,m,action,reason,{extendMinutes:body.extendMinutes});
    if(r.error)return back(r.error);
    saveDb(db);return back(r.message||'Staff action applied.');
  }

  // Admin → Match Disputes: every case (no result, both Victory, both Defeat, staff decisions).
  if(req.method==='GET'&&pathname==='/admin/disputes'){
    const auth=requireView(req,res,db,'disputes');if(!auth)return true;
    // Timers that ran out are applied here only for staff who manage disputes; for a view-only
    // viewer the server tick applies them (every few seconds), so viewing never triggers a refund or payout.
    if(!auth.viewOnly){let changed=false;for(const m of db.matches)if(m.case&&disputes.OPEN(m.case)&&applyDeadlines(db,m))changed=true;if(changed)saveDb(db);}
    return send(res,200,require('./disputeshtml').listPage(db,auth.user,{tab:url.searchParams.get('tab')||'',message:url.searchParams.get('msg')||''})),true;
  }
  const disputeView=pathname.match(/^\/admin\/disputes\/(mat_[a-f0-9]+)$/);
  if(req.method==='GET'&&disputeView){
    const auth=requireView(req,res,db,'disputes');if(!auth)return true;
    const m=db.matches.find(x=>x.id===disputeView[1]);
    if(!m||!m.case)return redirect(res,'/admin/disputes?msg='+encodeURIComponent('This match has no case.')),true;
    if(!auth.viewOnly&&applyDeadlines(db,m))saveDb(db);
    markNotificationsRead(db,auth.user.id,n=>n.href==='/admin/disputes/'+m.id);
    return send(res,200,require('./disputeshtml').casePage(db,auth.user,m,url.searchParams.get('msg')||'')),true;
  }
  const disputeAction=pathname.match(/^\/admin\/disputes\/(mat_[a-f0-9]+)\/(claim|release|join|takeover|request-mod|quick|rematch|resolve|penalty)$/);
  if(req.method==='POST'&&disputeAction){
    const auth=requirePermission(req,res,db,'disputes');if(!auth)return true;
    const m=db.matches.find(x=>x.id===disputeAction[1]);
    if(!m||!m.case)return redirect(res,'/admin/disputes?msg='+encodeURIComponent('This match has no case.')),true;
    applyDeadlines(db,m);
    const body=await parseBody(req),reason=String(body.reason||'').trim(),act=disputeAction[2];
    const r=act==='claim'?disputes.claim(db,auth.user,m)
      :act==='release'?disputes.release(db,auth.user,m)
      :act==='join'?disputes.join(db,auth.user,m)
      :act==='takeover'?disputes.takeOver(db,auth.user,m)
      :act==='request-mod'?disputes.requestModerator(db,auth.user,m)
      :act==='quick'?disputes.quickMessage(db,auth.user,m,String(body.key||''))
      :act==='rematch'?disputes.requireRematch(db,auth.user,m,reason)
      :act==='resolve'?disputes.resolve(db,auth.user,m,String(body.outcome||''),reason)
      :disputes.penalize(db,auth.user,m,String(body.userId||''),String(body.kind||''),reason);
    if(r.error){saveDb(db);return redirect(res,'/admin/disputes/'+m.id+'?msg='+encodeURIComponent(r.error)),true;}
    const done={claim:'You now handle this case.',release:'Case released.',join:'You joined the investigation.',takeover:'You took over the decision.','request-mod':'A Moderator was requested.',quick:'Message sent.',rematch:'Rematch required. Both team hosts vote now.',resolve:'Decision saved.',penalty:'Penalty issued.'}[act];
    saveDb(db);return redirect(res,'/admin/disputes/'+m.id+'?msg='+encodeURIComponent(r.already?'Already done.':done)),true;
  }
  // Rematch Required: each team host votes Continue or Refuse (5 minutes).
  const rematchVote=pathname.match(/^\/matches\/(mat_[a-f0-9]+)\/rematch-vote$/);
  if(req.method==='POST'&&rematchVote){
    const auth=requireUser(req,res,db);if(!auth)return true;const m=db.matches.find(x=>x.id===rematchVote[1]);if(!m)return redirect(res,'/matches'),true;
    applyDeadlines(db,m);
    const body=await parseBody(req),r=disputes.voteRematch(db,auth.user,m,String(body.vote||''));
    saveDb(db);return redirect(res,'/matches/'+m.id+'?msg='+encodeURIComponent(r.error||'Vote saved.')),true;
  }

  const supportThread=pathname.match(/^\/support\/(sup_[a-f0-9]+)$/);
  if(req.method==='GET'&&supportThread){
    const auth=requireUser(req,res,db);if(!auth)return true;const r=db.supportRequests.find(x=>x.id===supportThread[1]);if(!r||!supportHelpers.websiteAccess(db,auth.user,r))return send(res,404,errorView({status:404,title:'Ticket not found',message:'This support ticket does not exist or belongs to another player.',user:auth.user,actions:'<a class="button primary" href="/support">Go to Support</a>'})),true;markNotificationsRead(db,auth.user.id,n=>n.href==='/support/'+r.id);return send(res,200,v.supportThreadPage(db,auth.user,r,url.searchParams.get('msg')||'')),true;
  }
  const supportReply=pathname.match(/^\/support\/(sup_[a-f0-9]+)\/reply$/);
  if(req.method==='POST'&&supportReply){
    const auth=requireUser(req,res,db);if(!auth)return true;const r=db.supportRequests.find(x=>x.id===supportReply[1]);if(!r||!supportHelpers.websiteAccess(db,auth.user,r))return send(res,404,errorView({status:404,title:'Ticket not found',message:'This support ticket does not exist or belongs to another player.',user:auth.user,actions:'<a class="button primary" href="/support">Go to Support</a>'})),true;if(!['open','escalated'].includes(String(r.status)))return redirect(res,'/support/'+r.id+'?msg='+encodeURIComponent('This ticket is resolved.')),true;
    let content='',attachments=[],parts=null;
    try{
      if(String(req.headers['content-type']||'').startsWith('multipart/form-data')){
        parts=await parseMultipart(req,Number(db.settings.supportUploadMaxBytes||15*1024*1024)+1024*1024);
        content=fieldFromParts(parts,'message').trim();
        const fileCount=parts.filter(x=>x.name==='attachments'&&x.filename).length;
        if(!content&&!fileCount)return redirect(res,'/support/'+r.id+'?msg='+encodeURIComponent('Write a message or attach a file.')),true;
        if(content.length>2000)return redirect(res,'/support/'+r.id+'?msg='+encodeURIComponent('Message is too long.')),true;
        attachments=saveSupportAttachments(parts,r.id);
      }else{
        const body=await parseBody(req);content=String(body.message||'').trim();
        if(!content)return redirect(res,'/support/'+r.id+'?msg='+encodeURIComponent('Write a message or attach a file.')),true;
        if(content.length>2000)return redirect(res,'/support/'+r.id+'?msg='+encodeURIComponent('Message is too long.')),true;
      }
    }catch(e){return redirect(res,'/support/'+r.id+'?msg='+encodeURIComponent(e.message||'Attachment upload failed.')),true}
    const staffReply=require('./roles').can(db,auth.user,'support')&&!supportHelpers.isTicketOwner(r,auth.user);
    supportMessage(r,{user:auth.user,role:staffReply?'staff':'user',content,attachments});
    if(staffReply)notify(db,r.userId,'ticket_reply','Support replied','Staff replied to '+r.id+'.','/support/'+r.id);
    else for(const admin of require('./roles').staffWith(db,'support'))notify(db,admin.id,'ticket_reply','Player replied to support','@'+auth.user.username+' replied to '+r.id+'.','/support/'+r.id);
    audit(db,{actorUserId:auth.user.id,action:'support_reply',targetType:'support',targetId:r.id,meta:{attachmentCount:attachments.length}});saveDb(db);return redirect(res,'/support/'+r.id),true;
  }
  const supportClaim=pathname.match(/^\/support\/(sup_[a-f0-9]+)\/claim$/);
  if(req.method==='POST'&&supportClaim){
    const auth=requirePermission(req,res,db,'support');if(!auth)return true;
    const r=db.supportRequests.find(x=>x.id===supportClaim[1]);
    if(!r||!supportHelpers.websiteAccess(db,auth.user,r)||!['open','escalated'].includes(String(r.status)))return redirect(res,'/admin/support'),true;
    const previousClaim=r.claimedByDiscordId||null;
    if(previousClaim&&previousClaim!==(auth.user.discordId||('web:'+auth.user.id))&&!require('./roles').can(db,auth.user,'ticket_takeover'))return redirect(res,'/support/'+r.id+'?msg='+encodeURIComponent('Another staff member already claimed this ticket. Taking it over needs the Take over tickets permission.')),true;
    r.claimedByDiscordId=auth.user.discordId||('web:'+auth.user.id);
    r.claimedAt=now();
    r.onHoldAt=null;r.onHoldBy=null;
    r.discordStateVersion=Number(r.discordStateVersion||0)+1;
    supportMessage(r,{user:auth.user,role:'staff',kind:'system',content:(previousClaim&&previousClaim!==r.claimedByDiscordId?'Ticket taken over by ':'Ticket claimed by ')+'@'+auth.user.username+'.'});
    notify(db,r.userId,'ticket_claimed',previousClaim&&previousClaim!==r.claimedByDiscordId?'Ticket taken over':'Ticket claimed','@'+auth.user.username+' is handling your ticket.','/support/'+r.id);
    audit(db,{actorUserId:auth.user.id,action:previousClaim&&previousClaim!==r.claimedByDiscordId?'support_claim_takeover':'support_claimed',targetType:'support',targetId:r.id,before:{claimedByDiscordId:previousClaim},after:{claimedByDiscordId:r.claimedByDiscordId}});
    saveDb(db);return redirect(res,'/support/'+r.id+'?msg='+encodeURIComponent(previousClaim&&previousClaim!==r.claimedByDiscordId?'Ticket taken over.':'Ticket claimed.')),true;
  }

  const supportQueueAction=pathname.match(/^\/support\/(sup_[a-f0-9]+)\/(hold|unhold|close-unclaimed)$/);
  if(req.method==='POST'&&supportQueueAction){
    const auth=requirePermission(req,res,db,'ticket_tools');if(!auth)return true;
    const r=db.supportRequests.find(x=>x.id===supportQueueAction[1]);if(!r||!supportHelpers.websiteAccess(db,auth.user,r))return redirect(res,'/admin/support'),true;
    const body=await parseBody(req),who={actorUserId:auth.user.id,actorDiscordId:auth.user.discordId||null,actorName:'@'+auth.user.username};
    const action=supportQueueAction[2];
    const result=action==='close-unclaimed'?closeUnclaimedTicket(db,r,{...who,reason:body.reason}):holdTicket(db,r,{...who,hold:action==='hold'});
    if(result.error)return redirect(res,'/support/'+r.id+'?msg='+encodeURIComponent(result.error)),true;
    saveDb(db);
    const back=String(body.returnTo||'')==='queue'?'/admin/support?msg=':'/support/'+r.id+'?msg=';
    return redirect(res,back+encodeURIComponent(action==='hold'?'Ticket put on hold.':action==='unhold'?'Hold removed.':'Ticket closed without claiming.')),true;
  }
  const supportUnclaim=pathname.match(/^\/support\/(sup_[a-f0-9]+)\/unclaim$/);
  if(req.method==='POST'&&supportUnclaim){
    const auth=requirePermission(req,res,db,'support');if(!auth)return true;
    const r=db.supportRequests.find(x=>x.id===supportUnclaim[1]);
    if(!r||!supportHelpers.websiteAccess(db,auth.user,r)||!['open','escalated'].includes(String(r.status))||!r.claimedByDiscordId)return redirect(res,'/admin/support'),true;
    // Releasing someone else's ticket is a takeover: it needs that permission too.
    if(String(r.claimedByDiscordId)!==String(auth.user.discordId||'')&&!require('./roles').can(db,auth.user,'ticket_takeover'))return redirect(res,'/admin/support?msg='+encodeURIComponent('Only the staff member who claimed this ticket (or someone with Take over tickets) can release it.')),true;
    const before=r.claimedByDiscordId;
    r.claimedByDiscordId=null;r.claimedAt=null;r.claimClockAt=now();r.discordStateVersion=Number(r.discordStateVersion||0)+1;
    supportMessage(r,{user:auth.user,role:'staff',kind:'system',content:'@'+auth.user.username+' released this ticket back to the queue.'});
    audit(db,{actorUserId:auth.user.id,action:'support_unclaimed',targetType:'support',targetId:r.id,before:{claimedByDiscordId:before}});
    saveDb(db);return redirect(res,'/admin/support?msg='+encodeURIComponent('Ticket released back to the queue.')),true;
  }

  const supportEmergency=pathname.match(/^\/support\/(sup_[a-f0-9]+)\/emergency$/);
  if(req.method==='POST'&&supportEmergency){
    const auth=requireUser(req,res,db);if(!auth)return true;
    const r=db.supportRequests.find(x=>x.id===supportEmergency[1]&&supportHelpers.isTicketOwner(x,auth.user));
    if(!r||!['resolved','closed'].includes(String(r.status||'').toLowerCase()))return redirect(res,'/support?msg='+encodeURIComponent('Emergency escalation is unavailable.')),true;
    const resolvedAt=new Date(r.resolvedAt||0).getTime();
    if(!Number.isFinite(resolvedAt)||resolvedAt<=0||Date.now()>resolvedAt+30000)return redirect(res,'/support/'+r.id+'?msg='+encodeURIComponent('The 30-second Emergency Escalation window has expired. Use Request Reopen for normal follow-up.')),true;
    r.status='escalated';r.emergencyEscalatedAt=now();r.emergencyEscalatedByDiscordId=auth.user.discordId||null;r.discordStateVersion=Number(r.discordStateVersion||0)+1;
    supportMessage(r,{user:auth.user,role:'user',kind:'system',content:'Emergency Escalation requested. Higher-ups review is required.'});
    audit(db,{actorUserId:auth.user.id,action:'support_emergency_escalated',targetType:'support',targetId:r.id});
    saveDb(db);return redirect(res,'/support/'+r.id+'?msg='+encodeURIComponent('Emergency Escalation sent to higher-ups.')),true;
  }

  // A player can cancel their own ticket while nobody has claimed it yet. It closes like a
  // resolved ticket (TokenBlox Bot closes the Discord room), marked "Cancelled by player".
  const supportCancel=pathname.match(/^\/support\/(sup_[a-f0-9]+)\/cancel$/);
  if(req.method==='POST'&&supportCancel){
    const auth=requireUser(req,res,db);if(!auth)return true;const r=db.supportRequests.find(x=>x.id===supportCancel[1]);
    if(!r||!supportHelpers.isTicketOwner(r,auth.user))return redirect(res,'/support'),true;
    if(String(r.status)!=='open'||r.claimedByDiscordId)return redirect(res,'/support/'+r.id+'?msg='+encodeURIComponent('A staff member already took this ticket, so it cannot be cancelled. Reply to them instead.')),true;
    r.status='resolved';r.resolvedAt=now();r.resolvedByDiscordId=auth.user.discordId||null;r.resolutionCategory='Cancelled by player';r.resolutionReason='The player cancelled this ticket before staff claimed it.';r.cancelledByPlayerAt=now();r.discordStateVersion=Number(r.discordStateVersion||0)+1;
    supportMessage(r,{user:auth.user,role:'user',kind:'system',content:'Ticket cancelled by the player before it was claimed.'});
    audit(db,{actorUserId:auth.user.id,action:'support_cancelled_by_player',targetType:'support',targetId:r.id});
    snapshotSupportTranscript(db,r);saveDb(db);
    return redirect(res,'/support/'+r.id+'?msg='+encodeURIComponent('Ticket cancelled.')),true;
  }
  const supportResolve=pathname.match(/^\/support\/(sup_[a-f0-9]+)\/resolve$/);
  if(req.method==='POST'&&supportResolve){
    const auth=requirePermission(req,res,db,'support');if(!auth)return true;const r=db.supportRequests.find(x=>x.id===supportResolve[1]);if(!r||!supportHelpers.websiteAccess(db,auth.user,r)||!['open','escalated'].includes(String(r.status)))return redirect(res,'/admin/support'),true;const body=await parseBody(req),rawCategory=String(body.resolutionCategory||'').trim(),category=supportResolutionCategories.find(x=>x.toLowerCase()===rawCategory.toLowerCase()),reason=String(body.resolutionReason||'').trim();if(!category)return redirect(res,'/support/'+r.id+'?msg='+encodeURIComponent('Choose a valid resolution category.')),true;if(reason.length<8||reason.length>1500)return redirect(res,'/support/'+r.id+'?msg='+encodeURIComponent('A clear resolution reason of 8–1500 characters is required.')),true;r.status='resolved';r.resolvedAt=now();r.resolvedByDiscordId=auth.user.discordId||null;r.resolutionCategory=category;r.resolutionReason=reason;r.emergencyEscalatedAt=null;r.emergencyEscalatedByDiscordId=null;r.discordStateVersion=Number(r.discordStateVersion||0)+1;supportMessage(r,{user:auth.user,role:'staff',kind:'system',content:'Ticket resolved — '+category+': '+reason});notify(db,r.userId,'ticket_resolved','Support ticket resolved',category+': '+reason,'/support/'+r.id);audit(db,{actorUserId:auth.user.id,action:'support_resolved',targetType:'support',targetId:r.id,after:{category,reason}});snapshotSupportTranscript(db,r);saveDb(db);return redirect(res,'/support/'+r.id+'?msg='+encodeURIComponent('Ticket resolved with a recorded reason.')),true;
  }
  // Staff decide a player's reopen request on the website too (the same rules as the Discord
  // review card). The decision reaches the Discord room as a system message and a state update,
  // and TokenBlox Bot marks the Discord review card as decided (reopenRequest.discordReviewClosedAt).
  const supportReopenDecision=pathname.match(/^\/support\/(sup_[a-f0-9]+)\/reopen-(approve|deny)$/);
  if(req.method==='POST'&&supportReopenDecision){
    const auth=requirePermission(req,res,db,'support');if(!auth)return true;
    const r=db.supportRequests.find(x=>x.id===supportReopenDecision[1]);
    if(!r||!supportHelpers.websiteAccess(db,auth.user,r))return redirect(res,'/admin/support'),true;
    if(r.reopenRequest?.status!=='pending')return redirect(res,'/support/'+r.id+'?msg='+encodeURIComponent('There is no reopen request waiting for a decision.')),true;
    if(supportHelpers.isTicketOwner(r,auth.user))return redirect(res,'/support/'+r.id+'?msg='+encodeURIComponent('Another staff member must decide your own reopen request.')),true;
    const body=await parseBody(req),decision=supportReopenDecision[2]==='approve'?'approved':'denied',note=String(body.note||'').trim();
    if(decision==='denied'&&note.length<5)return redirect(res,'/support/'+r.id+'?msg='+encodeURIComponent('Give a short reason when denying a reopen request.')),true;
    if(note.length>1000)return redirect(res,'/support/'+r.id+'?msg='+encodeURIComponent('Review note is too long.')),true;
    const actorDiscordId=auth.user.discordId||('web:'+auth.user.id);
    Object.assign(r.reopenRequest,{status:decision,reviewedByDiscordId:actorDiscordId,reviewedByUserId:auth.user.id,reviewedAt:now(),decisionNote:note||null});
    if(decision==='approved'){r.status='open';r.claimClockAt=now();r.claimedByDiscordId=null;r.claimedAt=null;r.resolvedAt=null;r.resolvedByDiscordId=null;r.emergencyEscalatedAt=null;r.emergencyEscalatedByDiscordId=null}
    supportMessage(r,{user:auth.user,role:'staff',kind:'system',content:decision==='approved'?'Reopen request approved by @'+auth.user.username+(note?': '+note:'.')+' The ticket is open again.':'Reopen request denied by @'+auth.user.username+': '+note});
    r.discordStateVersion=Number(r.discordStateVersion||0)+1;r.discordQueueVersion=Number(r.discordQueueVersion||0)+1;r.updatedAt=now();
    notify(db,r.userId,'ticket_reopen',decision==='approved'?'Reopen approved':'Reopen denied',decision==='approved'?'Your support ticket has been reopened.':('Your reopen request was denied: '+note),'/support/'+r.id);
    audit(db,{actorUserId:auth.user.id,actorDiscordId:auth.user.discordId||null,action:'support_reopen_'+decision,targetType:'support',targetId:r.id,after:{note:note||null,source:'website'}});
    saveDb(db);return redirect(res,'/support/'+r.id+'?msg='+encodeURIComponent(decision==='approved'?'Reopen approved: the ticket is open again.':'Reopen request denied.')),true;
  }
  const transcript=pathname.match(/^\/support\/(sup_[a-f0-9]+)\/transcript$/);
  if(req.method==='GET'&&transcript){
    const auth=requireUser(req,res,db);if(!auth)return true;
    const r=db.supportRequests.find(x=>x.id===transcript[1]);
    if(!r||!supportHelpers.websiteAccess(db,auth.user,r)){res.writeHead(404);res.end();return true}
    const snapshotMode=String(url.searchParams.get('snapshot')||'').toLowerCase();
    const snapshots=Array.isArray(r.transcriptSnapshots)?r.transcriptSnapshots:[];
    const snapshot=snapshotMode==='latest'&&snapshots.length?snapshots[snapshots.length-1]:snapshots.find(x=>x.id===snapshotMode);
    const auditRows=snapshot?(snapshot.actions||[]):(db.auditLog||[]).filter(x=>x.targetType==='support'&&x.targetId===r.id).sort((a,b)=>new Date(a.createdAt)-new Date(b.createdAt));
    const reopen=r.reopenRequest||null;
    const source=snapshot||r;
    const messages=snapshot?(snapshot.messages||[]):(r.messages||[]);
    const lines=[
      snapshot?'TokenBlox Support Resolution Snapshot':'TokenBlox Support Transcript',
      'Ticket: '+r.id,
      snapshot?'Snapshot: '+snapshot.id:'',
      snapshot?'Snapshot created: '+snapshot.createdAt:'',
      'Category: '+(r.categoryLabel||r.category||'Support'),
      'Status: '+String(source.status||r.status||'open'),
      'Created: '+r.createdAt,
      source.matchId||r.matchId?'Match: '+String(source.matchId||r.matchId):'',
      !snapshot&&r.claimedAt?'Claimed: '+r.claimedAt+' by '+String(r.claimedByDiscordId||'staff'):'',
      source.resolvedAt?'Resolved: '+source.resolvedAt+' by '+String(source.resolvedByDiscordId||'staff'):'',
      source.resolutionCategory?'Resolution category: '+source.resolutionCategory:'',
      source.resolutionReason?'Resolution reason: '+source.resolutionReason:'',
      !snapshot&&r.emergencyEscalatedAt?'Emergency escalation: '+r.emergencyEscalatedAt:'',
      !snapshot&&r.emergencyMisuseWarningAt?'Emergency misuse warning: '+r.emergencyMisuseWarningAt:'',
      !snapshot&&reopen?'Reopen request: '+String(reopen.status||'pending')+' at '+String(reopen.requestedAt||''):'',
      !snapshot&&reopen?.reason?'Reopen reason: '+reopen.reason:'',
      !snapshot&&reopen?.whatChanged?'Reopen changes: '+reopen.whatChanged:'',
      !snapshot&&reopen?.decisionNote?'Reopen decision note: '+reopen.decisionNote:'',
      '',
      'Conversation',
      ...(messages.map(m=>'['+m.createdAt+'] '+String(m.authorName||'System')+' ('+String(m.authorRole||'system')+', '+String(m.source||'website')+'): '+String(m.content||'')+((m.attachments||[]).length?' | Attachments: '+m.attachments.map(a=>String(a.name||'Attachment')+' '+String(a.url||'')).join(', '):''))),
      '',
      'Ticket action history',
      ...(auditRows.length?auditRows.map(x=>'['+x.createdAt+'] '+x.action+' · actor '+String(x.actorUserId||x.actorDiscordId||'system')+(x.after?' · '+JSON.stringify(x.after):'')):['No separate audit events recorded.']),
      '',
      'Feedback',
      snapshot?'Feedback is collected after the resolution snapshot and is not retroactively inserted.':(r.feedback?JSON.stringify(r.feedback):'No feedback submitted.')
    ].filter(x=>x!==null&&x!==undefined);
    const text=lines.join('\n');
    const suffix=snapshot?'-resolution-'+snapshot.id:'-transcript';
    res.writeHead(200,{'Content-Type':'text/plain; charset=utf-8','Content-Disposition':'attachment; filename="'+r.id+suffix+'.txt"','Cache-Control':'private,no-store','X-Content-Type-Options':'nosniff'});
    res.end(text);return true;
  }

  const feedback=pathname.match(/^\/support\/(sup_[a-f0-9]+)\/feedback$/);
  if(req.method==='POST'&&feedback){
    const auth=requireUser(req,res,db);if(!auth)return true;const r=db.supportRequests.find(x=>x.id===feedback[1]&&supportHelpers.isTicketOwner(x,auth.user));if(!r||!['resolved','closed'].includes(String(r.status))||r.feedback)return redirect(res,'/support'),true;const body=await parseBody(req);r.feedback={resolved:String(body.resolved)==='yes',rating:[1,2,3,4,5].includes(Number(body.rating))?Number(body.rating):null,createdAt:now()};audit(db,{actorUserId:auth.user.id,action:'support_feedback',targetType:'support',targetId:r.id,after:r.feedback});saveDb(db);return redirect(res,'/support/'+r.id+'?msg='+encodeURIComponent('Thanks for the feedback.')),true;
  }
  const supportMessages=pathname.match(/^\/support\/(sup_[a-f0-9]+)\/messages$/);
  if(req.method==='GET'&&supportMessages){
    const auth=requireUser(req,res,db);if(!auth)return true;const r=db.supportRequests.find(x=>x.id===supportMessages[1]);if(!r||!supportHelpers.websiteAccess(db,auth.user,r))return sendJson(res,404,{message:'Not found'}),true;markNotificationsRead(db,auth.user.id,n=>n.href==='/support/'+r.id);return sendJson(res,200,{id:r.id,status:r.status,claimedByDiscordId:r.claimedByDiscordId||null,reopenStatus:r.reopenRequest?.status||null,resolutionCategory:r.resolutionCategory||null,resolutionReason:r.resolutionReason||null,discordConnected:Boolean(r.discordChannelId||r.discordThreadId),messages:(r.messages||[]).map(m=>({id:m.id,authorName:m.authorName,authorRole:m.authorRole,source:m.source,kind:m.kind,content:m.content,attachments:m.attachments||[],createdAt:m.createdAt,delivery:supportHelpers.deliveryState(r,m)}))}),true;
  }

  const teamRole=pathname.match(/^\/teams\/(team_[a-f0-9]+)\/role$/);
  if(req.method==='POST'&&teamRole){
    const auth=requireUser(req,res,db);if(!auth)return true;const team=db.teams.find(t=>t.id===teamRole[1]);if(!team||team.ownerId!==auth.user.id)return send(res,403,errorView({status:403,title:'Not allowed',message:'Only the team owner can do that.',user:auth.user,actions:'<a class="button primary" href="/teams">Back to Teams</a>'})),true;const body=await parseBody(req),memberId=String(body.memberId||''),role=String(body.role||'member');if(!team.memberIds.includes(memberId)||memberId===team.ownerId||!['captain','member'].includes(role))return redirect(res,'/teams?msg='+encodeURIComponent('Invalid team role change.')),true;team.roles=team.roles||{};team.roles[memberId]=role;team.activity=team.activity||[];team.activity.push({id:id('tact'),type:'role_change',actorUserId:auth.user.id,targetUserId:memberId,text:'Role changed to '+role,createdAt:now()});audit(db,{actorUserId:auth.user.id,action:'team_role_changed',targetType:'team',targetId:team.id,after:{memberId,role}});saveDb(db);return redirect(res,'/teams?msg='+encodeURIComponent('Team role updated.')),true;
  }

  if(req.method==='GET'&&pathname==='/admin/platform'){
    const auth=requireAdmin(req,res,db);if(!auth)return true;const roles=require('./roles');if(!roles.canView(db,auth.user,'platform')&&!roles.can(db,auth.user,'announcements'))return requirePermission(req,res,db,'platform'),true;if(!roles.can(db,auth.user,'platform'))res.pfViewOnly='Platform settings';return send(res,200,v.adminPlatformPage(db,auth.user,url.searchParams.get('msg')||'')),true;
  }
  // Social links (owner only, audited). Nothing is shown until a real https link is saved.
  if(req.method==='POST'&&pathname==='/admin/platform/social'){
    const auth=requirePermission(req,res,db,'platform');if(!auth)return true;
    if(!require('./roles').isOwner(auth.user))return redirect(res,'/admin/platform?msg='+encodeURIComponent('Only the owner can change the social links.')),true;
    const body=await parseBody(req),r=require('./social').parse(body);
    if(r.error)return redirect(res,'/admin/platform?msg='+encodeURIComponent(r.error)+'#social-links'),true;
    const before={...(db.settings.socialLinks||{}),kinguin:db.settings.kinguinStoreUrl||''};db.settings.socialLinks=r.links;db.settings.kinguinStoreUrl=r.kinguin;
    audit(db,{actorUserId:auth.user.id,action:'social_links_updated',targetType:'platform',targetId:'social_links',before,after:{...r.links,kinguin:r.kinguin}});
    saveDb(db);return redirect(res,'/admin/platform?msg='+encodeURIComponent('Social links saved.')+'#social-links'),true;
  }
  // Owner: Discord announcements mode and channels (audited). Ships Off.
  if(req.method==='POST'&&pathname==='/admin/platform/discord'){
    const auth=requirePermission(req,res,db,'platform');if(!auth)return true;const body=await parseBody(req);
    const result=require('./discord').saveSettings(db,auth.user,body);
    if(!result.error)saveDb(db);
    return redirect(res,'/admin/platform?msg='+encodeURIComponent(result.error||'Discord settings saved.')+'#discord'),true;
  }
  if(req.method==='POST'&&pathname==='/admin/platform/maintenance'){
    const auth=requirePermission(req,res,db,'platform');if(!auth)return true;const body=await parseBody(req);
    const before={...(db.settings.maintenance||{})};
    db.settings.maintenance={enabled:body.enabled==='1',message:String(body.message||'').trim().slice(0,180)};
    for(const key of Object.keys(MAINTENANCE_FEATURES))db.settings.maintenance[key]=body[key]==='1';
    audit(db,{actorUserId:auth.user.id,action:'maintenance_updated',targetType:'platform',targetId:'maintenance',before,after:db.settings.maintenance});
    saveDb(db);return redirect(res,'/admin/platform?msg='+encodeURIComponent('Maintenance controls updated.')),true;
  }
  if(req.method==='POST'&&pathname==='/admin/platform/economy'){
    const auth=requirePermission(req,res,db,'platform');if(!auth)return true;const body=await parseBody(req);
    const min=Math.round(Number(body.minimumEntryTokens)*100),max=Math.round(Number(body.maximumEntryTokens)*100),referral=Math.round(Number(body.referralRewardTokens)*100);
    if(!Number.isInteger(min)||!Number.isInteger(max)||!Number.isInteger(referral)||min<50||max<min||max>10000000||referral<0||referral>1000000)return redirect(res,'/admin/platform?msg='+encodeURIComponent('Invalid Token economy limits.')),true;
    const before={minimumEntryCents:db.settings.minimumEntryCents,maximumEntryCents:db.settings.maximumEntryCents,referralRewardCents:db.settings.referralRewardCents,platformFeePercent:db.settings.platformFeePercent};
    // The referral reward creates free Tokens, so only the owner can change it (default 0).
    const referralChange=referral!==Number(db.settings.referralRewardCents||0);
    if(referralChange&&!require('./roles').isOwner(auth.user))return redirect(res,'/admin/platform?msg='+encodeURIComponent('Only the owner can change the referral reward (it gives free Tokens).')),true;
    // Raising it pays more business-backed Tokens per referral: a fresh two-step code (security review, October 2026). Lowering needs none.
    if(referralChange&&referral>Number(db.settings.referralRewardCents||0)){const p=freshCodeProblem(db,auth);if(p)return redirect(res,'/admin/platform?msg='+encodeURIComponent(p)),true;}
    db.settings.minimumEntryCents=min;db.settings.maximumEntryCents=max;db.settings.referralRewardCents=referral;db.settings.platformFeePercent=10;
    audit(db,{actorUserId:auth.user.id,action:'economy_limits_updated',targetType:'platform',targetId:'token_economy',before,after:{minimumEntryCents:min,maximumEntryCents:max,referralRewardCents:referral,platformFeePercent:10}});
    saveDb(db);return redirect(res,'/admin/platform?msg='+encodeURIComponent('Token economy limits updated. Platform fee remains 10%.')),true;
  }

  if(req.method==='POST'&&pathname==='/admin/platform/shop'){
    const auth=requirePermission(req,res,db,'shop');if(!auth)return true;const body=await parseBody(req);
    const back=(msg)=>(redirect(res,'/admin/shop?msg='+encodeURIComponent(msg)+'#shop-settings'),true);
    const cents=(k,min,max)=>{const n=Math.round(Number(body[k])*100);return Number.isFinite(n)&&n>=min&&n<=max?n:null;};
    const int=(k,min,max)=>{const n=Number(body[k]);return Number.isInteger(n)&&n>=min&&n<=max?n:null;};
    const next={vipCents:cents('vipTokens',50,1000000),vipDays:int('vipDays',1,365),vipMatchLimit:int('vipMatchLimit',1,10),normalMatchLimit:int('normalMatchLimit',1,10),
      resetStatsCents:cents('resetStatsTokens',0,1000000),resetEarningsCents:cents('resetEarningsTokens',0,1000000),resetAllCents:cents('resetAllTokens',0,1000000),unlinkCents:cents('unlinkTokens',0,1000000),resetCooldownDays:int('resetCooldownDays',0,365),
      streakShieldCents:cents('streakShieldTokens',0,1000000),streakShieldMax:int('streakShieldMax',1,20),stickerSendSeconds:int('stickerSendSeconds',0,120)};
    // Fields left out keep their value; match rules in these settings need Platform settings.
    {const cur=shop.shopSettings(db),field={vipCents:'vipTokens',resetStatsCents:'resetStatsTokens',resetEarningsCents:'resetEarningsTokens',resetAllCents:'resetAllTokens',unlinkCents:'unlinkTokens',streakShieldCents:'streakShieldTokens'};
    const plat=require('./roles').can(db,auth.user,'platform'),ruleKeys=['vipMatchLimit','normalMatchLimit','stickerSendSeconds'];
    for(const k of Object.keys(next))if(body[field[k]||k]===undefined||(!plat&&ruleKeys.includes(k)))next[k]=cur[k];}
    const bad=Object.entries(next).find(([,v])=>v===null);
    if(bad)return back('Check the value for '+bad[0].replace(/([A-Z])/g,' $1').toLowerCase()+'.');
    // Staff other than the owner keep prices at least half the normal price and VIP at most
    // twice its normal length, so Shop settings cannot be used to buy things almost free.
    if(!require('./roles').isOwner(auth.user)){
      const D=shop.SHOP_DEFAULTS,was=shop.shopSettings(db);
      for(const k of ['vipCents','resetStatsCents','resetEarningsCents','resetAllCents','unlinkCents','streakShieldCents'])if(next[k]!==was[k]&&next[k]<Math.ceil(D[k]/2))return back('Only the owner can set a price below half its normal price ('+(Math.ceil(D[k]/2)/100)+' Tokens for '+k.replace(/Cents$/,'').replace(/([A-Z])/g,' $1').toLowerCase()+').');
      if(next.vipDays!==was.vipDays&&next.vipDays>D.vipDays*2)return back('Only the owner can make VIP last longer than '+(D.vipDays*2)+' days.');
    }
    if(next.vipMatchLimit<next.normalMatchLimit)return back('VIP players should be allowed at least as many matches as everyone else.');
    const before={...shop.shopSettings(db)};db.settings.shop={...(db.settings.shop||{}),...next};
    audit(db,{actorUserId:auth.user.id,action:'shop_settings_updated',targetType:'platform',targetId:'shop',before,after:next});
    saveDb(db);return back('Shop & VIP settings saved.');
  }
  // Admin → Shop rotation (lib/shop.js rotationSettings / lineup).
  if(req.method==='GET'&&pathname==='/admin/shop'){
    const auth=requireView(req,res,db,'shop');if(!auth)return true;
    return send(res,200,v.shopAdminPage(db,auth.user,url.searchParams.get('msg')||'')),true;
  }
  if(req.method==='POST'&&['/admin/shop/schedule','/admin/shop/shuffle','/admin/shop/items'].includes(pathname)){
    const auth=requirePermission(req,res,db,'shop');if(!auth)return true;const body=await parseBody(req);
    const back=(msg)=>(redirect(res,'/admin/shop?msg='+encodeURIComponent(msg)),true);
    const before=shop.rotationSettings(db),saved={...(db.settings.shop?.rotation||{})};
    if(pathname==='/admin/shop/schedule'){
      const int=(k,min,max)=>{const n=Number(body[k]);return Number.isInteger(n)&&n>=min&&n<=max?n:null;};
      const timezone=String(body.timezone||''),resetTime=String(body.resetTime||'').slice(0,5);
      if(!shop.validTimeZone(timezone))return back('Choose a time zone from the list.');
      if(!/^([01]\d|2[0-3]):[0-5]\d$/.test(resetTime))return back('Enter the reset time as HH:MM.');
      const next={timezone,resetTime,everyDays:int('everyDays',1,30),featuredCount:int('featuredCount',0,8),featuredDiscountPercent:int('featuredDiscountPercent',0,90)};
      const bad=['everyDays','featuredCount','featuredDiscountPercent'].find(k=>next[k]===null);
      if(!bad&&next.featuredDiscountPercent>50&&next.featuredDiscountPercent!==before.featuredDiscountPercent&&!require('./roles').isOwner(auth.user))return back('Only the owner can set a featured discount above 50%.');
      if(bad)return back('Check the value for '+String(bad).replace(/([A-Z])/g,' $1').toLowerCase()+'.');
      Object.assign(saved,next);delete saved.mode;delete saved.perType;
    }else if(pathname==='/admin/shop/shuffle'){
      saved.shuffle=(Number(saved.shuffle)||0)+1;
    }else{
      const items={},kept={},featured=[].concat(body.featured||[]).map(String);
      for(const item of shop.ROTATION_TYPES.flatMap(t=>shop.catalog(t))){
        // Hidden items are not on the form: they keep their saved status and price for when they come back.
        if(item.hidden){const key=shop.itemKey(item);if(before.items[key])kept[key]=before.items[key];continue;}
        const key=shop.itemKey(item),status=String(body['status:'+key]||'rotation'),raw=String(body['price:'+key]??'').trim();
        if(!['always','rotation','off'].includes(status))return back('Unknown choice for '+item.name+'.');
        let priceCents=null;
        if(raw){priceCents=Math.round(Number(raw)*100);if(!Number.isInteger(priceCents)||priceCents<10||priceCents>100000)return back('The price for '+item.name+' must be between 0.1 and 1000 Tokens.');if(!require('./roles').isOwner(auth.user)&&priceCents!==before.items[key]?.priceCents&&priceCents<Math.ceil(item.priceCents/2))return back('Only the owner can price '+item.name+' below half its normal price.');if(priceCents===item.priceCents)priceCents=null;}
        if(status!=='rotation'||priceCents)items[key]={status,priceCents};
      }
      const pins=featured.filter(k=>shop.ITEMS.some(x=>!x.hidden&&shop.itemKey(x)===k));
      for(const t of shop.ROTATION_TYPES)if(Object.entries(items).filter(([k,v])=>k.startsWith(t+':')&&v.status==='always').length>shop.SHOP_SLOTS)return back('At most '+shop.SHOP_SLOTS+' items per tab can be always on sale.');
      if(pins.length>8)return back('Pin at most 8 featured items.');
      if(pins.some(k=>items[k]?.status==='off'))return back('An item that is off sale cannot be featured.');
      saved.items={...items,...kept};saved.featured=pins;
    }
    db.settings.shop={...(db.settings.shop||{}),rotation:saved};
    const after=shop.rotationSettings(db);
    audit(db,{actorUserId:auth.user.id,action:pathname==='/admin/shop/shuffle'?'shop_rotation_shuffled':pathname==='/admin/shop/items'?'shop_items_updated':'shop_schedule_updated',targetType:'platform',targetId:'shop',before,after});
    saveDb(db);
    return back(pathname==='/admin/shop/shuffle'?'The shop was shuffled.':pathname==='/admin/shop/items'?'Shop items saved.':'Shop schedule saved. Next reset: '+new Date(shop.lineup(Date.now(),db).endMs).toISOString().replace('T',' ').slice(0,16)+' UTC.');
  }
  if(req.method==='POST'&&pathname==='/admin/platform/play'){
    const auth=requirePermission(req,res,db,'platform');if(!auth)return true;const body=await parseBody(req);
    const back=(msg)=>(redirect(res,'/admin/platform?msg='+encodeURIComponent(msg)+'#play-settings'),true);
    const score=require('./score'),seen=new Set();
    const options=String(body.firstToOptions||'').split(/[,\s]+/).filter(Boolean).map(x=>score.parseLabel(x)?.label).filter(x=>x&&!seen.has(x)&&seen.add(x));
    if(!options.length)return back('Give at least one First to choice, for example 3, 5, 3+2.');
    if(options.length>8)return back('Use at most 8 First to choices.');
    const before={requireVerifiedRole:Boolean(db.settings.requireVerifiedRole),hideOpponentNames:db.settings.hideOpponentNames!==false,firstToOptions:db.settings.firstToOptions};
    db.settings.requireVerifiedRole=String(body.requireVerifiedRole||'')==='1';
    db.settings.hideOpponentNames=String(body.hideOpponentNames||'')==='1';
    db.settings.firstToOptions=options;
    audit(db,{actorUserId:auth.user.id,action:'play_settings_updated',targetType:'platform',targetId:'play',before,after:{requireVerifiedRole:db.settings.requireVerifiedRole,hideOpponentNames:db.settings.hideOpponentNames,firstToOptions:options}});
    saveDb(db);return back('Sign-in & match settings saved.');
  }
  if(req.method==='POST'&&pathname==='/admin/platform/timers'){
    const auth=requirePermission(req,res,db,'platform');if(!auth)return true;const body=await parseBody(req);
    const ready=Math.round(Number(body.readyTimeoutMinutes)*60),result=body.resultTimeoutMinutes===undefined?Number(db.settings.resultSubmissionTimeoutSeconds||600):Math.round(Number(body.resultTimeoutMinutes)*60),openMinutes=Math.round(Number(body.openMatchExpiryMinutes||db.settings.openMatchExpiryMinutes||20));
    if(!Number.isInteger(ready)||!Number.isInteger(result)||ready<120||ready>1800||result<120||result>3600||!Number.isInteger(openMinutes)||openMinutes<5||openMinutes>1440)return redirect(res,'/admin/platform?msg='+encodeURIComponent('Invalid timeout values.')),true;
    const before={freeMatches:db.settings.freeMatches!==false,readyTimeoutSeconds:db.settings.readyTimeoutSeconds,resultSubmissionTimeoutSeconds:db.settings.resultSubmissionTimeoutSeconds,openMatchExpiryMinutes:db.settings.openMatchExpiryMinutes,blockSameNetworkMatches:db.settings.blockSameNetworkMatches};
    db.settings.readyTimeoutSeconds=ready;db.settings.resultSubmissionTimeoutSeconds=result;db.settings.resultDelaySeconds=120;db.settings.disputeEvidenceSeconds=300;
    db.settings.openMatchExpiryMinutes=openMinutes;db.settings.blockSameNetworkMatches=body.blockSameNetworkMatches==='1';db.settings.requireRobloxForMatches=body.requireRobloxForMatches==='1';db.settings.freeMatches=body.freeMatches==='1';
    audit(db,{actorUserId:auth.user.id,action:'match_timeouts_updated',targetType:'platform',targetId:'match_timers',before,after:{readyTimeoutSeconds:ready,resultSubmissionTimeoutSeconds:result,resultDelaySeconds:120,disputeEvidenceSeconds:300,openMatchExpiryMinutes:openMinutes,blockSameNetworkMatches:db.settings.blockSameNetworkMatches,freeMatches:db.settings.freeMatches}});
    saveDb(db);return redirect(res,'/admin/platform?msg='+encodeURIComponent('Match timeout rules updated.')),true;
  }

  // ---------- Games ----------
  if(req.method==='POST'&&pathname==='/admin/games'){
    const auth=requirePermission(req,res,db,'platform');if(!auth)return true;const body=await parseBody(req);
    const name=String(body.name||'').trim().slice(0,40),platform=String(body.platform||'Roblox').trim().slice(0,30)||'Roblox';
    if(name.length<2)return redirect(res,'/admin/platform?msg='+encodeURIComponent('Give the game a name of at least 2 characters.')+'#games'),true;
    let gid=name.toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'')||'game',n=2;
    while(db.settings.games.some(g=>g.id===gid))gid=gid.replace(/-\d+$/,'')+'-'+n++;
    db.settings.games.push({id:gid,name,platform,enabled:true});
    audit(db,{actorUserId:auth.user.id,action:'game_added',targetType:'game',targetId:gid,after:{name,platform}});
    saveDb(db);return redirect(res,'/admin/platform?msg='+encodeURIComponent(name+' added. Players can now pick it when creating matches.')+'#games'),true;
  }
  const gameEdit=pathname.match(/^\/admin\/games\/([a-z0-9-]+)$/);
  if(req.method==='POST'&&gameEdit){
    const auth=requirePermission(req,res,db,'platform');if(!auth)return true;const body=await parseBody(req);
    const game=db.settings.games.find(g=>g.id===gameEdit[1]);
    if(!game)return redirect(res,'/admin/platform?msg='+encodeURIComponent('Game not found.')+'#games'),true;
    const enabled=body.enabled==='1';
    if(!enabled&&game.enabled!==false&&db.settings.games.filter(g=>g.enabled!==false).length<=1)return redirect(res,'/admin/platform?msg='+encodeURIComponent('At least one game must stay switched on.')+'#games'),true;
    const before={...game};
    game.name=String(body.name||game.name).trim().slice(0,40)||game.name;game.platform=String(body.platform||game.platform).trim().slice(0,30)||game.platform;game.enabled=enabled;
    if(body.rules!==undefined)game.rules=require('./rules').parseRulesText(body.rules);
    // Roblox identity (lib/robloxGames.js): tournament host links must be for this experience.
    // Saving only stores it; Roblox is asked by the server tick, never inside this request.
    let robloxChanged=false;
    if(body.robloxUniverseId!==undefined||body.robloxPlaceIds!==undefined){const rg=require('./robloxGames'),input=rg.parseInput(body);if(input.error)return redirect(res,'/admin/platform?msg='+encodeURIComponent(input.error)+'#games'),true;robloxChanged=rg.setIdentity(game,input);}
    audit(db,{actorUserId:auth.user.id,action:'game_updated',targetType:'game',targetId:game.id,before,after:{...game}});
    saveDb(db);return redirect(res,'/admin/platform?msg='+encodeURIComponent(game.name+' saved.'+(robloxChanged&&game.robloxUniverseId?' TokenBlox is checking its Roblox IDs with Roblox: refresh in a minute.':''))+'#games'),true;
  }
  const gameCheck=pathname.match(/^\/admin\/games\/([a-z0-9-]+)\/roblox-check$/);
  if(req.method==='POST'&&gameCheck){
    const auth=requirePermission(req,res,db,'platform');if(!auth)return true;
    const game=db.settings.games.find(g=>g.id===gameCheck[1]);
    if(!game||!require('./robloxGames').requestCheck(game))return redirect(res,'/admin/platform?msg='+encodeURIComponent('Enter the game\'s Roblox Universe ID first.')+'#games'),true;
    audit(db,{actorUserId:auth.user.id,action:'game_roblox_check',targetType:'game',targetId:game.id});
    saveDb(db);return redirect(res,'/admin/platform?msg='+encodeURIComponent('Checking '+game.name+' with Roblox: refresh in a minute.')+'#games'),true;
  }

  if(req.method==='POST'&&pathname==='/admin/rules/general'){
    const auth=requirePermission(req,res,db,'platform');if(!auth)return true;const body=await parseBody(req);
    const before=db.settings.generalRules||null;db.settings.generalRules=require('./rules').parseRulesText(body.rules);
    audit(db,{actorUserId:auth.user.id,action:'general_rules_updated',targetType:'platform',targetId:'rules',before,after:db.settings.generalRules});
    saveDb(db);return redirect(res,'/admin/platform?msg='+encodeURIComponent(db.settings.generalRules.length?'General rules saved.':'General rules reset to the defaults.')+'#games'),true;
  }

  if(req.method==='POST'&&pathname==='/admin/announcements'){
    const auth=requirePermission(req,res,db,'announcements');if(!auth)return true;const body=await parseBody(req),title=String(body.title||'').trim().slice(0,100),message=String(body.message||'').trim().slice(0,1500),href=String(body.href||'').trim().slice(0,300);
    if(title.length<3||message.length<5|| (href&&!require('./security').isLocalPath(href)))return redirect(res,'/admin/platform?msg='+encodeURIComponent('Use a valid title, message and optional internal link.')),true;
    const item={id:id('ann'),title,message,href:href||'',createdByUserId:auth.user.id,createdAt:now()};db.announcements.push(item);
    for(const u of db.users){if(!u.bannedAt)notify(db,u.id,'announcement',title,message,href||'/notifications')}
    audit(db,{actorUserId:auth.user.id,action:'announcement_published',targetType:'announcement',targetId:item.id,after:{title,href}});
    saveDb(db);return redirect(res,'/admin/platform?msg='+encodeURIComponent('Announcement published to user inboxes.')),true;
  }
  if(req.method==='GET'&&pathname==='/admin/audit'){
    const auth=requirePermission(req,res,db,'audit');if(!auth)return true;return send(res,200,v.auditPage(db,auth.user,{q:url.searchParams.get('q')||''})),true;
  }

  const staffNote=pathname.match(/^\/admin\/users\/(usr_[a-f0-9]+)\/note$/);
  if(req.method==='POST'&&staffNote){
    const auth=requirePermission(req,res,db,'chat_restrict');if(!auth)return true;const target=db.users.find(u=>u.id===staffNote[1]);if(!target)return redirect(res,'/admin'),true;const body=await parseBody(req),back=moderation.adminReturn(body),note=String(body.note||'').trim().slice(0,1000);if(!require('./roles').canActOn(auth.user,target)&&target.id!==auth.user.id)return redirect(res,moderation.withMsg(back,'You can only do this to players ranked below you.')),true;if(!note)return redirect(res,moderation.withMsg(back,'Staff note cannot be empty.')),true;target.staffNotes=Array.isArray(target.staffNotes)?target.staffNotes:[];target.staffNotes.push({id:id('note'),authorUserId:auth.user.id,text:note,createdAt:now()});audit(db,{actorUserId:auth.user.id,action:'staff_note_added',targetType:'user',targetId:target.id});saveDb(db);return redirect(res,moderation.withMsg(back,'Staff note added for @'+target.username+'.')),true;
  }
  // ---------- Staff: linked accounts (disconnect, block from connecting, timeout) ----------
  const connAdmin=pathname.match(/^\/admin\/users\/(usr_[a-f0-9]+)\/connections\/(disconnect|block|unblock)$/);
  if(req.method==='POST'&&connAdmin){
    const auth=requirePermission(req,res,db,'connections');if(!auth)return true;
    const target=db.users.find(u=>u.id===connAdmin[1]);if(!target)return redirect(res,'/admin/players?msg='+encodeURIComponent('Player not found.')),true;
    const body=await parseBody(req),back=moderation.adminReturn(body),action=connAdmin[2];
    if(!require('./roles').canActOn(auth.user,target))return redirect(res,moderation.withMsg(back,'You can only manage players ranked below you.')),true;
    const scope=String(body.provider||''),keys=scope==='all'?linkedAccounts.LINK_KEYS:linkedAccounts.LINK_KEYS.includes(scope)?[scope]:null;
    if(!keys)return redirect(res,moderation.withMsg(back,'Choose Roblox, Twitch, X or all accounts.')),true;
    const label=scope==='all'?'all linked accounts':linkedAccounts.provider(scope).label;
    const reason=String(body.reason||'').trim().slice(0,300);
    if(action==='unblock'){
      const had=target.connectionBlocks?.[scope];
      if(!had)return redirect(res,moderation.withMsg(back,'@'+target.username+' has no block on '+label+'.')),true;
      delete target.connectionBlocks[scope];
      audit(db,{actorUserId:auth.user.id,action:'connection_unblocked',targetType:'user',targetId:target.id,before:had,after:{scope}});
      notify(db,target.id,'security','You can connect '+(scope==='all'?'accounts':label)+' again','Staff removed the block on connecting '+(scope==='all'?'accounts':label)+'.','/settings#connections');
      saveDb(db);return redirect(res,moderation.withMsg(back,'@'+target.username+' can connect '+label+' again.')),true;
    }
    if(reason.length<5)return redirect(res,moderation.withMsg(back,'Give a reason of at least 5 characters.')),true;
    const blockFor=String(body.blockFor||'');
    if(blockFor&&!linkedAccounts.BLOCK_DURATIONS[blockFor])return redirect(res,moderation.withMsg(back,'Choose how long the block lasts.')),true;
    const done=[];
    if(action==='disconnect'){
      for(const key of keys){
        const before=linkedAccounts.staffDisconnect(target,key,auth.user,reason,now());
        if(!before)continue;
        done.push(linkedAccounts.provider(key).label+' @'+(before.username||'account'));
        audit(db,{actorUserId:auth.user.id,action:'connection_disconnected_by_staff',targetType:'user',targetId:target.id,before:{provider:key,userId:before.userId,username:before.username},reason});
        notify(db,target.id,'security',linkedAccounts.provider(key).label+' account disconnected by staff','@'+(before.username||'account')+' was disconnected from your TokenBlox account. Reason: '+reason,'/settings#connections');
      }
      if(!done.length&&!blockFor)return redirect(res,moderation.withMsg(back,'@'+target.username+' has no '+label+' connected.')),true;
    }
    if(action==='block'&&!blockFor)return redirect(res,moderation.withMsg(back,'Choose how long the block lasts.')),true;
    if(blockFor){
      const [durationLabel,ms]=linkedAccounts.BLOCK_DURATIONS[blockFor];
      const block={until:ms?new Date(Date.now()+ms).toISOString():null,reason,byUserId:auth.user.id,at:now()};
      target.connectionBlocks={...(target.connectionBlocks||{}),[scope]:block};
      audit(db,{actorUserId:auth.user.id,action:'connection_blocked',targetType:'user',targetId:target.id,after:{scope,until:block.until,duration:durationLabel},reason});
      notify(db,target.id,'security','Connecting '+(scope==='all'?'accounts':label)+' is blocked',linkedAccounts.blockMessage({...block,scope},label),'/settings#connections');
    }
    saveDb(db);
    const parts=[];if(done.length)parts.push('Disconnected '+done.join(', '));if(blockFor)parts.push('blocked from connecting '+label+' ('+linkedAccounts.BLOCK_DURATIONS[blockFor][0].toLowerCase()+')');
    return redirect(res,moderation.withMsg(back,'@'+target.username+': '+parts.join('; ')+'.')),true;
  }

  // Staff grant: backed Tokens from the staff member's funded budget (lib/financeAdmin.js).
  const staffGrantRoute=pathname.match(/^\/admin\/users\/(usr_[a-f0-9]+)\/grant$/);
  if(req.method==='POST'&&staffGrantRoute){
    const auth=requirePermission(req,res,db,'tokens');if(!auth)return true;const target=db.users.find(u=>u.id===staffGrantRoute[1]);
    const body=await parseBody(req),back=moderation.adminReturn(body);
    if(!target)return redirect(res,moderation.withMsg(back,'Player not found.')),true;
    if(!require('./roles').canActOn(auth.user,target))return redirect(res,moderation.withMsg(back,'You can only do this to players ranked below you.')),true;
    const security=require('./security'),mine=new Set((auth.user.knownIps||[]).filter(ip=>!security.isPrivateAddress(ip)).map(security.networkKey));
    if((target.knownIps||[]).some(ip=>mine.has(security.networkKey(ip)))){security.logEvent(db,{type:'staff_self_credit',severity:'high',userId:auth.user.id,detail:'@'+auth.user.username+' tried to grant Tokens to @'+target.username+', who uses the same internet connection.'});saveDb(db);return redirect(res,moderation.withMsg(back,'@'+target.username+' uses the same internet connection as you, so another staff member has to do this.')),true}
    const codeProblem=freshCodeProblem(db,auth);if(codeProblem)return redirect(res,moderation.withMsg(back,codeProblem)),true;
    const r=require('./financeAdmin').staffGrant(db,auth.user,target,body.amountTokens,body.reason);
    if(r.error)return redirect(res,moderation.withMsg(back,r.error)),true;
    moderation.addHistory(target,{action:'tokens',reason:String(body.reason||''),amountCents:r.grant.amountCents,transactionId:r.grant.transactionIds[0],byUserId:auth.user.id});
    saveDb(db);return redirect(res,moderation.withMsg(back,money(r.grant.amountCents)+' granted to @'+target.username+' from your funded budget.')),true;
  }
  const tokenAdjustment=pathname.match(/^\/admin\/users\/(usr_[a-f0-9]+)\/tokens$/);
  if(req.method==='POST'&&tokenAdjustment){
    const auth=requirePermission(req,res,db,'tokens');if(!auth)return true;const target=db.users.find(u=>u.id===tokenAdjustment[1]);if(!target)return redirect(res,'/admin?msg='+encodeURIComponent('Player not found.')),true;if(!require('./roles').canActOn(auth.user,target))return redirect(res,'/admin/players?msg='+encodeURIComponent(target.id===auth.user.id?'Only the owner can change their own Tokens.':'You can only do this to players ranked below you.')),true;
    const body=await parseBody(req),back=moderation.adminReturn(body),amountCents=Math.round(Number(body.amountTokens)*100),reason=String(body.reason||'').trim().slice(0,500);
    if(!Number.isInteger(amountCents)||amountCents===0||Math.abs(amountCents)>10000000||reason.length<5)return redirect(res,moderation.withMsg(back,'Token adjustment needs a non-zero amount and a reason of at least 5 characters.')),true;
    // 1 Token = $1 of real backing: nobody can type Tokens into an account. Staff grant backed
    // Tokens from the budget the owner funded (Admin → Finance → Staff grant); the owner grants
    // from business funds. What is left here is the owner removing legacy (unbacked) Tokens,
    // for example ones that were given by mistake. Backed Tokens leave only through refunds.
    if(amountCents>0)return redirect(res,moderation.withMsg(back,'Tokens can no longer be added here. Use a funded grant (Admin → Finance): every Token needs real backing.')),true;
    if(!require('./roles').isOwner(auth.user))return redirect(res,moderation.withMsg(back,'Only the owner can remove Tokens, and only legacy (unbacked) ones.')),true;
    const codeProblem=freshCodeProblem(db,auth);if(codeProblem)return redirect(res,moderation.withMsg(back,codeProblem)),true;
    if(require('./finance').poolBalances(db,target.id).promo<-amountCents)return redirect(res,moderation.withMsg(back,'@'+target.username+' has only '+money(Math.max(0,require('./finance').poolBalances(db,target.id).promo))+' legacy Tokens. Backed Tokens can only leave through a refund.')),true;
    if(Math.abs(amountCents)>=100000)require('./security').logEvent(db,{type:'large_token_adjustment',severity:'medium',userId:auth.user.id,detail:'@'+auth.user.username+' removed '+money(Math.abs(amountCents))+' legacy Tokens from @'+target.username+': '+reason.slice(0,120)});
    const tx=require('./finance').debit(db,{userId:target.id,amountCents:-amountCents,type:'admin_adjustment',order:['promo'],includeFrozen:true,note:reason,actorUserId:auth.user.id});
    moderation.addHistory(target,{action:'tokens',reason,amountCents,transactionId:tx.id,byUserId:auth.user.id});
    audit(db,{actorUserId:auth.user.id,action:'token_admin_adjustment',targetType:'user',targetId:target.id,after:{transactionId:tx.id,amountCents,reason}});
    notify(db,target.id,'wallet','Token balance adjusted',(amountCents>0?'+':'')+money(amountCents)+' · '+reason,'/transactions');
    saveDb(db);return redirect(res,moderation.withMsg(back,(amountCents>0?'+':'')+money(amountCents)+' recorded for @'+target.username+' as '+tx.id+'.')),true;
  }

  // ---------- Roles (owner), Owner window, Staff search ----------
  if(req.method==='GET'&&pathname==='/admin/roles'){
    const auth=requirePermission(req,res,db,'roles');if(!auth)return true;
    return send(res,200,require('./staffhtml').rolesPage(db,auth.user,url.searchParams.get('msg')||'')),true;
  }
  // Roles → Give someone a role: shows the exact player before the role is given, so a typo
  // cannot hand a role to someone else. Close names are offered when there is no exact match.
  if(req.method==='GET'&&pathname==='/admin/roles/lookup'){
    const auth=requirePermission(req,res,db,'roles');if(!auth)return true;const roles=require('./roles');
    const q=String(url.searchParams.get('q')||'').trim().replace(/^@/,'').toLowerCase();
    if(q.length<2)return sendJson(res,200,{exact:null,suggestions:[]}),true;
    const exact=db.users.find(u=>String(u.username).toLowerCase()===q)||null;
    const suggestions=db.users.filter(u=>u!==exact&&(String(u.username).toLowerCase().includes(q)||String(u.displayName||'').toLowerCase().includes(q))).slice(0,5).map(u=>u.username);
    const card=exact?{id:exact.id,html:require('./staffhtml').roleLookupCard(db,exact),canChange:!roles.isOwner(exact)&&!exact.bannedAt}:null;
    return sendJson(res,200,{exact:card,suggestions}),true;
  }
  const roleAssign=pathname==='/admin/roles/assign'?['','']:pathname.match(/^\/admin\/roles\/(usr_[a-f0-9]+)\/role$/);
  if(req.method==='POST'&&roleAssign){
    const auth=requirePermission(req,res,db,'roles');if(!auth)return true;const roles=require('./roles');
    const body=await parseBody(req),name=String(body.username||'').trim().replace(/^@/,'');
    // The add form sends the id of the player shown in the preview; the typed name must still be theirs.
    const picked=!roleAssign[1]&&/^usr_[a-f0-9]+$/.test(String(body.userId||''))?db.users.find(u=>u.id===String(body.userId)):null;
    if(picked&&String(picked.username).toLowerCase()!==name.toLowerCase())return redirect(res,'/admin/roles?msg='+encodeURIComponent('The name changed after the player was shown. Check the player and try again.')),true;
    const target=roleAssign[1]?db.users.find(u=>u.id===roleAssign[1]):picked||db.users.find(u=>String(u.username).toLowerCase()===name.toLowerCase());
    const back=(msg)=>redirect(res,'/admin/roles?msg='+encodeURIComponent(msg));
    if(!target)return back('No player is called @'+name+'.'),true;
    if(roles.isOwner(target))return back('The owner role cannot be changed here.'),true;
    if(target.bannedAt)return back('@'+target.username+' is blocked. Unblock them first.'),true;
    const role=['admin','mod'].includes(String(body.role))?String(body.role):String(body.role)==='none'?null:'';
    if(role==='')return back('Choose Admin, Mod or Remove from staff.'),true;
    const before=roles.roleOf(target);
    if(before===role)return back('@'+target.username+' already has that role.'),true;
    // Giving or changing a role needs a fresh two-step code and a reason; removing someone from
    // staff stays one click, so a compromised staff account can be shut out at once (security review, October 2026).
    if(role){const problem=freshCodeProblem(db,auth)||reasonProblem(body.reason);if(problem)return back(problem),true;}
    roles.setRole(target,role);
    audit(db,{actorUserId:auth.user.id,action:'staff_role_changed',targetType:'user',targetId:target.id,before:{role:before},after:{role:role||null},reason:String(body.reason||'').trim().slice(0,300)||(role?'':'Removed from staff')});
    notify(db,target.id,'security',role?'You are now '+roles.ROLE_LABELS[role]:'Staff role removed',role?'The owner made you '+roles.ROLE_LABELS[role]+' on TokenBlox. Open Admin from the sidebar.':'You are no longer TokenBlox staff.',role?'/admin':'/dashboard');
    saveDb(db);return back(role?'@'+target.username+' is now '+roles.ROLE_LABELS[role]+'.':'@'+target.username+' is no longer staff.'),true;
  }
  if(req.method==='POST'&&pathname==='/admin/roles/permissions'){
    const auth=requirePermission(req,res,db,'roles');if(!auth)return true;const roles=require('./roles');
    const body=await parseBody(req),before=JSON.parse(JSON.stringify({manage:db.settings.rolePermissions||{},view:db.settings.roleViewPermissions||{}}));
    {const problem=freshCodeProblem(db,auth)||reasonProblem(body.reason);if(problem)return redirect(res,'/admin/roles?msg='+encodeURIComponent(problem)),true;}
    // Owner-only permissions are never saved for a role, whatever the form sends; "view" is kept
    // only for areas with a read-only page (roles.VIEWABLE) that the role cannot already manage.
    db.settings.roleViewPermissions=db.settings.roleViewPermissions||{};
    for(const role of ['admin','mod']){db.settings.rolePermissions[role]=roles.PERMISSION_KEYS.filter(k=>!roles.OWNER_ONLY.has(k)&&String(body['perm_'+role+'_'+k]||'')==='1');db.settings.roleViewPermissions[role]=roles.VIEWABLE.filter(k=>String(body['view_'+role+'_'+k]||'')==='1'&&!db.settings.rolePermissions[role].includes(k));}
    audit(db,{actorUserId:auth.user.id,action:'role_permissions_updated',targetType:'settings',targetId:'rolePermissions',before,after:{manage:db.settings.rolePermissions,view:db.settings.roleViewPermissions},reason:String(body.reason).trim().slice(0,300)});
    saveDb(db);return redirect(res,'/admin/roles?msg='+encodeURIComponent('Role permissions saved.')),true;
  }
  const roleOverrides=pathname.match(/^\/admin\/roles\/(usr_[a-f0-9]+)\/overrides$/);
  if(req.method==='POST'&&roleOverrides){
    const auth=requirePermission(req,res,db,'roles');if(!auth)return true;const roles=require('./roles');
    const target=db.users.find(u=>u.id===roleOverrides[1]);
    if(!target||!roles.isStaff(target)||roles.isOwner(target))return redirect(res,'/admin/roles?msg='+encodeURIComponent('Choose an Admin or Mod.')),true;
    const body=await parseBody(req),before=JSON.parse(JSON.stringify(target.permissionOverrides||{grant:[],deny:[]}));
    {const problem=freshCodeProblem(db,auth)||reasonProblem(body.reason);if(problem)return redirect(res,'/admin/roles?msg='+encodeURIComponent(problem)),true;}
    const grant=[],deny=[];
    for(const key of roles.PERMISSION_KEYS.filter(k=>!roles.OWNER_ONLY.has(k))){const v=String(body['ov_'+key]||'default');if(v==='grant')grant.push(key);else if(v==='deny')deny.push(key);}
    target.permissionOverrides={grant,deny};
    audit(db,{actorUserId:auth.user.id,action:'staff_overrides_updated',targetType:'user',targetId:target.id,before,after:target.permissionOverrides,reason:String(body.reason).trim().slice(0,300)});
    saveDb(db);return redirect(res,'/admin/roles?msg='+encodeURIComponent('Saved @'+target.username+'\'s permissions.')),true;
  }
  if(req.method==='GET'&&pathname==='/admin/activity'){
    const auth=requirePermission(req,res,db,'owner_activity');if(!auth)return true;
    const f=Object.fromEntries(['who','kind','q','page'].map(k=>[k,url.searchParams.get(k)||'']));
    return send(res,200,require('./staffhtml').activityPage(db,auth.user,f,url.searchParams.get('msg')||'')),true;
  }
  const reverseRoute=pathname.match(/^\/admin\/activity\/(aud_[a-f0-9]+)\/reverse$/);
  if(req.method==='POST'&&reverseRoute){
    const auth=requirePermission(req,res,db,'owner_activity');if(!auth)return true;
    const event=db.auditLog.find(e=>e.id===reverseRoute[1]);const body=await parseBody(req),reason=String(body.reason||'').trim().slice(0,300);
    const back=(msg)=>redirect(res,'/admin/activity?msg='+encodeURIComponent(msg));
    if(!event)return back('That entry was not found.'),true;
    if(reason.length<5)return back('Give a reason of at least 5 characters.'),true;
    if(MONEY_REVERSALS.has(event.action)){const codeProblem=freshCodeProblem(db,auth);if(codeProblem)return back(codeProblem),true;}
    const result=reverseStaffAction(db,auth.user,event,reason,{outcome:String(body.outcome||'')});
    if(result.error)return back(result.error),true;
    event.reversedAt=now();event.reversedByUserId=auth.user.id;event.reversedReason=reason;
    audit(db,{actorUserId:auth.user.id,action:'owner_changed_decision',targetType:event.targetType,targetId:event.targetId,before:result.before||{action:event.action},after:result.after||null,meta:{auditId:event.id},reason});
    const staffActor=event.actorUserId&&event.actorUserId!==auth.user.id?db.users.find(u=>u.id===event.actorUserId&&u.isAdmin):null;
    if(staffActor)notify(db,staffActor.id,'security','The owner changed one of your decisions',(result.message||'A decision was changed.')+' Reason: '+reason,'/admin');
    saveDb(db);return back(result.message||'Decision changed.'),true;
  }
  if(req.method==='GET'&&pathname==='/admin/search'){
    const auth=requireAdmin(req,res,db);if(!auth)return true;
    return send(res,200,require('./staffhtml').searchPage(db,auth.user,url.searchParams.get('q')||'')),true;
  }

  const standing=pathname.match(/^\/admin\/users\/(usr_[a-f0-9]+)\/standing$/);
  if(req.method==='POST'&&standing){
    const auth=requireAdmin(req,res,db);if(!auth)return true;const target=db.users.find(u=>u.id===standing[1]);const body=await parseBody(req),back=moderation.adminReturn(body);
    // A warning (or lifting one) is part of "Warnings and chat"; restricting or suspending, or
    // lifting a restriction or suspension, needs "Suspend and ban".
    {const roles=require('./roles'),want=String(body.standing||''),current=String(target?.accountStanding||'good');const heavy=['restricted','suspended'].includes(want)||['restricted','suspended'].includes(current);
    if(!roles.can(db,auth.user,heavy?'suspend_ban':'chat_restrict'))return redirect(res,moderation.withMsg(back,'Your staff role cannot '+(heavy?'restrict or suspend accounts':'warn players')+'.')),true;}
    const result=moderation.setStanding(db,auth.user,target,{standing:body.standing,reason:body.reason,durationHours:body.durationHours});
    if(result.error)return redirect(res,moderation.withMsg(back,result.error)),true;
    saveDb(db);return redirect(res,moderation.withMsg(back,'@'+target.username+' is now '+moderation.STANDING_LABELS[target.accountStanding].toLowerCase()+(target.standingExpiresAt?' (time-limited)':'')+'. The player was notified.')),true;
  }

  return false;
}
// ---------- Owner window: change a decision afterwards ----------
// Tokens a player still holds in a match (locked entry minus refunds).
function entryHeld(db,matchId,userId){
  return -db.ledger.filter(e=>e.matchId===matchId&&e.userId===userId&&['match_lock','match_refund'].includes(e.type)).reduce((sum,e)=>sum+Number(e.amountCents||0),0);
}
// The owner can change any match decision afterwards (a player-confirmed result, a staff award
// or a refund). Everything the old decision paid or refunded is taken back through the ledger,
// rating changes and a used Streak Shield are undone, then the new decision runs as usual.
// Staff decision on any match from Admin → Matches. outcome: cancel | award_creator | award_joiner.
// Unfinished matches: staff with Disputes (never their own match or a higher-ranked player's).
// Finished matches: owner only, through changeMatchDecision (keeps the ledger history).
function staffDecideMatch(db,staff,m,outcome,reason){
  const roles=require('./roles');
  if(!m)return {error:'Match not found.'};
  if(!['cancel','award_creator','award_joiner'].includes(outcome))return {error:'Choose a decision.'};
  if(reason.length<5)return {error:'Write a reason (at least 5 characters). The players see it.'};
  if(m.source==='tournament'||m.tournamentId)return {error:'Tournament matches are decided on the tournament page.'};
  if(matchPlayerIds(m).includes(staff.id)&&!roles.isOwner(staff))return {error:'You cannot decide a match you play in.'};
  if(disputes.sideOf(m,staff.id)&&outcome==='award_'+disputes.sideOf(m,staff.id))return {error:disputes.OWN_FAVOUR};
  if(matchPlayerIds(m).some(uid=>uid!==staff.id&&!roles.canActOn(staff,db.users.find(u=>u.id===uid))))return {error:'A player in this match is ranked the same as you or higher. Ask a higher-ranked staff member.'};
  const before={status:m.status,winnerId:m.winnerId||null};
  const finished=['settled','cancelled','no_contest'].includes(m.status);
  // An open case is decided by its owner only (an unowned case is claimed, a higher rank takes over).
  if(!finished&&disputes.OPEN(m.case)){const who=disputes.ensureDecider(db,staff,m);if(who.error)return who;}
  if(finished){
    if(!roles.isOwner(staff))return {error:'This match is finished. Only the owner can change it.'};
    const r=changeMatchDecision(db,staff,m,outcome==='cancel'?'no_contest':outcome,reason);
    if(r.error)return r;
  }else if(outcome==='cancel'){
    if(disputes.OPEN(m.case))m.case.decision={outcome:'no_contest',reason,byUserId:staff.id,at:now()};
    refund(db,m,'Cancelled by staff: '+reason,['waiting','ready'].includes(m.status)?'cancelled':'no_contest');
  }else{
    if(!m.joinerId)return {error:'Nobody joined this match yet. You can only cancel it.'};
    if(matchPlayerIds(m).some(uid=>!entryPaid(db,m,uid)))return {error:'Not every player has paid an entry yet (the ready check is not done). You can only cancel it.'};
    const open=disputes.OPEN(m.case);if(open)m.case.decision={outcome,reason,byUserId:staff.id,at:now()};
    if(!settle(db,m,outcome==='award_creator'?m.creatorId:m.joinerId,'staff',reason)){if(open)delete m.case.decision;return {error:'This match could not be settled.'};}
  }
  addSystem(m,'Staff decision: '+(outcome==='cancel'?'cancelled and refunded':'win given to the '+(outcome==='award_creator'?'creating':'joining')+' side')+'. Reason: '+reason,'staff_action',staff.id);
  audit(db,{actorUserId:staff.id,action:'staff_match_decision',targetType:'match',targetId:m.id,before,after:{status:m.status,winnerId:m.winnerId||null,outcome,reason}});
  return {ok:true,message:outcome==='cancel'?'Match cancelled. Every locked entry was refunded.':'Win given. Winnings were paid.'};
}

// opts.appealId: an accepted match appeal (lib/appeals.js). For a cash match the Real Money still
// on hold moves to the new result (lib/cash.js reverseSettlement); nothing else may change one.
function changeMatchDecision(db,owner,match,outcome,reason,opts={}){
  const cashAppeal=Boolean(opts.appealId)&&isCashMatch(match);
  if(match.prizeCurrency==='USD'&&['settled','cancelled','no_contest'].includes(match.status)&&!cashAppeal)return {error:'A finished cash-prize match cannot be changed here. Use the payment dispute process.'};
  if(cashAppeal&&match.status!=='settled')return {error:'This cash match was refunded, so it cannot be given a winner here. Correct the balances in Admin → Finance (adjustments) instead.'};
  if(match.source==='tournament'||match.tournamentId)return {error:'Change tournament results on the tournament page (Staff tab).'};
  if(!['award_creator','award_joiner','no_contest'].includes(outcome))return {error:'Choose a new decision.'};
  if(!match.joinerId)return {error:'Nobody joined this match, so there is no decision to change.'};
  if(disputes.sideOf(match,owner.id)&&outcome==='award_'+disputes.sideOf(match,owner.id))return {error:disputes.OWN_FAVOUR};
  const newWinner=outcome==='award_creator'?match.creatorId:outcome==='award_joiner'?match.joinerId:null;
  const refunded=['no_contest','cancelled'].includes(match.status);
  if(match.status==='settled'&&newWinner&&newWinner===match.winnerId)return {error:'That side already won this match.'};
  if(refunded&&!newWinner)return {error:'This match was already refunded.'};
  if(!['settled','no_contest','cancelled','staff_review','disputed','confirming','active'].includes(match.status))return {error:'This match has not reached a decision yet.'};
  if(newWinner&&matchPlayerIds(match).some(uid=>!entryPaid(db,match,uid)))return {error:'Not every player had paid an entry (the match never started), so it can only stay refunded.'};
  const before={status:match.status,winnerId:match.winnerId||null};
  // What each player loses through this change, told to them at the end; the first decision time is kept (appeals review, October 2026).
  const takenBack={},add=(uid,k,c)=>{if(c>0){takenBack[uid]=takenBack[uid]||{tokens:0,owed:0,cash:0};takenBack[uid][k]+=c;}};
  const firstAt=match.settledAt||match.cancelledAt||null;
  if(cashAppeal)for(const x of match.cashPayouts||[])add(x.userId,'cash',Number(x.amountCents||0));
  if(cashAppeal){const r=require('./cash').reverseSettlement(db,match,opts.appealId,owner.id);if(r.error)return r;}
  // An open case records this as its decision; a closed one records it as an override.
  const caseWasOpen=disputes.OPEN(match.case);
  if(caseWasOpen)match.case.decision={outcome,reason,byUserId:owner.id,at:now()};
  if(match.status==='settled'){
    for(const pay of (match.winnerPayouts||[]).filter(x=>Number(x.amountCents||0)>0)){
      const taken=require('./finance').reversePayout(db,{matchId:match.id,userId:pay.userId,amountCents:Number(pay.amountCents||0),pools:pay.pools||null,note:'The owner changed the result of this match',actorUserId:owner.id});
      // Already spent: recorded as owed, never as a negative balance.
      if(taken.shortfall>0)owed(db,pay.userId,taken.shortfall,match.id,'Prize taken back after the result changed');
      add(pay.userId,'tokens',Number(pay.amountCents||0)-taken.shortfall);add(pay.userId,'owed',taken.shortfall);
    }
    if(match.feeCents)appendLedger(db,{userId:null,amountCents:-Number(match.feeCents),type:'platform_fee',matchId:match.id,note:'Fee returned (result changed)'});
    for(const [uid,delta] of Object.entries(match.ratingDeltas||{})){
      const u=db.users.find(x=>x.id===uid);if(!u)continue;
      u.rating=Math.max(100,progression.ratingOf(u)-Number(delta||0));u.ratedMatches=Math.max(0,Number(u.ratedMatches||0)-1);
      u.ratingHistory=(u.ratingHistory||[]).filter(h=>h.matchId!==match.id);
    }
    for(const uid of matchPlayerIds(match)){
      const u=db.users.find(x=>x.id===uid);
      if(u&&(u.streakProtectedMatchIds||[]).includes(match.id)){u.streakProtectedMatchIds=u.streakProtectedMatchIds.filter(x=>x!==match.id);u.streakShields=Number(u.streakShields||0)+1;}
    }
    match.ratingApplied=false;match.ratingDeltas=null;match.winnerId=null;match.winnerPlayerIds=[];match.winnerPayouts=[];match.prizeCents=0;match.feeCents=0;
  }
  if(newWinner){
    if(refunded)for(const uid of matchPlayerIds(match))if(hasEntryLock(db,match.id,uid)&&entryHeld(db,match.id,uid)<=0&&expectedEntry(match,uid)>0){const d=require('./finance').debit(db,{userId:uid,amountCents:expectedEntry(match,uid),type:'match_lock',matchId:match.id,partial:true,note:'Entry locked again (the owner changed the result)',actorUserId:owner.id});if(d.shortfall>0)owed(db,uid,d.shortfall,match.id,'Entry locked again after the result changed');add(uid,'tokens',expectedEntry(match,uid)-d.shortfall);add(uid,'owed',d.shortfall);}
    match.status='staff_review';
    settle(db,match,newWinner,'owner','Owner changed the decision: '+reason);
    // Tokens still owed on this match from an earlier change are kept back from the new prize, so a
    // result changed back to the same player never pays it twice (appeals review, October 2026).
    const rcv=require('./financeAdmin').ensure(db).receivables||[];
    for(const pay of (match.winnerPayouts||[]).filter(x=>Number(x.amountCents||0)>0))
      for(const rc of rcv.filter(r=>r.matchId===match.id&&r.userId===pay.userId&&!r.settledAt)){
        const take=Math.min(Number(pay.amountCents||0),Number(rc.amountCents||0));if(take<=0)continue;
        require('./finance').reversePayout(db,{matchId:match.id,userId:pay.userId,amountCents:take,note:'Kept back: Tokens still owed from an earlier change of this match',actorUserId:owner.id});
        pay.amountCents-=take;if(pay.pools&&pay.pools.promo)pay.pools.promo=Math.max(0,pay.pools.promo-take);
        if(take<Number(rc.amountCents))rcv.push({...rc,id:id('rcv'),amountCents:Number(rc.amountCents)-take});
        Object.assign(rc,{amountCents:take,settledAt:now(),settledBy:'offset'});
        add(pay.userId,'tokens',take);
      }
    if(firstAt)match.settledAt=firstAt;
  }else{
    const back=[];
    if(cashAppeal)require('./cash').refundCash(db,match);
    for(const uid of matchPlayerIds(match)){const held=entryHeld(db,match.id,uid);if(held>0){require('./finance').refundHeld(db,{matchId:match.id,userId:uid,note:'Refunded (the owner changed the result)'});back.push(uid);}}
    match.status='no_contest';match.cancelledAt=now();match.cancelReason='Owner decision: '+reason;
    addSystem(match,'The owner changed the result to no contest. Every locked entry was refunded.','no_contest',owner.id);
    for(const uid of matchPlayerIds(match))notify(db,uid,'match_cancelled','Match result changed','The owner changed this match to no contest: '+reason,'/matches/'+match.id);
  }
  // The match's case keeps the change in its activity log (a closed case records it as an override).
  if(match.case){
    const c=match.case,text=outcome==='no_contest'?'No contest':outcome==='award_creator'?'Team A wins':'Team B wins';
    if(caseWasOpen)disputes.reconcile(db,match);
    else{c.overrides=[...(c.overrides||[]),{outcome,reason,byUserId:owner.id,at:now(),before}];c.decision={outcome,reason:'Override: '+reason,byUserId:owner.id,at:now()};disputes.log(c,'override','@'+owner.username+' changed the final decision: '+text+'. Reason: '+reason,owner.id);}
  }
  // Each player who lost winnings or an entry through this change is told what, and why.
  const usd=(c)=>'$'+(Number(c||0)/100).toFixed(2),newText=outcome==='no_contest'?'No contest':outcome==='award_creator'?'Team A wins':'Team B wins';
  for(const [uid,t] of Object.entries(takenBack)){
    const parts=[t.cash>0?usd(t.cash)+' Real Money on hold from it was taken back':'',t.tokens>0?money(t.tokens)+' from it was taken back':'',t.owed>0?money(t.owed)+' had already been spent and is recorded as owed':''].filter(Boolean);
    if(parts.length)notify(db,uid,'match_result','Match result changed','Match '+match.id+' is now "'+newText+'". Reason: '+String(reason||'').replace(/\.$/,'')+'. '+parts.join('; ')+'.','/matches/'+match.id);
  }
  return {ok:true,before,after:{status:match.status,winnerId:match.winnerId||null},message:'Match decision changed.'};
}

// Undo one staff action from the audit log. Returns {ok,message} or {error}.
function reverseStaffAction(db,owner,event,reason,extra={}){
  if(event.reversedAt)return {error:'This decision was already changed.'};
  const user=event.targetType==='user'?db.users.find(u=>u.id===event.targetId):null;
  const b=event.before||{},a=event.after||{};
  const note='Reversed by the owner: '+reason;
  const moderation=require('./moderation');
  const tellPlayer=(title,text)=>{if(user)notify(db,user.id,'moderation',title,text,'/profile');};
  switch(event.action){
    case 'token_admin_adjustment':case 'token_request_approve':{
      const tx=db.ledger.find(e=>e.id===(a.transactionId||''));
      if(!tx||!tx.userId)return {error:'The original transaction was not found.'};
      // Undo the whole movement in the same funding pools it used.
      const undone=require('./finance').reverseGroup(db,tx,{type:'admin_adjustment',note,actorUserId:owner.id});
      if(undone.error)return {error:undone.error};
      if(event.action==='token_request_approve'){const r=(db.tokenPurchaseRequests||[]).find(x=>x.id===event.targetId);if(r){r.status='rejected';r.decisionReason=note;}}
      notify(db,tx.userId,'security','Token change reversed',money(Math.abs(tx.amountCents))+(tx.amountCents>0?' was taken back. ':' was given back. ')+reason,'/wallet');
      return {ok:true,message:'Tokens reversed.'};
    }
    case 'token_request_reject':{
      const r=(db.tokenPurchaseRequests||[]).find(x=>x.id===event.targetId);if(!r)return {error:'Token request not found.'};
      if(r.status!=='rejected'||r.transactionId)return {error:'This Token request was already paid, so it cannot be approved again.'};
      // Approving would create unbacked Tokens, which the backed economy never does.
      return {error:'A Token request cannot add Tokens any more (every Token needs a verified payment).'};
    }
    case 'vip_granted':case 'vip_removed':{
      // Only the time this decision added (or took away) changes, so VIP the player bought
      // later stays.
      if(!user)return {error:'Player not found.'};
      const at=Date.parse(event.createdAt||0)||Date.now(),current=Date.parse(user.vipUntil||0)||0;
      if(event.action==='vip_granted'){
        const added=Math.max(0,(Date.parse(event.after||0)||0)-Math.max(at,Date.parse(event.before||0)||0));
        const left=current-added;user.vipUntil=left>Date.now()?new Date(left).toISOString():null;
      }else{
        const removed=Math.max(0,(Date.parse(event.before||0)||0)-at);
        if(removed)user.vipUntil=new Date(Math.max(Date.now(),current)+removed).toISOString();
      }
      tellPlayer('VIP changed by the owner',reason);return {ok:true,message:'VIP changed back.'};
    }
    case 'chat_restricted':case 'chat_restriction_lifted':
      if(!user)return {error:'Player not found.'};
      // Only while the chat setting still holds what this decision set: a newer decision stays.
      if((user.chatRestrictedUntil||null)!==(typeof event.after==='string'?event.after:null))return {error:'A newer decision changed this player\'s match chat since then, so it was not changed back. Change that decision instead.'};
      user.chatRestrictedUntil=typeof event.before==='string'?event.before:null;tellPlayer('Match chat changed by the owner',reason);return {ok:true,message:'Chat setting restored.'};
    case 'username_changed':{
      if(!user)return {error:'Player not found.'};const old=String(event.before||'');
      if(!old)return {error:'The old username was not recorded.'};
      if(db.users.some(u=>u.id!==user.id&&String(u.username).toLowerCase()===old.toLowerCase()))return {error:'@'+old+' is taken by someone else now.'};
      user.previousUsernames=[...(user.previousUsernames||[]),{username:user.username,changedAt:now()}].slice(-10);user.username=old;
      tellPlayer('Username restored',reason);return {ok:true,message:'Username changed back to @'+old+'.'};
    }
    case 'account_standing_changed':
      if(!user)return {error:'Player not found.'};
      // Only while the standing still is what this decision set: a newer decision (or the time
      // limit ending) is never wiped out by undoing an older one.
      if(moderation.standingKey(user.accountStanding)!==moderation.standingKey(a.standing)||(user.standingExpiresAt||null)!==(a.expiresAt||null))return {error:'The player\'s standing changed after this decision (a newer decision or the time limit ending), so it was not changed back. Change the newer decision instead.'};
      user.accountStanding=b.standing||'good';user.standingExpiresAt=b.expiresAt||null;user.standingReason=user.accountStanding==='good'?null:note;
      moderation.addHistory(user,{action:'standing',from:a.standing,to:user.accountStanding,reason:note,byUserId:owner.id});
      tellPlayer('Account standing changed by the owner',reason);return {ok:true,message:'Standing restored.'};
    case 'admin_user_ban':case 'admin_user_unban':case 'admin_user_hide_profile':case 'admin_user_show_profile':case 'admin_user_hide_leaderboard':case 'admin_user_show_leaderboard':
      if(!user)return {error:'Player not found.'};
      // Only fields that still hold what this decision set are put back.
      for(const f of ['profileHiddenAt','leaderboardHiddenAt'])if((user[f]||null)===(a[f]||null))user[f]=b[f]||null;
      if(event.action==='admin_user_ban'&&user.bannedAt&&user.bannedAt===a.bannedAt){user.bannedAt=null;user.bannedByUserId=null;user.banReason=null;db.bannedIps=(db.bannedIps||[]).filter(x=>x.userId!==user.id);}
      if(event.action==='admin_user_unban'&&!user.bannedAt){
        user.bannedAt=b.bannedAt||now();user.bannedByUserId=owner.id;user.banReason=note;db.sessions=db.sessions.filter(x=>x.userId!==user.id);
        // The unblock lifted the IP bans too: put them back for the player's known public addresses, as a block does.
        const security=require('./security');db.bannedIps=Array.isArray(db.bannedIps)?db.bannedIps:[];
        for(const ip of new Set([...(user.knownIps||[]),user.lastIp].filter(ip=>ip&&!security.isPrivateAddress(ip))))if(!db.bannedIps.some(x=>x.ip===ip&&x.userId===user.id))db.bannedIps.push({id:id('ban'),ip,userId:user.id,createdByUserId:owner.id,createdAt:now()});
      }
      tellPlayer('Account changed by the owner',reason);return {ok:true,message:'Account restored to how it was.'};
    case 'profile_cosmetic_granted':case 'profile_cosmetic_revoked':{
      if(!user)return {error:'Player not found.'};const field=cosmeticField[a.type||b.type];const item=a.item||b.item;
      if(!field||!item)return {error:'The item was not recorded.'};
      user[field]=Array.isArray(user[field])?user[field]:[];
      if(b.owned&&!user[field].includes(item))user[field].push(item);
      if(!b.owned)user[field]=user[field].filter(x=>x!==item);
      if(b.equipped&&user.profileCosmetics)user.profileCosmetics[a.type||b.type]=item;
      return {ok:true,message:'Profile locker restored.'};
    }
    case 'token_requests_blocked':case 'token_requests_unblocked':
      if(!user)return {error:'Player not found.'};user.tokenPurchaseBlocked=event.action==='token_requests_unblocked';return {ok:true,message:'Token requests '+(user.tokenPurchaseBlocked?'blocked':'allowed')+' again.'};
    case 'shared_network_allowed':case 'shared_network_blocked':
      if(!user)return {error:'Player not found.'};user.allowSharedNetwork=event.action==='shared_network_blocked';return {ok:true,message:'Shared connection setting restored.'};
    case 'gift_card_disabled':case 'gift_card_enabled':{
      const r=require('./giftcards').setGiftCardDisabled(db,owner,event.targetId,event.action==='gift_card_enabled',note);
      return r.error?{error:r.error}:{ok:true,message:'Gift card '+(event.action==='gift_card_enabled'?'disabled':'enabled')+' again.'};
    }
    case 'support_resolved':{
      const r=db.supportRequests.find(x=>x.id===event.targetId);if(!r)return {error:'Ticket not found.'};
      if(!['resolved','closed'].includes(String(r.status)))return {error:'The ticket is already open.'};
      r.status='open';r.claimClockAt=now();r.resolvedAt=null;r.resolutionCategory=null;r.resolutionReason=null;r.discordStateVersion=Number(r.discordStateVersion||0)+1;
      supportMessage(r,{user:owner,role:'staff',kind:'system',content:'The owner reopened this ticket: '+reason});
      notify(db,r.userId,'ticket_reply','Support ticket reopened','The owner reopened your ticket: '+reason,'/support/'+r.id);
      return {ok:true,message:'Ticket reopened.'};
    }
    case 'staff_match_award_creator':case 'staff_match_award_joiner':case 'staff_match_no_contest':case 'match_settled':case 'match_refund':{
      const m=db.matches.find(x=>x.id===event.targetId);if(!m)return {error:'Match not found.'};
      return changeMatchDecision(db,owner,m,extra.outcome||'',reason);
    }
  }
  return {error:'This kind of action cannot be changed from here.'};
}
// Owner decision 13: moving Tokens from the staff pages needs a fresh two-step code, like
// Admin → Finance (any staff member sets one up at /admin/finance/two-step).
// Actions that create value or change staff access record why (security review, October 2026).
function reasonProblem(reason){return String(reason||'').trim().length<5?'Write a reason (5 characters or more). It is kept in the audit log.':'';}
function freshCodeProblem(db,auth){const mfa=require('./mfa');if(!mfa.enabled(auth.user))return 'Set up two-step codes first (Admin → Two-step codes at /admin/finance/two-step).';if(!mfa.fresh(auth.session,require('./financeAdmin').settings(db).mfaWindowMinutes))return 'Enter your two-step code first (/admin/finance/two-step).';return '';}
// Decision changes that move Tokens or money: they need a fresh two-step code (owner decision 13).
// gift_card_disabled: undoing it enables the card and sets its money aside again (security review, October 2026).
const MONEY_REVERSALS=new Set(['token_admin_adjustment','token_request_approve','staff_match_award_creator','staff_match_award_joiner','staff_match_no_contest','match_settled','match_refund','gift_card_disabled']);
const REVERSIBLE_ACTIONS=new Set(['token_admin_adjustment','token_request_approve','token_request_reject','vip_granted','vip_removed','chat_restricted','chat_restriction_lifted','username_changed','account_standing_changed','admin_user_ban','admin_user_unban','admin_user_hide_profile','admin_user_show_profile','admin_user_hide_leaderboard','admin_user_show_leaderboard','profile_cosmetic_granted','profile_cosmetic_revoked','token_requests_blocked','token_requests_unblocked','shared_network_allowed','shared_network_blocked','gift_card_disabled','gift_card_enabled','support_resolved','staff_match_award_creator','staff_match_award_joiner','staff_match_no_contest','match_settled','match_refund']);

module.exports={sharedNetworkConflict,freshCodeProblem,extendForOutage,safeSupportTypes,regularHostLinkWatch,removeJoiners,readyTimerEnded,HOST_LINK_STAFF_MS,parseMultipart,staffMatchAction,publicAttachments,attachmentContentLooksSafe,STAFF_CALL_STATUSES,holdTicket,closeUnclaimedTicket,expireUnclaimedTickets,nextMatchOpen,nextMatchClosesAt,nextMatchEntry,handle,qualifyReferrals,applyDeadlines,callStaff,liveMatchesFor,matchLimitBlock,changeMatchDecision,reverseStaffAction,REVERSIBLE_ACTIONS,MONEY_REVERSALS,_test:{tournamentServerUrl,coverTeammate,expectedEntry,staffDecideMatch,voteNextMatch,nextMatchOpen,NEXT_MATCH_WINDOW_MS,changeMatchDecision,reverseStaffAction,createMatch,settle,refund,sharedNetworkConflict,openMatchExpiryMs,resolveRosterChoice,matchPlayerIds,sideIds,hasEntryLock,regionAccepted,createMatchOffer,acceptMatchOffer,expireMatchOffers}};
