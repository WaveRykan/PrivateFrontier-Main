const { CSP_MARK, jsonForScript } = require('./csp');
const base = require('./html');
const { money, balanceOf, matchesOf, openMatches, notificationsOf, userLockedBalance, userStats, MAINTENANCE_FEATURES, enabledGames, gameName } = require('./store');
const { standingKey, STANDING_LABELS, STANDING_EFFECTS } = require('./moderation');
const tournamentEngine = require('./tournaments');

const esc = base.esc;
const usd = (cents) => '$' + (Number(cents || 0) / 100).toFixed(2);
const fmt = (v) => { try { return new Date(v).toLocaleString(); } catch { return ''; } };
const p = (db,id) => require('./store').userById(db,id)||undefined; // player index, not a scan (performance, October 2026)
const initials = (name='TB') => String(name).slice(0,2).toUpperCase();
const cosmeticLabels={
  avatar:{default:'Default',cyan:'Cyan Core',scarlet:'Scarlet Core',violet:'Violet Core',gold:'Gold Core',emerald:'Emerald Core',recruiter:'Recruiter'},
  title:{newbie:'Newbie',competitor:'Competitor',challenger:'Challenger',veteran:'Veteran',champion:'Champion',elite:'Elite',recruiter:'Recruiter'},
  border:{none:'No Border',cyan:'Cyan Border',scarlet:'Scarlet Border',gold:'Gold Border',diamond:'Diamond Border',recruiter:'Recruiter Border'},
  background:{none:'No background'}
};
const shop=require('./shop');
const identity=require('./identity');
for(const x of shop.STARTER_AVATARS)cosmeticLabels.avatar[x.id]=cosmeticLabels.avatar[x.id]||x.name;
for(const item of shop.ITEMS)cosmeticLabels[item.type][item.id]=item.name;
const avatar = (u,size='') => {
  const cosmetics=u?.profileCosmetics||{},skin=cosmetics.avatar||'default',border=cosmetics.border||'none',art=shop.avatarArt(skin);
  return `<span class="avatar ${size} avatar-skin-${esc(skin)} avatar-border-${esc(border)}${art?' has-art':''}">${art}<span>${esc(initials(u?.displayName||u?.username||'?'))}</span></span>`;
};
// VIP players get a gold main username everywhere it is shown.
const vipClass=(u)=>shop.isVip(u)?' vip-name vip-style-'+shop.vipNameStyle(u):'';
const profileTitle=(u)=>cosmeticLabels.title[u?.profileCosmetics?.title||'newbie']||'Newbie';
const tokenNumber = (cents) => {
  const n=Number(cents||0)/100;
  return Number.isInteger(n)?String(n):n.toFixed(2).replace(/0$/,'');
};
const markerFor=(db,owner,target)=>db.playerMarkers.find(x=>x.ownerUserId===owner&&x.targetUserId===target);
const activeMatchStatuses=new Set(['waiting','ready','active','confirming','disputed','staff_review']);
const sideIds=(m,side)=>{
  const key=side==='creator'?'creatorPlayerIds':'joinerPlayerIds';
  const captain=side==='creator'?m.creatorId:m.joinerId;
  const list=Array.isArray(m[key])&&m[key].length?m[key]:(captain?[captain]:[]);
  return [...new Set(list.filter(Boolean))];
};
const matchPlayerIds=(m)=>[...new Set([...sideIds(m,'creator'),...sideIds(m,'joiner')])];
const sideFor=(m,userId)=>sideIds(m,'creator').includes(userId)?'creator':sideIds(m,'joiner').includes(userId)?'joiner':null;
const rosterChoices=(db,user)=>(db.teams||[])
  .filter(t=>(t.memberIds||[]).includes(user.id)&&(t.memberIds||[]).length===2)
  .flatMap(team=>(team.memberIds||[]).filter(uid=>uid!==user.id).map(uid=>({team,player:p(db,uid)})))
  .filter(x=>x.player&&!x.player.bannedAt&&!['restricted','suspended'].includes(String(x.player.accountStanding||'good')));
// 2v2 team picker for Create match and Join: pick the team (with your friend) as a card, then
// Split (each pays their own entry, the prize is split) or Cover (you pay both entries and take
// the whole prize). Only one of the two can be chosen.
function teamPicker(db,user,choices,{selected='',entryCents=0,entryMode='split',required=false,free=false}={}){
  if(!choices.length)return `<span class="cm-note">You need a 2-player team. <a href="/teams">Teams →</a></span>`;
  const cards=choices.map(x=>{const val=x.team.id+'|'+x.player.id,low=entryCents&&balanceOf(db,x.player.id)<entryCents;
    return `<label class="tp-team"><input type="radio" name="rosterChoice" value="${esc(val)}" ${selected===val||choices.length===1?'checked':''}${required?' required':''}><span class="tp-card">${avatar(x.player,'sm')}<span class="tp-text"><b>${esc(x.team.name)}</b><small>with @${esc(x.player.username)}${low?' · <em class="tp-low">needs a cover</em>':''}</small></span></span></label>`;}).join('');
  const opt=(v,title,sub)=>`<label class="tp-split"><input type="radio" name="teammateEntry" value="${v}" ${entryMode===v?'checked':''}><span><b>${title}</b><small>${sub}</small></span></label>`;
  // A free match has no entry: no Split / Cover choice.
  return `<div class="tp"><div class="tp-teams" role="radiogroup" aria-label="Your team">${cards}</div>${free?'':`<div class="tp-splits" role="radiogroup" aria-label="Who pays">${opt('split','Split','Each of you pays your own entry. The prize is split.')}${opt('cover',base.tokenIcon('small')+' Cover · take all','You pay both entries and take the whole prize.')}</div>`}</div>`;
}

// Redirect messages carry no explicit tone, so problems are recognised first (so that
// "This gift card has been disabled." is never shown as a green success).
const NOTICE_ERROR=/\b(not|cannot|can't|must|invalid|too many|already|unavailable|expired|failed|could not|no longer|required|denied|missing|wrong|restricted|only)\b|been disabled|disabled for|choose |enter /i;
const NOTICE_OK=/saved|created|updated|sent|ready|joined|marked|removed|resolved|submitted|read|cancelled|refunded|connected|redeemed|added|disabled|enabled|approved|rejected|blocked|restored|cleared|published|recorded|left|withdrawn|started|opened|deleted|transferred|accepted|declined|claimed|escalated|reopened/i;
function notice(message=''){
  if(!message)return '';
  const tone=NOTICE_ERROR.test(message)?'error':NOTICE_OK.test(message)?'success':'notice-info';
  return `<div class="${tone}" role="${tone==='error'?'alert':'status'}">${esc(message)}</div>`;
}

// Account setup (and the Roblox confirmation opened from Settings / Profile). See lib/onboarding.js.
function onboardingPage(db,user,opts={}){
  const ob=require('./onboarding');
  const from=opts.from||'setup',setup=from==='setup',message=opts.message||'',fee=money(Number(opts.unlinkCents??300));
  const home=setup?'/onboarding?connect=1':'/connections/roblox?from='+from,checkHref=home+(home.includes('?')?'&':'?')+'check=1';
  const stepNow=setup?ob.step(user):3;
  const progress=setup?`<ol class="ob-steps" aria-label="Setup progress">${[['Discord','Verified at sign-in'],['Roblox account','Connect now or later'],['Ready','Start playing']].map(([t,sub],i)=>{const n=i+1,state=n===1||(n===2&&stepNow>3)?'done':n===2||(n===3&&stepNow>3)?'current':'todo';return `<li class="ob-step ${state}"${state==='current'?' aria-current="step"':''}><span class="ob-step-num" aria-hidden="true">${state==='done'?'✓':n}</span><span><b>${t}</b><small>${sub}</small></span></li>`}).join('')}</ol>`:'';
  const help=`<div class="ob-help">Need help? <a href="/support">Contact support</a>${setup?' · <form method="post" action="/logout" class="ob-inline-form"><button class="link-button" type="submit">Sign out</button></form>':''}</div>`;
  // The first thing a new player sees after Discord: connect Roblox now (recommended) or later.
  const intro=`<section class="panel ob-card ob-intro"><h2>Connect Your Roblox Account</h2><p class="muted">Connect your Roblox account to unlock all features.</p>
      <div class="ob-actions ob-intro-actions"><a class="button primary big" href="/onboarding?connect=1">Connect Now <span class="ob-rec">Recommended</span></a><form method="post" action="/onboarding/roblox/later" class="ob-inline-form"><button class="secondary big" type="submit">Later</button></form></div>
      <p class="ob-note">With Later you can browse tournaments and the leaderboard, see your profile and change settings. Playing, joining matches, tournaments and money features need a connected Roblox account.</p></section>`;
  const r=ob.storedResult(user),acct=r?.account;
  const accountCard=(a)=>`<div class="ob-account">${a.avatarUrl?`<img class="ob-avatar" src="${esc(a.avatarUrl)}" alt="" width="84" height="84" referrerpolicy="no-referrer">`:`<span class="ob-avatar ob-avatar-empty" aria-hidden="true">${esc(String(a.username||'R').slice(0,1).toUpperCase())}</span>`}<div class="ob-account-text"><small>Found through Bloxlink</small><b>${esc(a.displayName||a.username)}</b><span>@${esc(a.username)}</span><a href="${esc(a.profileUrl)}" target="_blank" rel="noopener noreferrer">View Roblox profile ↗</a></div></div>`;
  const stepBadge='<span class="ob-badge">Roblox account</span>';
  const later=setup?`<form method="post" action="/onboarding/roblox/later" class="ob-inline-form"><button class="secondary" type="submit">Later</button></form>`:'';
  let roblox='';
  const blockedNow=require('./connections').activeBlock(user,'roblox');
  if(blockedNow){
    roblox=`<section class="panel ob-card ob-warn">${stepBadge}<h2>Connecting Roblox is blocked</h2>
      <p class="muted">${esc(require('./connections').blockMessage(blockedNow,'Roblox'))}</p>
      <div class="ob-actions">${later||'<a class="button secondary" href="/settings#connections">Back to Settings</a>'}<a class="button secondary" href="/support">Contact support</a></div>
    </section>`;
  }else if(!r||r.state==='unchecked'){
    roblox=`<section class="panel ob-card">${stepBadge}<h2>Connect your Roblox account</h2><p class="muted">We look up the Roblox account you verified with Bloxlink in our Discord server.</p><div class="ob-actions"><a class="button primary" href="${esc(checkHref)}">Check Bloxlink</a>${later}</div></section>`;
  }else if(r.state==='found'&&acct){
    roblox=`<section class="panel ob-card ob-found">${stepBadge}<h2>We found your Roblox account</h2>
      ${accountCard(acct)}
      <p class="ob-question">Is this the Roblox account you want to connect to your TokenBlox profile?</p>
      <div class="ob-actions"><button class="primary" type="button" data-open-dialog="obConfirm">Confirm Account</button><a class="button secondary" href="${esc(checkHref)}">Try Again</a>${later}</div>
      <p class="ob-note">Not the right account? Run <b>/verify</b> again in our Discord server to change it with Bloxlink, then press Try Again.</p>
    </section>
    <dialog class="ob-dialog" id="obConfirm" aria-labelledby="obConfirmTitle"><form method="post" action="/onboarding/roblox/confirm">
      <input type="hidden" name="robloxId" value="${esc(acct.userId)}"><input type="hidden" name="from" value="${esc(from)}">
      <h3 id="obConfirmTitle">Are you sure you want to connect this Roblox account?</h3>
      <div class="ob-dialog-account">${acct.avatarUrl?`<img class="ob-avatar sm" src="${esc(acct.avatarUrl)}" alt="" width="44" height="44" referrerpolicy="no-referrer">`:''}<span><b>${esc(acct.displayName||acct.username)}</b><small>@${esc(acct.username)}</small></span></div>
      <p>Once connected, disconnecting your Roblox account will cost ${esc(fee)}. Please make sure this is the correct account before continuing.</p>
      <footer><button class="secondary" type="button" data-close-dialog="obConfirm">Go Back</button><button class="primary" type="submit">Confirm &amp; Connect</button></footer>
    </form></dialog>`;
  }else if(r.state==='taken'&&acct){
    roblox=`<section class="panel ob-card ob-warn">${stepBadge}<h2>This Roblox account is already in use</h2>
      ${accountCard(acct)}
      <p class="ob-note">This Roblox account is already connected to another TokenBlox player, so it can't be connected again. Verify a different Roblox account with Bloxlink (<b>/verify</b> in our Discord server), then press Check Again. If this is your account, contact support.</p>
      <div class="ob-actions"><a class="button primary" href="${esc(checkHref)}">Check Again</a><a class="button secondary" href="/support">Contact support</a>${later}</div>
    </section>`;
  }else if(r.state==='not_verified'){
    roblox=`<section class="panel ob-card">${stepBadge}<h2>Verify your Roblox account with Bloxlink</h2>
      <p class="muted">Your Discord account isn't verified with Bloxlink yet. It only takes a minute:</p>
      <ol class="ob-howto">
        <li><b>Open our Discord server.</b> <a href="/discord" target="_blank" rel="noopener">Join or open the TokenBlox Discord ↗</a></li>
        <li><b>Run <code>/verify</code></b> in any channel (Bloxlink), or open <a href="https://blox.link/verify" target="_blank" rel="noopener noreferrer">blox.link/verify ↗</a>, and sign in with the Roblox account you play on.</li>
        <li><b>Come back here and press Check Again.</b> We'll find your account automatically.</li>
      </ol>
      <div class="ob-actions"><a class="button primary" href="${esc(checkHref)}">Check Again</a>${later}</div>
    </section>`;
  }else if(r.state==='error'){
    roblox=`<section class="panel ob-card ob-warn">${stepBadge}<h2>We couldn't check Bloxlink right now</h2>
      <p class="muted">${esc(r.message||'Bloxlink could not be reached.')}</p>
      <div class="ob-actions"><a class="button primary" href="${esc(checkHref)}">Check Again</a>${later}</div>
      ${later?'<p class="ob-note">If this keeps happening, choose Later and connect Roblox any time from the banner or Settings → Connections.</p>':''}
    </section>`;
  }else{
    roblox=`<section class="panel ob-card">${stepBadge}<h2>Roblox verification isn't switched on yet</h2>
      <p class="muted">You can finish setup now and connect your Roblox account later in Settings → Connections.</p>
      <div class="ob-actions">${later||'<a class="button secondary" href="/settings#connections">Back to Settings</a>'}</div>
    </section>`;
  }
  const title=setup?'Welcome to TokenBlox':'Connect your Roblox account';
  return base.layout({title,user,active:'settings',hideRobloxBanner:true,body:`<main class="app-shell narrow ob-shell">
    <section class="page-head"><div><div class="eyebrow">${setup?'ACCOUNT SETUP':'CONNECTIONS'}</div><h1>${title}</h1><p class="muted">${setup?'Your Discord account is verified. One more step and you are ready.':'Connect the Roblox account you verified with Bloxlink in our Discord server.'}</p></div></section>
    ${notice(message)}
    ${progress}
    ${setup&&opts.intro?intro:roblox}
    ${help}
  </main>`});
}

function settingsPage(db,user,message=''){
  const sessions=(db.sessions||[]).filter(s=>s.userId===user.id).slice().reverse();
  const connections=user.connections||{};
  const hideIdentity=Boolean(user.streamerMode?.enabled&&user.streamerMode?.hideUsername);
  return base.layout({title:'Settings',user,active:'settings',flash:'',body:`<main class="app-shell">
    <section class="page-head"><div><div class="eyebrow">ACCOUNT</div><h1>Settings</h1><p class="muted">Identity, connections, notifications and session security.</p></div><div class="page-head-actions"><a class="button secondary" href="/settings/streamer">Streamer Mode</a></div></section>
    ${notice(message)}
    <nav class="settings-jump" aria-label="Settings sections"><a href="#identity">Identity</a><a href="#connections">Connections</a><a href="#notifications">Notifications</a><a href="#sessions">Sessions</a></nav>
    ${standingKey(user.accountStanding)!=='good'?`<section class="standing-notice ${esc(standingKey(user.accountStanding))}"><b>Account standing: ${esc(STANDING_LABELS[standingKey(user.accountStanding)])}</b><span>${esc(STANDING_EFFECTS[standingKey(user.accountStanding)])}${user.standingReason?' Reason: '+esc(user.standingReason):''}${user.standingExpiresAt?' Ends '+base.localTime(user.standingExpiresAt)+'.':''}</span><a href="/support">Questions? Open a support ticket →</a></section>`:''}
    <form class="panel identity-settings" method="post" action="/settings/identity" id="identity">
      <div class="panel-head"><div><h3>Identity</h3><span>${robloxAccount(user)?'Your username is your Roblox username. You can still pick a display name.':'Your TokenBlox, display and Discord names stay separate.'}</span></div></div>
      <div class="identity-fields"><label>${robloxAccount(user)?'Username (Roblox)':'TokenBlox username'}<input value="@${esc(user.username)}" readonly><small>${robloxAccount(user)?'Follows your linked Roblox account.':'Only staff can change this. <a href="/support?topic=username">Ask staff to change it →</a>'}</small></label><label>Display name<input name="displayName" minlength="2" maxlength="28" value="${esc(user.displayName||user.username)}" required><small>${shop.isVip(user)?'VIP: change it whenever you like.':user.displayNameChangedAt&&Date.now()-Date.parse(user.displayNameChangedAt)<7*86400000?'Next change available '+base.localTime(new Date(Date.parse(user.displayNameChangedAt)+7*86400000).toISOString(),'short')+'. <a href="/vip">VIP</a> can change it any time.':'You can change this once every 7 days (<a href="/vip">VIP</a>: any time).'}</small></label>${shop.isVip(user)?`<label>VIP name style<select name="vipNameStyle">${shop.VIP_NAME_STYLES.map(([k,l])=>`<option value="${k}" ${shop.vipNameStyle(user)===k?'selected':''}>${esc(l)}</option>`).join('')}</select><small>How your gold username shines everywhere. <b class="vip-name vip-style-${shop.vipNameStyle(user)}">${esc(user.displayName||user.username)}</b></small></label>`:''}<label>Discord username<input value="${user.discordUsername?'@'+esc(user.discordUsername):'Connected Discord account'}" readonly><small>Updates automatically when you change it in Discord.</small></label><button class="primary" type="submit">${shop.isVip(user)?'Save name and style':'Save display name'}</button></div>
    </form>
    <form class="panel residency-settings" method="post" action="/settings/residency" id="residency"><div class="panel-head"><div><h3>Country of residence</h3><span>Used for money features (buying Tokens, cash-prize matches, withdrawals), together with where you connect from. ${user.residency?.auto?'Set automatically from where you connect; you can change it once without waiting.':'You can change it once every 30 days.'}</span></div></div>
      <div class="panel-body fin-inline"><select name="country" aria-label="Country of residence"><option value="">Choose your country</option>${require('./countries').COUNTRIES.map(c=>`<option value="${c.code}" ${user.residency?.code===c.code?'selected':''}>${esc(c.name)}</option>`).join('')}</select><button class="secondary" type="submit">Save</button></div></form>

    <div class="settings-grid settings-primary-grid">
      <section class="panel settings-connections-card" id="connections">
        <div class="panel-head"><div><h3>Connections</h3><span>Link your Roblox, Twitch and X accounts. Discord is how you sign in.</span></div></div>
        ${connectionsPanel(db,user,'settings')}
      </section>
    </div>

    <form class="panel notification-preferences" method="post" action="/settings/notifications" id="notifications">
      <div class="panel-head"><div><h3>Notification preferences</h3><span>Security alerts always stay enabled.</span></div></div>
      <div class="notification-pref-grid">
        <label class="toggle-row"><span><b>Matches</b><small>Ready checks, result changes, disputes and rematches</small></span><input type="checkbox" name="matches" value="1" ${(user.notificationPreferences?.matches??true)?'checked':''}></label>
        <label class="toggle-row"><span><b>Support</b><small>Ticket replies, claims, resolutions and reopen decisions</small></span><input type="checkbox" name="support" value="1" ${(user.notificationPreferences?.support??true)?'checked':''}></label>
        <label class="toggle-row"><span><b>Teams</b><small>Team invites, role changes and membership updates</small></span><input type="checkbox" name="teams" value="1" ${(user.notificationPreferences?.teams??true)?'checked':''}></label>
        <label class="toggle-row"><span><b>Referrals</b><small>Qualification and reward updates</small></span><input type="checkbox" name="referrals" value="1" ${(user.notificationPreferences?.referrals??true)?'checked':''}></label>
        <label class="toggle-row"><span><b>Tournaments</b><small>New tournament and competition updates</small></span><input type="checkbox" name="tournaments" value="1" ${(user.notificationPreferences?.tournaments??true)?'checked':''}></label>
        <label class="toggle-row"><span><b>Announcements</b><small>TokenBlox platform announcements</small></span><input type="checkbox" name="announcements" value="1" ${(user.notificationPreferences?.announcements??true)?'checked':''}></label>
        <label class="toggle-row"><span><b>Discord DMs</b><small>TokenBlox Bot also DMs you the important ones: opponent joined, challenges, support replies, team invites and tournament start.</small></span><input type="checkbox" name="discordDms" value="1" ${(user.notificationPreferences?.discordDms??true)?'checked':''}></label>
      </div>
      <button class="primary" type="submit">Save notification preferences</button>
    </form>

    <section class="panel" id="sessions"><div class="panel-head"><h3>Sessions & devices</h3><form method="post" action="/settings/sessions/signout-others" data-confirm="Sign out every other TokenBlox session?"><button class="secondary small" type="submit">Sign out other sessions</button></form></div>
      <div class="session-list">${sessions.map((s,i)=>`<div><span><b>${i===0?'Current/recent session':'Session'}</b><small>${esc(s.userAgent||'Unknown device')} · ${esc(s.ip||'Unknown network')}</small></span><span>${base.localTime(s.lastSeenAt||s.createdAt,'relative')}</span></div>`).join('')||'<div class="empty">No active sessions.</div>'}</div>
    </section>
  </main>`});
}

function streamerSettingsPage(db,user,message=''){
  const sm=user.streamerMode||{};
  return base.layout({title:'Streamer Mode',user,active:'settings',body:`<main class="app-shell narrow streamer-settings-page">
    <section class="page-head"><div><div class="eyebrow">PRIVACY</div><h1>Streamer Mode</h1><p class="muted">Choose what TokenBlox hides while you stream or share your screen.</p></div><a class="button secondary" href="/settings">← Settings</a></section>
    ${notice(message)}
    <form class="panel streamer-settings-card" method="post" action="/settings/streamer">
      <div class="panel-head"><div><h3>Streamer Mode controls</h3><span>Changes apply across your own TokenBlox view.</span></div><a href="/settings/streamer-preview">Preview</a></div>
      <div class="streamer-toggle-list">
        <label class="toggle-row primary-toggle"><span><b>Enable Streamer Mode</b><small>Activates the privacy options below.</small></span><input type="checkbox" name="enabled" value="1" ${sm.enabled?'checked':''}></label>
        <label class="toggle-row"><span><b>Hide Token balance</b><small>Replaces wallet balances with hidden values.</small></span><input type="checkbox" name="hideBalance" value="1" ${sm.hideBalance?'checked':''}></label>
        <label class="toggle-row"><span><b>Hide earnings</b><small>Hides earnings on profile and wallet views.</small></span><input type="checkbox" name="hideEarnings" value="1" ${sm.hideEarnings?'checked':''}></label>
        <label class="toggle-row"><span><b>Hide username</b><small>Shows Streamer/@hidden instead of your identity in your own view.</small></span><input type="checkbox" name="hideUsername" value="1" ${sm.hideUsername?'checked':''}></label>
        <label class="toggle-row"><span><b>Hide match details</b><small>Conceals sensitive match-history details while enabled.</small></span><input type="checkbox" name="hideMatchDetails" value="1" ${sm.hideMatchDetails?'checked':''}></label>
      </div>
      <div class="streamer-form-actions"><a class="button secondary" href="/settings/streamer-preview">Open Preview</a><button class="primary" type="submit">Save Streamer Mode</button></div>
    </form>
  </main>`});
}

function streamerPreviewPage(db,user){
  const sm=user.streamerMode||{};
  return base.layout({title:'Streamer Preview',user,active:'settings',body:`<main class="app-shell narrow"><section class="page-head"><div><div class="eyebrow">STREAMER MODE</div><h1>Privacy preview</h1><p class="muted">This is how protected values are represented while your current streamer settings are enabled.</p></div><a class="button secondary" href="/settings/streamer">← Streamer Mode</a></section>
  <section class="panel streamer-preview"><div><small>USERNAME</small><b>${sm.enabled&&sm.hideUsername?'••••••••':'@'+esc(user.username)}</b></div><div><small>TOKEN BALANCE</small><b>${sm.enabled&&sm.hideBalance?'•••• Tokens':base.tokenIcon('inline')+money(balanceOf(db,user.id))}</b></div><div><small>EARNINGS</small><b>${sm.enabled&&sm.hideEarnings?'•••• Tokens':base.tokenIcon('inline')+money(userStats(db,user.id).earnedCents)}</b></div><div><small>MATCH DETAILS</small><b>${sm.enabled&&sm.hideMatchDetails?'Hidden':'Visible'}</b></div></section></main>`});
}

function connectionsPage(db,user,message=''){
  return base.layout({title:'Connections',user,active:'settings',body:`<main class="app-shell narrow"><section class="page-head"><div><div class="eyebrow">ACCOUNT LINKS</div><h1>Connections moved</h1><p class="muted">Connections now live directly inside Settings so they are easier to find.</p></div><a class="button primary" href="/settings#connections">Open Settings Connections</a></section>${notice(message)}</main>`});
}

const NOTIFICATION_TABS=[
  ['all','All',()=>true],
  ['unread','Unread',n=>!n.readAt],
  ['matches','Matches',n=>String(n.type||'').startsWith('match')||n.type==='rematch'],
  ['tournaments','Tournaments',n=>n.type==='tournament'],
  ['support','Support',n=>String(n.type||'').startsWith('ticket')||n.type==='moderation'],
  ['teams','Teams',n=>String(n.type||'').startsWith('team')],
  ['account','Wallet & account',n=>['wallet','security','referral','admin'].includes(String(n.type||''))],
  ['announcements','Announcements',n=>n.type==='announcement']
];
const NOTIFICATION_LABELS={match:'Match',rematch:'Match',tournament:'Tournament',ticket:'Support',moderation:'Support',team:'Team',wallet:'Wallet',security:'Account',referral:'Referral',admin:'Staff',announcement:'Announcement'};
function notificationLabel(type=''){
  const key=Object.keys(NOTIFICATION_LABELS).find(k=>String(type).startsWith(k));
  return key?NOTIFICATION_LABELS[key]:'Update';
}
function notificationsPage(db,user,filters={},message=''){
  const PAGE=30;
  const mine=notificationsOf(db,user.id).slice().sort((a,b)=>Date.parse(b.createdAt||0)-Date.parse(a.createdAt||0));
  const tab=NOTIFICATION_TABS.find(([k])=>k===filters.tab)||NOTIFICATION_TABS[0];
  const list=mine.filter(tab[2]);
  const pages=Math.max(1,Math.ceil(list.length/PAGE)),page=Math.min(pages,Math.max(1,Math.floor(Number(filters.page)||1)));
  const shown=list.slice((page-1)*PAGE,page*PAGE);
  const unreadCount=mine.filter(n=>!n.readAt).length;
  const here='/notifications'+(tab[0]!=='all'||page>1?'?'+[tab[0]!=='all'?'tab='+tab[0]:'',page>1?'page='+page:''].filter(Boolean).join('&'):'');
  const tabLink=([key,label,test])=>{const count=key==='all'?mine.length:mine.filter(test).length;return `<a class="${tab[0]===key?'active':''}" href="/notifications${key==='all'?'':'?tab='+key}"${tab[0]===key?' aria-current="page"':''}>${label}<span class="tab-count">${count}</span></a>`};
  const row=n=>`<div class="notification-row ${n.readAt?'':'unread'}"><span class="notification-dot" aria-hidden="true"></span><a class="notification-main" href="/notifications/${esc(n.id)}/open"><b>${esc(n.title)}</b><small>${esc(n.message||'')}</small><em>${esc(notificationLabel(n.type))} · ${base.localTime(n.createdAt,'relative')}</em></a>${n.readAt?'<span class="notification-read-mark" title="Read">✓</span>':`<form method="post" action="/notifications/${esc(n.id)}/read"><input type="hidden" name="returnTo" value="${esc(here)}"><button class="ghost small" type="submit" title="Mark as read">Mark read</button></form>`}</div>`;
  return base.layout({title:'Notifications',user,active:'notifications',body:`<main class="app-shell narrow">${notice(message)}
  <section class="page-head"><div><div class="eyebrow">INBOX</div><h1>Notifications</h1><p class="muted">${unreadCount?unreadCount+' unread · ':''}Match, tournament, support, team, wallet and account updates.</p></div><div class="page-head-actions"><a class="button secondary" href="/settings#notifications">Notification settings</a>${unreadCount?`<form method="post" action="/notifications/read-all"><input type="hidden" name="returnTo" value="${esc(here)}"><button class="primary" type="submit">Mark all read</button></form>`:''}</div></section>
  <nav class="tab-row" aria-label="Notification type">${NOTIFICATION_TABS.map(tabLink).join('')}</nav>
  <section class="panel notification-list">${shown.length?shown.map(row).join(''):`<div class="empty-state"><b>${tab[0]==='unread'?'You are all caught up.':'Nothing here yet.'}</b><span>${tab[0]==='all'?'Updates about your matches, tournaments, tickets and wallet will show up here.':'Try the All tab.'}</span></div>`}</section>
  ${pages>1?`<nav class="pager" aria-label="Pages">${page>1?`<a class="button secondary small" href="/notifications?${tab[0]!=='all'?'tab='+tab[0]+'&':''}page=${page-1}">← Newer</a>`:'<span></span>'}<span class="muted">Page ${page} of ${pages}</span>${page<pages?`<a class="button secondary small" href="/notifications?${tab[0]!=='all'?'tab='+tab[0]+'&':''}page=${page+1}">Older →</a>`:'<span></span>'}</nav>`:''}
  </main>`});
}

function referralsPage(db,user,message=''){
  const refs=require('./referrals');
  const referrals=(db.referrals||[]).filter(r=>r.referrerUserId===user.id).slice().reverse();
  const qualified=referrals.filter(r=>r.status==='qualified').length,waiting=referrals.filter(r=>r.status==='pending').length;
  const got=user.referralPrizes||{},last=refs.TIERS[refs.TIERS.length-1].friends;
  const preview=(t)=>t.type==='title'?`<span class="ref-prize-title">${shop.titleHtml('recruiter','Recruiter')}</span>`
    :t.type==='border'?avatar({...user,profileCosmetics:{...(user.profileCosmetics||{}),border:'recruiter'}},'md')
    :t.type==='avatar'?`<span class="avatar md has-art avatar-skin-recruiter">${shop.avatarArt('recruiter')}</span>`
    :'<span class="vip-crown" aria-hidden="true">♛</span>';
  const tier=(t)=>{const done=Boolean(got[t.friends])||qualified>=t.friends;return `<li class="ref-tier${done?' done':''}"><div class="ref-tier-art">${preview(t)}${done?'':'<i class="ref-lock" aria-hidden="true"></i>'}</div><small>${t.friends} FRIENDS</small><b>${esc(t.name)}</b><span>${got[t.friends]?'Unlocked':done?'Unlocking…':(t.friends-qualified)+' more to go'}</span></li>`;};
  const row=(r)=>{const u=p(db,r.referredUserId),pr=refs.progressOf(db,r);return `<div class="ref-row"><span class="ref-row-name"><b>@${esc(u?.username||'New player')}</b><small>Joined ${base.localTime(r.createdAt,'short')}</small></span><span class="ref-checks"><em class="${pr.roblox?'ok':''}">${pr.roblox?'✓':'○'} Roblox linked</em><em class="${pr.matches>=refs.MATCHES_NEEDED?'ok':''}">${pr.matches>=refs.MATCHES_NEEDED?'✓':'○'} ${pr.matches}/${refs.MATCHES_NEEDED} matches</em></span><strong class="ref-status ${r.status==='qualified'?'ok':''}">${r.status==='qualified'?'Qualified':'Waiting'}</strong></div>`;};
  return base.layout({title:'Referrals',user,active:'referrals',body:`<main class="app-shell ref-page">${notice(message)}
  <section class="ref-hero">
    <div class="ref-hero-text"><div class="eyebrow">INVITE FRIENDS</div><h1>Bring your friends.<br><span>Unlock rewards.</span></h1><p>Share your link. A friend counts once they link their Roblox account and finish ${refs.MATCHES_NEEDED} matches with an entry (free matches do not count).</p></div>
    <div class="ref-link-card"><small>YOUR REFERRAL LINK</small><div class="copy-field"><input id="refLink" readonly value="/r/${esc(user.referralCode)}" aria-label="Your referral link"><button class="primary" type="button" data-copy-ref="refLink">Copy link</button></div></div>
  </section>
  <section class="ref-stats"><div><b>${waiting}</b><small>Waiting for Roblox or matches</small></div><div><b>${qualified}</b><small>Qualified friends</small></div></section>
  <section class="panel ref-progress"><div class="panel-head"><div><h3>Your progress</h3><span>Prizes unlock as your friends qualify. Each prize is given once.</span></div><span class="ref-count">${Math.min(qualified,last)} / ${last}</span></div>
    <div class="ref-track" style="--p:${Math.min(100,Math.round(qualified/last*100))}%"><i></i></div>
    <ol class="ref-tiers">${refs.TIERS.map(tier).join('')}</ol></section>
  <section class="panel ref-list"><div class="panel-head"><div><h3>Your friends</h3><span>Only friends who joined with your link are listed.</span></div></div>${referrals.map(row).join('')||'<div class="empty-state"><b>No friends yet.</b><span>Copy your link above and send it to a friend.</span></div>'}</section>
  </main>`});
}

const TX_LABELS={
  match_lock:'Match entry locked',match_prize:'Match prize',match_refund:'Match refund',referral_reward:'Referral reward',
  tournament_prize:'Tournament prize',roblox_unlink:'Roblox unlink fee',admin_adjustment:'Staff adjustment',admin_credit:'Staff credit',
  test_credit:'Old starting balance (no longer given)',test_purchase_credit:'Approved Token request',gift_card_redeem:'Gift card',
  shop_purchase:'Shop purchase',vip_purchase:'VIP membership',tip_sent:'Tip sent',tip_received:'Tip received',
  shop_tool:'Profile tool',shop_gift:'Gift sent',giveaway_prize:'Giveaway prize',decision_reversal:'Prize taken back (result changed)',
  promo_grant:'Legacy Tokens',funded_grant:'Tokens from TokenBlox',staff_grant:'Tokens from staff',payment_cleared:'Purchase final: Tokens now available',purchase_bonus:'Extra Tokens with a purchase',transfer_in:'Transfer received',transfer_out:'Transfer sent',legacy_restore:'Legacy Tokens restored',shop_refund:'Shop refund',shop_gift:'Gift bought',shop_tool:'Profile tool',payment_credit:'Token purchase',gift_card_purchase:'Gift card bought'
};
// Customer words for the Token balance types: they keep whether Tokens are backed by money.
const POOL_TAGS={funded_pending:'Pending · backed',funded:'Available · backed'};
// Transactions whose stored note is internal wording: the player sees the label instead.
const LABEL_OVER_NOTE=new Set(['payment_cleared','purchase_bonus']);
// The player's Tokens by type (display only; balances are never changed here). Bonus Tokens are a
// separate promotional balance and are not part of it (owner decision, October 2026).
function tokenKinds(db,user,hide){
  const fin=require('./finance'),b=fin.poolBalances(db,user.id);
  if(!(b.funded_pending>0||b.promo>0))return '';
  const amt=c=>hide?'••••':esc(money(Math.max(0,c))),usable=fin.legacyUsable(db);
  return `<dl class="token-kinds" aria-label="Your Tokens by type"><div><dt>Available</dt><dd>${amt(b.funded)}</dd><small>Backed by money. Ready to use.</small></div>${b.funded_pending>0?`<div><dt>Pending</dt><dd>${amt(b.funded_pending)}</dd><small>Backed, but not usable yet: they become available once the payment is final.</small></div>`:''}${b.promo>0?`<div><dt>Legacy</dt><dd>${amt(b.promo)}</dd><small>Not backed by money. ${usable?'Usable on TokenBlox only.':'Frozen: they can\'t be used right now.'}</small></div>`:''}<p>Tokens can't be withdrawn. <a href="/terms/money/payments">About Token types</a></p></dl>`;
}
// Payment holds and Tokens owed after a reversed payment, as the player is told about them.
function holdNotice(db,user,hide){
  const f=db.finance||{},pay=require('./payments');
  const holds=(f.holds||[]).filter(h=>h.userId===user.id&&!h.releasedAt);
  const owed=(f.exposures||[]).filter(x=>x.userId===user.id).reduce((a,x)=>a+pay.exposureOpenTokens(x),0);
  if(!holds.length&&!owed)return '';
  const why=[...new Set(holds.map(h=>h.customerText||h.reason))].join('; ');
  return `<div class="notice-bar hold-bar" id="payment-hold" role="status"><b>${holds.length?'PAYMENT HOLD':'TOKENS OWED'}</b><span>${holds.length?esc('Some payment features on your account are on hold: '+why+'.')+' ':''}${owed?esc((hide?'Some Tokens':money(owed))+' are owed for Tokens used from a payment that was reversed.')+' See the <a href="/terms/money/payments">payment terms</a>. ':''}<a href="/support">Contact Support</a> if you have questions.</span></div>`;
}
// Token requests (test credit approved by staff). Used by Shop -> Tokens.
function tokenPurchasePanel(db,user){
  // 1 Token = $1 of real backing: Tokens are only bought through a verified payment provider
  // (or a gift card). Free Token requests are gone; old ones stay listed for the record.
  const requests=(db.tokenPurchaseRequests||[]).filter(x=>x.userId===user.id).slice().reverse().slice(0,6);
  const open=require('./financeAdmin').tokenSalesActive(db),pkgs=require('./payments').forSale(db);
  return `<section class="token-purchase-panel panel" id="tokenPurchase">
      <div class="panel-head"><div><small class="eyebrow">TOKENS</small><h3>Get Tokens</h3></div><span>${open?'1 Token = $1':'Not on sale yet'}</span></div>
      <div class="panel-body"><div class="shop-token-grid" style="--cols:${Math.min(4,Math.max(1,pkgs.length))}">${pkgs.map(p=>`<a class="shop-token" href="/wallet?buy=1&amp;package=${encodeURIComponent(p.id)}">${base.tokenIcon('xl')}<b>${money(p.tokens)}</b><small>$${(p.priceCents/100).toFixed(2)}${require('./payments').packageFeeCents(db,p)?' incl. $'+(require('./payments').packageFeeCents(db,p)/100).toFixed(2)+' fee':''}</small></a>`).join('')||'<p class="muted">No packages are on sale.</p>'}</div>
        <p class="token-purchase-note">${open?'Tokens are added after the payment provider confirms the payment. Tokens can\'t be withdrawn.':'Buying Tokens is not available yet. You can still redeem a gift card below.'}</p>
        <a class="button token-purchase-submit" href="/wallet?buy=1">${open?'Buy Tokens':'See packages'}</a></div>
      ${requests.length?`<details class="token-request-history"><summary>Earlier Token requests (${requests.length})</summary><div>${requests.map(r=>`<span><b>${money(r.amountCents)}</b><small>${esc(String(r.status).toUpperCase())} · ${base.localTime(r.createdAt,'short')}${r.decisionReason?' · '+esc(r.decisionReason):''}</small></span>`).join('')}</div></details>`:''}
    </section>`;
}
// The Wallet pop-up (top bar balance, sidebar Get Tokens, Wallet → Buy Tokens): Buy, Tip and
// Redeem in one dialog, rendered by layout() on every signed-in page. Only cheap lookups here:
// it is built for every page view.
function tokenPopup(db,user){
  // Crypto (NOWPayments, lib/nowpayments.js): for every player while Token sales are on in public
  // mode (NOWPAYMENTS_PUBLIC), and for the owner alone while they are closed in the owner's live
  // test (NOWPAYMENTS_OWNER_TEST). The server enforces the same rules (routes and createOrder).
  const np=require('./nowpayments'),pkgs=require('./payments').forSale(db),open=require('./financeAdmin').tokenSalesActive(db);
  const ownerTest=!open&&np.ownerBypass(db,user),cryptoOk=(ownerTest||(open&&np.allowedFor(db,user)))&&np.availableCoins().length>0;
  const off=open||ownerTest?'':' disabled',cardOff=open?'':' disabled';
  const providers=Object.entries(require('./payments').PROVIDERS).filter(([k,p])=>k!=='nowpayments'&&p.enabled()&&(p.live||process.env.NODE_ENV!=='production'));
  const streamer=Boolean(user.streamerMode?.enabled)&&user.streamerMode?.hideBalance;
  const m=db.settings?.maintenance||{},redeemPaused=Boolean(m.enabled||m.transactions||m.giftCards);
  const vip=shop.isVip(user),tipsPaused=featurePausedView(db,'tips');
  // No card provider is connected (Xsolla and PayDo were removed): Card and other methods show as
  // "Soon" and cannot be chosen. The test provider takes this place only outside production.
  const card=providers[0]||null,kinguin=require('./social').kinguinUrl(db);
  const BRAND={testpay:'Test provider'};
  // After Continue (owner request, October 2026): Card (Soon) and Kinguin stay as they were; the
  // cryptocurrencies are a compact list, each opening NOWPayments' payment page in this tab
  // (POST /wallet/buy → /wallet/orders/:id/pay → NOWPayments). A coin carries NOWPayments' current
  // minimum (data-min, cents, when known) so public/app.js can say at once that the picked package is
  // under it; the server checks again.
  const payStep=`<div class="pay-choose" data-pay-choose hidden><div class="pay-choose-head"><small class="eyebrow">PURCHASE TOKENS</small><h3>Choose payment method</h3></div>
        ${card?`<div class="pay-crypto pay-card" role="group" aria-labelledby="payCardHead"><div class="pay-crypto-head" id="payCardHead"><b>Card</b><small>${esc(BRAND[card[0]]||card[1].label)}${cardOff?' · not available yet':''}</small></div><button class="pay-option${cardOff?' is-off':''}" type="submit" name="provider" value="${esc(card[0])}" data-busy-label="Opening secure payment…"${cardOff?' disabled data-off aria-disabled="true"':''}><span class="pay-option-icon" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="5" width="20" height="14" rx="2"/><path d="M2 10h20M6 15h4"/></svg></span><span class="pay-option-text"><b>Card and other methods</b><small>${cardOff?'Card payments open when Token sales open':'Secure checkout by '+esc(BRAND[card[0]]||card[1].label)}</small></span>${cardOff?'':'<span class="pay-option-arrow" aria-hidden="true">›</span>'}</button></div>`:`<div class="pay-crypto pay-card" role="group" aria-labelledby="payCardHead"><div class="pay-crypto-head" id="payCardHead"><b>Card</b><small>Soon</small></div><button class="pay-option is-off" type="button" disabled data-off aria-disabled="true"><span class="pay-option-icon" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="5" width="20" height="14" rx="2"/><path d="M2 10h20M6 15h4"/></svg></span><span class="pay-option-text"><b>Card and other methods</b><small>Soon</small></span></button></div>`}
        ${cryptoOk?`<div class="pay-crypto pay-coins" role="group" aria-labelledby="payCryptoHead"><div class="pay-crypto-head" id="payCryptoHead"><b>Crypto</b><small>${ownerTest?'NOWPayments · owner live test':'NOWPayments'}</small></div>${np.availableCoins().map(c=>{const min=np.knownMinimum(c.id);return `<button class="pay-option" type="submit" name="provider" value="nowpayments:${esc(c.id)}" data-busy-label="Opening NOWPayments…"${min!==null?` data-min="${min}"`:''}><span class="pay-option-icon pay-coin" aria-hidden="true">${esc(c.symbol)}</span><span class="pay-option-text"><b>${esc(c.label)}</b><small data-network="${esc(c.network)}">${esc(c.network)}</small></span><span class="pay-option-arrow" aria-hidden="true">›</span></button>`;}).join('')}<small class="muted pay-crypto-note">NOWPayments' service and network fees are added on top; you see the exact total before you pay.</small></div>`:''}
        ${kinguin?`<a class="pay-option" href="${esc(kinguin)}" target="_blank" rel="noopener"><span class="pay-option-icon" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 12V8H6a2 2 0 0 1 0-4h12v4"/><path d="M4 6v12a2 2 0 0 0 2 2h14v-4"/><path d="M18 12a2 2 0 0 0 0 4h4v-4z"/></svg></span><span class="pay-option-text"><b>Additional payment options</b><small>Kinguin · TokenBlox gift cards</small></span><span class="pay-option-arrow" aria-hidden="true">›</span></a>`:`<div class="pay-option is-off" aria-disabled="true"><span class="pay-option-icon" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 12V8H6a2 2 0 0 1 0-4h12v4"/><path d="M4 6v12a2 2 0 0 0 2 2h14v-4"/><path d="M18 12a2 2 0 0 0 0 4h4v-4z"/></svg></span><span class="pay-option-text"><b>Additional payment options</b><small>Kinguin · Coming soon</small></span></div>`}
        <button type="button" class="pay-choose-back" data-pay-back>Cancel</button></div>`;
  const buy=`<form method="post" action="/wallet/buy" class="token-pop-buy" data-checkout><p class="token-pop-error" role="alert" hidden></p>
      ${open?'':ownerTest?'<div class="token-pop-closed" role="status"><b>Owner live test</b><span>Token sales are closed to players. Only Crypto (NOWPayments) is open, and only for your account. A real payment is charged.</span></div>':'<div class="token-pop-closed" role="status"><b>Not on sale yet</b><span>Buying Tokens is not available yet. Nothing can be charged until it opens.</span></div>'}
      <div class="token-packs" role="radiogroup" aria-label="Token package">${pkgs.map((p,i)=>`<label class="token-pack"><input type="radio" name="packageId" value="${esc(p.id)}" data-price="${p.priceCents}"${i===0?' checked':''}${off}><span class="token-pack-coin">${base.tokenIcon('large')}</span><span class="token-pack-amount"><b>${esc(money(p.tokens))}</b>${p.bonusTokens?`<small>+ ${esc(money(p.bonusTokens))} extra</small>`:''}</span><span class="token-pack-price">${usd(p.priceCents)}${require('./payments').packageFeeCents(db,p)?`<small>incl. ${usd(require('./payments').packageFeeCents(db,p))} fee</small>`:''}</span></label>`).join('')||'<p class="muted">No packages are on sale.</p>'}</div>
      <input type="hidden" name="kind" value="tokens">
      <label class="check-inline"><input type="checkbox" name="acceptTerms" value="1" required data-required-msg="Accept the payment and wallet terms to continue."${off}><span>I accept the <a href="/terms/money/payments">payment and wallet terms</a>.</span></label>
      <button class="primary big" type="button" data-pay-step${off||(pkgs.length&&((card&&open)||cryptoOk)?'':' disabled')}>${open||cryptoOk?'Continue to secure payment':'Not on sale yet'}</button>
      <small class="token-pop-note">1 Token = $1. The price includes our fee, and any tax is shown before you pay. Tokens arrive once the payment is confirmed and can't be withdrawn.</small>
      ${payStep}
    </form>`;
  const tip=tipsPaused?'<div class="error">Tips are paused for maintenance right now.</div>':!vip?`<div class="vip-required"><span class="vip-crown" aria-hidden="true">♛</span><div><b>VIP membership is required to send tips.</b><small>VIP costs ${money(shop.shopSettings(db).vipCents)} for ${shop.shopSettings(db).vipDays} days and also gives you a gold username.</small></div><a class="button vip small" href="/vip">View perks</a></div>`:`<form method="post" action="/wallet/tip" class="tip-form" id="tipForm" data-confirm-title="Are you sure?" data-confirm-label="Tip"><input type="hidden" name="requestKey" value="${require('crypto').randomBytes(12).toString('hex')}">
          <label class="field"><span>Player</span><input name="username" maxlength="20" placeholder="@username" required autocomplete="off"></label>
          <div class="field"><span>Amount</span><div class="seg">${[50,100,200,500].map((c,i)=>`<label class="seg-opt"><input type="radio" name="amountPreset" value="${c}" ${i===1?'checked':''}><span>${base.tokenIcon('tiny')}${tokenNumber(c)}</span></label>`).join('')}<label class="seg-opt"><input type="radio" name="amountPreset" value="custom"><span>Custom</span></label></div></div>
          <label class="field" id="tipCustom" hidden><span>Custom amount</span><div class="input-with-coin">${base.tokenIcon('small')}<input type="number" name="amountTokens" min="0.5" step="0.01" placeholder="e.g. 3.5"></div></label>
          <small class="muted">Smallest tip ${money(shop.TIP_MIN_CENTS)} · up to ${money(shop.TIP_DAILY_LIMIT_CENTS)} a day.</small>
          <label class="check-inline tip-final"><input type="checkbox" name="acceptFinal" value="1" required data-required-msg="Agree that tips are final before sending."><span>I understand tips are final and can't be refunded.</span></label>
          <button class="primary" type="submit">Send tip</button>
        </form>
        <script nonce="${CSP_MARK}" data-soft>(()=>{const f=document.getElementById('tipForm');if(!f)return;const upd=()=>{const c=f.querySelector('input[name=amountPreset]:checked')?.value;document.getElementById('tipCustom').hidden=c!=='custom';const amt=c==='custom'?Number(f.amountTokens.value||0):Number(c)/100;const who=String(f.username.value||'').replace(/^@/,'');f.dataset.confirm='Send '+(amt||0)+' Token'+(amt===1?'':'s')+' to @'+(who||'player')+'? Tips cannot be undone.'};f.addEventListener('input',upd);f.addEventListener('change',upd);upd()})()</script>`;
  const redeem=redeemPaused?'<div class="error">Gift card redemption is paused for maintenance. Your code will still work later.</div>':`<form method="post" action="/wallet/redeem" class="token-pop-redeem" autocomplete="off"><label class="field"><span>TokenBlox gift card code</span><input name="code" maxlength="40" placeholder="TB-XXXX-XXXX-XXXX" autocapitalize="characters" spellcheck="false" required></label><button class="primary" type="submit">Redeem</button></form><ul class="wallet-redeem-rules"><li>Codes are not case sensitive and dashes are optional.</li><li>Each code works once per account.</li><li>Too many wrong codes pause redeeming for a while.</li></ul>`;
  return `<dialog class="token-pop" id="tokenPop" aria-labelledby="tokenPopTitle"><div class="token-pop-head"><div><h2 id="tokenPopTitle">Wallet</h2><span>${base.tokenIcon('small')}${streamer?'•••• Tokens':esc(money(user.balanceCents||0))}</span></div><button type="button" class="icon-btn token-pop-close" data-close-dialog="tokenPop" aria-label="Close">×</button></div>
    <div class="token-pop-body" data-tabset><div class="token-pop-tabs" role="tablist"><button type="button" role="tab" data-tab="buy" class="active" aria-selected="true">Buy</button><button type="button" role="tab" data-tab="tip" aria-selected="false">Tip</button><button type="button" role="tab" data-tab="redeem" aria-selected="false">Redeem</button></div>
    <div data-tab-panel="buy">${buy}</div><div data-tab-panel="tip" hidden>${tip}</div><div data-tab-panel="redeem" hidden>${redeem}</div></div>
    <div class="token-pop-foot"><a href="/wallet">Wallet & transactions</a><a href="/gift-cards">Gift card store</a></div></dialog>`;
}
const featurePausedView=(db,key)=>require('./store').featurePaused(db,key);
const SHOP_TABS=[['avatars','Avatars','avatar'],['titles','Titles','title'],['borders','Borders','border'],['backgrounds','Backgrounds','background'],['stickers','Stickers',null],['tools','Profile tools',null],['vip','VIP',null],['tokens','Tokens',null]];
// VIP perk: buy an item for another player. A small pop-over under the item.
function giftPop(kind,itemId,name,priceCents){
  return `<details class="gift-pop"><summary class="button ghost small" title="Buy this for another player">Gift</summary><form method="post" action="/shop/gift" data-confirm="Gift ${esc(name)} for ${esc(money(priceCents))}? Gifts cannot be refunded." data-confirm-title="Send a gift?" data-confirm-label="Send gift"><input type="hidden" name="kind" value="${esc(kind)}"><input type="hidden" name="itemId" value="${esc(itemId)}"><input type="hidden" name="priceCents" value="${Number(priceCents)||0}"><label><span>Gift to</span><input name="username" maxlength="20" placeholder="@username" required autocomplete="off"></label><button class="button vip small" type="submit">Send gift</button></form></details>`;
}
const PERK_ICONS={tips:'💸',name:'✨',display:'🎨',report:'⚡',giveaways:'🎁',support:'🛟',matches:'⚔️'};
// Every purchase form gets a one-time request key (a double click or a retry is charged once)
// and, when the player has Real Money available, a choice of wallet.
// Pay with: Tokens (default), Real Money when the player has some, and Bonus Tokens when the
// player has some and this kind of purchase may use them (cosmetics, stickers, tools only, and
// only while the owner allows it). Bonus Tokens are never chosen automatically.
function purchaseExtras(db,user,action=''){
  const cash=require('./economy').cashAvailable(db,user.id),promo=require('./promo'),bonus=promo.balance(db,user.id);
  const cat={buy:'cosmetics',sticker:'stickers',tool:'tools'}[action]||null;
  const block=bonus>0?promo.spendBlock(db,user,cat):'';
  const opts=['<option value="tokens">Pay with Tokens</option>'];
  if(cash>0)opts.push('<option value="cash">Pay with Real Money ($'+(cash/100).toFixed(2)+')</option>');
  if(bonus>0&&cat&&promo.featureOn(db))opts.push('<option value="bonus"'+(block?' disabled':'')+'>Pay with Bonus Tokens ('+(bonus/100).toLocaleString('en-US',{maximumFractionDigits:2})+')'+(block?' · not allowed now':'')+'</option>');
  return '<input type="hidden" name="requestKey" value="'+require('crypto').randomBytes(12).toString('hex')+'">'+(opts.length>1?'<select name="payWith" aria-label="Pay with" class="pay-with" data-native>'+opts.join('')+'</select>':'');
}
function purchaseForms(html,db,user){
  return html.replace(/(<form method="post" action="\/shop\/(buy|sticker|tool|gift|vip)"[^>]*>)/g,(m,tag,action)=>m+purchaseExtras(db,user,action));
}
// The look a player gets with an item: their card with background, avatar, border, name and
// title, for the purchase preview (now → with the item).
function buyLook(user,over={}){
  const c={...(user.profileCosmetics||{}),...over},u={...user,profileCosmetics:c},bg=c.background&&c.background!=='none'?shop.backgroundCss(c.background):'';
  return `<div class="buy-look${bg?' has-bg':''}">${bg?`<span class="pf-bg-layer ${shop.backgroundFx(c.background)}" style="background:${esc(bg)}" aria-hidden="true"></span>`:''}${avatar(u,'xl')}<b class="${vipClass(u).trim()}">${esc(user.displayName||user.username)}</b>${shop.titleHtml(c.title||'newbie',profileTitle(u))}</div>`;
}
// Shop purchase preview (public/app.js fills it from the item card): how the player's card looks
// now and with the item, for me or as a gift (VIP), the price and what is left, and a no-refund
// tick box. Without JavaScript the item's own form buys directly, as before.
function buyPopup(db,user,balance){
  const vip=shop.isVip(user),cash=require('./economy').cashAvailable(db,user.id),hide=Boolean(user.streamerMode?.enabled&&user.streamerMode?.hideBalance);
  return `<dialog class="token-pop buy-pop" id="buyPop" aria-labelledby="buyPopTitle"><form class="buy-pop-form" method="post" action="/shop/buy" data-balance="${Number(balance)||0}" data-cash="${cash>0?1:0}" data-hide="${hide?1:0}"><input type="hidden" name="type" value=""><input type="hidden" name="itemId" value=""><input type="hidden" name="stickerId" value=""><input type="hidden" name="kind" value=""><input type="hidden" name="priceCents" value="">
    <div class="token-pop-head"><div><small class="eyebrow">CONFIRM PURCHASE</small><h2 id="buyPopTitle">Item</h2><em class="buy-pop-rarity"></em></div><button type="button" class="icon-btn token-pop-close" data-close-dialog="buyPop" aria-label="Close">×</button></div>
    <div class="token-pop-body">
      <div class="buy-pop-stage"><figure class="buy-pop-now"><figcaption>Now</figcaption>${buyLook(user)}</figure><span class="buy-pop-arrow" aria-hidden="true">→</span><figure class="buy-pop-after"><figcaption>With this item</figcaption><div data-after></div></figure></div>
      <div class="token-pop-for buy-pop-for" role="radiogroup" aria-label="Who is it for"><label class="seg-opt"><input type="radio" name="buyFor" value="me" checked><span>For me</span></label><label class="seg-opt${vip?'':' locked'}" title="${vip?'Send it to another player':'Gifting is a VIP perk'}"><input type="radio" name="buyFor" value="gift"${vip?'':' disabled'}><span>Gift a friend${vip?'':' · VIP'}</span></label></div>
      <label class="field buy-pop-gift" hidden><span>Friend's username</span><input name="username" maxlength="20" placeholder="@username" autocomplete="off" spellcheck="false" data-required-msg="Type the username of the player you are gifting."></label>
      ${purchaseExtras(db,user)}
      <dl class="buy-pop-sum"><div><dt>Price</dt><dd data-price></dd></div><div><dt>Your Tokens</dt><dd>${base.tokenIcon('tiny')}${hide?'••••':tokenNumber(balance)}</dd></div><div><dt>Tokens left</dt><dd data-left></dd></div></dl>
      <p class="buy-pop-short" hidden><span>You don't have enough Tokens for this.</span><button type="button" class="button secondary small" data-open-dialog="tokenPop">Get Tokens</button></p>
      <label class="check-inline buy-pop-terms"><input type="checkbox" name="ackNoRefund" value="1" required data-required-msg="Tick this to confirm that shop purchases can't be refunded."><span>I understand this item is cosmetic and the purchase can't be refunded. <a href="/terms" target="_blank" rel="noopener">Terms of Service</a></span></label>
      <button class="button primary big buy-pop-go" type="submit">Buy</button>
    </div></form></dialog>`;
}
function vipPage(db,user,message=''){
  const s=shop.shopSettings(db),vip=shop.isVip(user),paused=featurePausedView(db,'shop');
  const perks=shop.vipPerks(db);
  return purchaseForms(base.layout({title:'VIP perks',user,active:'shop',body:`<main class="app-shell vip-page">${notice(message)}
    <section class="vip-hero"><span class="vip-crown big" aria-hidden="true">♛</span><div><small class="eyebrow">TOKENBLOX VIP</small><h1>VIP perks</h1><p>${vip?`You are VIP until <b>${base.localTime(user.vipUntil,'datetime')}</b>. Every perk below is on.`:`${money(s.vipCents)} for ${s.vipDays} days. It renews only if you turn renewal on.`}</p></div>
      <div class="vip-hero-buy">${paused?'<span class="muted">The shop is paused for maintenance.</span>':`<form method="post" action="/shop/vip" data-confirm="${vip?'Add another '+s.vipDays+' days of VIP':'Buy VIP for '+s.vipDays+' days'} for ${esc(money(s.vipCents))}?" data-confirm-title="Get VIP?" data-confirm-label="${vip?'Extend VIP':'Buy VIP'}"><input type="hidden" name="priceCents" value="${s.vipCents}"><button class="button vip big" type="submit">${vip?'Extend · +'+s.vipDays+' days':'Get VIP · '+tokenNumber(s.vipCents)+' Tokens'}</button></form>${user.vipSubscription?.autoRenew?`<form method="post" action="/shop/vip/autorenew"><input type="hidden" name="on" value="0"><button class="button ghost small" type="submit">Automatic renewal is on · turn off</button></form>`:vip?`<form method="post" action="/shop/vip/autorenew" data-confirm="Each time your VIP ends, another ${s.vipDays} days are bought for ${esc(money(s.vipCents))} from your wallet. You can turn this off any time." data-confirm-title="Turn on automatic renewal?" data-confirm-label="Turn on"><input type="hidden" name="on" value="1"><button class="button ghost small" type="submit">Turn on automatic renewal</button></form>`:''}`}</div></section>
    <section class="vip-perks-grid">${perks.map(([k,title,text])=>`<article class="vip-perk${vip?' on':''}"><span class="vip-perk-icon" aria-hidden="true">${PERK_ICONS[k]||'★'}</span><div><b>${esc(title)}</b><p>${esc(text)}</p></div>${vip?'<em class="vip-perk-on">On</em>':''}</article>`).join('')}</section>
    <section class="panel vip-preview"><div class="panel-head"><div><h3>How your name looks</h3><span>Pick a style in Settings once you are VIP.</span></div></div><div class="vip-name-row">${shop.VIP_NAME_STYLES.map(([k,label])=>`<span class="vip-name-sample"><b class="vip-name vip-style-${k}">${esc(user.displayName||user.username)}</b><small>${esc(label)}</small></span>`).join('')}</div></section>
    <p class="shop-note">VIP is cosmetic and convenience only: it never changes match results. See the <a href="/terms">Terms of Service</a>.</p>
  </main>`}),db,user);
}
function giveawaysPage(db,user,message=''){
  const G=require('./giveaways'),gs=require('./giftshop'),roles=require('./roles'),staff=roles.can(db,user,'giveaways'),owner=roles.isOwner(user),vip=shop.isVip(user);
  const list=(db.giveaways||[]).filter(g=>!g.deletedAt).slice().sort((a,b)=>(a.status==='open'?0:1)-(b.status==='open'?0:1)||Date.parse(b.createdAt||0)-Date.parse(a.createdAt||0));
  const open=list.filter(g=>g.status==='open'),past=list.filter(g=>g.status!=='open').slice(0,12);
  const name=(uid)=>'@'+(db.users.find(u=>u.id===uid)?.username||'player');
  const holdDays=require('./financeAdmin').settings(db).winnerHoldDays;
  const prizeLine=(g)=>{const t=G.typeOf(g);
    if(t==='cash')return `<div class="gw-prize"><span class="gw-usd">$</span><b>${esc((g.prizeCents/100).toFixed(2))}</b><small>${g.winnerCount>1?'each, '+g.winnerCount+' winners':'1 winner'}</small></div>`;
    if(t==='giftcard')return `<div class="gw-prize gw-prize-gift"><span class="gw-card-ico" aria-hidden="true">🎁</span><b>${esc(G.prizeText(g))}</b><small>$${esc((g.prizeCents/100).toFixed(2))} value${g.winnerCount>1?' each, '+g.winnerCount+' winners':''}</small></div>`;
    return `<div class="gw-prize">${base.tokenIcon('small')}<b>${tokenNumber(g.prizeCents)}</b><small>${t==='bonus'?'Bonus Tokens · ':''}${g.winnerCount>1?'each, '+g.winnerCount+' winners':'1 winner'}</small></div>`;};
  const conditions=(g)=>{const t=G.typeOf(g);
    if(t==='cash')return `<p class="gw-cond">Real Money goes to your wallet and stays on hold for ${esc(holdDays)} days like other winnings. Only in countries where Real-Money giveaways are offered.</p>`;
    if(t==='giftcard'){const card=gs.cardById(db,g.giftCardId);return `<p class="gw-cond">Gift card code${(g.cardsPerWinner||1)>1?'s':''} in My gift cards (never shown in Discord).${card?' Works in: '+esc(gs.whereLabel(db,card))+'.':''}</p>`;}
    if(t==='bonus')return '<p class="gw-cond">Bonus Tokens are promotional: they cannot be withdrawn or cashed out, and they can only be spent where TokenBlox allows it.</p>';
    return '';};
  // The published details of each giveaway (owner request, October 2026): prize, eligibility,
  // entry, dates, draw, announcement, contact, the 7-day reply deadline and what happens next.
  const details=(g)=>{const t=G.typeOf(g),card=t==='giftcard'?gs.cardById(db,g.giftCardId):null;
    const prize=G.PRIZE_LABEL[t]+': '+(t==='cash'?'$'+(g.prizeCents/100).toFixed(2):G.prizeText(g))+' for each of '+g.winnerCount+' winner'+(g.winnerCount===1?'':'s');
    const where=t==='cash'?'Only players whose country of residence allows Real-Money giveaways.':card?'The card works in: '+gs.whereLabel(db,card)+'; the supplier\'s and issuer\'s own terms apply.':'';
    const rows=[['Prize',prize],['Who can enter','Players aged 18 or older whose account is not restricted, suspended or banned'+(g.vipOnly?' and an active VIP membership':'')+'. Staff cannot enter. '+where],['How to enter','Press Enter on this page or the button on the Discord announcement. One entry per person.'],['Opens and closes',base.localTime(g.createdAt,'datetime')+' to '+base.localTime(g.endsAt,'datetime')+(g.status==='ended'&&g.endedAt?' (ended '+base.localTime(g.endedAt,'datetime')+')':'')],['How winners are picked','A fair random draw (cryptographic shuffle) among entrants who still qualify when it ends. '+G.drawRuleText(g)],['Announcement and contact','Winners are drawn and announced when the giveaway ends, here and in Discord, and told by a TokenBlox notification.'],['Delivery','The prize is added to the winner\'s account automatically; there is nothing to claim.'],['If a prize cannot be delivered','If TokenBlox needs something from the winner to deliver it, the winner has 7 days from the draw to answer through Support. Without an answer the prize is cancelled and goes back; no replacement winner is drawn. A problem on TokenBlox\'s side never cancels a prize.']];
    return `<details class="gw-details"><summary>Giveaway details</summary><dl>${rows.map(([k,v])=>`<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join('')}</dl></details>`;};
  const card=(g)=>{
    const t=G.typeOf(g),entered=g.entrantIds.includes(user.id),problem=G.canEnter(user,g);
    const enter=g.status!=='open'?'':entered?'<span class="gw-entered">✓ You are entered</span>':problem?(problem.includes('VIP')?`<a class="button vip small" href="/vip">VIP only · View perks</a>`:`<span class="muted">${esc(problem)}</span>`):`<form method="post" action="/giveaways/${esc(g.id)}/enter"><button class="primary" type="submit">Enter giveaway</button></form>`;
    const unpaidTool=staff&&t==='tokens'&&(g.unpaidWinnerIds||[]).some(uid=>!(g.latePaidIds||[]).includes(uid))?`<div class="gw-staff"><form method="post" action="/admin/giveaways/${esc(g.id)}/pay-unpaid" data-confirm="Pay the unpaid winners from business funds (owner only)?"><button class="primary small" type="submit">Fund and pay unpaid winners</button></form></div>`:'';
    const staffTools=unpaidTool+(staff&&g.status==='open'?`<div class="gw-staff"><form method="post" action="/admin/giveaways/${esc(g.id)}/draw" data-confirm="Draw the winners now and deliver the prize?" data-confirm-tone="danger"><button class="secondary small" type="submit">Draw now</button></form><form method="post" action="/admin/giveaways/${esc(g.id)}/cancel" data-confirm="Cancel this giveaway? Nobody wins and the prize goes back." data-confirm-tone="danger" data-confirm-title="Cancel the giveaway?"><button class="danger small" type="submit">Cancel</button></form></div>`:staff&&roles.can(db,user,'delete_content')?`<div class="gw-staff"><form method="post" action="/admin/giveaways/${esc(g.id)}/delete" data-confirm="Delete this giveaway from the list? Prizes already delivered stay delivered." data-confirm-tone="danger" data-confirm-title="Delete the giveaway?"><button class="danger-outline small" type="submit">Delete</button></form></div>`:'');
    return `<article class="gw-card ${esc(g.status)}${g.vipOnly?' vip-only':''}" id="${esc(g.id)}"><div class="gw-top">${g.vipOnly?'<em class="vip-badge">VIP</em>':'<em class="gw-all">Everyone</em>'}<em class="gw-type gw-type-${esc(t)}">${esc(G.PRIZE_LABEL[t])}</em><span class="gw-state">${g.status==='open'?'Ends in '+base.countdown(g.endsAt,'now'):g.status==='ended'?'Ended '+base.localTime(g.endedAt,'short'):'Cancelled'}</span></div><h3>${esc(g.title)}</h3>${g.description?`<p class="gw-desc">${esc(g.description)}</p>`:''}${prizeLine(g)}${conditions(g)}${g.status==='open'?`<p class="gw-cond gw-draw-rule">${esc(G.drawRuleText(g))}</p>`:''}${details(g)}<p class="gw-meta">${g.entrantIds.length} entr${g.entrantIds.length===1?'y':'ies'}${g.status==='ended'?' · Winner'+(g.winnerIds.length===1?'':'s')+': '+(g.winnerIds.map(name).join(', ')||'nobody entered'):''}</p>${enter}${staffTools}</article>`;
  };
  const types=G.prizeTypes(db),saved=G.savedSwitches(db);
  const allowed=G.PRIZE_TYPES.filter(t=>types[t]&&(t==='tokens'||owner)&&(t!=='bonus'||require('./promo').featureOn(db)));
  const cards=gs.visible(db).filter(c=>c.regionConfirmedAt).map(c=>({c,free:gs.freeCodes(c).length})).filter(x=>x.free>0);
  const opt=(t)=>`<option value="${t}">${esc(G.PRIZE_LABEL[t])}</option>`;
  const createForm=staff&&allowed.length?`<form class="panel gw-create" method="post" action="/admin/giveaways" data-gw-create><div class="panel-head"><div><h3>Start a giveaway</h3><span>The prize is secured before it opens. Winners are drawn fairly at random when it ends.</span></div></div><div class="gw-create-grid"><label><span>Title</span><input name="title" maxlength="60" required placeholder="Weekend VIP drop"></label><label><span>Prize type</span><select name="prizeType" data-gw-type>${allowed.map(opt).join('')}</select></label><label data-prize-field="tokens bonus"><span>Prize per winner (Tokens)</span><input type="number" name="prizeTokens" min="0.5" step="0.5" value="5" data-gw-amount></label><label data-prize-field="cash" hidden><span>Prize per winner (USD)</span><input type="number" name="prizeUsd" min="1" step="0.01" value="5" data-gw-amount></label><label data-prize-field="giftcard" hidden><span>Gift card</span><select name="giftCardId" data-gw-card>${cards.map(({c,free})=>`<option value="${esc(c.id)}" data-price="${c.priceCents}" data-free="${free}">${esc(c.name)} · $${esc((c.priceCents/100).toFixed(2))} · ${free} free</option>`).join('')||'<option value="">No gift card has free codes</option>'}</select></label><label data-prize-field="giftcard" hidden><span>Cards per winner</span><select name="cardsPerWinner" data-gw-per>${[1,2,3,4,5].map(n=>`<option value="${n}">${n}</option>`).join('')}</select></label><label><span>Winners</span><select name="winners" data-gw-winners>${[1,2,3,5,10].map(n=>`<option value="${n}">${n}</option>`).join('')}</select></label><label><span>Runs for</span><select name="minutes">${[[30,'30 minutes'],[60,'1 hour'],[180,'3 hours'],[720,'12 hours'],[1440,'1 day'],[4320,'3 days'],[10080,'7 days']].map(([v,l])=>`<option value="${v}"${v===1440?' selected':''}>${l}</option>`).join('')}</select></label><label><span>Who can enter</span><select name="vipOnly"><option value="1">VIP members only</option><option value="0">Everyone</option></select></label><label class="gw-desc-field"><span>Description (optional)</span><textarea name="description" maxlength="300" rows="2" placeholder="Shown on TokenBlox and in the Discord announcement"></textarea></label><label class="gw-desc-field"><span>Reason (staff only, kept in the audit log)</span><input name="reason" minlength="5" maxlength="300" required placeholder="Why this giveaway is run"></label></div><p class="gw-total" data-gw-total></p><p class="muted">Needs a fresh <a href="/admin/finance/two-step">two-step code</a>.</p><button class="primary" type="submit">Start giveaway</button></form>
  <script nonce="${CSP_MARK}" data-soft>(()=>{const f=document.querySelector('[data-gw-create]');if(!f)return;const type=f.querySelector('[data-gw-type]'),total=f.querySelector('[data-gw-total]');const upd=()=>{const t=type.value;f.querySelectorAll('[data-prize-field]').forEach(el=>{const on=el.dataset.prizeField.split(' ').includes(t);el.hidden=!on;el.querySelectorAll('input,select').forEach(i=>i.disabled=!on)});const w=Number(f.querySelector('[data-gw-winners]').value)||1;let txt='';if(t==='giftcard'){const o=f.querySelector('[data-gw-card]').selectedOptions[0],per=Number(f.querySelector('[data-gw-per]').value)||1,need=w*per;txt=o&&o.value?'Total: '+need+' card'+(need>1?'s':'')+' ($'+((Number(o.dataset.price)||0)*need/100).toFixed(2)+' value) reserved from stock'+(need>Number(o.dataset.free)?' · not enough free codes':''):'Add codes to a gift card first.'}else{const a=[...f.querySelectorAll('[data-gw-amount]')].find(i=>!i.disabled),v=Number(a&&a.value)||0;txt='Total prize commitment: '+(t==='cash'?'$'+(v*w).toFixed(2)+' set aside from business funds':(v*w)+(t==='bonus'?' Bonus Tokens (promotional)':' Tokens set aside'))}total.textContent=txt};f.addEventListener('change',upd);f.addEventListener('input',upd);upd()})();</script>`:'';
  const switches=owner?`<form class="panel gw-switches" method="post" action="/admin/giveaways/prize-types" id="gw-prize-types"><div class="panel-head"><div><h3>Prize types</h3><span>Owner only. When a type is off, nobody can start a new giveaway with it; running giveaways are not affected.</span></div></div><div class="gw-switch-grid">${G.PRIZE_TYPES.map(t=>{const locked=t==='cash'&&!require('./financeAdmin').realMoneyActive(db)?'Needs real money switched on':t==='bonus'&&!G.bonusReady()?'Arrives with Bonus Tokens':'';return `<label class="toggle-row"><span><b>${esc(G.PRIZE_LABEL[t])} giveaways</b><small>${locked?esc(locked):t==='tokens'?'Staff use their funded budget; you use business funds.':'Owner only.'}</small></span><input type="checkbox" name="${t}" value="1" ${saved[t]&&!locked?'checked':''} ${locked?'disabled':''}></label>`}).join('')}</div><button class="primary" type="submit">Save prize types</button></form>`:'';
  const prizes=owner?gs.giveawayDeliveries(db).slice().reverse().slice(0,30):[];
  const prizePanel=prizes.length?`<section class="panel" id="gw-prizes"><div class="panel-head"><div><h3>Gift card prizes</h3><span>Codes are never shown here. If a winner cannot use their card, swap it before they reveal it, or record what you sent them by hand.</span></div></div><div class="table-wrap"><table class="sec-table"><thead><tr><th>Winner</th><th>Card</th><th>Status</th><th></th></tr></thead><tbody>${prizes.map(d=>{const code=gs.cardById(db,d.cardId)?.codes.find(c=>c.id===d.codeId);const status=d.manualAt?'Fulfilled by hand: '+esc(d.manualNote||''):d.revealedAt?'Revealed '+base.localTime(d.revealedAt,'short'):'Waiting for the winner to reveal';return `<tr><td>${esc(name(d.userId))}</td><td>${esc(d.name)} <code>••••${esc(code?.last4||'')}</code></td><td>${status}</td><td>${d.revealedAt||d.manualAt?'':`<form method="post" action="/admin/giveaways/prizes/${esc(d.id)}/swap" data-confirm="Give the winner another ${esc(d.name)} code? The old code goes back to stock."><button class="secondary small" type="submit">Swap code</button></form><form method="post" action="/admin/giveaways/prizes/${esc(d.id)}/manual" class="gw-manual"><input name="note" maxlength="300" placeholder="What you sent them" required><button class="ghost small" type="submit">Fulfilled by hand</button></form>`}</td></tr>`}).join('')}</tbody></table></div></section>`:'';
  return base.layout({title:'Giveaways',user,active:'giveaways',body:`<main class="app-shell gw-page">${notice(message)}
    <section class="page-head"><div><div class="eyebrow">WIN PRIZES</div><h1>Giveaways</h1><p class="muted">Enter for a chance to win Tokens, gift cards and more. ${vip?'As a VIP you can enter VIP giveaways too.':'Most giveaways are a <a href="/vip">VIP perk</a>.'}</p></div></section>
    ${createForm}${switches}
    <section class="gw-grid">${open.map(card).join('')||'<section class="panel empty-state"><b>No giveaways right now</b><span>You get a notification when a new one starts.</span></section>'}</section>
    ${past.length?`<h2 class="gw-past-title">Recent giveaways</h2><section class="gw-grid past">${past.map(card).join('')}</section>`:''}
    <section class="panel gw-rules" id="giveaway-rules"><div class="panel-head"><div><h3>Giveaway rules</h3><span>These apply to every giveaway; each giveaway's own details are on its card.</span></div></div><ul class="gw-rule-list">
      <li>Entering a giveaway never costs Tokens or money. Some giveaways are only for VIP members, and VIP is bought with Tokens.</li>
      <li>You must be 18 or older, have an account that is not restricted, suspended or banned, and meet the giveaway's own conditions (for example VIP). Staff cannot enter. Real-Money giveaways are only open where your country of residence allows them, and gift cards work only where their card says.</li>
      <li>One entry per person. Several accounts, shared accounts or entries made to get around these rules are removed, and a prize won that way is reversed.</li>
      <li>Winners are picked by a fair random draw among the entrants who still qualify when the giveaway ends, and announced on this page and in Discord. Winners are told by a TokenBlox notification.</li>
      <li>Prizes are delivered to the winner's account automatically: Tokens to the wallet, Real Money to the Real Money balance (held for ${esc(holdDays)} days like other winnings), gift cards to My gift cards; other prizes as each giveaway describes. Tokens cannot be withdrawn.</li>
      <li>If TokenBlox needs something from a winner to deliver a prize, the winner has 7 days from the draw to answer through Support. Without an answer the prize is cancelled and returns to TokenBlox; no replacement winner is drawn. A problem on TokenBlox's side never cancels a prize.</li>
      <li>If a giveaway is cancelled before it ends, nobody wins and the prize returns to TokenBlox. Do not enter where the law where you live does not allow it.</li>
    </ul></section>
    ${prizePanel}
  </main>`});
}
function shopItemPreview(user,item){
  if(item.type==='avatar')return `<span class="avatar xl has-art avatar-border-none">${shop.avatarArt(item.id)}</span>`;
  if(item.type==='border'){const pv={...user,profileCosmetics:{...(user.profileCosmetics||{}),border:item.id}};return avatar(pv,'xl');}
  if(item.type==='background')return `<span class="bg-preview ${shop.backgroundFx(item.id)}" style="background:${esc(shop.backgroundCss(item.id))}"><span>${esc(item.name)}</span></span>`;
  return `<span class="shop-title-plate rarity-${item.rarity}">${shop.titleHtml(item.id)}</span>`;
}
function shopPage(db,user,tabKey='avatars',message=''){
  const tab=SHOP_TABS.some(([k])=>k===tabKey)?tabKey:'avatars',type=(SHOP_TABS.find(([k])=>k===tab)||[])[2];
  const paused=featurePausedView(db,'shop'),vip=shop.isVip(user),balance=balanceOf(db,user.id),settings=shop.shopSettings(db);
  const nowMs=Date.now(),lineup=shop.lineup(nowMs,db),featured=lineup.featured,canManage=require('./roles').can(db,user,'shop');
  const buyData=(kind,id,name,rarity,price)=>` data-buy-card data-buy-kind="${esc(kind)}" data-buy-id="${esc(id)}" data-buy-name="${esc(name)}" data-buy-rc="${esc(rarity)}" data-buy-rarity="${esc(shop.RARITIES[rarity].name+' '+kind)}" data-buy-price="${price.priceCents}"${price.featured?` data-buy-full="${price.fullCents}"`:''}`;
  const card=(item)=>{const owned=shop.owns(user,item),price=shop.priceFor(item,nowMs,db);return `<article class="shop-item rarity-${item.rarity} ${shop.fxClass(item.type,item.id)} ${owned?'owned':''} ${price.featured?'featured':''}"${owned?'':buyData(item.type,item.id,item.name,item.rarity,price)}>${owned?'':`<template class="buy-after">${buyLook(user,{[item.type]:item.id})}</template>`}${price.featured?'<span class="shop-flag">-'+price.percent+'% TODAY</span>':''}<div class="shop-preview">${shopItemPreview(user,item)}</div><b>${esc(item.name)}</b><span class="shop-rarity">${esc(shop.RARITIES[item.rarity].name)} ${esc(item.type)}</span><div class="shop-buy">${owned?`<a class="button ghost small" href="/profile?customize=1">Owned · Equip</a>`:paused?'<span class="muted">Shop paused</span>':`<form method="post" action="/shop/buy" data-buy-preview><input type="hidden" name="type" value="${item.type}"><input type="hidden" name="itemId" value="${esc(item.id)}"><input type="hidden" name="priceCents" value="${price.priceCents}"><button class="button primary small" type="submit"${balance<price.priceCents?' title="Not enough Tokens"':''}>${base.tokenIcon('tiny')}${tokenNumber(price.priceCents)}${price.featured?' <s>'+tokenNumber(price.fullCents)+'</s>':''}</button></form>`}${vip&&!paused?giftPop(item.type,item.id,item.name,price.priceCents):''}</div></article>`};
  const grid=type?`${type==='background'?'<p class="shop-tab-intro">Backgrounds show behind your player card and at the top of your profile. Buy once, switch any time in Customize Profile.</p>':''}${(()=>{const list=(lineup.byType[type]||[]).map(x=>shop.findItem(type,x.id)).filter(Boolean);return `${list.length?`<section class="shop-grid">${list.map(card).join('')}</section>`:'<div class="panel shop-empty"><b>Nothing here today</b><span>Come back after the next shop reset.</span></div>'}`})()}`:'';
  const vipPanel=`<section class="panel shop-vip"><div class="shop-vip-main"><span class="vip-crown big" aria-hidden="true">♛</span><div><small class="eyebrow">MEMBERSHIP</small><h2>TokenBlox VIP</h2><p>${vip?'Active until <b>'+base.localTime(user.vipUntil,'datetime')+'</b>.':'Not active.'} VIP never renews by itself.</p></div><div class="shop-vip-price"><b>${base.tokenIcon('small')}${tokenNumber(settings.vipCents)}</b><small>per ${settings.vipDays} days</small></div></div><ul class="shop-vip-perks">${shop.vipPerks(db).map(([k,title,text])=>`<li><b${k==='name'?' class="vip-name vip-style-'+shop.vipNameStyle(user)+'"':''}>${esc(title)}</b><span>${esc(text)}</span></li>`).join('')}</ul><div class="shop-vip-actions"><a class="button secondary big" href="/vip">View perks</a>${paused?'<div class="error">The shop is paused for maintenance.</div>':`<form method="post" action="/shop/vip" data-confirm="${vip?'Add another '+settings.vipDays+' days of VIP':'Buy VIP for '+settings.vipDays+' days'} for ${esc(money(settings.vipCents))}?" data-confirm-title="Get VIP?" data-confirm-label="${vip?'Extend VIP':'Buy VIP'}"><input type="hidden" name="priceCents" value="${settings.vipCents}"><button class="button vip big" type="submit">${vip?'Extend VIP · +'+settings.vipDays+' days':'Get VIP'}</button></form>`}</div></section>`;
  const stickerCard=(x)=>{const owned=shop.ownsSticker(user,x.id),spPrice=shop.priceFor({...x,type:'sticker'},nowMs,db),sp=spPrice.priceCents;return `<article class="shop-item sticker-item rarity-${x.rarity} ${owned?'owned':''}"${owned?'':buyData('sticker',x.id,x.name+' sticker',x.rarity,spPrice)}>${owned?'':`<template class="buy-after"><div class="buy-look sticker-look">${x.art()}</div></template>`}<div class="shop-preview sticker-preview">${x.art()}</div><b>${esc(x.name)}</b><span class="shop-rarity">${esc(shop.RARITIES[x.rarity].name)} sticker</span><div class="shop-buy">${owned?'<span class="button ghost small" title="Send it from the sticker button next to Send in match chat">Owned · use in match chat</span>':paused?'<span class="muted">Shop paused</span>':`<form method="post" action="/shop/sticker" data-buy-preview><input type="hidden" name="stickerId" value="${esc(x.id)}"><input type="hidden" name="priceCents" value="${sp}"><button class="button primary small" type="submit">${base.tokenIcon('tiny')}${tokenNumber(sp)}</button></form>`}${vip&&!paused?giftPop('sticker',x.id,x.name+' sticker',sp):''}</div></article>`};
  const stickersPanel=`<p class="shop-tab-intro">Stickers can only be used in <b>match chat</b>: press the sticker button next to Send. Buy once, use as often as you like.</p><section class="shop-grid">${(lineup.byType.sticker||[]).map(x=>shop.STICKERS.find(st=>st.id===x.id)).filter(Boolean).map(stickerCard).join('')}</section>`;
  const linked=Boolean(user.connections?.roblox?.connected);
  const wait=shop.resetWaitMs(db,user);
  const toolCard=(tool)=>{
    const price=settings[tool.priceKey],danger=tool.id!=='streak_shield';
    let action;
    if(paused)action='<span class="muted">Shop paused</span>';
    else if(tool.id==='unlink_game')action=linked?`<form method="post" action="/connections/roblox/remove" data-confirm="Unlink your Roblox account (${esc(user.connections.roblox.username||'')}) for ${esc(money(price))}? You can link a new one after 24 hours." data-confirm-tone="danger" data-confirm-title="Unlink your game account?"><input type="hidden" name="from" value="shop"><button class="danger small" type="submit">${base.tokenIcon('tiny')}${tokenNumber(price)} · Unlink</button></form>`:'<span class="muted">No game account linked</span>';
    else if(tool.id==='streak_shield'){const held=Number(user.streakShields||0);action=held>=settings.streakShieldMax?`<span class="muted">You hold the maximum (${held})</span>`:`<form method="post" action="/shop/tool" data-confirm="Buy a Streak Shield for ${esc(money(price))}? It is used up the next time you lose while on a win streak." data-confirm-title="Buy a Streak Shield?" data-confirm-label="Buy"><input type="hidden" name="tool" value="${tool.id}"><input type="hidden" name="priceCents" value="${price}"><button class="button primary small" type="submit">${base.tokenIcon('tiny')}${tokenNumber(price)}</button></form>`;}
    else action=wait>0?`<span class="muted">Next reset in ${Math.ceil(wait/86400000)} day${Math.ceil(wait/86400000)===1?'':'s'}</span>`:`<form method="post" action="/shop/tool" data-confirm="${esc(tool.text)} This cannot be undone. Your match history and rank rating stay." data-confirm-tone="${danger?'danger':''}" data-confirm-title="${esc(tool.name)}?"><input type="hidden" name="tool" value="${tool.id}"><input type="hidden" name="priceCents" value="${price}"><button class="${danger?'danger':'primary'} small" type="submit">${base.tokenIcon('tiny')}${tokenNumber(price)} · ${esc(tool.name)}</button></form>`;
    const extra=tool.id==='streak_shield'?`<small class="tool-note">You hold ${Number(user.streakShields||0)} of ${settings.streakShieldMax}.</small>`:tool.id==='unlink_game'?'':`<small class="tool-note">One reset every ${settings.resetCooldownDays} days.</small>`;
    return `<article class="tool-card tool-${tool.id}"><div><b>${esc(tool.name)}</b><p>${esc(tool.text)}</p>${extra}</div><div class="tool-buy">${action}</div></article>`;
  };
  const toolsPanel=`<p class="shop-tab-intro">Paid changes to your match profile. Resets never delete your match history and never change your rank rating.</p><section class="tool-grid">${shop.TOOLS.map(toolCard).join('')}</section>`;
  const tokensPanel=`${tokenPurchasePanel(db,user)}<section class="panel shop-redeem"><div class="panel-head"><div><small class="eyebrow">GIFT CARD</small><h3>Redeem a code</h3></div></div><form method="post" action="/wallet/redeem" class="shop-redeem-row" autocomplete="off"><input name="code" maxlength="40" placeholder="Enter your code" autocapitalize="characters" spellcheck="false" required aria-label="Gift card code"><button class="primary" type="submit">Redeem</button></form></section>`;
  return purchaseForms(base.layout({title:'Shop',user,active:'shop',body:`<main class="app-shell shop-page">${notice(message)}
    <header class="shop-head"><div class="shop-title"><span class="shop-icon" aria-hidden="true">🛒</span><div><small class="eyebrow">PURCHASE COSMETICS</small><h1>Shop</h1></div></div><div class="shop-reset">${canManage?'<a class="button secondary small shop-manage" href="/admin/shop">⚙ Shop settings</a>':''}<small>NEW SHOP IN</small><div class="shop-timer" data-reset="${new Date(lineup.endMs).toISOString()}" data-now="${Date.now()}" title="Resets at ${esc(lineup.settings.resetTime)} ${esc(lineup.settings.timezone)} time"><span><b data-t="h">00</b><small>HRS</small></span><i>:</i><span><b data-t="m">00</b><small>MIN</small></span><i>:</i><span><b data-t="s">00</b><small>SEC</small></span></div></div></header>
    <nav class="shop-tabs" aria-label="Shop sections">${SHOP_TABS.map(([k,label])=>`<a class="${tab===k?'active':''}" href="/shop?tab=${k}"${tab===k?' aria-current="page"':''}>${label}</a>`).join('')}</nav>
    <section class="shop-banners"><a class="shop-banner featured" href="/shop?tab=${({avatar:'avatars',title:'titles',border:'borders',background:'backgrounds'})[featured[0]?.type]||'avatars'}"><span class="shop-banner-art">${shop.avatarArt(featured.find(x=>x.type==='avatar')?.id||'blox_classic')}</span><div><b>Featured today</b><small>${featured.length?featured.map(x=>esc(x.name)).join(' · ')+(lineup.settings.featuredDiscountPercent?' · '+lineup.settings.featuredDiscountPercent+'% off until the reset':''):'New featured items after the reset'}</small></div><span class="shop-banner-go">→</span></a><a class="shop-banner vip" href="/shop?tab=vip"><span class="vip-crown" aria-hidden="true">♛</span><div><b>Explore VIP</b><small>Gold username, priority support, more matches at once and more.</small></div><span class="shop-banner-price">${base.tokenIcon('small')}${tokenNumber(shop.shopSettings(db).vipCents)}<small>/ ${shop.shopSettings(db).vipDays} days</small></span></a></section>
    ${tab==='vip'?vipPanel:tab==='tokens'?tokensPanel:tab==='stickers'?stickersPanel:tab==='tools'?toolsPanel:grid}
    <p class="shop-note">Items are cosmetic and give no advantage in matches. Purchases use your Tokens (you have ${money(balance)}) and cannot be refunded. See the <a href="/terms">Terms of Service</a>.</p>
    ${paused||!['avatars','titles','borders','backgrounds','stickers'].includes(tab)?'':buyPopup(db,user,balance)}
    <script nonce="${CSP_MARK}" data-soft>(()=>{const el=document.querySelector('.shop-timer');if(!el)return;const end=new Date(el.dataset.reset).getTime(),rendered=Number(el.dataset.now)||Date.now(),off=rendered-Date.now();let timer=0,again=0;const pad=n=>String(n).padStart(2,'0');const tick=()=>{let t=Math.max(0,Math.floor((end-(Date.now()+off))/1000));if(t===0){clearInterval(timer);if(rendered<end)again=setTimeout(()=>location.reload(),1000+Math.random()*2000);return}el.querySelector('[data-t=h]').textContent=pad(Math.floor(t/3600));el.querySelector('[data-t=m]').textContent=pad(Math.floor(t%3600/60));el.querySelector('[data-t=s]').textContent=pad(t%60)};timer=setInterval(tick,1000);tick();document.addEventListener('pf:leave',()=>{clearInterval(timer);clearTimeout(again)},{once:true})})()</script>
  </main>`}),db,user);
}
// Payout method (Wallet → Real Money). Manual USDT (ERC-20) and manual Bitcoin payouts each take an
// address typed twice; when both are switched on the player picks one (lib/cash.js payoutMethods).
// No identity check is needed to withdraw (owner decision); only a verified payout method.
const CRYPTO_FORMS={
  manual_usdt:{tab:'USDT (Ethereum)',note:'Withdrawals are paid in USDT on the Ethereum network (ERC-20) only. Use an address from a wallet that supports Ethereum USDT; money sent to a wrong address or network cannot be recovered.',placeholder:'Ethereum address 0x…',aria:'Ethereum (ERC-20) address',pattern:'0x[0-9a-fA-F]{40}',max:42},
  manual_btc:{tab:'Bitcoin (BTC)',note:'Withdrawals are paid in Bitcoin on the Bitcoin network (mainnet) only. Use an address from a Bitcoin wallet (it starts with bc1, 1 or 3); money sent to a wrong address or network cannot be recovered. The BTC amount is worked out from your dollars when you withdraw.',placeholder:'Bitcoin address bc1…',aria:'Bitcoin address',pattern:'(bc1|BC1)[0-9A-Za-z]{11,87}|[13][1-9A-HJ-NP-Za-km-z]{24,34}',max:90}
};
function payoutMethodBlock(user,st,cash){
  // Automatic payouts on a test network (sandbox money) take that network's Bitcoin addresses.
  const testBtc=require('./autoPayout').btcNetwork(),F=testBtc==='mainnet'?CRYPTO_FORMS:{...CRYPTO_FORMS,manual_btc:{...CRYPTO_FORMS.manual_btc,tab:'Bitcoin (test)',note:'TEST NETWORK: withdrawals are paid in test bitcoin on the Bitcoin '+testBtc+' network only. Use a '+testBtc+' address.',placeholder:'Bitcoin '+testBtc+' address',pattern:'(tb1|TB1|bcrt1|BCRT1)[0-9A-Za-z]{11,87}|[mn2][1-9A-HJ-NP-Za-km-z]{24,34}'}};
  const methods=cash.payoutMethods(),dest=(user.payoutDestinations||[]).find(d=>!d.removedAt);
  const confirm=(what)=>dest?' data-confirm="Change your payout '+what+'? For your safety, withdrawals pause for '+esc(st.destinationCooldownMinutes)+' minutes after a change."':'';
  const cryptoForm=(key,f,many)=>`<form method="post" action="/wallet/payout-method" class="fin-stack"${confirm('address')}><input type="hidden" name="provider" value="${key}"><small class="muted">${esc(f.note)}</small><input name="account" maxlength="${f.max}" placeholder="${esc(f.placeholder)}" aria-label="${esc(f.aria)}" pattern="${f.pattern}" autocomplete="off" spellcheck="false" required><input name="accountConfirm" maxlength="${f.max}" placeholder="Type the address again" aria-label="${esc(f.aria)} again" pattern="${f.pattern}" autocomplete="off" spellcheck="false" required><button class="secondary small" type="submit">${dest&&(!many||dest.provider===key)?'Change address':dest?'Use '+esc(f.tab)+' instead':'Save address'}</button></form>`;
  const crypto=methods.filter(([k,p])=>p.accountProblem&&F[k]);
  let forms;
  if(!methods.length)forms='<span class="muted"> Payout methods are not connected yet.</span>';
  else if(crypto.length>1){const active=crypto.some(([k])=>k===dest?.provider)?dest.provider:crypto[0][0];forms=`<div class="payout-choice" data-tabset><div class="pill-tabs" role="tablist" aria-label="Payout method">${crypto.map(([k])=>`<button type="button" role="tab" data-tab="${k}" class="${k===active?'active':''}" aria-selected="${k===active}">${esc(F[k].tab)}</button>`).join('')}</div>${crypto.map(([k])=>`<div data-tab-panel="${k}"${k===active?'':' hidden'}>${cryptoForm(k,F[k],true)}</div>`).join('')}</div>`;}
  else if(crypto.length===1)forms=cryptoForm(crypto[0][0],F[crypto[0][0]],false);
  else{const po=methods[0];forms=`<form method="post" action="/wallet/payout-method" class="fin-inline"${confirm('method')}><input type="hidden" name="provider" value="${esc(po[0])}"><input name="label" maxlength="40" placeholder="Name (e.g. My bank)" aria-label="Payout method name"><input name="account" maxlength="120" placeholder="${esc(po[0]==='testpayout'?'Test account (any text)':'Account')}" aria-label="Payout account" required><button class="secondary small" type="submit">${dest?'Change':'Add'}</button></form>`;}
  return `<div class="cash-setup"><div><small>PAYOUT METHOD</small>${dest?`<b>${esc(dest.label)} · ${esc(dest.accountHint)}</b>${dest.verifiedAt?'':' <span class="muted">(waiting for the provider to verify it)</span>'}`:'<span class="muted">None yet</span>'}${forms}</div></div>`;
}
function walletPage(db,user,message='',filter='all'){
  const streamer=Boolean(user.streamerMode?.enabled),hideBalance=streamer&&user.streamerMode?.hideBalance,hideAmounts=hideBalance||(streamer&&user.streamerMode?.hideEarnings);
  const groups={
    matches:new Set(['match_lock','match_prize','decision_reversal']),
    refunds:new Set(['match_refund']),
    referrals:new Set(['referral_reward']),
    tournaments:new Set(['tournament_prize']),
    giftcards:new Set(['gift_card_redeem','gift_card_purchase']),
    shop:new Set(['shop_purchase','vip_purchase','shop_tool','shop_gift']),
    tips:new Set(['tip_sent','tip_received']),
    account:new Set(['roblox_unlink','admin_adjustment','admin_credit','test_credit','test_purchase_credit','promo_grant','funded_grant','payment_credit'])
  };
  const all=db.ledger.filter(e=>e.userId===user.id).slice().reverse();
  const recent=all.filter(e=>Date.parse(e.createdAt||0)>=Date.now()-HISTORY_KEEP_MS); // the list shows 24 hours; the download has everything
  const valid=Object.keys(groups).includes(filter)?filter:'all';
  const tx=valid==='all'?recent:recent.filter(e=>groups[valid].has(e.type));
  const count=(key)=>key==='all'?recent.length:recent.filter(e=>groups[key].has(e.type)).length;
  const opt=(key,label)=>`<option value="${key}"${valid===key?' selected':''}>${label} (${count(key)})</option>`;
  const related=(t)=>t.matchId?`<a href="/matches/${esc(t.matchId)}">Match</a>`:t.referralId?`<a href="/referrals">Referral</a>`:t.tournamentId?`<a href="/tournaments/${esc(t.tournamentId)}">Tournament</a>`:t.supportId?`<a href="/support/${esc(t.supportId)}">Support ticket</a>`:'';
  // Layout C (owner pick, October 2026): Tokens next to Buy Tokens, the six Real Money totals in
  // one row, then Withdraw (and payout method) on the left and the transactions on the right.
  // Tokens are bought, tipped and redeemed in the Wallet pop-up.
  return base.layout({title:'Wallet',user,active:'wallet',body:`<main class="app-shell wallet-shell wallet-v2">${notice(message)}
  <section class="page-head"><div><div class="eyebrow">ACCOUNT</div><h1>Wallet</h1></div><div class="wallet-head-actions"><span class="wallet-head-bal" title="Your Tokens">${base.tokenIcon('small')}${hideBalance?'•••• Tokens':esc(money(user.balanceCents||0))}</span><button class="button primary" type="button" data-open-dialog="tokenPop">${base.tokenIcon('small')} Buy Tokens</button></div></section>
  ${require('./sandbox').on()?'<div class="notice-bar"><b>SANDBOX</b><span>Test money only. Payments and payouts go through the test provider; nothing real is charged or paid.</span></div>':''}
  ${holdNotice(db,user,hideBalance)}${tokenKinds(db,user,hideBalance)}
  ${(()=>{const promo=require('./promo');if(!promo.featureOn(db))return '';const v=promo.walletView(db,user);if(!v.balanceCents)return '';return `<div class="notice-bar bonus-bar" id="bonus-tokens"><b>BONUS TOKENS · ${hideBalance?'••••':esc((v.balanceCents/100).toLocaleString('en-US',{maximumFractionDigits:2}))}</b><span>Promotional: they can't be withdrawn, cashed out or transferred, and they are not part of your Tokens. ${esc(v.line)}</span></div>`;})()}
  ${(()=>{const cash=require('./cash'),fa=require('./financeAdmin'),st=fa.settings(db),c=cash.cashBalances(db,user.id),o=cash.exitOpen(db),usd=v=>hideBalance?'$ ••••':'$'+(Number(v||0)/100).toFixed(2);
    const mine=(db.finance?.withdrawals||[]).filter(w=>w.userId===user.id).slice().reverse().slice(0,10);
    const key=require('crypto').randomBytes(12).toString('hex');
    const short=Math.max(0,st.withdrawMinCents-c.available);
    const wq=require('./economy').withdrawalQuote(db,user,st.withdrawMinCents);wq.withholdingBps=require('./economy').withholdingFor(db,user,0).rule?.basisPoints||0;
    // Bitcoin payout method: the BTC price (signed, held 10 minutes) goes with the form, and the
    // BTC amount is shown before the player confirms (lib/btcPayout.js).
    const btcDest=(user.payoutDestinations||[]).find(d=>d.verifiedAt&&!d.removedAt)?.provider==='manual_btc',bq=btcDest?require('./btcPayout').issueQuote(user):null,btcOff=btcDest&&!bq;
    const btcAttrs=bq?` data-btc-price="${bq.usdPerBtcCents}" data-btc-expires="${new Date(bq.expiresAt).toISOString()}"`:'';
    const usdtDest=(user.payoutDestinations||[]).find(d=>d.verifiedAt&&!d.removedAt)?.provider==='manual_usdt';
    const feeLine=usdtDest?'<p class="cash-quote">Paid in USDT (ERC-20). The network fee is paid by TokenBlox: you receive exactly the payout shown.</p>':'';
    const autoOn=(()=>{const ap=require('./autoPayout');return ap.configured()&&ap.settings(db).enabled;})();
    const btcLine=bq?`<p class="cash-quote cash-btc" data-btc-line>Paid in Bitcoin at $${(bq.usdPerBtcCents/100).toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2})} per BTC (price held until ${base.localTime(new Date(bq.expiresAt).toISOString(),'time')}). The Bitcoin network fee is paid by TokenBlox.</p>`:btcOff?'<p class="cash-quote error" data-btc-line>The Bitcoin price is not available right now, so Bitcoin withdrawals are paused. Try again in a minute.</p>':'';
    return `<dl class="cash-rows cash-grid wallet-totals" aria-label="Real Money"><div class="cash-avail"><dt>Available to withdraw</dt><dd>${usd(c.available)}</dd></div><div><dt>On hold</dt><dd>${usd(c.hold)}</dd></div><div><dt>Pending withdrawal</dt><dd>${usd(c.withdrawal)}</dd></div><div><dt>Locked in matches</dt><dd>${usd(c.locked)}</dd></div><div><dt>Total won</dt><dd>${usd(c.totalWon)}</dd></div><div><dt>Total withdrawn</dt><dd>${usd(c.withdrawn)}</dd></div></dl>
  <div class="wallet-cols">
    <section class="panel cash-panel" id="real-money"><div class="panel-head"><div><small class="eyebrow">REAL MONEY</small><h3>Withdraw</h3></div><span>${o.ok?'Withdrawals open':'Not available yet'}</span></div><div class="panel-body">
      <form method="post" action="/wallet/withdraw" class="cash-withdraw" data-withdraw-quote data-fee-fixed="${st.withdrawFeeFixedCents}" data-fee-percent="${st.withdrawFeePercent}" data-withholding-bps="${wq.withholdingBps}"${btcAttrs} data-confirm="Enter an amount to see the fee and what you receive."><input type="hidden" name="requestKey" value="${key}"><input type="hidden" name="quotedPayoutCents" value="">${bq?`<input type="hidden" name="btcQuote" value="${esc(bq.token)}"><input type="hidden" name="quotedSats" value="">`:''}<input type="number" name="amount" min="${st.withdrawMinCents/100}" max="${st.withdrawMaxCents/100}" step="0.01" placeholder="Amount in $" aria-label="Amount in dollars" required${o.ok?'':' disabled'}><p class="cash-quote" data-quote-line aria-live="polite">Fee: $${(st.withdrawFeeFixedCents/100).toFixed(2)} + ${st.withdrawFeePercent}% of the amount. Enter an amount to see what you receive.</p>${btcLine}${feeLine}${require('./terms').accepted(db,user,'withdrawals')?'':'<label class="check-inline"><input type="checkbox" name="acceptWithdrawTerms" value="1" required><span>I accept the <a href="/terms/money/withdrawals" target="_blank" rel="noopener">withdrawal terms</a> (asked once).</span></label>'}<div class="cash-withdraw-actions"><button class="primary" type="submit"${o.ok&&!btcOff?'':' disabled title="'+esc(o.error||'The Bitcoin price is not available right now.')+'"'}>Withdraw</button><a class="button secondary" href="/gift-cards">Gift cards</a></div></form>
      <details class="cash-how"><summary>How withdrawals work</summary><p class="muted cash-note">Only Real Money can be withdrawn: winnings from cash-prize matches and Real Money awards from TokenBlox (for example a Real-Money giveaway prize). ${usd(st.withdrawMinCents)} minimum and ${usd(st.withdrawMaxCents)} maximum per withdrawal. New winnings are held for a few days first. Tokens are never withdrawable. ${autoOn?'Some requests are reviewed by TokenBlox first; approved withdrawals are sent automatically in USDT (ERC-20) or Bitcoin, and each request\'s status and transaction show below.':'Withdrawals are processed manually by TokenBlox and paid in USDT (ERC-20) or Bitcoin; you can follow each request\'s status below.'} Withdrawal fee: ${usd(st.withdrawFeeFixedCents)} + ${esc(st.withdrawFeePercent)}% of the amount, taken from the amount you withdraw${wq.withholdingCents?', plus any tax withholding required in your country':''}. Example: withdraw ${usd(wq.requestedCents)}, fee ${usd(wq.tokenbloxFeeCents)}${wq.withholdingCents?', withholding '+usd(wq.withholdingCents):''}, you receive ${usd(wq.payoutCents)}. The exact fee and payout are shown before you confirm.${o.ok&&short>0?' You need '+usd(short)+' more to reach the minimum.':''}</p></details>
      ${payoutMethodBlock(user,st,cash)}
      ${mine.length?`<div class="table-wrap"><table class="sec-table"><thead><tr><th>Requested</th><th>Amount</th><th>Status</th><th></th></tr></thead><tbody>${mine.map(w=>`<tr><td>${base.localTime(w.createdAt,'short')}</td><td>${usd(w.amountCents)}</td><td>${(()=>{const a=w.autoPayout&&require('./autoPayout').playerStatus(w);return a?esc(a.text)+(a.txid?(a.link?` <a href="${esc(a.link)}" target="_blank" rel="noopener noreferrer">view transaction</a>`:` <small>${esc(a.txid.slice(0,10))}…</small>`):''):'';})()||esc(({requested:'requested',pending_review:'being reviewed',on_hold:'on hold',approved:'approved, waiting to be sent',processing:'being sent',unknown:'being checked',completed:'paid',rejected:'rejected',failed:'not sent (money returned)',canceled:'cancelled'})[w.status]||w.status.replace(/_/g,' '))}${w.autoPayout&&['paid','sent'].includes(w.autoPayout.state)?'':w.status==='completed'&&w.manualPayout?.txHash?(w.manualPayout.asset==='BTC'?` <a href="https://mempool.space/tx/${esc(w.manualPayout.txHash)}" target="_blank" rel="noopener noreferrer">${esc(w.manualPayout.amountBtc)} BTC · view</a>`:` <a href="https://etherscan.io/tx/${esc(w.manualPayout.txHash)}" target="_blank" rel="noopener noreferrer">${esc(w.manualPayout.amountUsdt)} USDT · view</a>`):w.btc&&!['rejected','canceled','failed'].includes(w.status)?(Number.isSafeInteger(w.manualPayout?.sats??w.btc.sats)?` <small>${esc(require('./btc').btcText(w.manualPayout?.sats??w.btc.sats))} BTC</small>`:' <small>BTC, priced when sent</small>'):''}</td><td>${['requested','pending_review','approved'].includes(w.status)&&w.autoPayout?.state!=='signing'?`<form method="post" action="/wallet/withdrawals/${esc(w.id)}/cancel"><button class="secondary small" type="submit">Cancel</button></form>`:''}</td></tr>`).join('')}</tbody></table></div>`:''}
    </div></section>`;})()}
  <section class="panel wallet-tx" id="transactions"><div class="panel-head"><div><h3>Transactions</h3><span>The last 24 hours.</span></div><div class="wallet-tx-actions"><form method="get" action="/transactions#transactions" class="wallet-tx-filter"><select name="type" aria-label="Show transactions" data-autosubmit>${opt('all','All transactions')}${opt('matches','Matches')}${opt('refunds','Refunds')}${opt('tournaments','Tournaments')}${opt('giftcards','Gift cards')}${opt('shop','Shop')}${opt('tips','Tips')}${opt('referrals','Referrals')}${opt('account','Account')}</select><noscript><button class="secondary small" type="submit">Show</button></noscript></form>${downloadButton('/transactions/download.csv','transactions')}</div></div>
    <div class="transaction-table">${tx.map(t=>`<div class="transaction-row"><span class="tx-dot ${t.amountCents>=0?'in':'out'}" aria-hidden="true"></span><span><b>${esc((LABEL_OVER_NOTE.has(t.type)&&TX_LABELS[t.type])||t.note||TX_LABELS[t.type]||String(t.type).replaceAll('_',' '))}${t.pool&&t.pool!=='promo'?` <em class="tx-pool tx-pool-${esc(t.pool)}">${esc(POOL_TAGS[t.pool]||t.pool)}</em>`:''}</b><small>${base.localTime(t.createdAt,'short')} · ${esc(TX_LABELS[t.type]||String(t.type).replaceAll('_',' '))}${related(t)?' · '+related(t):''}</small></span><strong class="${t.amountCents>=0?'positive':'negative'}">${hideAmounts?'••••':((t.amountCents>=0?'+':'')+money(t.amountCents))}</strong><button type="button" class="ghost small" data-copy="${esc(t.id)}" title="Copy the transaction ID ${esc(t.id)}">Copy ID</button></div>`).join('')||`<div class="empty-state"><b>No transactions in the last 24 hours.</b><span>${all.length?'Older transactions are in your download.':'Entries appear as soon as Tokens move in or out of your wallet.'}</span></div>`}</div>
  </section>
  </div>
  </main>`});
}
function profilePage(db,user,target=user,message=''){
  const self=user.id===target.id,s=userStats(db,target.id,require('./store').statsIndex(db)),m=markerFor(db,user.id,target.id); // the match index this page builds anyway, not two scans (performance, October 2026)
  const streamer=self&&Boolean(user.streamerMode?.enabled),hideName=streamer&&user.streamerMode?.hideUsername,hideEarnings=streamer&&user.streamerMode?.hideEarnings;
  const shownDisplay=hideName?'Streamer':(target.displayName||target.username),shownUsername=hideName?'hidden':target.username,shownDiscord=hideName?'hidden':target.discordUsername;
  const encounters=matchesOf(db,target.id).filter(x=>x.status==='settled'&&participantForView(x,user.id)&&participantForView(x,target.id)&&sideFor(x,user.id)&&sideFor(x,target.id)&&sideFor(x,user.id)!==sideFor(x,target.id)).length;
  const connections=target.connections||{};
  const history=matchesOf(db,target.id).filter(x=>x.status==='settled'&&participantForView(x,target.id)&&!historyHidden(target,x)).slice().sort((x,y)=>new Date(y.settledAt||y.createdAt)-new Date(x.settledAt||x.createdAt)).slice(0,12);
  const tournamentHistory=(db.tournaments||[]).filter(t=>!t.deletedAt).map(t=>{
    tournamentEngine.ensureTournament(t);
    // Once started, the roster that played: joining a champion team later wins nothing.
    const entrant=tournamentEngine.playerEntry(db,t,target.id);
    return entrant?{t,entrant}:null;
  }).filter(Boolean).sort((a,b)=>new Date(b.t.completedAt||b.t.startedAt||b.t.createdAt)-new Date(a.t.completedAt||a.t.startedAt||a.t.createdAt)).slice(0,8);
  const tournamentTitles=tournamentHistory.filter(x=>Number(x.entrant.placement)===1||x.entrant.status==='champion').length;
  const progression=require('./progression');
  const tier=progression.tierFor(target),rel=progression.reliability(db,target.id);
  const cosmetics=target.profileCosmetics||{avatar:'default',title:'newbie',border:'none'};
  const ownedAvatars=(target.ownedAvatars||[]).filter(id=>!shop.LEGACY_AVATARS.includes(id)),ownedTitles=target.ownedTitles||['newbie'],ownedBorders=(target.ownedBorders||[]).filter(x=>x!=='none');const heroBg=hideName?'':shop.backgroundCss(cosmetics.background||'none');const ownedBackgrounds=(target.ownedBackgrounds||[]).filter(x=>x!=='none'&&shop.findItem('background',x));
  // One card per locker item: the item itself, its name and its rarity (Starter / Achievement
  // for free and earned ones). Title cards show the styled title instead of repeating the name.
  const cosmeticOption=(type,id,selected)=>{const rl=shop.rarityLabel(type,id),name=cosmeticLabels[type][id]||shop.findItem(type,id)?.name||id;
    const swatch=type==='title'?`<span class="cosmetic-swatch cosmetic-title-swatch">${shop.titleHtml(id,name)}</span>`
      :type==='border'&&id!=='none'?`<span class="cosmetic-swatch cosmetic-border-swatch">${avatar({...target,profileCosmetics:{...cosmetics,border:id}},'md')}</span>`
      :`<span class="cosmetic-swatch cosmetic-${type}-${esc(id)}${type==='avatar'&&shop.avatarArt(id)?' has-art':''}${type==='background'&&id!=='none'?' '+shop.backgroundFx(id):''}"${type==='background'&&id!=='none'?` style="background:${esc(shop.backgroundCss(id))}"`:''}>${type==='avatar'?(shop.avatarArt(id)||initials(shownDisplay)):''}</span>`;
    return `<label class="cosmetic-option rarity-${esc(rl.key)} ${selected===id?'selected':''}" data-title-name="${esc(name)}"><input type="radio" name="${type}" value="${esc(id)}" ${selected===id?'checked':''}>${swatch}${type==='title'?'':`<b>${esc(name)}</b>`}<small class="cosmetic-rarity">${esc(rl.name)}</small></label>`;};
  return base.layout({title:`@${shownUsername}`,user,active:self?'profile':'',body:`<main class="app-shell">${notice(message)}
    <section class="inspect-hero profile-cosmetic-border profile-border-${esc(cosmetics.border||'none')}${heroBg?' has-bg':''}">${heroBg?`<span class="pf-bg-layer ${shop.backgroundFx(cosmetics.background)}" style="background:${esc(heroBg)}" aria-hidden="true"></span>`:''}<div class="inspect-avatar-wrap">${hideName?'<span class="avatar xl">ST</span>':avatar(target,'xl')}</div><div class="inspect-main"><div class="eyebrow">PLAYER PROFILE${shop.isVip(target)?' · <em class="vip-badge">VIP</em>':''}</div><h1 class="${hideName?'':vipClass(target)}">${esc(shownDisplay)}${hideName?'':base.roleTag(target)}</h1><div class="profile-equipped-title">${shop.titleHtml(cosmetics.title||'newbie',profileTitle(target))}</div><p class="profile-identity"><b>${robloxAccount(target)?'Roblox':'Username'}:</b> @${esc(shownUsername)}${user.isAdmin&&!self?` · <b>Discord:</b> ${shownDiscord?'@'+esc(shownDiscord):'Not shown'}`:''}</p><div class="profile-tags">${rankBadge(db,target)}${rel.score!==null?`<span class="reliability-chip ${rel.score>=90?'good':rel.score>=75?'ok':'bad'}" title="${esc(rel.finished+' finished, '+rel.noShows+' no-shows')}">${rel.score}% reliable</span>`:''}${(self||user.isAdmin)?`<span>${esc(String(target.accountStanding||'good').toUpperCase())}</span>`:''}${target.discordId?'<span>DISCORD VERIFIED</span>':''}${target.mainRegion?`<span>${esc(target.mainRegion)}</span>`:''}${target.platformPreference?`<span>${esc(String(target.platformPreference).toUpperCase())}</span>`:''}</div></div>${self?'<div class="profile-self-actions"><button class="button primary" type="button" data-open-dialog="profileCustomizeDialog">Customize profile</button><a class="button secondary" href="/settings">Settings</a></div>':`<div class="profile-self-actions">${!target.isAdmin&&!target.bannedAt?`<a class="button primary" href="/matches/create?challenge=${encodeURIComponent(target.username)}">⚔ Challenge @${esc(target.username)}</a>`:''}<a class="button secondary" href="/support?player=${encodeURIComponent(target.username)}">Report</a>${require('./roles').can(db,user,'cosmetics')&&require('./roles').canActOn(user,target)?`<a class="button secondary" href="/admin/players?q=${encodeURIComponent(target.username)}&open=${esc(target.id)}${target.isAdmin?'&filter=staff':''}">Give items</a>`:''}</div>`}</section>

    ${self?`<dialog class="profile-customize-dialog" id="profileCustomizeDialog"><form method="post" action="/profile/customize" class="profile-customize-form"><header><div><small>PROFILE</small><h2>Customize</h2></div><button type="button" class="dialog-close" data-close-dialog="profileCustomizeDialog">×</button></header><div class="profile-customize-body">
      <aside class="customize-preview"><small>PREVIEW</small><div class="customize-avatar avatar avatar-skin-${esc(cosmetics.avatar||'default')} avatar-border-${esc(cosmetics.border||'none')}${shop.avatarArt(cosmetics.avatar||'default')?' has-art':''}" id="customizeAvatar" data-initials="${esc(initials(shownDisplay))}">${shop.avatarArt(cosmetics.avatar||'default')}<span>${initials(shownDisplay)}</span></div><b>${esc(shownDisplay)}</b><span id="customizeTitle">${shop.titleHtml(cosmetics.title||'newbie',profileTitle(target))}</span></aside>
      <section class="customize-locker"><div class="customize-tabs"><button type="button" class="active" data-customize-tab="avatars">Avatars</button><button type="button" data-customize-tab="titles">Titles</button><button type="button" data-customize-tab="borders">Borders</button><button type="button" data-customize-tab="backgrounds">Backgrounds</button></div>
        <div class="customize-panel active" data-customize-panel="avatars"><div class="cosmetic-grid">${shop.sortLocker('avatar',ownedAvatars).map(id=>cosmeticOption('avatar',id,cosmetics.avatar||'default')).join('')}</div></div>
        <div class="customize-panel" data-customize-panel="titles"><div class="cosmetic-grid">${shop.sortLocker('title',ownedTitles).map(id=>cosmeticOption('title',id,cosmetics.title||'newbie')).join('')}</div>${ownedTitles.length<2?'<p class="customize-empty-note">More titles come from the <a href="/shop?tab=titles">Shop</a> and from achievements.</p>':''}</div>
        <div class="customize-panel" data-customize-panel="borders">${ownedBorders.length?`<div class="cosmetic-grid">${shop.sortLocker('border',['none',...ownedBorders]).map(id=>cosmeticOption('border',id,cosmetics.border||'none')).join('')}</div>`:'<input type="hidden" name="border" value="none"><div class="customize-empty"><b>No borders yet</b><span>Borders you buy in the Shop or unlock with achievements show up here.</span><a class="button secondary small" href="/shop?tab=borders">Open the Shop</a></div>'}</div>
        <div class="customize-panel" data-customize-panel="backgrounds">${ownedBackgrounds.length?`<div class="cosmetic-grid">${shop.sortLocker('background',['none',...ownedBackgrounds]).map(id=>cosmeticOption('background',id,cosmetics.background||'none')).join('')}</div>`:'<input type="hidden" name="background" value="none"><div class="customize-empty"><b>No backgrounds yet</b><span>Backgrounds show behind your player card and at the top of your profile.</span><a class="button secondary small" href="/shop?tab=backgrounds">Open the Shop</a></div>'}</div>
      </section>
    </div><footer><button type="button" class="ghost customize-random" data-customize-random title="Pick a random avatar, title and border from your locker">🎲 Randomize</button><span class="customize-footer-right"><button type="button" class="secondary" data-close-dialog="profileCustomizeDialog">Cancel</button><button class="primary" type="submit">Save Changes</button></span></footer></form></dialog>`:''}

    ${!self?`<section class="panel player-marker-card"><div><small>PRIVATE PLAYER MARKER</small><h3>${m?'Marked player':'Mark this player'}</h3><p>Only you can see this marker. The other player is never notified. You have ${encounters?'played this player '+encounters+' time(s).':'no settled match against this player yet.'}</p></div><form method="post" action="/players/${encodeURIComponent(target.username)}/marker"><input name="note" maxlength="120" value="${esc(m?.note||'')}" placeholder="Private note, e.g. Played before">${m?'<button class="secondary" name="action" value="save" type="submit">Update marker</button><button class="danger-outline" name="action" value="remove" type="submit">Remove</button>':'<button class="primary" name="action" value="save" type="submit">Mark player</button>'}</form></section>`:''}
    <section class="inspect-stats profile-stat-strip"><article class="stat"><small>MATCHES</small><b>${s.matches}</b></article><article class="stat"><small>WINS</small><b>${s.wins}</b></article><article class="stat"><small>LOSSES</small><b>${s.losses}</b></article><article class="stat"><small>WIN RATE</small><b>${s.matches?Math.round(s.wins/s.matches*100):0}%</b></article><article class="stat"><small>EARNED</small><b>${hideEarnings?'•••• Tokens':base.tokenIcon('inline')+money(s.earnedCents)}</b></article><article class="stat"><small>STREAK</small><b>${s.streak}</b></article><article class="stat"><small>RANK</small><b>${(()=>{const pos=require('./playercard').rankPosition(db,target);return pos?'#'+pos:'Unranked'})()}</b><span class="stat-sub">${tier.key==='unranked'?tier.placement+'/'+tier.needed+' placement matches':tier.rating+' rating'}</span></article><article class="stat"><small>RELIABILITY</small><b>${rel.score===null?'New':rel.score+'%'}</b><span class="stat-sub">${esc(rel.label)}</span></article></section>
    <section class="panel achievements-panel"><div class="panel-head"><div><h3>Achievements</h3><span>Unlock profile titles, avatars and borders by playing.</span></div><span>${(target.achievements||[]).length}/${progression.ACHIEVEMENTS.length}</span></div><div class="achievement-grid">${progression.ACHIEVEMENTS.map(a=>{const got=(target.achievements||[]).find(x=>x.id===a.id);const items=Object.entries(a.unlocks||{}).map(([type,list])=>list.map(item=>(cosmeticLabels[type]?.[item]||item)).join(', ')).join(' · ');return `<article class="achievement ${got?'done':''}"><span class="achievement-mark">${got?'✓':'🔒'}</span><div><b>${esc(a.name)}</b><small>${got?'Unlocked '+base.localTime(got.at,'date'):esc(a.hint)}</small><em>${esc(items)}</em></div></article>`}).join('')}</div></section>
    <div class="profile-grid"><section class="panel" id="connections"><div class="panel-head"><div><h3>${self?'Your connections':'Linked accounts'}</h3><span>${self?'Connect or disconnect your accounts here or in Settings.':'Accounts this player has verified.'}</span></div></div>${self?connectionsPanel(db,user,'profile'):'<div class="panel-body">'+publicConnections(target)+'</div>'}</section><section class="panel"><div class="panel-head"><h3>${self?'Quick links':'Player actions'}</h3></div><div class="summary-list action-links">${(self?[['Settings','/settings'],['Wallet & gift cards','/wallet'],['Notifications','/notifications'],['Settings → Connections','/settings#connections']]:[['Report or contact support','/support?player='+encodeURIComponent(target.username)],['See the leaderboard','/leaderboard'],['Browse open matches','/matches'],['Search players','/search?q='+encodeURIComponent(target.username)]]).map(([label,href])=>`<a href="${href}"><small>${esc(label)}</small><b>→</b></a>`).join('')}</div></section></div>
    ${tournamentHistory.length?`<section class="panel profile-tournament-history"><div class="panel-head"><div><h3>Tournament history</h3><span>${tournamentTitles} championship${tournamentTitles===1?'':'s'}</span></div><a href="/tournaments?tab=past">All tournaments →</a></div><div class="profile-tournament-list">${tournamentHistory.map(({t,entrant})=>{const placement=Number(entrant.placement||0);const result=placement===1?'CHAMPION':placement?('#'+placement):String(entrant.status||'entered').replaceAll('_',' ').toUpperCase();return `<a href="/tournaments/${esc(t.id)}"><span class="profile-tournament-trophy">${placement===1?'♛':placement?placement:'•'}</span><span><b>${esc(t.title)}</b><small>${esc(tournamentEngine.formatLabel(t.format))} · ${esc(t.mode)} · ${fmt(t.completedAt||t.startedAt||t.createdAt)}</small></span><strong>${esc(result)}</strong></a>`}).join('')}</div></section>`:''}
    <section class="panel profile-history" id="history"><div class="panel-head"><h3>Match history</h3><span>${s.matches} settled</span></div>${streamer&&user.streamerMode?.hideMatchDetails?'<div class="empty">Match details are hidden by Streamer Mode preview.</div>':history.length?'<div class="match-rows">'+history.map(x=>matchRow(db,x,target)).join('')+'</div>':'<div class="empty">No settled matches yet.</div>'}</section>
    ${self?`<script nonce="${CSP_MARK}" data-soft>(()=>{const d=document.getElementById('profileCustomizeDialog');if(!d)return;if(new URLSearchParams(location.search).get('customize'))d.showModal();const tabs=[...d.querySelectorAll('[data-customize-tab]')],panels=[...d.querySelectorAll('[data-customize-panel]')];tabs.forEach(t=>t.onclick=()=>{tabs.forEach(x=>x.classList.toggle('active',x===t));panels.forEach(x=>x.classList.toggle('active',x.dataset.customizePanel===t.dataset.customizeTab))});d.querySelectorAll('input[name="avatar"]').forEach(i=>i.onchange=()=>{const a=document.getElementById('customizeAvatar');const art=i.closest('.cosmetic-option')?.querySelector('.cosmetic-swatch svg');a.className='customize-avatar avatar avatar-skin-'+i.value+' avatar-border-'+(d.querySelector('input[name="border"]:checked')?.value||'none')+(art?' has-art':'');a.innerHTML=(art?art.outerHTML:'')+'<span>'+(a.dataset.initials||'')+'</span>'});d.querySelectorAll('input[name="border"]').forEach(i=>i.onchange=()=>{const a=document.getElementById('customizeAvatar');const keepArt=a.classList.contains('has-art');a.className='customize-avatar avatar avatar-skin-'+(d.querySelector('input[name="avatar"]:checked')?.value||'default')+' avatar-border-'+i.value+(keepArt?' has-art':'')});d.querySelectorAll('input[name="title"]').forEach(i=>i.onchange=()=>{const t=i.closest('.cosmetic-option')?.querySelector('.pf-title');if(t)document.getElementById('customizeTitle').innerHTML=t.outerHTML});const pick=name=>{const list=[...d.querySelectorAll('input[type=radio][name="'+name+'"]')];if(list.length<2)return;const now=list.findIndex(x=>x.checked);let n=Math.floor(Math.random()*list.length);if(n===now)n=(n+1)%list.length;list[n].checked=true;list[n].dispatchEvent(new Event('change',{bubbles:true}));list.forEach(x=>x.closest('.cosmetic-option')?.classList.toggle('selected',x.checked))};d.querySelector('[data-customize-random]')?.addEventListener('click',()=>['avatar','title','border'].forEach(pick));d.addEventListener('change',e=>{const r=e.target.closest('input[type=radio]');if(r)d.querySelectorAll('input[name="'+r.name+'"]').forEach(x=>x.closest('.cosmetic-option')?.classList.toggle('selected',x.checked))});})();</script>`:''}
  </main>`});
}
function matchesPage(db,user,message='',filters={}){
  const mode=String(filters.mode||''),region=String(filters.region||''),platform=String(filters.platform||''),entry=String(filters.entry||''),game=String(filters.game||'');
  const tab=String(filters.tab||'available')==='ongoing'?'ongoing':'available';
  const applyFilters=(items)=>{
    let out=items;
    if(game)out=out.filter(m=>(m.gameId||'frontier')===game);
    if(mode)out=out.filter(m=>m.mode===mode);
    if(region)out=out.filter(m=>m.region===region);
    if(platform)out=out.filter(m=>m.platformPreference===platform||m.platformPreference==='both');
    if(entry==='low')out=out.filter(m=>Number(m.entryCents)<=100);
    else if(entry==='mid')out=out.filter(m=>Number(m.entryCents)>100&&Number(m.entryCents)<=500);
    else if(entry==='high')out=out.filter(m=>Number(m.entryCents)>500);
    else if(/^\d+$/.test(entry))out=out.filter(m=>String(m.entryCents)===entry);
    return out.slice().reverse();
  };
  const open=openMatches(db);
  const availableAll=open.filter(m=>m.status==='waiting'&&!participantForView(m,user.id)&&m.visibility!=='private');
  const ongoingAll=open.filter(m=>['ready','active','confirming','disputed','staff_review'].includes(m.status)&&m.visibility!=='private'&&m.spectatorVisible!==false);
  const available=applyFilters(availableAll),ongoing=applyFilters(ongoingAll),shown=tab==='ongoing'?ongoing:available;
  const mine=matchesOf(db,user.id).filter(m=>participantForView(m,user.id)&&!historyHidden(user,m)).slice().sort((x,y)=>Date.parse(y.createdAt||0)-Date.parse(x.createdAt||0)).slice(0,5);
  // The 5 latest opponents; a newer one pushes the oldest out. "Clear" hides everyone so far.
  const recentMap=new Map(),recentClearedAt=Date.parse(user.recentOpponentsClearedAt||0)||0;
  for(const m of matchesOf(db,user.id).slice().reverse()){
    if(m.status!=='settled'||!participantForView(m,user.id))continue;
    if(recentClearedAt&&(Date.parse(m.settledAt||m.createdAt||0)||0)<=recentClearedAt)continue;
    const side=sideFor(m,user.id);
    const opponents=side==='creator'?sideIds(m,'joiner'):side==='joiner'?sideIds(m,'creator'):[];
    for(const oid of opponents){
      if(oid&&!recentMap.has(oid))recentMap.set(oid,m);
      if(recentMap.size>=5)break;
    }
    if(recentMap.size>=5)break;
  }
  const recent=[...recentMap.entries()].map(([userId,match])=>({player:p(db,userId),match,marker:markerFor(db,user.id,userId)})).filter(x=>x.player);
  // Live Matches, owner's picture (October 2026): one bar with the tabs, region buttons and
  // drop-downs (they apply at once and are remembered), cards like the picture, and recent
  // opponents beside the last five matches.
  const svg=(d,fill=false)=>`<svg viewBox="0 0 24 24" fill="${fill?'currentColor':'none'}" stroke="${fill?'none':'currentColor'}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
  const LM={
    bolt:svg('<path d="M13 2 4 14h7l-1 8 9-12h-7z"/>'),link:svg('<path d="M10 14a4 4 0 0 0 5.6 0l3-3a4 4 0 0 0-5.6-5.6l-1 1M14 10a4 4 0 0 0-5.6 0l-3 3a4 4 0 0 0 5.6 5.6l1-1"/>'),plus:svg('<path d="M12 5v14M5 12h14"/>'),
    pad:svg('<rect x="2.5" y="7" width="19" height="11" rx="5"/><path d="M7 11v3M5.5 12.5h3M16 11.5h.01M18 13.8h.01"/>'),layers:svg('<path d="m12 3 9 5-9 5-9-5zM3 13l9 5 9-5"/>'),
    sliders:svg('<path d="M4 7h10M18 7h2M4 17h4M12 17h8"/><circle cx="16" cy="7" r="2"/><circle cx="10" cy="17" r="2"/>'),sort:svg('<path d="M7 4v16M7 20l-3-3M7 20l3-3M17 20V4M17 4l-3 3M17 4l3 3"/>'),
    clock:svg('<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>'),crown:svg('<path d="M3 7l4.5 4L12 4l4.5 7L21 7l-2 12H5z"/>',true)
  };
  const SORTS={newest:'Newest',ending:'Ending soon',high:'Highest entry',low:'Lowest entry'};
  const sort=SORTS[filters.sort]?String(filters.sort):'newest';
  const sorted=(list)=>{
    const out=list.slice();
    if(sort==='ending')out.sort((a,b)=>Date.parse(openExpiryIso(db,a))-Date.parse(openExpiryIso(db,b)));
    else if(sort==='high')out.sort((a,b)=>Number(b.entryCents||0)-Number(a.entryCents||0));
    else if(sort==='low')out.sort((a,b)=>Number(a.entryCents||0)-Number(b.entryCents||0));
    return out;
  };
  const listed=sorted(shown);
  const platLabel=m=>m.platformPreference==='pc'?(m.strictPlatformLock?'PC only':'PC'):m.platformPreference==='mobile'?(m.strictPlatformLock?'Mobile only':'Mobile'):'PC + Mobile';
  const STATE={ready:['Ready check','ready'],active:['Live','live'],confirming:['Confirming','live'],disputed:['Dispute','alert'],staff_review:['Staff review','alert']};
  const card=m=>{
    const mismatch=user.platformPreference!=='both'&&m.platformPreference!=='both'&&user.platformPreference!==m.platformPreference;
    const expectedPlayers=m.mode==='2v2'?4:2,pool=Number(m.entryCents||0)*expectedPlayers,win=pool-Math.round(pool*.10);
    const ft=esc(m.firstToLabel||String(Number(m.firstTo||5)));
    const title=matchTitle(m)+(m.tournamentId||m.source==='tournament'?'':' Match');
    let badge,timeTile;
    if(tab==='ongoing'){
      const [label,cls]=STATE[m.status]||[String(m.status||''),'live'];
      badge=`<span class="lm-badge state ${cls}"><i></i>${cls==='live'?'LIVE':esc(label.toUpperCase())}</span>`;
      timeTile=`<div class="mc-tile"><small>STATUS</small><b class="lm-state ${cls}">${esc(label)}</b></div>`;
    }else{
      badge=`<span class="lm-badge">${esc(platLabel(m))}</span>`;
      const end=Date.parse(openExpiryIso(db,m)),start=Date.parse(m.createdAt||0)||end,total=Math.max(1,end-start),left=Math.max(0,end-Date.now());
      timeTile=`<div class="mc-tile"><small>EXPIRES IN</small><b>${LM.clock}<span data-countdown="${new Date(end).toISOString()}" data-done="Closing">${Math.ceil(left/60000)}m</span></b><i class="mc-bar"><i style="width:${Math.round(left/total*100)}%"></i></i></div>`;
    }
    const cta=tab==='ongoing'?'Watch match':mismatch&&m.strictPlatformLock?'View match':'Join match';
    const price=m.free?`<span><small>ENTRY FEE</small><b>Free</b></span><span class="mc-arrow" aria-hidden="true">→</span><span class="mc-prize"><small>PRIZE</small><b>Rank only</b></span>`:`<span><small>ENTRY FEE</small><b>${base.tokenIcon('small')}${tokenNumber(m.entryCents)}</b></span><span class="mc-arrow" aria-hidden="true">→</span><span class="mc-prize"><small>PRIZE</small><b>${LM.crown}${tokenNumber(win)}</b></span>`;
    return `<a class="mcard mc-simple lm-card" href="/matches/${esc(m.id)}"><div class="mc-head"><b class="mc-title">${esc(title)}</b>${badge}<span class="lm-game" title="Roblox">${base.brandIcon('roblox')}</span></div><div class="mc-tags"><span>${esc(m.region)}</span>${enabledGames(db).length>1?`<span>${esc(gameName(db,m.gameId))}</span>`:''}<span class="v">First to ${ft}</span>${mismatch?`<span class="mc-warn" title="The creator prefers ${esc(m.platformPreference==='pc'?'PC':'mobile')} players">${m.strictPlatformLock?'Not your platform':'Platform warning'}</span>`:''}</div><div class="mc-tiles"><div class="mc-tile"><small>FIRST TO</small><b>${MR_ICONS.flag}${ft}</b></div>${timeTile}</div><div class="mc-money">${price}</div><span class="mc-join${tab==='ongoing'?' watch':''}">${cta}</span></a>`;
  };
  // Every link and drop-down carries all the current filters, so changing one keeps the others.
  const current={tab,game,mode,region,platform,entry,sort};
  const href=(change)=>{const q=new URLSearchParams();for(const [k,v] of Object.entries({...current,...change}))q.set(k,v||'');return '/matches?'+q.toString();};
  const tabLink=(key,label,count)=>`<a class="${tab===key?'active':''}" href="${href({tab:key})}"${tab===key?' aria-current="page"':''}>${label} <span>${count}</span></a>`;
  const opt=(value,label,sel)=>`<option value="${esc(value)}" ${sel===value?'selected':''}>${esc(label)}</option>`;
  const dd=(icon,name,label,options)=>`<span class="lm-dd">${icon}<select name="${name}" aria-label="${label}" data-autosubmit>${options}</select></span>`;
  const games=enabledGames(db);
  const bar=`<div class="lm-bar"><nav class="live-match-tabs" aria-label="Match lists">${tabLink('available','Available',availableAll.length)}${tabLink('ongoing','Ongoing',ongoingAll.length)}</nav><span class="lm-sep" aria-hidden="true"></span>
    <div class="lm-strip"><div class="lm-regions" role="group" aria-label="Region"><span class="lm-label">REGION</span><a class="lm-pill ${region?'':'on'}" href="${href({region:''})}">All</a>${db.settings.regions.map(r=>`<a class="lm-pill ${region===r?'on':''}" href="${href({region:r})}">${esc(r)}</a>`).join('')}</div>
    <form class="lm-dds" method="get" action="/matches"><input type="hidden" name="tab" value="${tab}"><input type="hidden" name="region" value="${esc(region)}">${games.length>1?dd(LM.layers,'game','Game',opt('','Game',game)+games.map(g=>opt(g.id,g.name,game)).join('')):`<input type="hidden" name="game" value="${esc(game)}">`}
      ${dd(LM.pad,'platform','Platform',opt('','Platform',platform)+opt('pc','PC',platform)+opt('mobile','Mobile',platform)+opt('both','PC + Mobile',platform))}
      ${dd(LM.layers,'mode','Mode',opt('','Mode',mode)+db.settings.modes.map(x=>opt(x,x,mode)).join(''))}
      ${dd(LM.sliders,'entry','Entry',opt('','Entry',entry)+opt('low','Up to 1 Token',entry)+opt('mid','1 – 5 Tokens',entry)+opt('high','More than 5 Tokens',entry))}
      ${dd(LM.sort,'sort','Sort',Object.entries(SORTS).map(([k,l])=>opt(k,'Sort: '+l,sort)).join(''))}
      <noscript><button class="secondary" type="submit">Apply</button></noscript>${mode||region||platform||entry||game?`<a class="lm-reset" href="/matches?reset=1&tab=${tab}">Reset</a>`:''}</form></div></div>`;
  const resultWord={won:'Victory',lost:'Defeat'};
  const lastRow=m=>{
    const o=matchOutcomeFor(db,m,user.id),t=tournamentRowResult(db,m,user.id,o);
    const amt=(c)=>o.cash?usd(c):tokenNumber(c);
    const amount=t?t.amount:o.finished?(o.net>0?'+'+amt(o.net):o.net<0?'−'+amt(-o.net):'±0'):(o.net<0?amt(-o.net)+' locked':'');
    const cls=t?t.cls:o.net>0&&o.finished?'up':o.net<0&&o.finished?'down':'';
    const word=resultWord[o.key]||(o.key==='refunded'?(m.status==='no_contest'?'No contest':'Cancelled'):o.tag);
    const side=o.key==='refunded'?'<span class="lm-row-pill">Refunded</span>':`<span class="lm-row-view">${o.finished?'View':'Open'}</span>`;
    return `<a class="lm-row outcome-${o.key}" href="/matches/${esc(m.id)}"><span class="lm-row-mode">${esc(String(m.mode||'1v1'))}</span><span class="lm-row-main"><b class="${o.key}">${esc(word)}</b><small>${esc(m.region)} · ${o.cash?usd(m.entryCents):tokenNumber(m.entryCents)+' Token'} entry · ${base.localTime(m.settledAt||m.cancelledAt||m.createdAt,'short')}</small></span>${side}<span class="lm-row-net ${cls}">${amount}</span></a>`;
  };
  const opponents=recent.length?`<section class="lm-panel lm-opponents"><div class="lm-panel-head"><h2>Recent opponents</h2><small>Your private markers are visible only to you.</small><form class="recent-clear" method="post" action="/recent-opponents/clear" data-confirm="Clear your recent opponents list? Your match history stays." data-confirm-title="Clear recent opponents?" data-confirm-label="Clear"><button class="link-btn" type="submit">Clear</button></form></div><div class="opponent-grid">${recent.map(x=>`<a class="opponent-card" href="/players/${encodeURIComponent(x.player.username)}">${avatar(x.player,'md')}<span><b>@${esc(x.player.username)}</b><small>${x.marker?'<em class="private-marker">★ Marked</em>':'Last played'}</small><small>${base.localTime(x.match.settledAt||x.match.createdAt,'relative')}</small></span></a>`).join('')}</div></section>`:'';
  const lastFive=`<section class="lm-panel lm-last"><div class="lm-panel-head"><h2>Your last 5 matches</h2><a href="/history">Full match history →</a></div><div class="lm-rows">${mine.length?mine.map(lastRow).join(''):'<div class="empty-state"><b>You have not played yet.</b><span>Join an open match above or create your own.</span></div>'}</div></section>`;
  return base.layout({title:'Matches',user,active:'matches',body:`<main class="app-shell live-matches-shell lm-v2">${notice(message)}
    <section class="page-head matches-page-head"><div><div class="eyebrow">PLAY NOW</div><h1>Live Matches</h1><p class="muted">Browse open challenges or follow public matches already underway.</p></div><div class="page-head-actions"><form method="post" action="/matches/quick"><button class="secondary lm-head-btn" type="submit">${LM.bolt}Quick Match</button></form><a class="button secondary lm-head-btn" href="/matches/code">${LM.link}Join by code</a><a class="button primary lm-head-btn lm-create" href="/matches/create">${LM.plus}Create match</a></div></section>
    ${bar}
    ${listed.length?`<section class="mcard-grid lm-grid" aria-label="${tab==='ongoing'?'Ongoing matches':'Available matches'}">${listed.map(card).join('')}</section>`:`<section class="panel empty-state"><b>${tab==='ongoing'?'No ongoing public matches right now.':'No public matches fit these filters.'}</b><span>${tab==='ongoing'?'Matches appear here as soon as a ready check begins.':'Try another filter, join by code, use Quick Match, or create a match.'}</span></section>`}
    <div class="lm-bottom${opponents?'':' single'}">${opponents}${lastFive}</div>
  </main>`});
}
function participantForView(match,userId){return matchPlayerIds(match).includes(userId);}
const REGION_NAMES={EU:'Europe',NA:'North America',ME:'Middle East'};
// Create match: one compact screen. Every setting is a single row of buttons; the summary
// and the Create button stay visible on the right. Ruleset is not shown (always Standard).
function createMatchPage(db,user,message='',presetIndex=null,draft=null){
  const last=user.lastMatchSettings||{},preset=Number.isInteger(presetIndex)?(user.savedMatchPresets||[])[presetIndex]||{}:{};
  const values={...last,...preset,...(draft||{})};
  // While legacy Tokens are frozen every paid match is a backed match: entries come from backed
  // Tokens or Real Money (1 Token = $1) and the winner is paid Real Money.
  const cashMode=!require('./finance').legacyUsable(db),cashLib=require('./cash'),cashBal=cashLib.cashBalances(db,user.id),feePct=cashMode?Number(require('./financeAdmin').settings(db).cashFeePercent):10;
  const balance=cashMode?cashBal.available+cashLib.tokenStakeCents(db,user.id):balanceOf(db,user.id),choices=rosterChoices(db,user);
  const min=cashMode?Math.max(Number(db.settings.minimumEntryCents||50),cashLib.CASH_MIN_STAKE):Number(db.settings.minimumEntryCents||50),max=cashMode?Math.min(Number(db.settings.maximumEntryCents||100000),cashLib.CASH_MAX_STAKE):Number(db.settings.maximumEntryCents||100000);
  const cashTermsNeeded=cashMode&&!require('./terms').accepted(db,user,'cash');
  const personalMax=max;
  const presets=db.settings.allowedEntriesCents.filter(v=>v>=min&&v<=max);
  const games=enabledGames(db);
  const selectedMode=db.settings.modes.includes(String(values.mode))?String(values.mode):'1v1';
  const selectedRegion=db.settings.regions.includes(String(values.region))?String(values.region):(user.mainRegion&&db.settings.regions.includes(user.mainRegion)?user.mainRegion:db.settings.regions[0]);
  const draftEntry=draft&&String(draft.entryPreset||'');
  const lastEntry=Number(values.entryCents||100);
  // Free matches (no entry, no prize, counted for ranks). Paid matches need usable Tokens or, while
  // legacy Tokens are frozen, real money switched on; without either, Free is the only choice.
  const freeOn=db.settings.freeMatches!==false,paidOn=!cashMode||require('./financeAdmin').realMoneyActive(db);
  const entryChoice=freeOn&&(draftEntry==='free'||(!draft&&values.free===true)||!paidOn)?'free':draftEntry==='custom'||draftEntry==='allin'?draftEntry:presets.includes(Number(draftEntry||lastEntry))?String(Number(draftEntry||lastEntry)):'custom';
  const customValue=draft?.customEntryTokens||(entryChoice==='custom'?(lastEntry/100):'');
  const ftOptions=db.settings.firstToOptions||['3','5','7'],ftWanted=require('./score').parseLabel(values.firstToLabel||values.firstTo)?.label;
  const selectedFirstTo=ftOptions.includes(ftWanted)?ftWanted:(ftOptions.includes('5')?'5':ftOptions[0]);
  const selectedPlatform=['both','pc','mobile'].includes(String(values.platformPreference))?String(values.platformPreference):'both';
  const selectedVisibility=String(values.visibility)==='private'?'private':'public';
  const spectators=values.spectatorVisible===false||values.spectatorVisible==='0'?false:true;
  const strict=values.strictPlatformLock===true||String(values.strictPlatformLock||'')==='1';
  const challengeTarget=draft?.challenge?db.users.find(u=>String(u.username).toLowerCase()===String(draft.challenge).replace(/^@/,'').toLowerCase()):null;
  const seg=(name,value,checked,label,title='')=>`<label class="seg-opt"${title?` title="${esc(title)}"`:''}><input type="radio" name="${name}" value="${esc(value)}" ${checked?'checked':''}><span>${label}</span></label>`;
  const row=(label,hint,control,extra='')=>`<div class="cm-row${extra?' '+extra:''}"><div class="cm-label"><b>${label}</b>${hint?`<small>${hint}</small>`:''}</div><div class="cm-control">${control}</div></div>`;
  const openMinutes=Math.max(5,Math.min(1440,Number(db.settings.openMatchExpiryMinutes||20)));
  return base.layout({title:'Create Match',user,active:'matches',body:`<main class="app-shell cm-page">${notice(message)}
    <header class="cm-head"><div><div class="eyebrow"><a href="/matches">MATCHES</a> / CREATE</div><h1>Create a match</h1></div><div class="cm-head-actions">${(user.savedMatchPresets||[]).slice(0,2).map((x,i)=>`<a class="button ghost small ${presetIndex===i?'active':''}" href="/matches/create?preset=${i}">${user.favoritePresetIndex===i?'★ ':''}${esc(x.name||'Preset '+(i+1))}</a>`).join('')}${user.lastMatchSettings?`<form method="post" action="/matches/quick" title="Creates a match with the same settings as your last one"><button class="secondary small" type="submit">Quick Match · same as last time</button></form>`:''}<a class="button ghost small" href="/matches">← Matches</a></div></header>
    ${challengeTarget?`<div class="challenge-banner">${avatar(challengeTarget,'md')}<div><b>You are challenging @${esc(challengeTarget.username)}</b><span>Only @${esc(challengeTarget.username)} can join, and they get a notification right away.</span></div><a class="button ghost small" href="/matches/create">Cancel challenge</a></div>`:''}
    ${base.recordTip('create')}
    <form method="post" action="/matches/create" class="cm-form" id="createMatchForm" novalidate>${challengeTarget?`<input type="hidden" name="challenge" value="${esc(challengeTarget.username)}">`:''}
      <section class="panel cm-settings">
        ${games.length>1?row('Game','',`<div class="seg">${games.map((g,i)=>seg('gameId',g.id,String(values.gameId||games[0].id)===g.id,esc(g.name),g.platform)).join('')}</div>`):`<input type="hidden" name="gameId" value="${esc(games[0].id)}">`}
        ${row('Mode','',`<div class="seg">${seg('mode','1v1',selectedMode==='1v1','1v1','Just you')}${db.settings.modes.includes('2v2')?seg('mode','2v2',selectedMode==='2v2','2v2','You + one teammate'):''}</div><div class="cm-inline" id="twoVTwoRoster" ${selectedMode==='2v2'?'':'hidden'}>${teamPicker(db,user,choices,{selected:values.rosterChoice||'',entryMode:values.teammateEntry==='cover'?'cover':'split'})}</div><p class="field-error" id="rosterError" hidden>Choose your teammate first.</p>`)}
        ${row('Entry',paidOn?'You have '+money(balance):'Paid matches return when payments open',`<div class="seg seg-wrap">${freeOn?seg('entryPreset','free',entryChoice==='free','Free','No entry and no prize. The result counts for your rating and rank.'):''}${paidOn?'':'<span hidden>'}${presets.map(v=>seg('entryPreset',String(v),entryChoice===String(v),base.tokenIcon('tiny')+tokenNumber(v))).join('')}${seg('entryPreset','custom',entryChoice==='custom','Custom')}${seg('entryPreset','allin',entryChoice==='allin','All in','Use your whole available balance')}${paidOn?'':'</span>'}</div><div class="cm-inline" id="customEntry" ${entryChoice==='custom'?'':'hidden'}><div class="input-with-coin">${base.tokenIcon('small')}<input type="number" name="customEntryTokens" inputmode="decimal" min="${min/100}" max="${personalMax/100}" step="0.01" value="${esc(String(customValue||''))}" placeholder="e.g. 3.5" aria-label="Custom entry in Tokens"></div><small>${money(min)}–${money(personalMax)}</small></div><p class="field-error" id="entryError" hidden></p>`)}
        ${row('First to','Round wins needed · 3+2 = first to 3, win by 2',`<div class="seg seg-wrap">${ftOptions.map(n=>{const f=require('./score').parseLabel(n);return seg('firstTo',n,selectedFirstTo===n,esc(n),f.winBy?'First to '+f.firstTo+', win by '+f.winBy+': at '+f.firstTo+'-'+(f.firstTo-f.winBy+1)+' keep playing until someone leads by '+f.winBy:'First to '+f.firstTo+' round wins')}).join('')}</div>`)}
        ${row('Region','',`<div class="seg">${db.settings.regions.map(r=>seg('region',r,selectedRegion===r,esc(r),REGION_NAMES[r]||r)).join('')}</div>`)}
        ${row('Platform','',`<div class="seg">${seg('platformPreference','both',selectedPlatform==='both','Any')}${seg('platformPreference','pc',selectedPlatform==='pc','PC')}${seg('platformPreference','mobile',selectedPlatform==='mobile','Mobile')}</div><label class="cm-switch" id="strictLock" ${selectedPlatform==='both'?'hidden':''}><input type="checkbox" name="strictPlatformLock" value="1" ${strict?'checked':''}><span>Only this platform</span></label>`)}
        ${row('Who can join','',challengeTarget?`<span class="cm-note">Only @${esc(challengeTarget.username)}</span><input type="hidden" name="visibility" value="private">`:`<div class="seg">${seg('visibility','public',selectedVisibility==='public','Public','Anyone can find and join')}${seg('visibility','private',selectedVisibility==='private','Private','Only players with your code')}</div>`+`<label class="cm-switch"><input type="checkbox" name="spectatorVisible" value="1" ${spectators?'checked':''}><span>Spectators</span></label>`)}
        ${row('Save as preset','Optional',`<input class="cm-preset" name="savePresetName" maxlength="24" placeholder="e.g. EU 1v1" value="${esc(draft?.savePresetName||'')}">`,'cm-row-quiet')}
      </section>
      <aside class="panel cm-summary">
        <div class="cm-sum-big"><small>YOU PUT IN</small><b id="sumEntry">—</b></div>
        <div class="cm-sum-big win"><small>WINNER GETS</small><b id="sumWin">—</b></div>
        <dl class="summary-lines"><div><dt>Match</dt><dd id="sumFormat">—</dd></div><div><dt>Total pool</dt><dd id="sumPool">—</dd></div><div><dt>Platform fee</dt><dd id="sumFee">10%</dd></div><div><dt>Who can join</dt><dd id="sumVis">—</dd></div><div><dt>Balance after</dt><dd id="sumAfter">—</dd></div></dl>
        ${cashMode&&paidOn?`<p class="create-note" id="cashNote">The winner is paid in <b>Real Money</b> (held ${require('./financeAdmin').settings(db).winnerHoldDays} days, then withdrawable). Only backed Tokens and Real Money can be entered.</p>`:''}
        ${cashTermsNeeded&&paidOn?`<label class="check-inline" id="cashTerms"><input type="checkbox" name="acceptCashTerms" value="1" required><span>I accept the <a href="/terms/money/cash" target="_blank" rel="noopener">cash-prize match terms</a> (asked once).</span></label>`:''}
        <button class="primary big create-submit" type="submit">Create match</button>
        <p class="create-note" id="entryNote">Your entry is locked until the match ends. If nobody joins within ${openMinutes} minutes, it comes back automatically.</p>
      </aside>
    </form>
    <script nonce="${CSP_MARK}" data-soft>(()=>{const f=document.getElementById('createMatchForm');if(!f)return;const balance=${balance},min=${min},max=${Math.min(personalMax,max)},cash=${cashMode?'true':'false'},feePct=${feePct};const $=id=>document.getElementById(id);const val=n=>f.querySelector('input[name="'+n+'"]:checked')?.value;const fmt=c=>{const v=c/100;return(Number.isInteger(v)?v:v.toFixed(2).replace(/0$/,''))+' Token'+(v===1?'':'s')};const usdf=c=>'$'+(c/100).toFixed(2);const coin='<span class="pf-token-icon small" aria-hidden="true">TB</span>';const regionNames=${JSON.stringify(REGION_NAMES)};function entryCents(){const c=val('entryPreset');if(c==='free')return 0;if(c==='allin')return balance;if(c==='custom'){const n=Number(f.customEntryTokens.value);return Number.isFinite(n)&&n>0?Math.round(n*100):0}return Number(c)||0}function update(){const mode=val('mode')||'1v1',plat=val('platformPreference')||'both',choice=val('entryPreset');$('twoVTwoRoster').hidden=mode!=='2v2';$('customEntry').hidden=choice!=='custom';$('strictLock').hidden=plat==='both';{const sp=f.querySelector('.tp-splits');if(sp)sp.hidden=choice==='free'}if(choice==='free'){$('sumEntry').textContent='Free';$('sumWin').textContent='Rank only';$('sumPool').textContent='—';$('sumFee').textContent='None';$('sumAfter').textContent=fmt(balance);$('sumAfter').classList.remove('bad');const ft0=String(val('firstTo')||'5').split('+');$('sumFormat').textContent=mode+' · '+(regionNames[val('region')]||val('region')||'')+' · First to '+ft0[0]+(ft0[1]?', win by '+ft0[1]:'');$('sumVis').textContent=(f.challenge?'Only @'+f.challenge.value:val('visibility')==='private'?'Private code':'Anyone')+(f.spectatorVisible&&f.spectatorVisible.checked?' · spectators on':'');$('entryError').hidden=true;delete f.dataset.confirm;const t=$('cashTerms');if(t){t.hidden=true;t.querySelector('input').required=false}if($('cashNote'))$('cashNote').hidden=true;$('entryNote').textContent='Free match: nothing is locked and nobody is paid. Wins and losses count for your rating and rank.';return ''}{const t=$('cashTerms');if(t){t.hidden=false;t.querySelector('input').required=true}if($('cashNote'))$('cashNote').hidden=false;$('entryNote').textContent='Your entry is locked until the match ends. If nobody joins within ${openMinutes} minutes, it comes back automatically.'}const e=entryCents(),players=mode==='2v2'?4:2,pool=e*players,fee=Math.round(pool*feePct/100),win=pool-fee;const pays=e*(mode==='2v2'&&val('teammateEntry')==='cover'?2:1);$('sumEntry').innerHTML=e?coin+fmt(pays)+(pays>e?' <small>(both entries)</small>':''):'Choose an amount';$('sumWin').innerHTML=e?(cash?usdf(win)+' <small>Real Money</small>':coin+fmt(win)):'—';const ft=String(val('firstTo')||'5').split('+');$('sumFormat').textContent=mode+' · '+(regionNames[val('region')]||val('region')||'')+' · First to '+ft[0]+(ft[1]?', win by '+ft[1]:'');$('sumPool').textContent=e?fmt(pool):'—';$('sumFee').textContent=e?(cash?usdf(fee):fmt(fee))+' ('+feePct+'%)':feePct+'%';$('sumVis').textContent=(f.challenge?'Only @'+f.challenge.value:val('visibility')==='private'?'Private code':'Anyone')+(f.spectatorVisible&&f.spectatorVisible.checked?' · spectators on':'');const after=balance-pays;$('sumAfter').textContent=e?fmt(Math.max(0,after)):'—';$('sumAfter').classList.toggle('bad',after<0);let err='';if(choice==='custom'&&!e)err='Type how many Tokens you want to put in.';else if(e&&e<min)err='The minimum entry is '+fmt(min)+'.';else if(e>max)err='The maximum entry is '+fmt(max)+'.';else if(e>balance)err='You only have '+fmt(balance)+' available.';$('entryError').textContent=err;$('entryError').hidden=!err;if(choice==='allin')f.dataset.confirm='All in locks your whole available balance ('+fmt(balance)+') as your entry. Continue?';else delete f.dataset.confirm;return err}f.addEventListener('input',update);f.addEventListener('change',update);f.addEventListener('submit',e=>{const err=update();const needTeammate=(val('mode')==='2v2')&&!(f.rosterChoice&&f.rosterChoice.value);$('rosterError').hidden=!needTeammate;if(err||needTeammate){e.preventDefault();e.stopImmediatePropagation();(needTeammate?$('twoVTwoRoster'):$('entryError')).scrollIntoView({behavior:'smooth',block:'center'})}},true);update()})()</script>
  </main>`});
}

// A chat line is either text or a sticker (stickers are bought in the Shop, used only here).
// Proof sent in the chat: pictures and short videos (players of the match and staff see them), and
// https links (Streamable and others) open in a new tab.
function chatLinks(text){return esc(text).replace(/https:\/\/[^\s<"']+/g,(u)=>`<a href="${u}" target="_blank" rel="noopener noreferrer nofollow">${u}</a>`);}
function chatFiles(list,files){
  if(!Array.isArray(list)||!list.length)return '';
  if(!files)return '<p class="chat-file-hidden">Proof file (only the players and staff can see it)</p>';
  return `<div class="chat-files">${list.map(a=>a.kind==='video'?`<video class="chat-video" src="${esc(a.url)}" controls preload="metadata" title="${esc(a.name||'Video')}"></video>`:`<a class="chat-image" href="${esc(a.url)}" target="_blank" rel="noopener"><img src="${esc(a.url)}" alt="${esc(a.name||'Picture')}" loading="lazy"></a>`).join('')}</div>`;
}
function chatBody(x,mask=(t)=>t,files=false){
  if(x.sticker){const art=require('./stickers').stickerArt(x.sticker);return art?`<div class="chat-sticker" title="${esc(require('./stickers').sticker(x.sticker)?.name||'Sticker')}">${art}</div>`:'<p>(sticker)</p>';}
  return `${x.content?`<p>${chatLinks(mask(x.content||''))}</p>`:''}${chatFiles(x.attachments,files)}`;
}
// The sticker button next to Send: a small pop-over with the stickers this player owns.
function stickerPicker(m,user){
  const owned=require('./shop').ownedStickers(user);
  const icon='<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M15 3H6a3 3 0 0 0-3 3v12a3 3 0 0 0 3 3h7l8-8V6a3 3 0 0 0-3-3z"/><path d="M13 21v-5a3 3 0 0 1 3-3h5"/><path d="M8.5 9.5h.01M13.5 9.5h.01M8.5 14a4 4 0 0 0 5 0"/></svg>';
  const grid=owned.length?`<div class="sticker-grid">${owned.map(x=>`<button type="submit" class="sticker-choice" formaction="/matches/${esc(m.id)}/sticker" formnovalidate name="sticker" value="${esc(x.id)}" title="Send ${esc(x.name)}" aria-label="Send the ${esc(x.name)} sticker">${x.art()}<span>${esc(x.name)}</span></button>`).join('')}</div>`:`<p class="sticker-empty">You have no stickers yet.</p><a class="button secondary small" href="/shop?tab=stickers">Get stickers in the Shop</a>`;
  return `<details class="sticker-picker"><summary class="sticker-toggle" title="Stickers" aria-label="Stickers">${icon}</summary><div class="sticker-pop" role="group" aria-label="Your stickers"><div class="sticker-pop-head"><b>Your stickers</b><small>${owned.length} of ${require('./stickers').STICKERS.length}</small></div>${grid}</div></details>`;
}
// No-show claim controls for matches that started without a ready check.
function noShowBlock(m,user,mySide){
  const T=require('./tournaments'),c=m.noShowClaim,captain=[m.creatorId,m.joinerId].includes(user.id);
  const openAt=new Date(Date.parse(m.startedAt||0)+T.NO_SHOW_CLAIM_MINUTES*60000).toISOString();
  const open=c&&!c.answeredAt&&!c.resolvedAt;
  if(open){
    const mine=sideIds(m,mySide).includes(c.byUserId);
    const tour=Boolean(m.tournamentId||m.source==='tournament');
    return mine?`<div class="noshow-box wait"><b>No-show claimed</b><span>If they do not press "I'm here" in ${base.countdown(c.answerBy,'a moment')}, ${tour?'staff decide this match.':'you win this match.'}</span></div>`
      :`<form class="noshow-box alert" method="post" action="/matches/${esc(m.id)}/here"><b>Your opponent says you are not here</b><span>Press the button within ${base.countdown(c.answerBy,'a moment')} or ${tour?'staff decide this match.':'you lose this match.'}</span><button class="primary big" type="submit">I'm here</button></form>`;
  }
  if(!captain)return '';
  if(Date.now()<Date.parse(openAt))return `<div class="noshow-box"><span>Opponent not here? You can claim a no-show in ${base.countdown(openAt,'now')}.</span></div>`;
  if(c&&c.answeredAt)return '<div class="noshow-box"><span>The no-show claim was answered. If someone still does not play, press Call staff.</span></div>';
  if(m.status!=='active'||(m.reports||[]).length)return '';
  return `<form class="noshow-box" method="post" action="/matches/${esc(m.id)}/no-show" data-confirm="Claim that your opponent did not show up? They get 3 minutes to answer. If they do not, ${m.tournamentId||m.source==='tournament'?'staff decide the match':'you win'}." data-confirm-tone="danger" data-confirm-title="Opponent did not show up?"><span>Opponent still not here?</span><button class="danger small" type="submit">Opponent didn't show</button></form>`;
}
// Admin → Platform → Games: the game's Roblox identity (lib/robloxGames.js) and what Roblox confirmed.
function robloxIdentityFields(g){
  const id=require('./robloxGames').identity(g);
  return `<label class="field"><span>Roblox Universe ID</span><input name="robloxUniverseId" inputmode="numeric" maxlength="20" pattern="\\d{1,20}" value="${esc(id.universeId)}" placeholder="Experience ID"></label><label class="field"><span>Roblox Place IDs</span><input name="robloxPlaceIds" maxlength="440" value="${esc(id.placeIds.join(', '))}" placeholder="Optional · comma separated"></label>`;
}
function robloxStatusLine(g){
  const rg=require('./robloxGames'),id=rg.identity(g),st=rg.status(g);
  const check=id.universeId?`<button class="ghost small" type="submit" formaction="/admin/games/${esc(g.id)}/roblox-check" formnovalidate>Check with Roblox again</button>`:'';
  let text;
  if(st.state==='unconfigured')text='<b>Not set up.</b> Tournament host links for this game are refused until its Roblox Universe ID is saved and confirmed.';
  else if(st.state==='pending')text='<b>Checking with Roblox…</b> Refresh in a minute.'+(g.robloxCheck&&g.robloxCheck.lastError?' Last try: '+esc(g.robloxCheck.lastError):'');
  else if(st.state==='failed')text='<b>Not confirmed:</b> '+esc(st.error);
  else{
    const bad=Object.entries(st.detail).filter(([,v])=>v.status!=='verified').map(([p,v])=>esc(p)+(v.status==='not_found'?' (not found on Roblox)':' (belongs to universe '+esc(v.universeId)+')'));
    text=`<b>Confirmed by Roblox:</b> ${esc(st.name||'experience')} · universe ${esc(id.universeId)} · accepted places ${st.places.map(esc).join(', ')}${st.rootPlaceId?' (start place '+esc(st.rootPlaceId)+' from Roblox)':''}${bad.length?' · <b>refused:</b> '+bad.join(', '):''} · checked ${base.localTime(st.checkedAt,'short')}`;
  }
  return `<p class="game-roblox-status muted">${text} ${check}</p>`;
}
// "1v1 Tournament" for tournament matches, otherwise just the mode.
function matchTitle(m){return String(m.mode||'1v1')+(m.tournamentId||m.source==='tournament'?' Tournament':'');}
const MATCH_STATE_LABELS={waiting:'Waiting for an opponent',ready:'Ready check',active:'Live · playing',confirming:'Confirming the result',disputed:'Dispute · proof needed',staff_review:'Staff review',settled:'Finished',cancelled:'Cancelled · refunded',no_contest:'No contest · refunded'};
const MATCH_STEPS=['Waiting for opponent','Ready up','Match started','Match concluded'];
const STAFF_CALL_REASONS=[['not_marking','Opponent is not reporting the right result'],['cheating','Opponent is cheating'],['rules','Rules or settings were broken'],['host_server','Problem with the host server'],['left','A player left or is AFK'],['technical','Technical problem'],['other','Something else']];
function openExpiryIso(db,m){
  const own=Date.parse(m.openExpiresAt||'');
  if(Number.isFinite(own))return new Date(own).toISOString();
  const minutes=Math.max(5,Math.min(1440,Number(db.settings?.openMatchExpiryMinutes||20)));
  return new Date(Date.parse(m.createdAt||0)+minutes*60000).toISOString();
}
// Verified Roblox account (OAuth) for "Playing as". Always the main username, never the display name.
function robloxAccount(u){const c=u?.connections?.roblox;return c&&c.connected&&c.username?c:null;}
function robloxProfileUrl(c){return c.profileUrl&&/^https:\/\/www\.roblox\.com\//.test(c.profileUrl)?c.profileUrl:'https://www.roblox.com/users/'+encodeURIComponent(String(c.userId||''))+'/profile';}
// Match events drawn in the staff colour: staff calls and everything about a staff case.
const STAFF_EVENTS=['staff_call','staff_join','disputed','staff_review','no_result','proof_expired','rematch_required','rematch_started','rematch_closed'];
// The start of play (Ready by all, a tournament match that starts right away, a staff rematch) is
// written once by the server at that moment (lib/v9.js, lib/tournaments.js, lib/disputes.js); the
// chat shows it as a highlighted banner.
const START_EVENTS=['started','rematch_started'];
const FEED_MAX=500;
const mrIcon=(d)=>`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const MR_ICONS={
  region:mrIcon('<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/>'),
  platform:mrIcon('<rect x="2" y="6" width="20" height="12" rx="4"/><path d="M7 12h4M9 10v4M15.5 11h.01M18 13h.01"/>'),
  flag:mrIcon('<path d="M4 21V4M4 4h12l-2 4 2 4H4"/>'),
  link:mrIcon('<path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7"/><path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7"/>'),
  server:mrIcon('<rect x="3" y="4" width="18" height="7" rx="2"/><rect x="3" y="13" width="18" height="7" rx="2"/><path d="M7 7.5h.01M7 16.5h.01"/>'),
  pad:mrIcon('<rect x="2.5" y="7" width="19" height="11" rx="5"/><path d="M7 11v3M5.5 12.5h3M16 11.5h.01M18 13.8h.01"/>'),
  trophy:mrIcon('<path d="M7 4h10v5a5 5 0 0 1-10 0zM7 6H4v2a3 3 0 0 0 3 3M17 6h3v2a3 3 0 0 1-3 3M12 14v4M8 20h8"/>'),
  headset:mrIcon('<path d="M4 14v-2a8 8 0 0 1 16 0v2M4 14h3v5H5a1 1 0 0 1-1-1zM20 14h-3v5h2a1 1 0 0 0 1-1z"/>'),
  check:mrIcon('<path d="m5 12.5 4.5 4.5L19 7.5"/>'),
  x:mrIcon('<path d="M7 7l10 10M17 7 7 17"/>'),
  crown:mrIcon('<path d="M3 7l4.5 4L12 4l4.5 7L21 7l-2 12H5z"/>'),
  upload:mrIcon('<path d="M12 16V4M7 9l5-5 5 5M4 20h16"/>'),
  doc:mrIcon('<path d="M6 3h8l4 4v14H6zM9 12h6M9 16h6"/>'),
  send:mrIcon('<path d="M21 3 10 14M21 3l-7 18-4-7-7-4z"/>'),
  mode:mrIcon('<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20a6.5 6.5 0 0 1 13 0"/><path d="M16 4.5a3.5 3.5 0 0 1 0 7M18 14.2a6.5 6.5 0 0 1 3.5 5.8"/>')
};
// Join Server (owner request, October 2026): the match's own saved server link, checked again
// before it is shown with the same rules as posting one (lib/robloxGames.js regularServerLink:
// a Roblox server or game link only, rebuilt from its checked parts). Anything else shows the
// red "no valid link" state. Opening it is left to the browser and the operating system (on
// phones a roblox.com link can open the Roblox app; that depends on the device).
function joinableServerLink(value){return require('./robloxGames').regularServerLink(value).url||''}
function joinServerBox(m,{isHost=false,hostLabel='the host'}={}){
  const link=joinableServerLink(m.hostServerUrl);
  const icon=MR_ICONS.server;
  if(!link){
    const why=m.hostServerUrl
      ?'The saved server link is not a valid Roblox link, so it cannot be opened. '+(isHost?'Post your Roblox private server link again in the Host server tab.':'The host needs to post it again.')
      :isHost?'You are the host: post your Roblox private server link in the Host server tab.':'Waiting for '+hostLabel+' to post the server link.';
    return `<div class="mr-join is-missing" role="status"><div class="mr-join-buttons"><button class="button primary mr-join-btn" type="button" disabled aria-disabled="true">${icon} Join Server</button></div><p class="mr-join-why"><b>${m.hostServerUrl?'No valid server link':'No server link yet'}</b> ${esc(why)}</p></div>`;
  }
  // The Roblox app link (roblox://placeId=…&linkCode=…) exists only for /games/<place> links.
  const app=require('./robloxGames').appLink(link);
  return `<div class="mr-join"><div class="mr-join-buttons"><a class="button primary mr-join-btn" href="${esc(link)}" target="_blank" rel="noopener noreferrer">${icon} Join Server</a><button class="button secondary mr-join-copy" type="button" data-server-copy="${esc(link)}">Copy link</button></div>${app?`<p class="mr-join-app"><a href="${esc(app)}">Open in the Roblox app</a> <span>Opens the Roblox app directly when it is installed. If nothing happens, use Join Server.</span></p>`:''}<p class="mr-join-help">Join Server opens Roblox through your browser. If Roblox does not open, tap Copy link and paste it into your browser, or open it on a device with Roblox installed.</p><p class="mr-join-msg" aria-live="polite"></p><input class="mr-join-field" type="text" value="${esc(link)}" readonly aria-label="Server link" hidden></div>`;
}
// watcher=false: a possible opponent let in only to press Join (lib/v9.js watchesMatch), who
// gets no events, chat or staff call.
function matchPage(db,user,m,message='',{watcher=true}={}){
  const matchRules=require('./rules');
  const creatorIds=sideIds(m,'creator'),joinerIds=sideIds(m,'joiner'),allIds=matchPlayerIds(m);
  const a=p(db,m.creatorId),b=p(db,m.joinerId),participant=allIds.includes(user.id),captain=[m.creatorId,m.joinerId].includes(user.id);
  const mySide=sideFor(m,user.id),oppSide=mySide==='creator'?'joiner':mySide==='joiner'?'creator':null;
  const oppIds=oppSide?sideIds(m,oppSide):[];
  // Team names for results and votes that never reveal a hidden opponent.
  const teamLabel=(side)=>participant?(side===mySide?'Your team':'The other team'):(side==='creator'?'Team A':'Team B');
  const ready=m.readyUserIds||[],selfReady=ready.includes(user.id),resultAt=m.resultAvailableAt?shop.reportOpensAt(db,m,user):0;
  const resultOpen=resultAt&&Date.now()>=resultAt;
  const platformMismatch=participant?false:(user.platformPreference!=='both'&&m.platformPreference!=='both'&&user.platformPreference!==m.platformPreference);
  const strictMismatch=platformMismatch&&m.strictPlatformLock;
  const report=(m.reports||[]).find(r=>r.reporterId===user.id);
  const evidenceRound=Number(m.evidenceRound||1);
  const currentEvidence=(m.evidence||[]).filter(e=>Number(e.round||1)===evidenceRound);
  const evidence=currentEvidence.find(e=>e.userId===user.id);
  const expectedPlayers=m.mode==='2v2'?4:2,pot=Number(m.entryCents||0)*expectedPlayers,fee=Math.round(pot*(m.prizeCurrency==='USD'?Number(m.cashFeePercent??require('./financeAdmin').settings(db).cashFeePercent):10)/100),winnerTake=pot-fee;
  const hideMatch=participant&&Boolean(user.streamerMode?.enabled&&user.streamerMode?.hideMatchDetails);
  const tournamentMatch=Boolean(m.tournamentId||m.source==='tournament'),tournament=tournamentMatch?(db.tournaments||[]).find(t=>t.id===m.tournamentId):null;
  const nextClosesAt=Date.parse(m.settledAt||0)?Date.parse(m.settledAt)+2*60*1000:0,nextOpen=!tournamentMatch&&String(m.status)==='settled'&&!m.nextMatchId&&Date.now()<nextClosesAt;
  const shownMatchId=hideMatch?'mat_••••••••':m.id,shownPrivateCode=hideMatch?'••••••••':m.privateCode;
  const status=String(m.status||'waiting'),finished=['settled','cancelled','no_contest'].includes(status);
  const winnerIds=Array.isArray(m.winnerPlayerIds)&&m.winnerPlayerIds.length?m.winnerPlayerIds:(m.winnerId?[m.winnerId]:[]);
  const staffCall=m.staffCall&&m.staffCall.open?m.staffCall:null;
  // Only the players in the match and staff (Support or Match decisions) can write; everyone
  // else can read along but not comment. Same rule as the chat route.
  const chatStaff=!participant&&(require('./roles').can(db,user,'support')||require('./roles').can(db,user,'disputes'));
  const canChat=chatStaff||(participant&&(activeMatchStatuses.has(status)||Boolean(staffCall)));
  // Call staff: only while the match is being played, once per player.
  const staffCallUsed=(Array.isArray(m.staffCallUsedBy)?m.staffCallUsedBy:(m.staffCall?.byUserId?[m.staffCall.byUserId]:[])).includes(user.id);
  const canCallStaff=participant&&!staffCall&&!staffCallUsed&&['active','confirming','disputed','staff_review'].includes(status);
  // Tournament matches have a host picked at random (m.hostUserId); other matches: the creator hosts.
  const hostId=m.hostUserId||m.creatorId,host=m.hostUserId?p(db,m.hostUserId):a,hostRbx=robloxAccount(host),seesServer=participant||user.isAdmin;
  const gName=require('./store').playerGameName(db,m.gameId);
  // The feed shows the newest stretch of the match (at most FEED_MAX events and messages, both cut at
  // the same moment: lib/feedWindow.js), like the live updates; older ones load on demand ("Load
  // earlier messages", /live?before_ev=&before_ch=). Nothing is deleted.
  const evAll=watcher?(m.events||[]):[],chAll=watcher?(m.chat||[]):[],{evFrom,chFrom}=require('./feedWindow').feedWindow(evAll,chAll,{limit:FEED_MAX});
  const feed=[...evAll.slice(evFrom).map(x=>({...x,feedType:'event'})),...chAll.slice(chFrom).map(x=>({...x,feedType:'chat'}))].sort((x,y)=>new Date(x.createdAt)-new Date(y.createdAt));
  // Hidden opponents (lib/identity.js): who this viewer may not see yet.
  const hid=identity.hiddenIds(db,m,user),mask=(t)=>identity.maskText(db,m,user,t);
  // Proof files in the chat: the players of this match and staff who handle matches.
  const fileViewer=participant||['support','disputes','match_control','tournaments'].some(k=>require('./roles').can(db,user,k));
  // The same key /live sends (lib/feedWindow.js viewKey): when it changes, the page redraws the feed.
  const feedView=require('./feedWindow').viewKey(m,hid,fileViewer,uid=>require('./store').userById(db,uid)?.username);
  const system=(x)=>`<div data-k="e" class="match-system-event ${STAFF_EVENTS.includes(x.type)?'staff':''}${START_EVENTS.includes(x.type)?' start':''}"><span aria-hidden="true">●</span><p>${esc(mask(x.text||x.type))}</p><small>${base.localTime(x.createdAt,'time')}</small></div>`;
  // Chat faces (owner choice R12): each player's avatar, names coloured by side; the live update
  // below uses the same faces.
  // Keyed like /live (identity.maskId), so a hidden player's real ID never reaches the page; anyone
  // hidden (a player who left before the start too) gets the "?" face, never their initials.
  const faceKey=(uid)=>identity.maskId(db,m,user,uid),hiddenFace='<span class="avatar sm mr-hidden-avatar"><span>?</span></span>';
  const faces={};for(const uid of allIds)faces[faceKey(uid)]={a:hid.has(uid)?hiddenFace:avatar(p(db,uid),'sm'),s:creatorIds.includes(uid)?'creator':'joiner'};
  const face=(uid,name)=>hid.has(uid)?hiddenFace:faces[faceKey(uid)]?.a||`<span class="avatar sm"><span>${esc(initials(name||'?'))}</span></span>`;
  const chat=(x)=>{const u=p(db,x.userId),hidden=hid.has(x.userId),staffMsg=x.staff&&!hidden;const who=hidden?identity.alias(m,x.userId,user):'@'+(u?.username||'Player');return `<div data-k="c" class="match-chat-message ${x.userId===user.id?'mine':''} ${staffMsg?'staff':''} side-${faces[faceKey(x.userId)]?.s||'other'}">${face(x.userId,u?.username)}<b>${esc(who)}${staffMsg&&u?base.roleTag(u,true,true):staffMsg?'<em class="mr-staff-badge">STAFF</em>':''}</b>${chatBody(x,mask,fileViewer)}<small>${base.localTime(x.createdAt,'time')}</small></div>`};
  const teamName=(side)=>{const teamId=side==='creator'?m.creatorTeamId:m.joinerTeamId;if(teamId&&sideIds(m,side).some(uid=>hid.has(uid)))return 'Opposing team';return (db.teams||[]).find(t=>t.id===teamId)?.name||null};
  const platformValue=m.platformPreference==='pc'?(m.strictPlatformLock?'PC only':'PC'):m.platformPreference==='mobile'?(m.strictPlatformLock?'Mobile only':'Mobile'):'Any';

  // ---------- Teams ----------
  const tag=(text,cls='')=>`<em class="mr-tag ${cls}">${text}</em>`;
  const renderPlayer=(uid,side)=>{
    if(hid.has(uid)){
      const isCapH=uid===(side==='creator'?m.creatorId:m.joinerId),isReadyH=ready.includes(uid);
      const stateH=finished?'':`<span class="mr-ready ${isReadyH?'is-ready':''}">${isReadyH?'✓ Ready':status==='waiting'?'Joined':'Not ready'}</span>`;
      return `<div class="mr-player mr-player-hidden"><span class="avatar md mr-hidden-avatar" aria-hidden="true"><span>?</span></span><div class="mr-player-text"><div class="mr-player-name"><b>${esc(identity.alias(m,uid,user))}</b></div><div class="mr-tags">${isCapH?tag('Captain','captain'):''}${(m.hostUserId?m.hostUserId===uid:m.creatorId===uid&&!tournamentMatch)?tag('Host','host'):''}</div></div>${stateH}<div class="mr-playing-as"><span class="mr-no-roblox">Name shown when both sides are ready</span></div></div>`;
    }
    const pl=p(db,uid),isCap=uid===(side==='creator'?m.creatorId:m.joinerId),isOpp=participant&&oppIds.includes(uid),mark=isOpp?markerFor(db,user.id,uid):null,isReady=ready.includes(uid);
    const rbx=robloxAccount(pl),paid=(m.winnerPayouts||[]).find(x=>x.userId===uid&&Number(x.amountCents)>0);
    const state=status==='settled'?(paid?`<span class="mr-paid" title="Received ${esc(money(paid.amountCents))}">${base.tokenIcon('small')}<b>+${tokenNumber(paid.amountCents)}</b></span>`:'')
      :finished?'':`<span class="mr-ready ${isReady?'is-ready':''}">${isReady?'✓ Ready':status==='waiting'?'Joined':'Not ready'}</span>`;
    const tags=[uid===user.id?tag('You','you'):'',isCap?tag('Captain','captain'):'',(m.hostUserId?m.hostUserId===uid:m.creatorId===uid&&!tournamentMatch)?tag('Host','host'):'',mark?tag('★ Marked','marked'):''].join('');
    // Teammate cover (2v2): who paid whose entry, and the Cover button for the captain.
    const coverer=m.coveredBy&&m.coveredBy[uid],covering=Object.entries(m.coveredBy||{}).filter(([,c])=>c===uid).map(([mid])=>p(db,mid)?.username||'teammate');
    const coverTags=(coverer?`<em class="mr-tag cover" title="Entry paid by @${esc(p(db,coverer)?.username||'captain')}">${base.tokenIcon('small')} Covered</em>`:'')+(covering.length?`<em class="mr-tag cover" title="Paid the entry for @${esc(covering.join(', @'))}">${base.tokenIcon('small')} Covers @${esc(covering.join(', @'))}</em>`:'');
    return `<div class="mr-player">${avatar(pl,'md')}<div class="mr-player-text"><div class="mr-player-name"><a class="${vipClass(pl)}" href="/players/${encodeURIComponent(pl?.username||'')}" data-player-card="${esc(pl?.username||'')}">@${esc(pl?.username||'Unknown')}</a></div><div class="mr-tags">${tags}${coverTags}</div>${mark?.note?`<small class="mr-marker-note">${esc(mark.note)}</small>`:''}</div>${state}<div class="mr-playing-as">${rbx?`<span>Playing as</span><a href="${esc(robloxProfileUrl(rbx))}" target="_blank" rel="noopener" title="Open Roblox profile">${esc(rbx.username)}</a><button class="mr-copy" type="button" data-copy="${esc(rbx.username)}" title="Copy Roblox username">Copy</button>`:'<span class="mr-no-roblox">Roblox not linked</span>'}</div></div>`;
  };
  const renderSide=(side)=>{
    const ids=side==='creator'?creatorIds:joinerIds,name=teamName(side),mine=mySide===side,capId=side==='creator'?m.creatorId:m.joinerId;
    const readyCount=ids.filter(uid=>ready.includes(uid)).length;
    const eyebrow=side==='creator'?'CREATING TEAM':'JOINING TEAM';
    const title=name||(ids.length?(hid.has(capId)?identity.alias(m,capId,user):p(db,capId)?.username||'Player'):'Open');
    const hostHere=!finished&&ids.includes(hostId)&&Boolean(m.hostUserId||!tournamentMatch);
    const result=status==='settled'&&ids.length?(winnerIds.includes(capId)?'<span class="mr-result win">🏆 Victory</span>':'<span class="mr-result loss">✕ Defeat</span>')
      :['cancelled','no_contest'].includes(status)&&ids.length?'<span class="mr-result neutral">Refunded</span>'
      :ids.length&&['ready','active','confirming','disputed','staff_review'].includes(status)?`<span class="mr-result ${readyCount===ids.length?'ready':''}">${readyCount===ids.length&&ids.length===1?'Ready ✓':readyCount+'/'+ids.length+' ready'}</span>`
      :hostHere?`<span class="mr-result host">${MR_ICONS.crown}Host</span>`:!ids.length?`<span class="mr-result looking">${MR_ICONS.mode}Looking for player</span>`:'';
    return `<article class="mr-team ${side} ${mine?'mine':''}"><header><div><small>${eyebrow}${mine?' · YOU':''}</small><b>${esc(title)}</b></div>${result}</header>${ids.length?ids.map(uid=>renderPlayer(uid,side)).join(''):`<div class="mr-seat-line"><span class="mr-seat-dot" aria-hidden="true"></span><b>Waiting for opponent…</b><small>${m.invitedUserId?(m.invitedUserId===user.id?'Only you can join.':m.creatorId===user.id||user.isAdmin?'Only @'+esc(p(db,m.invitedUserId)?.username||'the challenged player')+' can join.':'Only the challenged player can join.'):'Anyone '+(m.visibility==='private'?'with the private code ':'')+'can join for '+money(m.entryCents)+(m.mode==='2v2'?' per player':'')+'.'}</small></div>`}</article>`;
  };

  // ---------- Progress line ----------
  const reached=status==='waiting'?0:status==='ready'?1:['active','confirming','disputed','staff_review'].includes(status)?2:status==='settled'?4:(m.startedAt?3:m.joinerId?2:1);
  const stopped=['cancelled','no_contest'].includes(status);
  const fill=Math.round(Math.min(stopped?Math.max(reached-1,0):reached,MATCH_STEPS.length-1)/(MATCH_STEPS.length-1)*75*10)/10;
  const STEP_ICONS=[MR_ICONS.mode,MR_ICONS.check,MR_ICONS.pad,MR_ICONS.trophy];
  const steps=`<ol class="mr-progress ${stopped?'stopped':''}" style="--fill:${fill}%">${MATCH_STEPS.map((label,i)=>{const last=i===MATCH_STEPS.length-1;const done=stopped?(i<reached&&!last):reached>i;const current=!stopped&&reached===i;const cancel=stopped&&last;return `<li class="${done?'done':''} ${current?'current':''} ${cancel?'cancel':''}"><span>${cancel?MR_ICONS.x:done?MR_ICONS.check:STEP_ICONS[i]}</span><b>${cancel?(status==='no_contest'?'No contest':'Cancelled'):label}</b></li>`}).join('')}</ol>`;

  // ---------- What to do now ----------
  const joinChoices=rosterChoices(db,user);
  // actions: what to know (shown in the status panel); bar and barStatus: the buttons and timers
  // in the bottom action bar. Only what this viewer may use is ever built.
  let headline='',explain='',actions='',bar='',barStatus='';
  if(status==='waiting'){
    const expires=m.visibility==='private'?(m.privateExpiresAt||null):openExpiryIso(db,m);
    // Owner decision, October 2026: no big waiting box. The countdown and Cancel sit in the bottom
    // bar; expiry and refunds are unchanged (lib/v9.js applyDeadlines).
    const waitPill=`<span class="mr-bar-pill wait">${m.invitedUserId?'Challenge sent':'Waiting for opponent'}${expires?' · closes in '+base.countdown(expires,'a moment'):''}</span>`;
    if(m.creatorId===user.id){
      if(m.visibility==='private'&&m.privateCode&&!m.invitedUserId)actions=`<div class="private-code-box"><small>PRIVATE CODE</small><b>${esc(shownPrivateCode)}</b>${hideMatch?'':`<button class="secondary small" type="button" data-copy="${esc(m.privateCode)}">Copy code</button><button class="secondary small" type="button" data-copy-path="/matches/code?code=${esc(m.privateCode)}">Copy invite link</button>`}<span class="private-code-hint">Your friend opens the invite link, or goes to Matches → Join by code and types the code.</span></div>`;
      barStatus=waitPill;
      bar=`<form method="post" action="/matches/${esc(m.id)}/cancel-before-start" data-confirm="Cancel this match? Your locked entry comes back right away." data-confirm-tone="danger"><button class="danger-outline" type="submit">Cancel match</button></form>${m.visibility==='private'&&!m.invitedUserId?`<form method="post" action="/matches/${esc(m.id)}/regenerate-code"><button class="secondary" type="submit">New private code</button></form>`:''}`;
    }else if(participant){
      barStatus=waitPill;
    }else if(m.invitedUserId&&m.invitedUserId!==user.id){
      headline='Private challenge';explain='This match is a challenge for '+(hid.has(m.invitedUserId)||!user.isAdmin?'another player':'@'+esc(p(db,m.invitedUserId)?.username||'another player'))+'. Only they can join.';
    }else{
      headline=m.invitedUserId===user.id?(hid.has(m.creatorId)?'You were challenged':'@'+esc(a?.username||'A player')+' challenged you'):`Join this ${esc(m.mode)} match`;
      explain=m.prizeCurrency==='USD'
        ?`You put in <b>${money(m.entryCents)}</b> (backed Tokens or Real Money)${m.mode==='2v2'?' and so does your teammate':''}. The winning side gets <b>${usd(winnerTake)} Real Money</b>. ${esc(require('./score').describe(m))}. Your entry is locked until the match ends.`
        :m.free?`Free match: no entry and no prize. ${esc(require('./score').describe(m))}. The result counts for your rating and rank.`
        :`You put in <b>${money(m.entryCents)}</b>${m.mode==='2v2'?' (and so does your teammate)':''}. The winning side gets <b>${money(winnerTake)}</b>. ${esc(require('./score').describe(m))}. Your entry is locked until the match ends.`;
      const cashJoin=m.prizeCurrency==='USD'?`${require('./terms').accepted(db,user,'cash')?'':'<label class="check-inline"><input type="checkbox" name="acceptCashTerms" value="1" required><span>I accept the <a href="/terms/money/cash" target="_blank" rel="noopener">cash-prize match terms</a> (asked once).</span></label>'}`:'';
      const joinRoster=m.mode==='2v2'?(joinChoices.length?`<div class="field"><span>Join with which team?</span>${teamPicker(db,user,joinChoices,{entryCents:Number(m.entryCents||0),required:true,free:Boolean(m.free)})}${m.free?'':`<small>Split: both of you need ${money(m.entryCents)}. Cover: you need ${money(Number(m.entryCents||0)*2)}.</small>`}</div>`:'<div class="error">You need a full 2-player team to join a 2v2. <a href="/teams">Open Teams</a></div>'):'';
      actions=strictMismatch?`<div class="error">Only ${esc(m.platformPreference==='pc'?'PC':'mobile')} players can join this match.</div>`:`<form method="post" action="/matches/${esc(m.id)}/join" class="match-join-form" id="matchJoinForm"${platformMismatch?` data-confirm="The creator prefers ${esc(m.platformPreference==='pc'?'PC':'mobile')} players. Join anyway?"`:''}>${joinRoster}${cashJoin}${platformMismatch?'<input type="hidden" name="platformOverride" value="1"><div class="notice-info">The creator prefers '+esc(m.platformPreference==='pc'?'PC':'mobile')+' players, but you can still join.</div>':''}</form>`;
      if(!strictMismatch)bar=`<button class="primary big" type="submit" form="matchJoinForm">${m.invitedUserId===user.id?'Accept challenge':'Join match'} · ${base.tokenIcon('small')} ${money(m.entryCents)}</button>${m.invitedUserId===user.id?`<form method="post" action="/matches/${esc(m.id)}/decline-challenge" data-confirm="Decline this challenge? The creator gets their entry back."><button class="ghost" type="submit">Decline</button></form>`:''}`;
    }
  }else if(status==='ready'){
    const done=ready.filter(uid=>allIds.includes(uid)).length;
    headline='Ready check';
    // Owner decisions, October 2026: the joining side leaves (entry back, the host's match stays
    // open); the host cancels the whole match. Challenges, Rematch / Double and cash-prize matches
    // have no open slot, so anyone cancels as before.
    const openSlot=!(m.invitedUserId||m.challenge||m.rematchOf||m.prizeCurrency==='USD');
    const leaves=openSlot&&sideIds(m,'joiner').includes(user.id);
    explain=`Join the host's server, then press <b>Ready</b>. ${done}/${allIds.length} ready.`+(m.readyExpiresAt?(tournamentMatch?` Ready deadline: ${base.countdown(m.readyExpiresAt,'a moment')}. A player who is not ready by then is out: TokenBlox brings in a replacement where the format allows it, otherwise staff decide and the ready player goes through.`:(!openSlot?` If someone is not ready in ${base.countdown(m.readyExpiresAt,'a moment')}, the match is cancelled and everyone gets their entry back.`:Date.now()<Date.parse(m.readyExpiresAt)?` The player who joined has ${base.countdown(m.readyExpiresAt,'a moment')} to press Ready, or they are removed and the match opens again. Before the start, the player who joined can leave and the host can cancel.`:' The player who joined can leave before the start (their entry is returned). The match ends if it has not started when the host\'s match time runs out.')):'');
    if(participant){
      actions=`${selfReady?`<div class="success">You are ready. Waiting for the others.</div>`:''}${tournamentMatch?'<p class="muted">Tournament match: opening the host link does not mark you ready. Press I\'m ready before the deadline.</p>':''}`;
      if(m.readyExpiresAt)barStatus=`<span class="mr-bar-pill">${done}/${allIds.length} ready · ${base.countdown(m.readyExpiresAt,'time is up')}</span>`;
      bar=`${selfReady?'':`<form method="post" action="/matches/${esc(m.id)}/ready"><button class="primary big mr-go" type="submit">I'm ready</button></form>`}${tournamentMatch?'':leaves?`<form method="post" action="/matches/${esc(m.id)}/cancel-before-start" data-confirm="Leave this match? Your entry is returned and the host's match stays open." data-confirm-tone="danger"><button class="ghost mr-leave" type="submit">Leave match</button></form>`:`<form method="post" action="/matches/${esc(m.id)}/cancel-before-start" data-confirm="Leave this ready check? The match is cancelled and every player gets their locked entry back." data-confirm-tone="danger"><button class="danger-outline" type="submit">Cancel before start</button></form>`}`;
    }
  }else if(['active','confirming'].includes(status)){
    headline=status==='confirming'?'Waiting for the other team':'Match is live';
    const sc=require('./score');
    explain=(m.autoStarted?'This match started right away (no ready check). Find your opponent and play now. ':'')+`Play ${esc(sc.describe(m).replace(/^First/,'first'))}${gName?' in '+esc(gName):''}${m.autoStarted?'':' on the host\'s server'}.`;
    // The first host's result and when it counts (5 minutes, 3 when anyone in the match has VIP).
    const reps=m.reports||[],first=reps[0]||null,answerBy=m.reportAnswerBy&&reps.length===1?m.reportAnswerBy:null;
    const winSide=first?(first.winnerId===m.creatorId?'creator':'joiner'):null,repSide=first?(first.reporterId===m.creatorId?'creator':'joiner'):null;
    const reportedBox=first&&answerBy?`<div class="mr-reported"><small>REPORTED WINNER</small><b>${esc(teamLabel(winSide))}</b><span>${esc(teamLabel(repSide))} reported ${first.result==='defeat'?'Defeat':'Victory'+(first.method==='time'?' (By Time)':'')}. This result counts in <b>${base.countdown(answerBy,'a moment')}</b> unless the other team host reports.</span></div>`:'';
    const noResult=participant&&m.case&&m.case.status!=='resolved'&&!reps.length?'<div class="notice-info">No result yet after 25 minutes: staff were notified. You can still report your result.</div>':'';
    if(participant&&!captain)actions=reportedBox+noResult+'<div class="notice-info">Your team host reports the result for your side.</div>';
    else if(captain&&report)actions=reportedBox+`<div class="success">You reported ${report.result==='defeat'?'Defeat':report.result==='victory'?'Victory':'your result'}. Results cannot be changed; open a support ticket if this was a mistake.</div>`;
    else if(captain){actions=reportedBox+noResult;if(resultOpen)bar=`<button class="primary big mr-victory mr-go" type="button" data-open-dialog="victoryDialog">Victory</button><button class="danger big mr-defeat" type="button" data-open-dialog="defeatDialog">Defeat</button>`;else barStatus=`<span class="mr-bar-pill timer">Victory and Defeat unlock in ${base.countdown(new Date(resultAt||Date.now()).toISOString(),'a moment')}</span>`;}
    else actions=reportedBox;
    if(m.autoStarted&&participant)bar=noShowBlock(m,user,mySide)+bar;
  }else if(['disputed','staff_review'].includes(status)){
    // A staff case (lib/disputes.js): proof time, rematch vote, or waiting for the decision.
    const c=m.case&&m.case.status!=='resolved'?m.case:null,vote=c&&c.status==='rematch'&&c.rematch&&!c.rematch.closedAt?c.rematch:null;
    const round=Number(m.evidenceRound||1),ev=(c?.evidence||[]).filter(e=>Number(e.round||1)===round&&!e.late);
    const sent=(side)=>ev.some(e=>e.side===side)||currentEvidence.some(e=>e.userId===(side==='creator'?m.creatorId:m.joinerId));
    const owner=c?.ownerId?p(db,c.ownerId):null;
    if(vote){
      const mine=captain?(user.id===m.creatorId?'creator':'joiner'):null,myVote=mine?vote.votes[mine]:null;
      headline='Rematch Required';
      explain=`Staff decided this match must be played again. Each team host votes Continue or Refuse within <b>${base.countdown(vote.deadlineAt,'a moment')}</b>. No new entry is charged.`;
      const voteForm=(v,label,cls,confirm)=>`<form method="post" action="/matches/${esc(m.id)}/rematch-vote" data-confirm="${esc(confirm)}"${v==='refuse'?' data-confirm-tone="danger"':''} data-confirm-title="${esc(label)}?"><input type="hidden" name="vote" value="${v}"><button class="${cls} big" type="submit">${label}</button></form>`;
      actions=`<div class="proof-status"><span class="${vote.votes.creator?'ok':''}">${esc(teamLabel('creator'))} · ${vote.votes.creator?'voted':'waiting'}</span><span class="${vote.votes.joiner?'ok':''}">${esc(teamLabel('joiner'))} · ${vote.votes.joiner?'voted':'waiting'}</span></div>`
        +(mine&&!myVote?'':myVote?`<div class="success">You voted ${myVote==='continue'?'Continue':'Refuse'}.</div>`:participant?'<div class="notice-info">Your team host votes for your side.</div>':'');
      if(mine&&!myVote)bar=voteForm('continue','Continue','primary','Play the rematch? Both teams must choose Continue.')+voteForm('refuse','Refuse','danger','Refuse the rematch? If the other team chooses Continue, they win By Time.');
    }else if(status==='disputed'){
      headline='Dispute · send your proof';
      explain=`Both teams reported Victory. Send proof in the match chat: screenshots, videos or a Streamable link${m.disputeDeadlineAt&&!m.disputePausedAt?' within <b>'+base.countdown(m.disputeDeadlineAt,'now')+'</b>':''}. Staff decide the match.`+(m.disputePausedAt?' Staff paused the proof timer.':'');
      actions=`<div class="proof-status"><span class="${sent('creator')?'ok':''}">${esc(teamLabel('creator'))} · ${sent('creator')?'proof sent':'waiting'}</span><span class="${sent('joiner')?'ok':''}">${esc(teamLabel('joiner'))} · ${sent('joiner')?'proof sent':'waiting'}</span></div>${participant?'<div class="notice-info">Use the picture button in the chat for screenshots and short videos. Long videos: upload to Streamable and paste the link.</div>':''}`;
    }else{
      headline='Staff are reviewing this match';
      explain='Staff decide the winner, ask for a rematch or refund everyone, and you get a notification with the reason. Talk to staff in the match chat and send any proof there.';
      actions=`<div class="notice-info">${owner?'@'+esc(owner.username)+' is handling this match.':'Waiting for a staff member to pick up this match.'}</div>`;
    }
  }else if(status==='settled'){
    const winnerNames=winnerIds.map(uid=>'@'+(p(db,uid)?.username||'Player')).join(' + ');
    const ownPayout=(m.winnerPayouts||[]).find(x=>x.userId===user.id)?.amountCents;
    const didWin=participant&&winnerIds.includes(user.id);
    const delta=participant&&m.ratingDeltas?Number(m.ratingDeltas[user.id]||0):0;
    headline=participant?(didWin?'You won':'You lost'):'Match finished';
    const fs=m.finalScore,scoreText=fs?(mySide==='joiner'?fs.joiner+'-'+fs.creator:fs.creator+'-'+fs.joiner):'';
    const cashMatch=m.prizeCurrency==='USD',usd=(c)=>'$'+(Number(c||0)/100).toFixed(2),cashTotal=(m.cashPayouts||[]).reduce((a,x)=>a+Number(x.amountCents||0),0);
    explain=(scoreText?'Final score '+scoreText+'. ':'')+(tournamentMatch?'The bracket moves on automatically.':cashMatch?'Real Money winnings were added to the winners\' wallets and stay on hold for a few days before they can be withdrawn.':'Winnings were paid straight into the winners\' wallets.');
    const amountLine=tournamentMatch?'Tournament result recorded.':m.free?'Free match · the result counts for ranks.':cashMatch?(didWin?`+${usd((m.cashPayouts||[]).find(x=>x.userId===user.id)?.amountCents)} Real Money`:participant?`−${usd(m.cashStakes?.[user.id]?.totalCents??m.entryCents)}`:usd(cashTotal)+' paid to the winning side.'):didWin?`+${tokenNumber(ownPayout||0)} Tokens`:participant?`−${tokenNumber(m.entryCents)} Tokens`:money(m.prizeCents||winnerTake)+' paid to the winning side.';
    const resultSummary=`<div class="match-outcome-card ${participant?(didWin?'win':'loss'):'neutral'}"><small>${participant?(didWin?'VICTORY':'DEFEAT'):'FINAL RESULT'}</small><b>${participant?esc(amountLine):esc(winnerNames||'Winning side')+' won'}</b><span>${participant?esc(winnerNames||'Winning side')+' won.':esc(amountLine)}${delta?` Rating <strong class="${delta>0?'up':'down'}">${delta>0?'+':''}${delta}</strong>.`:''}</span></div>`;
    let rematchControls='';
    if(tournamentMatch){
      rematchControls=`<a class="button secondary" href="/tournaments/${esc(m.tournamentId)}">Back to the bracket →</a>`;
    }else if(participant&&m.nextMatchId){
      const nm=db.matches.find(x=>x.id===m.nextMatchId);
      rematchControls=nm?`<a class="button primary big" href="/matches/${esc(nm.id)}" data-next-match="${esc(nm.id)}">${m.nextMatchType==='double'?'Double':'Rematch'} started · open the new match →</a>`:'';
    }else if(participant&&nextOpen&&!(m.free&&db.settings.freeMatches===false)){
      const votes=m.nextVotes||{},total=allIds.length,count=(k)=>(Array.isArray(votes[k])?votes[k]:[]).filter(uid=>allIds.includes(uid)).length,mine=(k)=>(Array.isArray(votes[k])?votes[k]:[]).includes(user.id);
      const btn=(k,label,cls)=>`<form method="post" action="/matches/${esc(m.id)}/next"><input type="hidden" name="type" value="${k}"><button class="${cls}${mine(k)?' is-picked':''}" type="submit" aria-pressed="${mine(k)}">${mine(k)?'✓ ':''}${label} <span class="next-count">${count(k)}/${total}</span></button></form>`;
      rematchControls=`${btn('rematch','Rematch','secondary')}${m.free?'':btn('double','Double · '+money(Number(m.entryCents||0)*2),'double-button')}`;
      barStatus=`<span class="mr-bar-pill next-match-note">Starts when all ${total} players pick the same one · closes in <span data-countdown="${new Date(nextClosesAt).toISOString()}" data-done="0s">2m</span></span>`;
    }
    actions=resultSummary;
    bar=rematchControls+(participant?'<a class="button ghost mr-leave" href="/history">Match history →</a>':'');
  }else{
    headline=status==='no_contest'?'No contest':'Match cancelled';
    explain=esc(m.cancelReason||'This match ended without a winner.')+' Every player who had locked an entry got it back.';
    bar=`<a class="button primary" href="/matches">Find another match</a>`;
  }
  // Appeals (owner decision, October 2026): a staff decision can be appealed once, within 48 hours.
  if(participant&&['settled','cancelled','no_contest'].includes(status))actions+=require('./appealshtml').matchAppealBox(db,user,m);
  if(!participant&&!['waiting'].includes(status)&&!headline)headline='Spectating';
  // Without a status pill in the header, people watching see the match state in the bar.
  if(!participant&&!barStatus)barStatus=`<span class="mr-bar-pill state-${esc(status)}">${esc(MATCH_STATE_LABELS[status]||status)}</span>`;
  const cancelVoters=allIds,cancelCount=(m.cancelVotes||[]).filter(uid=>cancelVoters.includes(uid)).length,myCancel=(m.cancelVotes||[]).includes(user.id);
  const cancelVote=participant&&!tournamentMatch&&['active','confirming','disputed'].includes(status)?`<form class="match-cancel-vote" method="post" action="/matches/${esc(m.id)}/cancel-vote" data-confirm="Vote to cancel? The match is cancelled and refunded only if all ${cancelVoters.length} players vote."><button class="danger-outline${myCancel?' voted':''}" type="submit"${myCancel?' disabled':''}>${myCancel?'You voted to cancel':'Vote cancel'} <b class="cancel-count">(${cancelCount}/${cancelVoters.length})</b></button></form>`:'';
  // Bottom buttons (owner choice R10): vote cancel, this state's buttons and the timer, centred.
  // Call staff is the red Support tile at the top (owner choice R3).
  const barHtml=cancelVote+bar;

  // ---------- Details strip ----------
  const tile=(icon,label,value,cls='')=>`<div class="mr-tile ${cls}"><span class="mr-tile-icon">${icon}</span><span><small>${label}</small><b>${value}</b></span></div>`;
  // One row: mode, region, platform, first to, entry, prize and invite (only what applies).
  // Eight tiles like the owner's picture: mode, region, platform, first to, entry, prize, Share
  // (copies the match link, or the invite link for the creator of a private match) and Support.
  const sharePath=m.visibility==='private'&&m.privateCode&&!m.invitedUserId&&m.creatorId===user.id&&m.status==='waiting'&&!hideMatch?'/matches/code?code='+esc(m.privateCode):'/matches/'+esc(m.id);
  const staffTile=canCallStaff?`<button class="mr-tile staff" type="button" data-open-dialog="callStaffDialog"><span class="mr-tile-icon">${MR_ICONS.headset}</span><span><small>SUPPORT</small><b>Contact Staff</b></span></button>`
    :staffCall&&participant?`<span class="mr-tile staff is-called"><span class="mr-tile-icon">${MR_ICONS.headset}</span><span><small>SUPPORT</small><b>Staff called</b></span></span>`
    :`<a class="mr-tile staff" href="/support${participant?'?match='+esc(m.id):''}"><span class="mr-tile-icon">${MR_ICONS.headset}</span><span><small>SUPPORT</small><b>Contact Staff</b></span></a>`;
  const details=`<div class="mr-details">
    <div class="mr-tile mode"><span class="mr-tile-icon">${MR_ICONS.pad}</span><span><b>${esc(String(m.mode||'1v1').toUpperCase())}</b></span></div>
    ${tile(MR_ICONS.region,'REGION',esc(m.region))}
    ${tile(MR_ICONS.platform,'PLATFORM',esc(platformValue))}
    ${tile(MR_ICONS.flag,'FIRST TO',esc(m.firstToLabel||String(Number(m.firstTo||5))))}
    ${tile(base.tokenIcon('small'),'ENTRY',tournamentMatch||m.free?'Free':tokenNumber(m.entryCents))}
    ${tile(MR_ICONS.trophy,'PRIZE',tournamentMatch?'Advance':'+'+tokenNumber(winnerTake),'prize')}
    <button class="mr-tile mr-invite share" type="button" data-copy-path="${sharePath}"><span class="mr-tile-icon">${MR_ICONS.link}</span><span><small>SHARE</small><b>Copy Link</b></span></button>
    ${staffTile}
  </div>`;

  // ---------- Host server (the match creator always hosts) ----------
  // Join Server: players of this match only, once someone joined and until the match ends. It sits
  // at the top of the room, right under the match header, so it is visible without scrolling on
  // phones and desktops (owner decision, October 2026).
  const showJoin=participant&&!finished&&status!=='waiting'&&(!tournamentMatch||Boolean(m.hostUserId));
  const joinBy=m.startedAt?new Date(Date.parse(m.startedAt)+7*60000).toISOString():null;
  const hostServer=tournamentMatch&&!m.hostUserId?'':`<div class="mr-host"><div class="mr-host-head"><b>${hid.has(host?.id)?'Host: your opponent':'Host: @'+esc(host?.username||'creator')}</b>${joinBy&&!finished?`<span class="mr-join-timer">${Date.now()<Date.parse(joinBy)?'Join within '+base.countdown(joinBy,'time is up'):'Join time is up'}</span>`:''}</div>
    ${!seesServer?'<p class="muted">The server link is only visible to the players in this match.</p>'
      :m.hostServerUrl?`<div class="mr-host-link">${participant?'':`<a class="button primary" href="${esc(m.hostServerUrl)}" target="_blank" rel="noopener">${MR_ICONS.server} Join host server</a><button class="secondary" type="button" data-copy="${esc(m.hostServerUrl)}">Copy link</button>`}<small class="muted">Posted ${base.localTime(m.hostServerSetAt||m.createdAt,'time')}${hostRbx&&!hid.has(host?.id)?' · host plays as '+esc(hostRbx.username):''}</small></div>`
      :`<p class="muted">${user.id===hostId?'You are the host. Paste your Roblox private server link so everyone can join.':hid.has(host?.id)?'Waiting for the host to post the private server link.':'Waiting for @'+esc(host?.username||'the host')+' to post the private server link.'}</p>`}
    ${user.id===hostId&&!finished?`<form class="mr-host-form" method="post" action="/matches/${esc(m.id)}/host-server"><input name="link" type="url" inputmode="url" placeholder="${tournamentMatch?'https://www.roblox.com/games/…?privateServerLinkCode=…':'https://www.roblox.com/share?code=…'}" value="${esc(m.hostServerUrl||'')}" required aria-label="Roblox private server link"><button class="${m.hostServerUrl?'secondary':'primary'}" type="submit">${m.hostServerUrl?'Update link':'Post link'}</button></form>`:''}
    ${m.hostUserId?'<p class="mr-host-rule">TokenBlox picked the host at random. Only the host can post or change the link. Opening the link does not mark you ready.</p>':''}
    <p class="mr-host-rule">Everyone has <b>7 minutes</b> from the start of the match to join the host's server.</p>
  </div>`;

  // ---------- Rules (game tab + general tab), the same block as on tournament pages ----------
  const rules=base.rulesTabs(db,m.gameId,{title:'',extraRules:tournament?.extraRules||[],replace:tournament?.replaceRules===true});

  // ---------- Chat with staff ----------
  const reasonIcon={not_marking:'<path d="M4 21V4M4 4h12l-2 4 2 4H4"/>',cheating:'<path d="M12 3 4 6v6c0 5 3.5 8 8 9 4.5-1 8-4 8-9V6z"/><path d="M12 8v5M12 16h.01"/>',rules:'<path d="M9 6h11M9 12h11M9 18h11M4 6h.01M4 12h.01M4 18h.01"/>',host_server:'<rect x="3" y="4" width="18" height="7" rx="2"/><rect x="3" y="13" width="18" height="7" rx="2"/><path d="M7 7.5h.01M7 16.5h.01"/>',left:'<circle cx="9" cy="8" r="4"/><path d="M2 21a7 7 0 0 1 14 0M17 8l5 5M22 8l-5 5"/>',technical:'<path d="M14.7 6.3a4 4 0 0 0-5.4 5.4L3 18l3 3 6.3-6.3a4 4 0 0 0 5.4-5.4l-2.6 2.6-2.4-.6-.6-2.4z"/>',other:'<circle cx="12" cy="12" r="9"/><path d="M9.5 9a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .9-1 1.6V14M12 17h.01"/>'};
  const callDialog=canCallStaff?`<dialog class="match-offer-dialog mr-call-dialog" id="callStaffDialog"><form method="post" action="/matches/${esc(m.id)}/call-staff"><header class="mr-call-head"><span class="mr-call-icon" aria-hidden="true">${mrIcon('<path d="M12 9v4M12 17h.01"/><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/>')}</span><div><h3>Call staff</h3><p>Staff join this match chat to help. Everyone in the match can see the conversation.</p></div></header><fieldset class="mr-reasons"><legend>What is wrong?</legend>${STAFF_CALL_REASONS.map(([k,l],i)=>`<label class="mr-reason"><input type="radio" name="reason" value="${k}" ${i===0?'checked':''} required><span><i aria-hidden="true">${mrIcon(reasonIcon[k]||reasonIcon.other)}</i><b>${esc(l)}</b></span></label>`).join('')}</fieldset><label class="field"><span>Explain in a few words</span><textarea name="details" minlength="5" maxlength="800" rows="3" required placeholder="What happened? Add a Streamable link if you have proof."></textarea></label><div class="dialog-actions"><button class="secondary" type="button" data-close-dialog="callStaffDialog">Cancel</button><button class="primary" type="submit">Call staff</button></div></form></dialog>`:'';
  // Victory / Defeat pop-ups (team hosts only, once the 2 minutes are over).
  const resultDialogs=captain&&!report&&resultOpen&&['active','confirming'].includes(status)?`<dialog class="match-offer-dialog mr-result-dialog" id="victoryDialog"><form method="post" action="/matches/${esc(m.id)}/report"><input type="hidden" name="result" value="victory"><h3>How did you win?</h3><div class="mr-result-options"><label class="mr-result-option"><input type="radio" name="method" value="score" checked required><span>By Score</span></label><label class="mr-result-option"><input type="radio" name="method" value="time"><span>By Time</span></label></div><div class="dialog-actions"><button class="secondary" type="button" data-close-dialog="victoryDialog">Cancel</button><button class="primary" type="submit">Confirm</button></div></form></dialog><dialog class="match-offer-dialog mr-result-dialog" id="defeatDialog"><form method="post" action="/matches/${esc(m.id)}/report"><input type="hidden" name="result" value="defeat"><h3>Confirm Defeat?</h3><p>Your opponent will win. This cannot be undone. If this was a mistake, open a support ticket.</p><div class="dialog-actions"><button class="secondary" type="button" data-close-dialog="defeatDialog">Cancel</button><button class="danger" type="submit">Confirm Defeat</button></div></form></dialog>`:'';
  const staffBanner=staffCall&&watcher?`<div class="mr-staff-call"><b>Staff called</b><span>${esc((STAFF_CALL_REASONS.find(([k])=>k===staffCall.reason)||[,'Help requested'])[1])} · by ${esc(hid.has(staffCall.byUserId)?identity.alias(m,staffCall.byUserId):'@'+(p(db,staffCall.byUserId)?.username||'player'))} · ${base.localTime(staffCall.at,'relative')}</span>${staffCall.staffUserId?`<small>@${esc(p(db,staffCall.staffUserId)?.username||'Staff')} is helping</small>`:'<small>Waiting for staff to join…</small>'}${user.isAdmin&&(!participant||require('./roles').isOwner(user))?`<form method="post" action="/matches/${esc(m.id)}/staff-call/close" data-confirm="Close this staff call? Players can still message while the match is live."><input type="hidden" name="note" value=""><button class="secondary small" type="submit">Close staff call</button></form>`:''}</div>`:'';
  const joinSeen=(m.events||[]).filter(e=>e.type==='joined').map(e=>e.id).join(' ');
  const chatToggle=`<button class="mr-chat-toggle" type="button" data-chat-toggle aria-expanded="true" aria-controls="mrChatBody" title="Hide or show the chat" aria-label="Match chat"><span class="mr-chat-arrow" aria-hidden="true">›</span><span class="mr-chat-rail" aria-hidden="true">Chat</span></button>`;
  const chatPanel=`<aside class="panel mr-chat" data-chat-dock="${esc(m.id)}"${participant&&!finished?` data-join-sound data-join-seen="${esc(joinSeen)}"`:''}><div class="panel-head"><div class="mr-chat-title"><h3>Match Chat</h3><span>${chatStaff?'You are posting as staff':participant?'Players and staff see this':watcher?'Only the players and staff can write here':'Only the players and staff can see this'}</span></div>${chatToggle}</div><div class="mr-chat-body" id="mrChatBody">${canChat?`<div class="mr-evidence"><span>${MR_ICONS.doc}MATCH EVIDENCE</span><label class="mr-evidence-btn" for="mrEvidenceFiles" title="Send pictures or a short video as proof">${MR_ICONS.upload}Submit</label></div>`:''}${staffBanner}${watcher?`<div class="match-feed" id="matchFeed" data-ev-total="${evAll.length}" data-ch-total="${chAll.length}" data-ev-from="${evFrom}" data-ch-from="${chFrom}" data-view="${esc(feedView)}">${evFrom||chFrom?'<button type="button" class="mr-feed-earlier" data-feed-earlier>Load earlier messages</button>':''}${feed.map(x=>x.feedType==='event'?system(x):chat(x)).join('')||'<div class="empty">Messages and match events appear here.</div>'}</div>`:''}${canChat?`<form id="matchAttachForm" method="post" action="/matches/${esc(m.id)}/chat" enctype="multipart/form-data" hidden></form><form class="match-chat-form" method="post" action="/matches/${esc(m.id)}/chat"><input name="message" maxlength="500" placeholder="${user.isAdmin&&!participant?'Message the players as staff…':'Message everyone in this match…'}" autocomplete="off" required><label class="mr-attach" title="Send pictures or a short video (proof)" aria-label="Send pictures or a short video">${mrIcon('<path d="m21.4 11.1-8.5 8.5a5.5 5.5 0 0 1-7.8-7.8l8.5-8.5a3.7 3.7 0 0 1 5.2 5.2l-8.5 8.5a1.8 1.8 0 0 1-2.6-2.6l7.8-7.8"/>')}<input type="file" id="mrEvidenceFiles" name="files" form="matchAttachForm" accept="image/png,image/jpeg,image/webp,image/gif,video/mp4,video/webm" multiple data-autosubmit></label>${stickerPicker(m,user)}<button class="primary mr-send" type="submit" aria-label="Send" title="Send">${MR_ICONS.send}</button></form>`:`<p class="mr-chat-closed">${finished?(participant?'This match has ended. Problem with it? <a href="/support?match='+esc(m.id)+'">Open a ticket</a>.':'This match has ended.'):'Only players in this match can chat.'}</p>`}</div></aside>${callDialog}${resultDialogs}`;

  const staffPanels=`${user.isAdmin&&(m.evidence||[]).length?`<section class="staff-proof-panel"><div class="mr-dock-sub"><h4>Evidence review</h4><span>Proof is private from the opposing side</span></div><div class="staff-proof-list">${(m.evidence||[]).map(ev=>{const who=p(db,ev.userId);return `<div><span><b>@${esc(who?.username||'Captain')}</b><small>Round ${Number(ev.round||1)} · ${base.localTime(ev.createdAt,'short')}</small></span><a class="button secondary small" href="${esc(ev.url)}" target="_blank" rel="noopener">Open proof</a>${ev.notes?`<p>${esc(ev.notes)}</p>`:''}</div>`}).join('')}</div></section>`:''}
      ${require('./roles').can(db,user,'disputes')&&['disputed','staff_review'].includes(status)?`<section class="staff-match-controls"><div class="mr-dock-sub"><h4>Dispute controls</h4><span>Every decision needs a reason the players can see${m.case?` · <a href="/admin/disputes/${esc(m.id)}">Open the case</a>`:''}</span></div><form method="post" action="/admin/matches/${esc(m.id)}/v9-action" class="staff-control-grid"><select name="action" data-pf-select aria-label="Staff action" data-decision-select><option value="extend">Extend evidence timer</option><option value="pause">Pause evidence timer</option><option value="resume">Resume evidence timer</option><option value="request_evidence">Request more proof · new 5 min</option><option value="award_creator">Team A wins (creator)</option><option value="award_joiner">Team B wins (joiner)</option><option value="no_contest">No contest + refund all</option></select><select name="extendMinutes" title="Evidence extension length" data-pf-select aria-label="Extension length"><option value="1">+1 min</option><option value="2">+2 min</option><option value="3" selected>+3 min</option></select><input name="reason" minlength="5" maxlength="500" placeholder="Required staff reason" required><button class="primary" type="submit">Apply action</button></form></section>`:''}`;

  const joinBox=showJoin?joinServerBox(m,{isHost:user.id===hostId,hostLabel:hid.has(host?.id)?'the host':'@'+(host?.username||'the host')}):'';
  const liveKey=JSON.stringify(identity.liveControls(db,m,user));
  // Right column (owner choice R8): Join Server and the host server first, then staff tools, then
  // the rules folded. On phones it comes first, so Join Server is visible without scrolling.
  const side=`<aside class="mr-side">${joinBox?`<section class="mr-join-top" aria-label="Join the Roblox server">${joinBox}</section>`:''}${hostServer&&!finished?`<section class="mr-server"><h3>Host server</h3>${hostServer}</section>`:''}${staffPanels.trim()?`<details class="mr-fold mr-staff-fold" open><summary>Staff tools</summary>${staffPanels}</details>`:''}<details class="mr-fold mr-rules-fold"><summary>Game rules</summary>${rules}</details></aside>`;
  // The middle of the teams is always a small VS (owner choice, like Elite Tokens). The status,
  // and the card that needs this viewer (join, ready, result, dispute, rematch), sit under the teams.
  const statusBody=`${headline?`<h2>${headline}</h2>`:''}${explain?`<p class="match-explain">${explain}</p>`:''}${actions?`<div class="mr-status-info">${actions}</div>`:''}`;
  const needsYou=Boolean(actions.trim())||['disputed','staff_review','settled','cancelled','no_contest'].includes(status)||(status==='waiting'&&!participant&&Boolean(headline));
  const middle=`<span class="mr-vs mr-mid" aria-hidden="true">VS</span>`;
  const note=needsYou?`<section class="panel mr-status mr-note card" aria-live="polite">${statusBody}</section>`:headline||explain?`<section class="mr-status mr-note" aria-live="polite">${statusBody}</section>`:'';
  const kind=tournamentMatch?'Tournament':m.challenge?'Challenge':m.visibility==='private'?'Private':m.free?'Free':'Ranked';
  return base.layout({title:`${matchTitle(m)} · ${m.region}`,user,active:'matches',body:`<main class="app-shell mr mr-fit mr-v2 mr-v3">${notice(message)}
  <div class="mr-grid">
    <div class="mr-main">
      <header class="mr-top mr-hero"><a class="mr-brand" href="${tournamentMatch?'/tournaments/'+esc(m.tournamentId):'/matches'}" title="${tournamentMatch?'Back to the tournament':'Back to Matches'}" aria-label="${tournamentMatch?'Back to the tournament':'Back to Matches'}">${base.logoMark('mr-brand-logo')}<span>Token<b>Blox</b></span></a><span class="mr-created"><i class="mr-dot-${finished?'done':status==='waiting'?'open':'live'}" aria-hidden="true"></i>Created ${base.localTime(m.createdAt,'datetime')}</span><span class="match-id">ID <code>${esc(shownMatchId)}</code>${hideMatch?'':`<button class="ghost small" type="button" data-copy="${esc(m.id)}">Copy</button>`}</span></header>
      <div class="mr-title"><h1>${esc(matchTitle(m))}${tournamentMatch?'':' Match'}</h1><span class="mr-game-pill">${esc(gName||'Roblox')} · ${kind}${tournamentMatch?` · <a href="/tournaments/${esc(m.tournamentId)}">${esc(tournament?.title||'Tournament')}</a>`:''}</span></div>
      ${details}
      ${participant&&!finished?base.recordTip('match'):''}
      <section class="mr-board">
        ${side}
        ${steps}
        <div class="mr-teams">${renderSide('creator')}${middle}${renderSide('joiner')}</div>
        ${note}
      </section>
      ${barHtml||barStatus?`<section class="mr-bar" id="match-controls" aria-label="Match actions"><div class="mr-bar-row">${barStatus}${barHtml}</div></section>`:''}
    </div>
    ${chatPanel}
  </div>
  <script nonce="${CSP_MARK}" data-soft>(()=>{const timers=[];document.addEventListener('pf:leave',()=>timers.forEach(clearTimeout),{once:true});document.querySelectorAll('[data-copy-path]').forEach(b=>b.dataset.copy=location.origin+b.dataset.copyPath);const feed=document.getElementById('matchFeed');if(feed)feed.scrollTop=feed.scrollHeight;const msgBox=document.querySelector('.match-chat-form input[name=message]');if(msgBox)msgBox.addEventListener('keydown',e=>{if(e.key!=='Enter'||e.shiftKey||e.isComposing)return;e.preventDefault();if(msgBox.value.trim())msgBox.form.requestSubmit(msgBox.form.querySelector('.mr-send'))});const initialKey=${jsonForScript(liveKey)};const off=-(Date.now()-${Date.now()}),srvNow=()=>Date.now()+off;const unlockAt=${captain&&['active','confirming'].includes(status)&&!resultOpen&&resultAt?resultAt:0};if(unlockAt)timers.push(setTimeout(()=>location.reload(),Math.max(1000,unlockAt-srvNow()+800)));const nextClose=${participant&&nextOpen?nextClosesAt:0};if(nextClose)timers.push(setTimeout(()=>location.reload(),Math.max(1000,nextClose-srvNow()+800)));const nextLink=document.querySelector('[data-next-match]');if(nextLink&&${m.nextMatchAt&&Date.now()-Date.parse(m.nextMatchAt)<30000?'true':'false'})location.href=nextLink.href;const escH=v=>String(v??'').replace(/[&<>"']/g,ch=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#039;'}[ch]));const t=v=>{const d=new Date(v);return isNaN(d)?'':d.toLocaleTimeString(undefined,{hour:'2-digit',minute:'2-digit'})};const linkH=v=>escH(v).replace(/https:\\/\\/[^\\s<"']+/g,u=>'<a href="'+u+'" target="_blank" rel="noopener noreferrer nofollow">'+u+'</a>');const filesH=l=>Array.isArray(l)&&l.length?'<div class="chat-files">'+l.map(a=>a.hidden?'<p class="chat-file-hidden">Proof file (only the players and staff can see it)</p>':a.kind==='video'?'<video class="chat-video" src="'+escH(a.url)+'" controls preload="metadata"></video>':'<a class="chat-image" href="'+escH(a.url)+'" target="_blank" rel="noopener"><img src="'+escH(a.url)+'" alt="'+escH(a.name||'Picture')+'" loading="lazy"></a>').join('')+'</div>':'';const me=${JSON.stringify(user.id)};const faces=${jsonForScript(faces)};const face=x=>x.hidden?'<span class="avatar sm mr-hidden-avatar"><span>?</span></span>':(faces[x.userId]&&faces[x.userId].a)||'<span class="avatar sm"><span>'+escH(String(x.username||'?').slice(0,2).toUpperCase())+'</span></span>';const dock=document.querySelector('[data-chat-dock]');let last='',reloading=false,view=feed&&feed.dataset.view||'',full=false,gen=0;const evH=x=>'<div data-k="e" class="match-system-event'+(${JSON.stringify(STAFF_EVENTS)}.includes(x.type)?' staff':'')+(${JSON.stringify(START_EVENTS)}.includes(x.type)?' start':'')+'"><span aria-hidden="true">●</span><p>'+escH(x.text||x.type)+'</p><small>'+t(x.createdAt)+'</small></div>';const chH=x=>'<div data-k="c" class="match-chat-message'+(x.userId===me?' mine':'')+(x.staff?' staff':'')+' side-'+((faces[x.userId]&&faces[x.userId].s)||'other')+'">'+face(x)+'<b>'+(x.hidden?'':'@')+escH(x.username||'Player')+(x.role?'<span class="role-tag-wrap rg-'+escH(x.role)+'"><span class="role-tag small role-'+escH(x.role)+'">'+escH({owner:'ADMIN',mod:'MOD',admin:'STAFF'}[x.role]||'')+'</span></span>':x.staff?'<em class="mr-staff-badge">STAFF</em>':'')+'</b>'+(x.stickerArt?'<div class="chat-sticker">'+x.stickerArt+'</div>':(x.content?'<p>'+linkH(x.content)+'</p>':'')+filesH(x.attachments))+'<small>'+t(x.createdAt)+'</small></div>';const itemsOf=d=>[...(d.events||[]).map(x=>({...x,feedType:'event'})),...(d.chat||[]).map(x=>({...x,feedType:'chat'}))].sort((a,b)=>new Date(a.createdAt)-new Date(b.createdAt));const itemH=x=>x.feedType==='event'?evH(x):chH(x);const fd=k=>feed?Number(feed.dataset[k]||0):0;const earlierH=()=>fd('evFrom')||fd('chFrom')?'<button type="button" class="mr-feed-earlier" data-feed-earlier>Load earlier messages</button>':'';function renderLive(data){if(reloading)return;const joined=window.pfNewJoin&&window.pfNewJoin(dock,data.events)&&window.pfJoinSound&&window.pfJoinSound();if(JSON.stringify(data.controls)!==initialKey){if(!document.activeElement||!document.activeElement.closest||!document.activeElement.closest('form')){if(joined){reloading=true;timers.push(setTimeout(()=>location.reload(),450))}else location.reload();return}}if(!feed)return;const nearBottom=feed.scrollHeight-feed.scrollTop-feed.clientHeight<90;const unread=()=>{if(dock&&dock.classList.contains('chat-collapsed'))dock.classList.add('chat-unread')};if(data.view&&view&&data.view!==view&&!full){full=true;gen++;return}if(data.view)view=data.view;if(typeof data.evFrom==='number'&&!data.reset&&!full){const items=itemsOf(data);feed.dataset.evTotal=data.evFrom+(data.events||[]).length;feed.dataset.chTotal=data.chFrom+(data.chat||[]).length;if(Number(feed.dataset.evTotal)<data.evTotal||Number(feed.dataset.chTotal)<data.chTotal)more=true;if(!items.length)return;const empty=feed.querySelector(':scope>.empty');if(empty)empty.remove();feed.insertAdjacentHTML('beforeend',items.map(itemH).join(''));unread();if(nearBottom){trim();feed.scrollTop=feed.scrollHeight}return}const items=itemsOf(data);const sig=items.map(x=>x.id).join('|');const wasFull=full||data.reset;full=false;if(typeof data.evFrom==='number'){feed.dataset.evTotal=data.evFrom+(data.events||[]).length;feed.dataset.chTotal=data.chFrom+(data.chat||[]).length;feed.dataset.evFrom=data.evFrom;feed.dataset.chFrom=data.chFrom}if(sig===last&&!wasFull)return;gen++;if(last)unread();const first=!last;last=sig;feed.innerHTML=earlierH()+(items.length?items.map(itemH).join(''):'<div class="empty">Messages and match events appear here.</div>');if(first||nearBottom)feed.scrollTop=feed.scrollHeight}function trim(){const nodes=feed.querySelectorAll(':scope>[data-k]');const extra=nodes.length-1000;if(extra<=0)return;let ev=fd('evFrom'),ch=fd('chFrom');for(let i=0;i<extra;i++){if(nodes[i].dataset.k==='e')ev++;else ch++;nodes[i].remove()}feed.dataset.evFrom=ev;feed.dataset.chFrom=ch;if(!feed.querySelector('[data-feed-earlier]'))feed.insertAdjacentHTML('afterbegin',earlierH())}const liveUrl='/matches/${esc(m.id)}/live';let delay=2500,busy=false,stopped=false,pt=0,more=false;const next=ms=>{if(stopped)return;clearTimeout(pt);pt=setTimeout(poll,ms)};const gone=()=>{stopped=true;const k='mrLiveGone:${esc(m.id)}';let recent=0;try{recent=Date.now()-Number(sessionStorage.getItem(k)||0)<60000;sessionStorage.setItem(k,String(Date.now()))}catch{}if(!recent)location.reload()};function poll(){if(stopped||busy)return;if(document.hidden||!feed||!feed.isConnected){next(2500);return}busy=true;const q=!full&&feed.dataset.evTotal!==undefined?'?ev='+fd('evTotal')+'&ch='+fd('chTotal'):'';fetch(liveUrl+q,{headers:{accept:'application/json'}}).then(r=>{if([401,403,404].includes(r.status)||r.redirected){gone();return null}if(!r.ok)throw new Error('HTTP '+r.status);return r.json()}).then(x=>{busy=false;if(stopped)return;delay=2500;more=false;if(x&&feed.isConnected)renderLive(x);next(more||full?300:delay)}).catch(()=>{busy=false;delay=Math.min(delay*2,60000);next(delay)})}next(2500);document.addEventListener('pf:leave',()=>{stopped=true;clearTimeout(pt)},{once:true});if(feed)feed.addEventListener('click',e=>{const b=e.target.closest('[data-feed-earlier]');if(!b||b.disabled)return;b.disabled=true;b.textContent='Loading…';const g=gen;fetch(liveUrl+'?before_ev='+fd('evFrom')+'&before_ch='+fd('chFrom')+'&limit=200',{headers:{accept:'application/json'}}).then(r=>r.ok?r.json():null).then(x=>{if(g!==gen||!b.isConnected)return;if(!x||typeof x.evFrom!=='number'){b.textContent='Older messages could not be loaded';return}if(x.view&&view&&x.view!==view){full=true;gen++;return}feed.dataset.evFrom=x.evFrom;feed.dataset.chFrom=x.chFrom;const h=feed.scrollHeight;b.remove();feed.insertAdjacentHTML('afterbegin',earlierH()+itemsOf(x).map(itemH).join(''));feed.scrollTop+=feed.scrollHeight-h}).catch(()=>{if(g===gen){b.disabled=false;b.textContent='Load earlier messages'}})})})()</script></main>`});
}

function supportThreadPage(db,user,request,message=''){
  const support=require('./support');
  const requester=p(db,request.userId),owner=support.isTicketOwner(request,user),staff=require('./roles').can(db,user,'support')&&!owner,status=String(request.status||'open'),canReply=['open','escalated'].includes(status);
  const stage=support.ticketStage(request),claimer=support.staffNameForDiscordId(db,request.claimedByDiscordId);
  const deliveryLabel={delivered:'✓ Sent to Discord',sending:'Sending to Discord…',room_pending:'Waiting for the Discord room'};
  const renderMsg=m=>{const d=support.deliveryState(request,m);return `<div class="support-message ${m.authorRole==='staff'?'staff':'user'} ${m.kind==='system'?'system':''}" data-id="${esc(m.id)}"><div class="support-message-meta"><b>${esc(m.authorName||'System')}</b><span>${m.source==='discord'?'via Discord':'website'} · ${base.localTime(m.createdAt,'short')}</span></div>${m.content?`<p>${esc(m.content)}</p>`:''}${(m.attachments||[]).length?`<div class="attachment-list">${m.attachments.map(a=>a.kind==='image'?`<a href="${esc(a.url)}" target="_blank" rel="noopener"><img src="${esc(a.url)}" alt="${esc(a.name||'attachment')}"></a>`:`<a class="file-card" href="${esc(a.url)}" target="_blank" rel="noopener">📎 ${esc(a.name||'Attachment')}</a>`).join('')}</div>`:''}${d?`<small class="delivery ${d}">${deliveryLabel[d]}</small>`:''}</div>`};
  const reopen=request.reopenRequest||null;
  const resolvedAt=new Date(request.resolvedAt||0).getTime();
  const emergencyAvailable=!staff&&['resolved','closed'].includes(status)&&Number.isFinite(resolvedAt)&&resolvedAt>0&&Date.now()<=resolvedAt+30000;
  // The ticket's own Discord room (opens the Discord app when it is installed).
  const guildId=String(process.env.DISCORD_GUILD_ID||''),roomId=String(request.discordChannelId||request.discordThreadId||'');
  const discordRoom=/^\d{5,25}$/.test(guildId)&&/^\d{5,25}$/.test(roomId)?'https://discord.com/channels/'+guildId+'/'+roomId:'';
  const claimedByMe=request.claimedByDiscordId&&(request.claimedByDiscordId===user.discordId||request.claimedByDiscordId==='web:'+user.id);
  const controls=`${staff&&canReply?`${claimedByMe?`<form method="post" action="/support/${esc(request.id)}/unclaim"><button class="ghost" type="submit">Unclaim</button></form>`:`<form method="post" action="/support/${esc(request.id)}/claim"${request.claimedByDiscordId?` data-confirm="Take over this ticket from ${esc(claimer||'another staff member')}?"`:''}><button class="secondary" type="submit">${request.claimedByDiscordId?'Take over':'Claim ticket'}</button></form>`}<button class="primary" type="button" data-reveal="resolveBox">Resolve ticket</button>${support.inQueue(request)&&require('./roles').can(db,user,'ticket_tools')?`<form method="post" action="/support/${esc(request.id)}/${request.onHoldAt?'unhold':'hold'}"><button class="ghost" type="submit">${request.onHoldAt?'Remove hold':'Put on hold'}</button></form><button class="danger-outline" type="button" data-reveal="closeUnclaimedBox">Close without claiming</button>`:''}`:''}
    ${!staff&&['resolved','closed'].includes(status)&&reopen?.status!=='pending'?`<button class="secondary" type="button" data-reveal="reopenBox">Request reopen</button>`:''}
    ${emergencyAvailable?`<form method="post" action="/support/${esc(request.id)}/emergency" data-confirm="Emergency Escalation is only for a serious unresolved problem immediately after resolution. Misuse may result in a warning. Escalate now?"><button class="danger-outline" type="submit">Emergency escalation</button></form>`:''}
    ${discordRoom?`<a class="button discord-open" href="${esc(discordRoom)}" target="_blank" rel="noopener">${base.brandIcon('discord')} Open in Discord</a>`:''}
    ${!staff&&String(request.status)==='open'&&!request.claimedByDiscordId&&owner?`<form method="post" action="/support/${esc(request.id)}/cancel" data-confirm="Cancel this ticket? Staff will not pick it up. You can open a new one any time." data-confirm-tone="danger" data-confirm-title="Cancel the ticket?"><button class="danger-outline" type="submit">Cancel ticket</button></form>`:''}
    <a class="button secondary" href="/support/${esc(request.id)}/transcript">Transcript</a>
    ${(request.transcriptSnapshots||[]).length?`<a class="button secondary" href="/support/${esc(request.id)}/transcript?snapshot=latest">Resolution snapshot</a>`:''}`;
  const syncText=request.discordChannelId||request.discordThreadId?'Synced with Discord':support.inQueue(request)?'Waiting for a staff member to claim it. A private Discord room opens when they do.':canReply?'Creating the Discord room…':'Ticket closed';
  const stageHelp={on_hold:staff?'On hold: it stays open until staff pick it up.':'Staff put your ticket on hold. It stays open until they pick it up.',new:staff?'Nobody has claimed this ticket yet.':'Staff will pick this up shortly.',waiting_staff:staff?'The player is waiting for a staff reply.':'Staff will reply here and in Discord.',waiting_player:staff?'Waiting for the player to answer.':'Staff replied. Answer below when you can.',escalated:'Higher-up staff review is required.',resolved:request.resolutionCategory?'Resolved: '+request.resolutionCategory+'.':'This ticket is resolved.'};
  const vipTicket=shop.isVip(db.users.find(u=>u.id===request.userId));
  return base.layout({title:`Support ${request.id}`,user,active:staff?'admin':'support',body:`<main class="app-shell support-chat-shell${vipTicket?' vip-ticket':''}">${notice(message)}
  <section class="page-head"><div><div class="eyebrow">${staff?'<a href="/admin/support">SUPPORT QUEUE</a>':'<a href="/support">SUPPORT</a>'} / TICKET</div><h1>${esc(request.categoryLabel||request.category)}${vipTicket?' <em class="vip-priority-tag">♛ VIP · Priority support</em>':''}</h1><p class="muted"><span class="support-id-copy">${esc(request.id)} <button class="ghost small" type="button" data-copy="${esc(request.id)}">Copy</button></span> · opened ${base.localTime(request.createdAt,'short')}</p></div><div class="support-thread-actions"><span class="ticket-stage ${stage}">${esc(support.STAGE_LABELS[stage])}</span><a class="button secondary" href="${staff?'/admin/support':'/support'}">← Back</a></div></section>
  <section class="support-inline-controls panel"><div><b>${esc(stageHelp[stage]||'')}</b><small>${claimer?'Handled by '+esc(claimer)+(request.claimedAt?' since '+base.localTime(request.claimedAt,'short'):''):'Not claimed yet'}${support.unclaimedClosesAt(request)?` · <span class="ticket-timer">Closes in ${base.countdown(new Date(support.unclaimedClosesAt(request)).toISOString(),'a moment')} if nobody claims it</span>`:''}</small></div><div class="result-actions">${controls}</div></section>
  ${staff&&canReply?`<form id="resolveBox" hidden class="panel stack resolution-box" method="post" action="/support/${esc(request.id)}/resolve"><div class="panel-head"><h3>Resolve ticket</h3><button class="ghost small" type="button" data-reveal="resolveBox">Close</button></div><div class="panel-body stack"><label>Resolution category</label><select name="resolutionCategory"><option>Solved</option><option>Refunded</option><option>Rule Explained</option><option>Player Warned</option><option>No Action Required</option><option>Duplicate</option><option>Other</option></select><label>Why is this resolved? <small>The player sees this.</small></label><textarea name="resolutionReason" minlength="8" maxlength="1500" required></textarea><button class="primary" type="submit">Confirm resolution</button></div></form>`:''}
  ${staff&&support.inQueue(request)&&require('./roles').can(db,user,'ticket_tools')?`<form id="closeUnclaimedBox" hidden class="panel stack resolution-box" method="post" action="/support/${esc(request.id)}/close-unclaimed"><div class="panel-head"><h3>Close without claiming</h3><button class="ghost small" type="button" data-reveal="closeUnclaimedBox">Cancel</button></div><div class="panel-body stack"><label>Why are you closing this ticket? <small>The player sees this.</small></label><textarea name="reason" minlength="8" maxlength="1500" required></textarea><button class="danger" type="submit">Close ticket</button></div></form>`:''}
  ${!staff&&['resolved','closed'].includes(status)&&reopen?.status!=='pending'?`<form id="reopenBox" hidden method="post" action="/support/${esc(request.id)}/reopen-request" class="panel stack reopen-form-inline"><label>Why should this ticket be reopened?</label><textarea name="reason" minlength="10" maxlength="1500" required></textarea><label>What changed?</label><textarea name="whatChanged" minlength="5" maxlength="1500" required></textarea><label>New Streamable evidence <small>Optional</small></label><input name="evidenceUrl"><button class="secondary" type="submit">Submit reopen request</button></form>`:''}
  <section class="support-chat-layout"><article class="panel support-chat-panel"><div class="panel-head"><div><h3>Conversation</h3><span id="syncState">${syncText}</span></div></div>
  <div class="support-messages" id="supportMessages" aria-live="polite">${(request.messages||[]).map(renderMsg).join('')||'<div class="empty">No messages yet.</div>'}</div>
  ${canReply?`<form class="support-reply-form attachment-form" method="post" action="/support/${esc(request.id)}/reply" enctype="multipart/form-data"><textarea name="message" maxlength="2000" rows="3" placeholder="Reply to this ticket…"></textarea><div class="support-reply-row"><label class="attachment-picker">Attach images / PDF / text<input type="file" name="attachments" multiple accept="image/png,image/jpeg,image/webp,image/gif,application/pdf,text/plain"></label><button class="primary" type="submit">Send reply</button></div><small>Maximum 15 MB total. Executables, scripts and archives are blocked.</small></form>`:'<div class="neutral-box support-closed-note">This support request is resolved.</div>'}
  ${reopen?.status==='pending'?(staff?`<section class="panel stack reopen-review" id="reopenReview"><div class="panel-head"><h3>Reopen request</h3><small>${base.localTime(reopen.requestedAt,'short')} · decide here or on the Discord review card</small></div><div class="panel-body stack"><p><b>Why reopen:</b> ${esc(reopen.reason||'')}</p><p><b>What changed:</b> ${esc(reopen.whatChanged||'')}</p>${reopen.evidenceUrl?`<p><a href="${esc(reopen.evidenceUrl)}" target="_blank" rel="noopener">New evidence ↗</a></p>`:''}<form method="post" action="/support/${esc(request.id)}/reopen-approve" class="stack"><label>Note <small>Optional. The player sees it.</small><input name="note" maxlength="1000"></label><button class="primary" type="submit">Approve reopen</button></form><form method="post" action="/support/${esc(request.id)}/reopen-deny" class="stack"><label>Reason for denying <small>The player sees it.</small><input name="note" minlength="5" maxlength="1000" required></label><button class="danger-outline" type="submit">Deny reopen</button></form></div></section>`:'<div class="neutral-box support-closed-note">Reopen request pending staff review.</div>'):''}
  </article><aside class="support-thread-sidebar"><div class="summary-card"><small>PLAYER</small>${requester?`<strong>@${esc(requester.username)}</strong><p>${requester.discordUsername?'Discord @'+esc(requester.discordUsername):'Discord-linked account'}</p>`:`<strong>${esc(request.discordUsername||'Discord member')}</strong><p>Opened in Discord · no website account yet. Replies here reach their Discord room.</p>`}${staff&&requester?`<a href="/admin/players?q=${encodeURIComponent(requester.username)}">Open in Players →</a>`:''}</div>${request.matchId?`<div class="summary-card"><small>MATCH</small><strong>${esc(request.matchId)}</strong><a href="/matches/${esc(request.matchId)}">Open match →</a></div>`:''}${request.resolutionReason?`<div class="summary-card"><small>RESOLUTION</small><strong>${esc(request.resolutionCategory||'Resolved')}</strong><p>${esc(request.resolutionReason)}</p></div>`:''}</aside></section>
  ${['resolved','closed'].includes(status)&&!request.feedback&&!staff?`<form class="panel ticket-feedback" method="post" action="/support/${esc(request.id)}/feedback"><h3>Was your issue resolved?</h3><select name="rating" aria-label="Optional rating"><option value="">Optional rating</option>${[5,4,3,2,1].map(n=>`<option value="${n}">${n}/5</option>`).join('')}</select><button class="secondary" name="resolved" value="yes">Yes</button><button class="secondary" name="resolved" value="no">No</button></form>`:''}
  <script nonce="${CSP_MARK}" data-soft>(()=>{const list=document.getElementById('supportMessages'),sync=document.getElementById('syncState'),initialStatus=${jsonForScript(status)},initialClaim=${jsonForScript(request.claimedByDiscordId||null)},initialReopen=${jsonForScript(reopen?.status||null)},labels=${jsonForScript(deliveryLabel)};let signature='';const escH=v=>String(v||'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#039;'}[c]));const fmt=v=>{const d=new Date(v);return isNaN(d)?'':d.toLocaleString(undefined,{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'})};const atBottom=()=>list.scrollHeight-list.scrollTop-list.clientHeight<60;list.scrollTop=list.scrollHeight;const reveal=e=>{const b=e.target.closest('[data-reveal]');if(!b)return;const el=document.getElementById(b.dataset.reveal);if(el){el.hidden=!el.hidden;if(!el.hidden)el.querySelector('textarea,select,input')?.focus()}};document.addEventListener('click',reveal);const draftKey='ticketDraft:${esc(request.id)}',drafts=()=>[...document.querySelectorAll('main form textarea[name]')],dk=t=>(t.form&&t.form.getAttribute('action')||'')+'|'+t.name;try{const saved=JSON.parse(sessionStorage.getItem(draftKey)||'null');sessionStorage.removeItem(draftKey);if(saved)drafts().forEach(t=>{if(saved[dk(t)]&&!t.value)t.value=saved[dk(t)]})}catch{}const reloadKeep=()=>{try{const d={};drafts().forEach(t=>{if(t.value.trim())d[dk(t)]=t.value});if(Object.keys(d).length)sessionStorage.setItem(draftKey,JSON.stringify(d))}catch{}location.reload()};const typing=()=>{const a=document.activeElement;return Boolean(a&&a.closest&&a.closest('form'))||drafts().some(t=>t.value.trim())};let updated=false;const onReload=e=>{if(e.target.closest('[data-ticket-reload]'))reloadKeep()};document.addEventListener('click',onReload);function render(data){if(String(data.status||'')!==String(initialStatus)||String(data.claimedByDiscordId||'')!==String(initialClaim||'')||String(data.reopenStatus||'')!==String(initialReopen||'')){if(!typing()){reloadKeep();return}if(!updated){updated=true;sync.innerHTML='This ticket was updated. <button type="button" class="button small" data-ticket-reload>Reload</button>'}return}sync.textContent=data.discordConnected?'Synced with Discord':(data.status==='open'&&!data.claimedByDiscordId)?'Waiting for a staff member to claim it. A private Discord room opens when they do.':(data.status==='open'||data.status==='escalated')?'Creating the Discord room…':'Ticket closed';const next=data.messages.map(m=>m.id+':'+(m.delivery||'')).join('|');if(next===signature)return;const stick=atBottom()||!signature;signature=next;list.innerHTML=data.messages.map(m=>'<div class="support-message '+(m.authorRole==='staff'?'staff':'user')+' '+(m.kind==='system'?'system':'')+'"><div class="support-message-meta"><b>'+escH(m.authorName||'System')+'</b><span>'+(m.source==='discord'?'via Discord':'website')+' · '+fmt(m.createdAt)+'</span></div>'+(m.content?'<p>'+escH(m.content)+'</p>':'')+((m.attachments||[]).length?'<div class="attachment-list">'+m.attachments.map(a=>a.kind==='image'?'<a href="'+escH(a.url)+'" target="_blank" rel="noopener"><img src="'+escH(a.url)+'" alt=""></a>':'<a class="file-card" href="'+escH(a.url)+'" target="_blank" rel="noopener">📎 '+escH(a.name||'Attachment')+'</a>').join('')+'</div>':'')+(m.delivery?'<small class="delivery '+m.delivery+'">'+labels[m.delivery]+'</small>':'')+'</div>').join('')||'<div class="empty">No messages yet.</div>';if(stick)list.scrollTop=list.scrollHeight}let delay=3000,busy=false,stopped=false,pt=0;const next=ms=>{if(stopped)return;clearTimeout(pt);pt=setTimeout(poll,ms)};const gone=()=>{stopped=true;const k='ticketGone:${esc(request.id)}';let recent=false;try{recent=Date.now()-Number(sessionStorage.getItem(k)||0)<60000;sessionStorage.setItem(k,String(Date.now()))}catch{}if(!recent)reloadKeep()};function poll(){if(stopped||busy)return;if(document.hidden||!list.isConnected){next(3000);return}busy=true;fetch('/support/${esc(request.id)}/messages',{headers:{accept:'application/json'}}).then(r=>{if([401,403,404].includes(r.status)||r.redirected){gone();return null}if(!r.ok)throw new Error('HTTP '+r.status);return r.json()}).then(x=>{busy=false;if(stopped)return;delay=3000;if(x&&list.isConnected)render(x);next(delay)}).catch(()=>{busy=false;delay=Math.min(delay*2,60000);next(delay)})}poll();document.addEventListener('pf:leave',()=>{stopped=true;clearTimeout(pt);document.removeEventListener('click',reveal);document.removeEventListener('click',onReload)},{once:true})})()</script></main>`});
}

// Owner: Discord announcements (lib/discord.js). Ships Off; Test posts only to a private
// channel; Live uses the real giveaway and tournament channels.
function discordPanel(db){
  const d=require('./discord'),s=d.settings(db),bot=require('./runtime').botStatus(),items=d.status(db);
  const modes=[['off','Off · nothing is posted'],['test','Test channel only'],['live','Live · real channels']];
  return `<form class="panel stack" method="post" action="/admin/platform/discord" id="discord">
    <div class="panel-head"><h3>Discord announcements</h3><span>TokenBlox Bot: ${esc(bot.label)}${bot.lastSeenAt?' · last seen '+base.localTime(bot.lastSeenAt,'short'):''}</span></div>
    <p class="muted">Giveaways (and tournaments) are posted with buttons. Players' button presses are answered privately. Switching to Live posts every giveaway that is open right now.</p>
    <label>Mode</label><select name="mode">${modes.map(([v,l])=>`<option value="${v}"${s.mode===v?' selected':''}>${esc(l)}</option>`).join('')}</select>
    <label>Private test channel ID</label><input name="testChannelId" inputmode="numeric" maxlength="25" value="${esc(s.testChannelId)}" placeholder="Right-click the channel → Copy Channel ID">
    <label>Giveaways channel ID</label><input name="giveawayChannelId" inputmode="numeric" maxlength="25" value="${esc(s.giveawayChannelId)}">
    <label>Tournaments channel ID</label><input name="tournamentChannelId" inputmode="numeric" maxlength="25" value="${esc(s.tournamentChannelId)}">
    <label>Tournament alerts channel ID <span class="field-note">Optional · a normal text channel</span></label><input name="alertChannelId" inputmode="numeric" maxlength="25" value="${esc(s.alertChannelId)}" placeholder="Empty = the tournaments channel">
    <p class="muted tiny">The giveaways and tournaments channels can be Announcement Channels. Players' private alert threads cannot live in one: when the tournaments channel is an Announcement Channel, enter a normal text channel for alerts (players need to see it; their threads stay private).</p>
    ${items.length?`<div class="dc-status">${items.slice(-8).reverse().map(i=>`<div class="dc-item"><b>${esc(i.title||i.id)}</b><small>${i.linked?'Posted':'Waiting to post'}${i.lastError?' · last error: '+esc(i.lastError.message||i.lastError.code):''}</small></div>`).join('')}</div>`:''}
    <button class="primary" type="submit" data-confirm="Save the Discord settings? Test and Live post real Discord messages." data-confirm-title="Discord settings">Save Discord settings</button>
  </form>`;
}
function adminPlatformPage(db,user,message=''){
  const m=db.settings.maintenance||{};
  const announcements=(db.announcements||[]).slice().reverse().slice(0,12);
  return base.layout({title:'Platform Controls',user,active:'admin',body:`<main class="app-shell admin-shell">${notice(message)}
    <section class="page-head"><div><div class="eyebrow">${esc(base.staffEyebrow(user))}</div><h1>Platform controls</h1><p class="muted">Maintenance switches and announcements are audited. Disabling one feature does not require taking the whole site offline.</p></div></section>
    ${base.adminNav('platform',db,user)}
    <div class="settings-grid">
      ${require('./roles').isOwner(user)?`<form class="panel stack" method="post" action="/admin/platform/social" id="social-links">
        <div class="panel-head"><h3>Social links</h3><span>Shown next to Login and the profile controls</span></div>
        <p class="muted">Only links you save here are shown. Leave a field empty to hide that icon. Full https:// links only.</p>
        ${require('./social').NETWORKS.map(([k,label])=>`<label>${esc(label)}</label><input name="${k}" type="url" maxlength="300" placeholder="https://" value="${esc((db.settings.socialLinks||{})[k]||'')}">`).join('')}
        <label>Kinguin page</label><input name="kinguin" type="url" maxlength="300" placeholder="https://www.kinguin.net/…" value="${esc(db.settings.kinguinStoreUrl||'')}">
        <small class="muted">Opened by Wallet → Buy → Additional payment options. Empty shows it as Coming soon.</small>
        <button class="primary" type="submit">Save links</button>
      </form>`:''}
      ${require('./roles').isOwner(user)?require('./trailer').panel(db,esc,'platform'):''}
      ${require('./roles').isOwner(user)?discordPanel(db):''}
      <form class="panel stack" method="post" action="/admin/platform/maintenance">
        <div class="panel-head"><h3>Maintenance</h3><span>Feature-specific</span></div>
        <label class="toggle-row global-toggle"><span><b>Global maintenance</b><small>Pauses every feature below at once and shows the banner to all players.</small></span><input type="checkbox" name="enabled" value="1" ${m.enabled?'checked':''}></label>
        <label>Banner message</label><input name="message" maxlength="180" value="${esc(m.message||'')}" placeholder="Maintenance in progress">
        <div class="toggle-group"><small class="eyebrow">PAUSE ONE FEATURE</small>${Object.entries(MAINTENANCE_FEATURES).map(([key,f])=>`<label class="toggle-row"><span><b>${esc(f.label)}</b><small>${esc(f.help)}</small></span><input type="checkbox" name="${key}" value="1" ${m[key]?'checked':''}></label>`).join('')}</div>
        <button class="primary" type="submit">Save maintenance controls</button>
      </form>
      <form class="panel stack" method="post" action="/admin/announcements"${require('./roles').can(db,user,'announcements')?' data-view-ok':''}>
        <div class="panel-head"><h3>Publish announcement</h3><span>Appears in user inboxes</span></div>
        <label>Title</label><input name="title" minlength="3" maxlength="100" required>
        <label>Message</label><textarea name="message" minlength="5" maxlength="1500" rows="6" required></textarea>
        <label>Optional link</label><input name="href" maxlength="300" placeholder="/tournaments">
        <button class="primary" type="submit">Publish announcement</button>
      </form>
    </div>
    <form class="panel economy-controls" method="post" action="/admin/platform/economy">
      <div class="panel-head"><div><h3>Token & match limits</h3><span>The platform fee is permanently set to 10% in V9.</span></div></div>
      <div class="identity-fields"><label>Minimum entry · Tokens<input name="minimumEntryTokens" type="number" min="0.5" step="0.01" value="${Number(db.settings.minimumEntryCents||50)/100}" required></label><label>Maximum entry · Tokens<input name="maximumEntryTokens" type="number" min="0.5" step="0.01" value="${Number(db.settings.maximumEntryCents||100000)/100}" required></label><label>Referral reward · Tokens<input name="referralRewardTokens" type="number" min="0" step="0.01" value="${Number(db.settings.referralRewardCents||0)/100}" required></label><label>Platform fee<input value="10%" readonly></label><button class="primary" type="submit">Save economy limits</button></div>
    </form>
    <form class="panel economy-controls" method="post" action="/admin/platform/timers">
      <div class="panel-head"><div><h3>Match timeout rules</h3><span>Result timers are fixed: Victory/Defeat unlock after 2 minutes, the other team has 5 minutes to report (3 when anyone in the match has VIP), proof lasts 5 minutes, and a match with no result after 25 minutes goes to staff.</span></div></div>
      <div class="identity-fields">
        <label>Ready no-response · minutes<input name="readyTimeoutMinutes" type="number" min="2" max="30" step="1" value="${Math.round(Number(db.settings.readyTimeoutSeconds||240)/60)}" required></label>
        <label>Open match expires · minutes<input name="openMatchExpiryMinutes" type="number" min="5" max="1440" step="1" value="${Number(db.settings.openMatchExpiryMinutes||20)}" required></label>
        <label class="check-inline"><input type="checkbox" name="freeMatches" value="1" ${db.settings.freeMatches!==false?'checked':''}> Free matches (no entry, no prize; results count for ranks)</label>
        <label class="check-inline"><input type="checkbox" name="blockSameNetworkMatches" value="1" ${db.settings.blockSameNetworkMatches!==false?'checked':''}> Block matches between players on the same internet connection</label>
        <label class="check-inline"><input type="checkbox" name="requireRobloxForMatches" value="1" ${db.settings.requireRobloxForMatches?'checked':''}> Every player needs a linked Roblox account to play${require('./connections').configured('roblox')?'':' (starts working once Roblox linking is switched on)'}</label>
        <label>Result unlock<input value="2 minutes" readonly></label>
        <label>Result deadline<input value="5 minutes · 3 with VIP" readonly></label>
        <label>Dispute proof<input value="5 minutes" readonly></label>
        <label>No result → staff<input value="25 minutes" readonly></label>
        <button class="primary" type="submit">Save timeout rules</button>
      </div>
    </form>
    ${require('./roles').can(db,user,'shop')?'<a class="panel shop-rotation-link" href="/admin/shop"><span><b>Shop settings</b><small>Daily shop rotation, featured items, item prices, and Shop &amp; VIP prices.</small></span><em>Open →</em></a>':''}
    ${require('./roles').can(db,user,'platform')?(()=>{return `
    <form class="panel economy-controls" method="post" action="/admin/platform/play" id="play-settings">
      <div class="panel-head"><div><h3>Sign-in &amp; matches</h3><span>Who can sign in, whether opponents stay hidden before the start, and the First to choices.</span></div></div>
      <div class="identity-fields">
        <label class="check-inline"><input type="checkbox" name="requireVerifiedRole" value="1" ${db.settings.requireVerifiedRole?'checked':''}> Players also need the Discord verified role to sign in (off: being in the Discord server is enough)</label>
        <label class="check-inline"><input type="checkbox" name="hideOpponentNames" value="1" ${db.settings.hideOpponentNames!==false?'checked':''}> Hide the opponent's name until both sides are ready (staff always see names)</label>
        <label class="wide">First to choices for new matches · comma separated · 3+2 means first to 3, win by 2<input name="firstToOptions" maxlength="80" value="${esc((db.settings.firstToOptions||[]).join(', '))}" required></label>
        <button class="primary" type="submit">Save sign-in &amp; matches</button>
      </div>
    </form>`})():''}
    ${require('./roles').isOwner(user)?(()=>{const list=(db.settings.shop?.customBackgrounds||[]).filter(b=>!b.removedAt);return `<section class="panel bg-admin" id="backgrounds-admin"><div class="panel-head"><div><h3>Profile backgrounds</h3><span>The 10 built-in backgrounds are always in the Shop. Add your own with a picture.</span></div></div>
      <form class="bg-admin-form" method="post" action="/admin/shop/backgrounds" enctype="multipart/form-data"><label><span>Name</span><input name="name" minlength="2" maxlength="40" required placeholder="e.g. Night Raid"></label><label><span>Price (Tokens)</span><input name="priceTokens" type="number" min="0.5" max="1000" step="0.5" value="5" required></label><label><span>Rarity</span><select name="rarity">${Object.entries(shop.RARITIES).map(([k,r])=>`<option value="${k}" ${k==='rare'?'selected':''}>${esc(r.name)}</option>`).join('')}</select></label><label class="bg-admin-file"><span>Picture</span><input name="image" type="file" accept="image/png,image/jpeg,image/webp" required></label><p class="bg-tip"><b>TIP!</b> Use a <b>1500 × 500 px</b> picture (3 : 1, wide), PNG, JPG or WebP, up to <b>2 MB</b>. It fills the top of the player card and the profile header, and the edges can be cut on phones, so keep faces and text in the middle.</p><button class="primary" type="submit">Add background</button></form>
      ${list.length?`<div class="bg-admin-list">${list.map(b=>`<article class="bg-admin-item${b.enabled===false?' off':''}"><span class="bg-preview" style="background:${esc(shop.backgroundCss(b.id))}"><span>${esc(b.name)}</span></span><small>${esc(money(b.priceCents))} · ${esc(shop.RARITIES[b.rarity]?.name||'Rare')} · ${b.enabled===false?'hidden from the Shop':'in the Shop'}</small><form method="post" action="/admin/shop/backgrounds/${esc(b.id)}/${b.enabled===false?'enable':'disable'}"><button class="secondary small" type="submit">${b.enabled===false?'Show in Shop':'Hide from Shop'}</button></form></article>`).join('')}</div>`:''}
    </section>`})():''}
    <section class="panel games-panel" id="games"><div class="panel-head"><div><h3>Games</h3><span>Matches and tournaments belong to a game. Players only see the game picker when more than one game is on.</span></div></div>
      <div class="games-list">${(db.settings.games||[]).map(g=>{const count=(db.matches||[]).filter(m=>(m.gameId||'frontier')===g.id).length;return `<form class="game-row" method="post" action="/admin/games/${esc(g.id)}"><label class="field"><span>Name</span><input name="name" maxlength="40" value="${esc(g.name)}" required></label><label class="field"><span>Platform</span><input name="platform" maxlength="30" value="${esc(g.platform||'Roblox')}"></label>${robloxIdentityFields(g)}<label class="check-inline"><input type="checkbox" name="enabled" value="1" ${g.enabled!==false?'checked':''}> Switched on</label><small class="muted">${count} match${count===1?'':'es'} · id ${esc(g.id)}</small><button class="secondary small" type="submit">Save</button>${robloxStatusLine(g)}<label class="field game-rules"><span>${esc(g.name)} rules · one per line · shown in every match</span><textarea name="rules" rows="4" maxlength="6000">${esc(require('./rules').gameRules(db,g.id).join('\n'))}</textarea></label></form>`}).join('')}</div>
      <form class="game-row general-rules" method="post" action="/admin/rules/general"><label class="field game-rules"><span>General rules · one per line · every game</span><textarea name="rules" rows="4" maxlength="6000">${esc(require('./rules').generalRules(db).join('\n'))}</textarea></label><button class="secondary small" type="submit">Save general rules</button></form>
      <form class="game-row add" method="post" action="/admin/games"><label class="field"><span>Add a game</span><input name="name" maxlength="40" placeholder="e.g. Rivals" required></label><label class="field"><span>Platform</span><input name="platform" maxlength="30" value="Roblox"></label><button class="primary small" type="submit">Add game</button></form>
    </section>
    <section class="panel"><div class="panel-head"><h3>Recent announcements</h3><span>${announcements.length}</span></div><div class="announcement-list">${announcements.map(a=>`<div><span><b>${esc(a.title)}</b><small>${esc(a.message)} · ${fmt(a.createdAt)}</small></span>${a.href?`<a href="${esc(a.href)}">Open →</a>`:''}</div>`).join('')||'<div class="empty">No announcements yet.</div>'}</div></section>
  </main>`});
}

function auditPage(db,user,filters={}){
  const q=String(filters.q||'').trim().toLowerCase();
  // IP addresses (Admin → Security blocks) only with view_ips: hidden in the list and never searched.
  const seesIps=require('./roles').can(db,user,'view_ips'),ipHidden=(row)=>row.targetType==='ip'&&!seesIps;
  const all=(db.auditLog||[]).slice().reverse();
  const matches=q?all.filter(row=>{const actor=p(db,row.actorUserId);const target=row.targetType==='user'?p(db,row.targetId):null;return [row.action,row.targetType,ipHidden(row)?'':row.targetId,row.id,actor?.username,target?.username,row.actorDiscordId].some(v=>String(v||'').toLowerCase().includes(q))}):all;
  const rows=matches.slice(0,200);
  const link=(row)=>row.targetType==='match'?'/matches/'+row.targetId:row.targetType==='support'?'/support/'+row.targetId:row.targetType==='tournament'?'/tournaments/'+row.targetId:row.targetType==='user'&&p(db,row.targetId)?'/admin/players?q='+encodeURIComponent(p(db,row.targetId).username):row.targetType==='gift_card'?'/admin/gift-cards':'';
  return base.layout({title:'Audit Log',user,active:'admin',body:`<main class="app-shell admin-shell"><section class="page-head"><div><div class="eyebrow">IMMUTABLE HISTORY</div><h1>Audit log</h1><p class="muted">Every important Token, match, support, moderation, team and account action, newest first.</p></div></section>${base.adminNav('audit',db,user)}
    <form class="admin-filter-bar" method="get" action="/admin/audit"><input name="q" value="${esc(filters.q||'')}" placeholder="Search action, player, ticket or match ID" aria-label="Search the audit log"><button class="primary" type="submit">Search</button>${q?'<a class="button ghost" href="/admin/audit">Clear</a>':''}</form>
    <section class="panel audit-list">${rows.map(row=>{const actor=p(db,row.actorUserId);const target=row.targetType==='user'?p(db,row.targetId):null;const href=link(row);return `<div class="audit-row"><span class="audit-main"><b>${esc(String(row.action||'').replaceAll('_',' '))}</b><small>${actor?'@'+esc(actor.username):row.actorDiscordId?'Discord staff':'System'} · ${base.localTime(row.createdAt,'short')}</small></span><span class="audit-target"><small>${esc(String(row.targetType||'').replaceAll('_',' '))}</small>${href?`<a href="${href}">${target?'@'+esc(target.username):esc(row.targetId||'open')}</a>`:`<b>${ipHidden(row)?'hidden':esc(row.targetId||'—')}</b>`}</span><code title="Audit ID">${esc(row.id)}</code></div>`}).join('')||`<div class="empty-state"><b>${q?'Nothing matches that search.':'No audit entries yet.'}</b></div>`}</section>
    <p class="muted pager-note">Showing ${rows.length} of ${matches.length} entr${matches.length===1?'y':'ies'}.</p></main>`});
}

// Search finds players by site username, display name, Discord username or ID, and Roblox
// username (best player first when names are shared), plus teams, match IDs and tournaments.
function searchPage(db,user,q=''){
  const query=String(q||'').trim().toLowerCase();
  const found=query?require('./playercard').searchPlayers(db,q,{limit:20,includeHidden:user.isAdmin}):[];
  const teams=query?db.teams.filter(t=>(t.name||'').toLowerCase().includes(query)).slice(0,10):[];
  const matches=query?db.matches.filter(m=>String(m.id).toLowerCase().includes(query)).slice(0,10):[];
  const tournaments=query?db.tournaments.filter(t=>!t.deletedAt).filter(t=>String(t.id).toLowerCase().includes(query)||(t.title||'').toLowerCase().includes(query)).slice(0,10):[];
  const playerRow=(r)=>{const u=r.user;return `<a class="panel search-result search-player" href="/players/${encodeURIComponent(u.username)}" data-player-card="${esc(u.username)}">${avatar(u,'md')}<span class="search-player-text"><b class="${require('./playercard').isVip(u)?'vip-name':''}">${esc(u.displayName||u.username)}</b><small>@${esc(u.username)} · ${r.stats.wins}W ${r.stats.losses}L${r.matchedOn&&!['username','display name'].includes(r.matchedOn)?' · matched on '+esc(r.matchedOn):''}</small></span>${rankBadge(db,u,true)}</a>`};
  return base.layout({title:'Search',user,active:'search',body:`<main class="app-shell narrow"><section class="page-head"><div><div class="eyebrow">SEARCH</div><h1>Find players</h1><p class="muted">Search by TokenBlox username, display name, Discord username or ID, or Roblox username. Also finds teams, match IDs and tournaments.</p></div></section><form class="player-search"><input name="q" value="${esc(q)}" placeholder="Name, @username, Discord or Roblox" autofocus><button class="primary">Search</button></form>${query?`<section class="search-results">${found.length?`<h3 class="search-group">Players</h3>${found.map(playerRow).join('')}`:''}${teams.length?'<h3 class="search-group">Teams</h3>':''}${teams.map(x=>`<a class="panel search-result" href="/teams"><b>${esc(x.name)}</b><span>Team</span></a>`).join('')}${matches.length?'<h3 class="search-group">Matches</h3>':''}${matches.map(x=>`<a class="panel search-result" href="/matches/${esc(x.id)}"><b>${esc(x.id)}</b><span>Match · ${esc(x.status)}</span></a>`).join('')}${tournaments.length?'<h3 class="search-group">Tournaments</h3>':''}${tournaments.map(x=>`<a class="panel search-result" href="/tournaments/${esc(x.id)}"><b>${esc(x.title)}</b><span>Tournament</span></a>`).join('')}${!found.length&&!teams.length&&!matches.length&&!tournaments.length?'<div class="panel empty-state">No results. Try part of a name, a Discord username or a Roblox username.</div>':''}</section>`:''}</main>`});
}
function adminGiftCardsPage(db,user,message='',filters={}){
  const giftCards=require('./giftcards');
  const nowMs=Date.now();
  // Staff who may only view gift cards (a role's "Can view", or a role preview) never get a
  // redeemable code: not in the page, a Copy button, a confirm text or a search match. Only the
  // last 4 characters are shown, decided here on the server.
  const manage=require('./roles').can(db,user,'gift_cards');
  const last4=(card)=>card.last4||String(card.code||'').slice(-4);
  // A full code is shown only to the owner and to the staff member who made the card, so one
  // staff account cannot read and redeem another's codes (security review, October 2026).
  const owner=require('./roles').isOwner(user);
  // Staff/owner codes may be stored sealed (hash + encrypted copy); codeOf reads either form and is
  // called only when seeCode allows it. Paid and reseller cards are never decrypted here.
  const seeCode=(card)=>manage&&!card.paid&&!card.inventory&&Boolean(card.code||card.codeEnc)&&(owner||card.createdByUserId===user.id);
  const codeOf=(card)=>giftCards.codeOf(card);
  const totals=giftCards.giftCardTotals(db,nowMs);
  const status=['all','active','used_up','expired','disabled','inventory','refunded'].includes(filters.status)?filters.status:'all';
  const q=String(filters.q||'').trim().toLowerCase();
  const createdIds=String(filters.created||'').split(',').filter(Boolean);
  const all=(db.giftCards||[]).slice().reverse();
  const counts={all:all.length};
  for(const card of all){const s=giftCards.giftCardStatus(card,nowMs);counts[s]=(counts[s]||0)+1}
  let list=status==='all'?all:all.filter(card=>giftCards.giftCardStatus(card,nowMs)===status);
  // Search by code only for those who manage gift cards; a viewer could otherwise test guesses.
  if(q)list=list.filter(card=>(seeCode(card)&&giftCards.normalizeCode(codeOf(card)).includes(giftCards.normalizeCode(q)))||(last4(card)&&giftCards.normalizeCode(q).endsWith(giftCards.normalizeCode(last4(card))))||String(card.label||'').toLowerCase().includes(q));
  const shownList=list.slice(0,200);
  const created=createdIds.map(cid=>all.find(card=>card.id===cid)).filter(card=>card&&seeCode(card));
  const statusLabel={active:'Active',used_up:'Used',expired:'Expired',disabled:'Disabled',inventory:'Not sold yet',refunded:'Refunded'};
  const tab=(key,label)=>`<a class="${status===key?'active':''}" href="/admin/gift-cards?status=${key}${q?'&q='+encodeURIComponent(q):''}">${label}<span class="tab-count">${counts[key]||0}</span></a>`;
  const row=(card)=>{
    const s=giftCards.giftCardStatus(card,nowMs),uses=(card.redemptions||[]).length,creator=p(db,card.createdByUserId);
    return `<article class="gift-card-row status-${s}">
      <div class="gift-card-code"><code>${seeCode(card)?esc(codeOf(card)):'••••'+esc(last4(card))+(card.paid?' · paid':card.inventory?' · '+esc(card.reseller||'reseller'):'')}</code><small>${card.label?esc(card.label)+' · ':''}by @${esc(creator?.username||'staff')} · ${base.localTime(card.createdAt,'short')}</small></div>
      <div class="gift-card-value"><b>${money(card.amountCents)}</b><small>per use</small></div>
      <div class="gift-card-uses"><b>${uses}/${Number(card.maxRedemptions||1)}</b><small>used</small></div>
      <div class="gift-card-expiry"><b>${card.expiresAt?base.localTime(card.expiresAt,'short'):'Never'}</b><small>expires</small></div>
      <span class="gift-status ${s}">${statusLabel[s]||s}</span>
      <div class="gift-card-actions">${!manage?'':(seeCode(card)?`<button class="ghost small" type="button" data-copy="${esc(codeOf(card))}">Copy</button>`:'')+(card.disabledAt?`<form method="post" action="/admin/gift-cards/${esc(card.id)}/enable"><button class="secondary small" type="submit">Enable</button></form>`:`<form method="post" action="/admin/gift-cards/${esc(card.id)}/disable" data-confirm="Disable ${esc(seeCode(card)?codeOf(card):!card.paid?'the code ending '+last4(card):'this paid card')}? Nobody will be able to redeem it until you enable it again. Tokens already redeemed stay in players' wallets." data-confirm-tone="danger"><input type="hidden" name="reason" value="Disabled from the gift card list"><button class="danger-outline small" type="submit">Disable</button></form>`)}</div>
      ${uses?`<details class="gift-card-redemptions"><summary>Redeemed by ${uses} player${uses===1?'':'s'}</summary><div>${(card.redemptions||[]).slice().reverse().map(r=>{const u=p(db,r.userId);return `<span><a href="/players/${encodeURIComponent(u?.username||'')}">@${esc(u?.username||'unknown')}</a><small>${base.localTime(r.redeemedAt,'short')} · ${esc(r.transactionId||'')}</small></span>`}).join('')}</div></details>`:''}
    </article>`;
  };
  return base.layout({title:'Gift cards',user,active:'admin',body:`<main class="app-shell admin-shell">${notice(message)}
    <section class="page-head"><div><div class="eyebrow">${esc(base.staffEyebrow(user))}</div><h1>Gift cards</h1><p class="muted">Create codes that add Tokens to a player's wallet. Every redemption is recorded in the ledger and audit log.</p></div></section>
    ${base.adminNav('giftcards',db,user)}
    <section class="admin-command-stats admin-stats-4">
      <article class="stat"><div class="stat-label">ACTIVE CODES</div><div class="stat-value">${totals.active}</div><div class="stat-sub">${totals.count} created in total</div></article>
      <article class="stat"><div class="stat-label">REDEMPTIONS</div><div class="stat-value">${totals.redemptions}</div><div class="stat-sub">across all codes</div></article>
      <article class="stat"><div class="stat-label">TOKENS REDEEMED</div><div class="stat-value">${money(totals.redeemedCents)}</div><div class="stat-sub">added to wallets</div></article>
      <article class="stat"><div class="stat-label">STILL REDEEMABLE</div><div class="stat-value">${money(totals.outstandingCents)}</div><div class="stat-sub">on active codes</div></article>
    </section>
    <section class="admin-two-col">
      ${manage?`<form class="panel gift-card-create" method="post" action="/admin/gift-cards">
        <div class="panel-head"><div><small class="eyebrow">NEW</small><h3>Create gift cards</h3></div><span>Max 50 per batch</span></div>
        <div class="panel-body form-grid-2">
          <label><span>Value · Tokens</span><input type="number" name="amountTokens" min="0.01" max="1000" step="0.01" value="10" required></label>
          <label><span>Number of codes</span><input type="number" name="quantity" min="1" max="50" value="1" required></label>
          <label><span>Uses per code</span><input type="number" name="maxRedemptions" min="1" max="10000" value="1" required><small>1 = single-use. Higher = shared promo code (still once per player).</small></label>
          <label><span>Expires · optional</span><input type="datetime-local" name="expiresAtLocal" data-iso-target="expiresAt" data-min-now><input type="hidden" name="expiresAt"><input type="hidden" name="expiresAtTz"></label>
          <label><span>Label · optional</span><input name="label" maxlength="80" placeholder="Discord giveaway"></label>
          <label><span>Custom code · optional</span><input name="customCode" maxlength="24" placeholder="LAUNCH2026" autocapitalize="characters" spellcheck="false"><small>Only when creating one code.</small></label>
          <label class="span-2"><span>Reason</span><input name="reason" minlength="5" maxlength="300" required placeholder="Why these cards are made (kept in the audit log)"><small>Needs a fresh <a href="/admin/finance/two-step">two-step code</a>.${owner?'':' Staff cards come from your funded budget and count toward your grant limits.'}</small></label>
          <button class="primary span-2" type="submit">Create gift cards</button>
        </div>
      </form>`:`<section class="panel gift-card-create"><div class="panel-head"><div><small class="eyebrow">VIEW ONLY</small><h3>Codes are hidden</h3></div></div><p class="muted panel-foot">Your role can see the gift card list but not create, copy, disable or search full codes. Each code shows only its last 4 characters.</p></section>`}
      <section class="panel gift-card-created">
        ${created.length?`<div class="panel-head"><div><small class="eyebrow">JUST CREATED</small><h3>${created.length} new code${created.length===1?'':'s'}</h3></div><button class="secondary small" type="button" data-copy="${esc(created.map(c=>codeOf(c)).join('\n'))}">Copy all</button></div><div class="gift-card-created-list">${created.map(c=>`<span><code>${esc(codeOf(c))}</code><b>${money(c.amountCents)}</b></span>`).join('')}</div><p class="muted panel-foot">Share these codes privately. Anyone with a code can redeem it.</p>`
        :`<div class="panel-head"><div><small class="eyebrow">HOW IT WORKS</small><h3>Giving out Tokens</h3></div></div><ol class="admin-howto"><li><b>Create</b> one code per winner, or one shared code with several uses.</li><li><b>Share</b> the code privately, for example in a Discord DM.</li><li><b>Players redeem</b> it in Wallet → Redeem gift card. Tokens arrive instantly.</li><li><b>Disable</b> a code at any time if it leaks. Past redemptions are kept.</li></ol>`}
      </section>
    </section>
    ${require('./roles').isOwner(user)?(()=>{const batches=giftCards.resellerBatches(db,nowMs);return `<section class="panel reseller-panel" id="reseller"><div class="panel-head"><div><small class="eyebrow">RESELLERS</small><h3>Reseller gift cards (for example Kinguin)</h3></div><span>Codes have no value until you activate them</span></div><div class="panel-body">
      <p class="muted">Create inactive codes, export them for the reseller, and activate only the ones the reseller sold and paid for. Each activated code is backed from available business funds. No reseller is connected automatically. Every action needs your two-step code.</p>
      <form method="post" action="/admin/gift-cards/reseller" class="fin-inline"><input name="reseller" maxlength="40" placeholder="Reseller (e.g. Kinguin)" aria-label="Reseller" required><input type="number" name="amountTokens" min="1" max="1000" step="1" placeholder="Tokens per code" aria-label="Tokens per code" required><input type="number" name="quantity" min="1" max="${giftCards.MAX_RESELLER_BATCH}" placeholder="Codes" aria-label="Number of codes" required><input name="label" maxlength="80" placeholder="Label (optional)" aria-label="Label"><button class="secondary small" type="submit">Create inactive codes</button></form>
      ${batches.length?`<div class="table-wrap"><table class="sec-table"><thead><tr><th>Batch</th><th>Value</th><th>Not sold</th><th>Active</th><th>Used</th><th>Other</th><th></th></tr></thead><tbody>${batches.map(b=>`<tr><td>${esc(b.reseller||'')}<small>${esc(b.label||'')} · ${base.localTime(b.createdAt,'short')}${b.exportedAt?' · exported '+base.localTime(b.exportedAt,'short'):''}</small></td><td>${money(b.amountCents)}</td><td>${b.counts.inventory||0}</td><td>${b.counts.active||0}</td><td>${b.counts.used_up||0}</td><td>${(b.counts.disabled||0)+(b.counts.refunded||0)}</td><td><a class="button secondary small" href="/admin/gift-cards/batches/${esc(b.batchId)}/export.csv">Export CSV</a>${b.counts.inventory?`<form method="post" action="/admin/gift-cards/batches/${esc(b.batchId)}/activate" class="fin-inline" data-confirm="Activate these codes? Their value is set aside from business funds and they become redeemable."><input type="number" name="count" min="1" max="${b.counts.inventory}" placeholder="Sold" aria-label="Codes sold" required><input name="saleRef" maxlength="120" placeholder="Sale or payout ref" aria-label="Sale reference" required><button class="primary small" type="submit">Activate</button></form>`:''}</td></tr>`).join('')}</tbody></table></div>`:''}
    </div></section>`})():''}
    <div class="section-title compact"><div><div class="eyebrow">ALL CODES</div><h2>Gift card list</h2></div><form class="inline-search" method="get" action="/admin/gift-cards"><input type="hidden" name="status" value="${status}"><input name="q" value="${esc(filters.q||'')}" placeholder="Search code or label" aria-label="Search gift cards"><button class="secondary small" type="submit">Search</button></form></div>
    <nav class="tab-row" aria-label="Gift card status">${tab('all','All')}${tab('active','Active')}${tab('used_up','Used')}${tab('expired','Expired')}${tab('disabled','Disabled')}${tab('inventory','Not sold yet')}${tab('refunded','Refunded')}</nav>
    <section class="panel gift-card-list">${shownList.length?shownList.map(row).join(''):`<div class="empty-state"><b>${all.length?'No gift cards match this filter.':'No gift cards yet.'}</b><span>${all.length?'Try another tab or clear the search.':'Create your first code with the form above.'}</span></div>`}${list.length>shownList.length?`<p class="muted panel-foot">Showing the newest 200 of ${list.length}. Search to narrow the list.</p>`:''}</section>
  </main>`});
}

// What a match meant for one player, worked out from their own ledger entries for it.
// Finished matches and wallet transactions show on players' pages for 24 hours, then only in
// the player's CSV download (/history/download.csv, /transactions/download.csv). Match history →
// Delete old matches hides the finished matches still listed (user.matchHistoryClearedBefore),
// once every 24 hours. Nothing is deleted: the matches, the ledger, balances, stats and ranks stay.
const HISTORY_KEEP_MS=24*3600000;
// "Download …" button with the site's confirm pop-up (layout's data-confirm), then a CSV file.
function downloadButton(href,what){return `<form method="get" action="${href}" data-no-soft data-confirm="Are you sure you want to download your ${what} data?" data-confirm-title="Download ${what}" data-confirm-label="Download"><button class="secondary" type="submit">Download ${what}</button></form>`;}
function matchEndMs(m){return Date.parse(m.settledAt||m.cancelledAt||m.createdAt||0)||0;}
function historyHidden(u,m){
  if(!['settled','cancelled','no_contest'].includes(String(m.status)))return false;
  const end=matchEndMs(m);
  return end<Date.now()-HISTORY_KEEP_MS||end<=Date.parse(u?.matchHistoryClearedBefore||0);
}
// When the player may use Delete old matches again (0 = now).
function historyClearAgainMs(u){const last=Date.parse(u?.matchHistoryClearedBefore||0)||0;return last+HISTORY_KEEP_MS>Date.now()?last+HISTORY_KEEP_MS:0;}
// Net result for one player. Cash-prize matches (Real Money, lib/cash.js): the Real Money prize
// (cashPayouts) minus what the player put in (cashStakes); a refund gives every stake back.
function cashNetFor(m,userId){
  const stake=Number(m.cashStakes?.[userId]?.totalCents||0);
  if(m.cashRefundedAt)return 0;
  if(m.cashSettledAt)return Number((m.cashPayouts||[]).find(x=>x.userId===userId)?.amountCents||0)-stake;
  return -stake;
}
function matchOutcomeFor(db,m,userId){
  const cash=m.prizeCurrency==='USD';
  const net=cash?cashNetFor(m,userId):(db.ledger||[]).filter(e=>e.matchId===m.id&&e.userId===userId).reduce((s,e)=>s+Number(e.amountCents||0),0);
  const side=sideFor(m,userId),opp=side==='creator'?sideIds(m,'joiner'):side==='joiner'?sideIds(m,'creator'):[];
  const viewer=p(db,userId),hid=identity.hiddenIds(db,m,viewer);
  const oppNames=opp.some(uid=>hid.has(uid))?(opp.length>1?'a hidden team':'a hidden opponent'):opp.map(uid=>'@'+(p(db,uid)?.username||'player')).join(' + ');
  const winners=Array.isArray(m.winnerPlayerIds)&&m.winnerPlayerIds.length?m.winnerPlayerIds:(m.winnerId?[m.winnerId]:[]);
  const status=String(m.status||'');
  if(status==='settled'){const won=winners.includes(userId);return {key:won?'won':'lost',label:(won?'Won':'Lost')+(oppNames?' vs '+oppNames:''),tag:won?'Won':'Lost',net,cash,finished:true}}
  if(status==='cancelled'||status==='no_contest')return {key:'refunded',label:(status==='no_contest'?'No contest':'Cancelled')+(oppNames?' vs '+oppNames:''),tag:'Refunded',net,cash,finished:true,reason:m.cancelReason||''};
  if(status==='waiting')return {key:'live',label:'Open · waiting for an opponent',tag:'Open',net,cash,finished:false};
  return {key:'live',label:({ready:'Ready check',active:'Live',confirming:'Confirming',disputed:'Dispute',staff_review:'Staff review'}[status]||'In progress')+(oppNames?' vs '+oppNames:''),tag:({ready:'Ready check',active:'Live',confirming:'Confirming',disputed:'Dispute',staff_review:'Staff review'}[status]||'Live'),net,cash,finished:false};
}
// Tournament results in match history (display only; balances and the ledger are untouched):
// a defeat shows a red -0.00, a victory a green + with the prize the player really received from
// that tournament (shown on their last match of it), otherwise +0.00. Prizes are never invented.
function tournamentRowResult(db,m,userId,o){
  if(!(m.tournamentId||m.source==='tournament')||String(m.status)!=='settled')return null;
  if(o.key!=='won')return {tag:'Defeat',amount:'-0.00',cls:'down'};
  const tid=m.tournamentId;
  const mine=(db.matches||[]).filter(x=>x.tournamentId===tid&&String(x.status)==='settled'&&matchPlayerIds(x).includes(userId)).sort((a,b)=>Date.parse(a.settledAt||a.createdAt||0)-Date.parse(b.settledAt||b.createdAt||0));
  const last=mine.length&&mine[mine.length-1].id===m.id;
  const prize=last&&tid?(db.ledger||[]).filter(e=>e.userId===userId&&e.tournamentId===tid&&e.type==='tournament_prize').reduce((s,e)=>s+Number(e.amountCents||0),0):0;
  return {tag:'Victory',amount:'+'+(Math.max(0,prize)/100).toFixed(2),cls:'up'};
}
function matchRow(db,m,user){
  const o=matchOutcomeFor(db,m,user.id);
  const t=tournamentRowResult(db,m,user.id,o);
  const amt=(c)=>o.cash?usd(c):money(c);
  const amount=t?t.amount:o.finished?(o.net>0?'+'+amt(o.net):o.net<0?'−'+amt(-o.net):'±0'):(o.net<0?amt(-o.net)+' locked':'');
  const netCls=t?t.cls:o.net>0&&o.finished?'up':o.net<0&&o.finished?'down':'';
  return `<a class="match-row outcome-${o.key}" href="/matches/${esc(m.id)}"><span class="match-row-mode">${esc(String(m.mode||'1v1'))}${m.tournamentId||m.source==='tournament'?'<small>Tournament</small>':''}</span><span class="match-row-main"><b>${esc(o.label)}</b><small>${esc(m.region)} · ${money(m.entryCents)} entry · ${base.localTime(m.settledAt||m.cancelledAt||m.createdAt,'short')}</small></span><span class="match-row-tag ${o.key}">${esc(t?t.tag:o.tag)}</span><span class="match-row-net ${netCls}">${amount}</span></a>`;
}
function matchHistoryPage(db,user,filters={}){
  const tab=['all','won','lost','refunded','live'].includes(filters.tab)?filters.tab:'all';
  const mine=matchesOf(db,user.id).filter(m=>matchPlayerIds(m).includes(user.id)&&!historyHidden(user,m)).slice().sort((x,y)=>Date.parse(y.createdAt||0)-Date.parse(x.createdAt||0));
  const rows=mine.map(m=>({m,o:matchOutcomeFor(db,m,user.id)}));
  const counts={all:rows.length};for(const r of rows)counts[r.o.key]=(counts[r.o.key]||0)+1;
  const shown=tab==='all'?rows:rows.filter(r=>r.o.key===tab);
  const finishedShown=rows.filter(r=>r.o.finished).length,againMs=historyClearAgainMs(user);
  const clearButton=`<form method="post" action="/history/clear" data-confirm="Delete your finished matches from your match history? They stay in your download, and your stats, rank and wallet do not change. You can do this once every 24 hours." data-confirm-tone="danger" data-confirm-title="Delete old matches?"><button class="danger-outline" type="submit"${againMs?' disabled title="You can delete old matches again in 24 hours"':finishedShown?'':' disabled title="No finished matches to delete"'}>Delete old matches</button></form>`;
  const won=counts.won||0,lost=counts.lost||0,net=rows.filter(r=>r.o.finished).reduce((s,r)=>s+r.o.net,0);
  const tabLink=(key,label)=>`<a class="${tab===key?'active':''}" href="/history${key==='all'?'':'?tab='+key}">${label}<span class="tab-count">${counts[key]||0}</span></a>`;
  return base.layout({title:'Match history',user,active:'history',body:`<main class="app-shell narrow-wide">${notice(filters.message||'')}
    <section class="page-head"><div><div class="eyebrow"><a href="/matches">MATCHES</a> / HISTORY</div><h1>Match history</h1><p class="muted">Finished matches show here for 24 hours. Download your full match history any time.${againMs?' You can delete old matches again in '+base.countdown(new Date(againMs).toISOString(),'a moment')+'.':''}</p></div><div class="page-head-actions">${clearButton}${downloadButton('/history/download.csv','match history')}<a class="button secondary" href="/transactions">All transactions</a><a class="button primary" href="/matches/create">+ Create match</a></div></section>
    <section class="history-summary"><article class="stat"><div class="stat-label">PLAYED</div><div class="stat-value">${won+lost}</div><div class="stat-sub">finished in the last 24 hours</div></article><article class="stat good"><div class="stat-label">WON</div><div class="stat-value">${won}</div><div class="stat-sub">${won+lost?Math.round(won/(won+lost)*100)+'% win rate':'no results yet'}</div></article><article class="stat bad"><div class="stat-label">LOST</div><div class="stat-value">${lost}</div><div class="stat-sub">${counts.refunded||0} refunded</div></article><article class="stat ${net>0?'good':net<0?'bad':''}"><div class="stat-label">NET TOKENS</div><div class="stat-value">${net>0?'+':net<0?'−':''}${money(Math.abs(net))}</div><div class="stat-sub">after entries and prizes</div></article></section>
    <nav class="tab-row" aria-label="Match result">${tabLink('all','All')}${tabLink('won','Won')}${tabLink('lost','Lost')}${tabLink('refunded','Refunded')}${tabLink('live','In progress')}</nav>
    <section class="panel match-rows">${shown.length?shown.map(r=>matchRow(db,r.m,user)).join(''):`<div class="empty-state"><b>${rows.length?'Nothing in this tab.':'No matches in the last 24 hours.'}</b><span>${rows.length?'Try the All tab.':'Older matches are in your download.'}</span><a class="button primary small" href="/matches">Find a match</a></div>`}</section>
    <p class="muted pager-note">Older matches still count in your <a href="/profile">stats</a> and the <a href="/leaderboard">leaderboard</a>, and they are all in your download.</p>
  </main>`});
}

// Linked accounts with Connect / Disconnect, used on Settings and on your own Profile.
function connectionsPanel(db,user,from='settings'){
  const linked=require('./connections');
  const c=user.connections||{},hide=Boolean(user.streamerMode?.enabled&&user.streamerMode?.hideUsername);
  const row=(key,label,status,detail,action)=>`<div class="conn-row ${status}"><span class="conn-icon conn-${key}" aria-hidden="true">${base.brandIcon(key)}</span><span class="conn-text"><b>${label}</b><small>${detail}</small></span><span class="conn-status">${status==='on'?'Connected':'Not connected'}</span><span class="conn-action">${action}</span></div>`;
  const discord=row('discord','Discord','on',hide?'Connected account':esc(user.discordUsername?'@'+user.discordUsername:'Verified Discord account'),'<span class="conn-note" title="Discord is how you sign in, so it cannot be disconnected">Used to sign in</span>');
  const provider=(key)=>{
    const p={...linked.provider(key)},conn=c[key]||{};if(key==='roblox'&&typeof db!=='undefined'&&db)p.unlinkFeeCents=shop.shopSettings(db).unlinkCents;
    if(conn.connected){
      const name=hide?'Connected account':`<a href="${esc(conn.profileUrl||'#')}" target="_blank" rel="noopener">@${esc(conn.username||'account')}</a>`;
      const confirm=p.unlinkFeeCents?`Disconnect ${p.label}? This costs ${money(p.unlinkFeeCents)}, and you can only link a different ${p.label} account after ${p.relinkCooldownHours} hours.`:`Disconnect your ${p.label} account?`;
      return row(key,p.label,'on',name+(conn.connectedAt?' · linked '+base.localTime(conn.connectedAt,'date'):''),`<form method="post" action="/connections/${key}/remove" data-confirm="${esc(confirm)}" data-confirm-tone="danger"><input type="hidden" name="from" value="${esc(from)}"><button class="danger-outline small" type="submit" aria-label="Disconnect ${p.label}">✕ Disconnect${p.unlinkFeeCents?' · '+money(p.unlinkFeeCents):''}</button></form>`);
    }
    const waiting=conn.relinkAvailableAt&&Date.parse(conn.relinkAvailableAt)>Date.now();
    const detail=key==='roblox'?'Your Roblox account verified with Bloxlink in our Discord server. Not verified yet? Run /verify there first.':key==='x'?'Shows your X account on your profile.':'Shows your stream on your profile.';
    const blocked=linked.activeBlock(user,key);
    const action=blocked?`<button class="secondary small" type="button" disabled title="${esc(linked.blockMessage(blocked,p.label))}">Blocked${blocked.until?' until '+esc(new Date(blocked.until).toISOString().slice(0,10)):''}</button>`
      :!linked.configured(key)?`<button class="secondary small" type="button" disabled title="Staff have not switched ${p.label} linking on yet">Coming soon</button>`
      :`<a class="button primary small" href="${key==='roblox'?'/connections/roblox?from='+esc(from):'/connections/'+key+'/connect?from='+esc(from)}">Connect</a>`;
    return row(key,p.label,'off',detail+(waiting?' You can link a different account in '+base.countdown(conn.relinkAvailableAt,'a moment')+'.':''),action);
  };
  return `<div class="conn-list">${discord}${provider('roblox')}${provider('twitch')}${provider('x')}</div>`;
}
// Public view of another player's linked accounts (no buttons, nothing private).
function publicConnections(target){
  const c=target.connections||{},items=[];
  if(c.roblox?.connected)items.push(`<a class="conn-chip" href="${esc(c.roblox.profileUrl||'#')}" target="_blank" rel="noopener"><span class="conn-icon conn-roblox" aria-hidden="true">${base.brandIcon('roblox')}</span>@${esc(c.roblox.username)}</a>`);
  if(c.twitch?.connected)items.push(`<a class="conn-chip" href="${esc(c.twitch.profileUrl||'#')}" target="_blank" rel="noopener"><span class="conn-icon conn-twitch" aria-hidden="true">${base.brandIcon('twitch')}</span>@${esc(c.twitch.username)}</a>`);
  if(c.x?.connected)items.push(`<a class="conn-chip" href="${esc(c.x.profileUrl||'#')}" target="_blank" rel="noopener"><span class="conn-icon conn-x" aria-hidden="true">${base.brandIcon('x')}</span>@${esc(c.x.username)}</a>`);
  return items.length?`<div class="conn-chips">${items.join('')}</div>`:'<p class="muted">No linked Roblox, Twitch or X account yet.</p>';
}

function rankBadge(db,u,small=false){
  const t=require('./progression').tierFor(u),pos=require('./playercard').rankPosition(db,u);
  return `<span class="rank-badge tier-${t.key}${small?' small':''}" title="${pos?'Rank #'+pos+' on the leaderboard · '+t.rating+' rating':'Plays '+t.needed+' rated matches to get a rank'}">${pos?'Rank #'+pos+(small?'':' · '+t.rating):'Unranked'}</span>`;
}
// Join by code: one box, a plain explanation of where the code comes from, and the invite
// link (/matches/code?code=...) fills the box in for you.
function joinCodePage(db,user,{message='',code=''}={}){
  const minutes=Math.max(5,Number(db.settings.privateMatchExpiryMinutes||60));
  const step=(n,title,text)=>`<li><span class="jc-step-n">${n}</span><div><b>${title}</b><small>${text}</small></div></li>`;
  return base.layout({title:'Join by code',user,active:'matches',body:`<main class="app-shell narrow jc-page">
    <section class="page-head"><div><div class="eyebrow"><a href="/matches">MATCHES</a> / PRIVATE MATCH</div><h1>Join a private match</h1><p class="muted">A friend made a private match and sent you its code. Type it here to open their match.</p></div><div class="page-head-actions"><a class="button secondary" href="/matches">← Matches</a></div></section>
    ${message?`<div class="error" role="alert">${esc(message)}</div>`:''}
    <form class="panel jc-form" method="post" action="/matches/code" autocomplete="off">
      <label for="jcCode"><b>Private code</b><small>8 characters, letters A–F and numbers 0–9. Spaces and dashes are fine.</small></label>
      <div class="jc-row"><input id="jcCode" name="code" maxlength="12" autocapitalize="characters" spellcheck="false" inputmode="text" placeholder="3F9A 12C4" value="${esc(code)}" required aria-describedby="jcHelp"><button class="primary" type="submit">Find match</button></div>
      <p class="jc-help" id="jcHelp">You will see the match first (entry, mode, region) and only join when you press <b>Join</b> there.</p>
    </form>
    <section class="panel jc-how"><h3>How private matches work</h3><ol class="jc-steps">
      ${step(1,'Your friend creates a private match','In Create match they pick <b>Who can join → Private</b>. Their match page shows an 8-character code.')}
      ${step(2,'They send you the code or the invite link','The invite link opens this page with the code already filled in.')}
      ${step(3,'You open the match and press Join','Check the entry and settings first. Nothing is locked until you press Join.')}
    </ol><p class="jc-note">Codes stop working after ${minutes} minutes, when somebody joins, or when the creator makes a new code. Public matches do not need a code: find them on the <a href="/matches">Matches</a> page.</p></section>
    <script nonce="${CSP_MARK}" data-soft>(()=>{const i=document.getElementById('jcCode');if(!i)return;const fmt=()=>{const raw=i.value.toUpperCase().replace(/[^0-9A-Z]/g,'').slice(0,8);i.value=raw.length>4?raw.slice(0,4)+' '+raw.slice(4):raw};i.addEventListener('input',fmt);fmt();if(!i.value)i.focus()})()</script>
  </main>`});
}


// Shop & VIP prices (Admin → Shop settings, permission shop). Match rules that live in the same
// settings (matches at once, report timers, sticker pace) stay with Platform settings holders.
function shopPricesForm(db,user){
  const ss=shop.shopSettings(db),tk=(c)=>Number(c)/100,plat=require('./roles').can(db,user,'platform');
  const num=(name,label,value,attrs)=>`<label>${label}<input name="${name}" type="number" ${attrs} value="${value}" required></label>`;
  return `<form class="panel economy-controls" method="post" action="/admin/platform/shop" id="shop-settings">
      <div class="panel-head"><div><h3>Shop &amp; VIP</h3><span>Prices for VIP, Profile tools and the Streak Shield, and what VIP gives. Changes apply to the next purchase.</span></div></div>
      <div class="identity-fields">
        ${num('vipTokens','VIP price · Tokens',tk(ss.vipCents),'min="0.5" max="10000" step="0.01"')}
        ${num('vipDays','VIP length · days',ss.vipDays,'min="1" max="365" step="1"')}
        ${plat?num('vipMatchLimit','VIP · matches at once',ss.vipMatchLimit,'min="1" max="10" step="1"'):''}
        ${plat?num('normalMatchLimit','Without VIP · matches at once',ss.normalMatchLimit,'min="1" max="10" step="1"'):''}
        ${num('resetStatsTokens','Reset Stats · Tokens',tk(ss.resetStatsCents),'min="0" max="10000" step="0.01"')}
        ${num('resetEarningsTokens','Reset Earnings · Tokens',tk(ss.resetEarningsCents),'min="0" max="10000" step="0.01"')}
        ${num('resetAllTokens','Reset All · Tokens',tk(ss.resetAllCents),'min="0" max="10000" step="0.01"')}
        ${num('unlinkTokens','Unlink Game Account · Tokens',tk(ss.unlinkCents),'min="0" max="10000" step="0.01"')}
        ${num('resetCooldownDays','Days between resets',ss.resetCooldownDays,'min="0" max="365" step="1"')}
        ${num('streakShieldTokens','Streak Shield · Tokens',tk(ss.streakShieldCents),'min="0" max="10000" step="0.01"')}
        ${num('streakShieldMax','Streak Shields a player can hold',ss.streakShieldMax,'min="1" max="20" step="1"')}
        ${plat?num('stickerSendSeconds','Seconds between stickers in chat',ss.stickerSendSeconds,'min="0" max="120" step="1"'):''}
        <button class="primary" type="submit">Save Shop &amp; VIP</button>
      </div>
    </form>`;
}
// Admin → Shop rotation (permission shop): when the shop resets, what is on sale, the
// featured row and per-item prices. Every change is audited.
const SHOP_TIMEZONES=['Asia/Jerusalem','UTC','Europe/London','Europe/Paris','Europe/Berlin','Europe/Moscow','Asia/Dubai','Asia/Kolkata','Asia/Singapore','Asia/Tokyo','Australia/Sydney','America/New_York','America/Chicago','America/Denver','America/Los_Angeles','America/Sao_Paulo'];
function shopAdminPage(db,user,message=''){
  const nowMs=Date.now(),l=shop.lineup(nowMs,db),r=l.settings;
  const zones=[...new Set([r.timezone,...SHOP_TIMEZONES])];
  const typeLabel={avatar:'Avatars',title:'Titles',border:'Borders',background:'Backgrounds',sticker:'Stickers'};
  const counts=shop.ROTATION_TYPES.map(t=>{const all=shop.catalog(t).filter(x=>!x.hidden);return [t,all.filter(x=>l.onSale.has(shop.itemKey(x))).length,all.length]});
  const preview=(item)=>item.type==='sticker'?`<span class="sa-sticker">${require('./stickers').stickerArt(item.id)}</span>`:item.type==='avatar'?`<span class="avatar sm has-art">${shop.avatarArt(item.id)}</span>`:item.type==='border'?avatar({...user,profileCosmetics:{...(user.profileCosmetics||{}),border:item.id}},'sm'):item.type==='background'?`<span class="sa-bg ${shop.backgroundFx(item.id)}" style="background:${esc(shop.backgroundCss(item.id))}"></span>`:shop.titleHtml(item.id);
  const row=(item)=>{const key=shop.itemKey(item),st=shop.itemStatus(r,item),price=r.items[key]?.priceCents,inShop=l.onSale.has(key),pinned=r.featured.includes(key);
    return `<tr class="${st==='off'?'sa-off':''}"><td class="sa-item">${preview(item)}<span><b>${esc(item.name)}</b><small class="rarity-${item.rarity}">${esc(shop.RARITIES[item.rarity].name)}${item.custom?' · uploaded':''}</small></span></td>
      <td><select name="status:${esc(key)}" aria-label="${esc(item.name)} in the shop">${[['rotation','In rotation'],['always','Always on sale'],['off','Off sale']].map(([v,t])=>`<option value="${v}"${st===v?' selected':''}>${t}</option>`).join('')}</select></td>
      <td><input class="sa-price" name="price:${esc(key)}" type="number" min="0.1" max="1000" step="0.05" value="${price?price/100:''}" placeholder="${item.priceCents/100}" aria-label="${esc(item.name)} price in Tokens"></td>
      <td class="sa-center">${item.type==='sticker'?'<span class="sa-no">—</span>':`<input type="checkbox" name="featured" value="${esc(key)}"${pinned?' checked':''} aria-label="Feature ${esc(item.name)}">`}</td>
      <td class="sa-center">${inShop?'<span class="sa-yes">On sale</span>':'<span class="sa-no">Not today</span>'}</td></tr>`};
  const sections=shop.ROTATION_TYPES.map(t=>`<h4 class="sa-type">${typeLabel[t]}</h4><div class="sa-table-wrap"><table class="sa-table"><thead><tr><th>Item</th><th>In the shop</th><th>Price (Tokens)</th><th>Featured</th><th>Today</th></tr></thead><tbody>${shop.catalog(t).filter(x=>!x.hidden).sort((a,b)=>shop.RARITIES[a.rarity].order-shop.RARITIES[b.rarity].order||a.priceCents-b.priceCents).map(row).join('')}</tbody></table></div>`).join('');
  return base.layout({title:'Shop settings',user,active:'admin',body:`<main class="app-shell admin-shell">${notice(message)}
    <section class="page-head"><div><div class="eyebrow">${base.staffEyebrow(user)}</div><h1>Shop settings</h1><p class="muted">Every tab shows ${shop.SHOP_SLOTS} items a day (5 per row, 2 rows), picked at random at the same moment for everyone. Players see the countdown in their own time.</p></div><div class="page-actions"><a class="button secondary" href="/shop">Open the Shop</a></div></section>
    ${base.adminNav('shop',db,user)}
    <section class="sa-stats">
      <article class="panel"><small>THIS SHOP</small><b>${base.localTime(new Date(l.startMs).toISOString(),'short')} → ${base.localTime(new Date(l.endMs).toISOString(),'short')}</b><span>Next reset ${base.countdown?base.countdown(new Date(l.endMs).toISOString()):''} · ${esc(r.resetTime)} ${esc(r.timezone)}</span></article>
      <article class="panel"><small>ON SALE NOW</small><b>${counts.map(([t,n,all])=>`${n}/${all} ${typeLabel[t].toLowerCase()}`).join(' · ')}</b><span>${shop.SHOP_SLOTS} per tab: "always" items first, then a random pick</span></article>
      <article class="panel"><small>FEATURED</small><b>${l.featured.length?l.featured.map(x=>esc(x.name)).join(' · '):'None'}</b><span>${r.featured.length?'Pinned by staff':'Picked at random each reset'} · ${r.featuredDiscountPercent}% off</span></article>
    </section>
    <form class="panel sa-schedule" method="post" action="/admin/shop/schedule">
      <div class="panel-head"><div><h3>Schedule and rules</h3><span>Default: every day at 00:00 Israel time.</span></div></div>
      <div class="sa-grid">
        <label><span>Time zone</span><select name="timezone">${zones.map(z=>`<option value="${esc(z)}"${z===r.timezone?' selected':''}>${esc(z.replace('_',' '))}</option>`).join('')}</select></label>
        <label><span>Reset time</span><input name="resetTime" type="time" value="${esc(r.resetTime)}" required></label>
        <label><span>Reset every · days</span><input name="everyDays" type="number" min="1" max="30" step="1" value="${r.everyDays}" required></label>
        <label><span>Featured items (random)</span><input name="featuredCount" type="number" min="0" max="8" step="1" value="${r.featuredCount}" required></label>
        <label><span>Featured discount · %</span><input name="featuredDiscountPercent" type="number" min="0" max="90" step="1" value="${r.featuredDiscountPercent}" required></label>
      </div>
      <div class="sa-actions"><button class="primary" type="submit">Save schedule</button></div>
    </form>
    <form class="panel sa-shuffle" method="post" action="/admin/shop/shuffle" data-confirm="Pick a new random shop now? Featured items and the rotation change for everyone; the reset time stays." data-confirm-title="Shuffle the shop?" data-confirm-label="Shuffle now"><div><h3>Shuffle now</h3><span class="muted">New random items and featured row right away. Pinned and "always" items stay.</span></div><button class="secondary" type="submit">Shuffle now</button></form>
    <form class="panel sa-items" method="post" action="/admin/shop/items">
      <div class="panel-head"><div><h3>Items</h3><span>Always on sale: shown every day (at most ${shop.SHOP_SLOTS} per tab). Off sale: nobody can buy or gift it; players who own it keep it. An empty price uses the normal price. Ticked Featured items replace the random featured row.</span></div><button class="primary" type="submit">Save items</button></div>
      ${sections}
      <div class="sa-actions"><button class="primary" type="submit">Save items</button></div>
    </form>
    ${shopPricesForm(db,user)}
  </main>`});
}

module.exports={joinableServerLink,joinServerBox,tournamentRowResult,tokenPopup,HISTORY_KEEP_MS,historyClearAgainMs,TX_LABELS,matchOutcomeFor,shopAdminPage,vipPage,giveawaysPage,matchTitle,joinCodePage,shopPage,onboardingPage,settingsPage,streamerSettingsPage,streamerPreviewPage,connectionsPage,notificationsPage,referralsPage,walletPage,profilePage,matchesPage,createMatchPage,matchPage,supportThreadPage,adminPlatformPage,auditPage,searchPage,adminGiftCardsPage,matchHistoryPage,matchOutcomeFor};
