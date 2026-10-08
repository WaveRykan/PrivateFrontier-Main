const base = require('./html');
const { money, userBalance, userLockedBalance, userStats, MAINTENANCE_FEATURES } = require('./store');
const { standingKey, STANDING_LABELS, STANDING_EFFECTS } = require('./moderation');
const tournamentEngine = require('./tournaments');

const esc = base.esc;
const fmt = (v) => { try { return new Date(v).toLocaleString(); } catch { return ''; } };
const p = (db,id) => db.users.find(u=>u.id===id);
const initials = (name='PF') => String(name).slice(0,2).toUpperCase();
const cosmeticLabels={
  avatar:{default:'Default',cyan:'Cyan Core',scarlet:'Scarlet Core',violet:'Violet Core',gold:'Gold Core',emerald:'Emerald Core'},
  title:{competitor:'Competitor',challenger:'Challenger',veteran:'Veteran',champion:'Champion',elite:'Elite'},
  border:{none:'No Border',cyan:'Cyan Border',scarlet:'Scarlet Border',gold:'Gold Border',diamond:'Diamond Border'}
};
const avatar = (u,size='') => {
  const cosmetics=u?.profileCosmetics||{},skin=cosmetics.avatar||'default',border=cosmetics.border||'none';
  return `<span class="avatar ${size} avatar-skin-${esc(skin)} avatar-border-${esc(border)}"><span>${initials(u?.displayName||u?.username||'?')}</span></span>`;
};
const profileTitle=(u)=>cosmeticLabels.title[u?.profileCosmetics?.title||'competitor']||'Competitor';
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

// Redirect messages carry no explicit tone, so problems are recognised first (so that
// "This gift card has been disabled." is never shown as a green success).
const NOTICE_ERROR=/\b(not|cannot|can't|must|invalid|too many|already|unavailable|expired|failed|could not|no longer|required|denied|missing|wrong|restricted|only)\b|been disabled|disabled for|choose |enter /i;
const NOTICE_OK=/saved|created|updated|sent|ready|joined|marked|removed|resolved|submitted|read|cancelled|refunded|connected|redeemed|added|disabled|enabled|approved|rejected|blocked|restored|cleared|published|recorded|left|withdrawn|started|opened|deleted|transferred|accepted|declined|claimed|escalated|reopened/i;
function notice(message=''){
  if(!message)return '';
  const tone=NOTICE_ERROR.test(message)?'error':NOTICE_OK.test(message)?'success':'notice-info';
  return `<div class="${tone}" role="${tone==='error'?'alert':'status'}">${esc(message)}</div>`;
}

function onboardingPage(db,user,message=''){
  return base.layout({title:'Finish setup',user,active:'settings',body:`<main class="app-shell narrow">
    <section class="page-head"><div><div class="eyebrow">WELCOME TO PRIVATEFRONTIER</div><h1>Finish your player setup</h1><p class="muted">Two quick choices help us show the right matches. You can change these later.</p></div></section>
    ${notice(message)}
    <section class="onboarding-progress"><span class="done">1 Discord verified</span><span>2 Platform & region</span><span>3 Roblox · optional</span><span>4 Done</span></section>
    <form method="post" action="/onboarding" class="panel form-panel stack">
      <label>Your main platform</label>
      <div class="radio-grid three">
        ${['pc','mobile','both'].map(v=>`<label class="choice compact-choice"><input type="radio" name="platform" value="${v}" ${String(user.platformPreference||'both')===v?'checked':''}><span>${v==='pc'?'PC':v==='mobile'?'Mobile':'Both'}</span></label>`).join('')}
      </div>
      <label>Main region</label>
      <div class="radio-grid three">
        ${db.settings.regions.map(v=>`<label class="choice compact-choice"><input type="radio" name="region" value="${esc(v)}" ${user.mainRegion===v?'checked':''}><span>${esc(v)}</span></label>`).join('')}
      </div>
      <label>Also willing to play <span class="field-note">Optional</span></label>
      <div class="check-grid">${db.settings.regions.map(v=>`<label><input type="checkbox" name="acceptableRegion" value="${esc(v)}" ${(user.acceptableRegions||[]).includes(v)?'checked':''}> ${esc(v)}</label>`).join('')}</div>
      <div class="neutral-box onboarding-connection"><b>Roblox connection · Coming Soon</b><span>Roblox linking is optional and is not faked in V9. You can finish setup now and connect it later when verified Roblox OAuth/API support is enabled.</span></div>
      <button class="primary big" type="submit">Finish setup</button>
    </form>
  </main>`});
}

function settingsPage(db,user,message=''){
  const sessions=(db.sessions||[]).filter(s=>s.userId===user.id).slice().reverse();
  const connections=user.connections||{};
  const hideIdentity=Boolean(user.streamerMode?.enabled&&user.streamerMode?.hideUsername);
  const connectionCard=(key,label,detail,connected,disabled=false)=>`<article class="connection-card settings-connection-card"><div class="connection-icon">${label.slice(0,1)}</div><div><h3>${esc(label)}</h3><p>${esc(detail)}</p></div><div class="connection-action"><span class="connection-status ${connected?'connected':''}">${connected?'Connected':'Not connected'}</span>${disabled?`<button class="secondary" disabled>${connected?'Connected':'Coming soon'}</button>`:`<form method="post" action="/connections/${key}/connect"><button class="secondary" type="submit">${connected?'Connected':'Connect'}</button></form>`}</div></article>`;
  return base.layout({title:'Settings',user,active:'settings',flash:'',body:`<main class="app-shell">
    <section class="page-head"><div><div class="eyebrow">ACCOUNT</div><h1>Settings</h1><p class="muted">Identity, match preferences, connections, notifications and session security.</p></div><div class="page-head-actions"><a class="button secondary" href="/settings/streamer">Streamer Mode</a></div></section>
    ${notice(message)}
    <nav class="settings-jump" aria-label="Settings sections"><a href="#identity">Identity</a><a href="#preferences">Match preferences</a><a href="#connections">Connections</a><a href="#notifications">Notifications</a><a href="#sessions">Sessions</a></nav>
    ${standingKey(user.accountStanding)!=='good'?`<section class="standing-notice ${esc(standingKey(user.accountStanding))}"><b>Account standing: ${esc(STANDING_LABELS[standingKey(user.accountStanding)])}</b><span>${esc(STANDING_EFFECTS[standingKey(user.accountStanding)])}${user.standingReason?' Reason: '+esc(user.standingReason):''}${user.standingExpiresAt?' Ends '+base.localTime(user.standingExpiresAt)+'.':''}</span><a href="/support">Questions? Open a support ticket →</a></section>`:''}
    <form class="panel identity-settings" method="post" action="/settings/identity" id="identity">
      <div class="panel-head"><div><h3>Identity</h3><span>Your PrivateFrontier, display and Discord names stay separate.</span></div></div>
      <div class="identity-fields"><label>PrivateFrontier username<input value="@${esc(user.username)}" readonly></label><label>Display name<input name="displayName" minlength="2" maxlength="28" value="${esc(user.displayName||user.username)}" required><small>${user.displayNameChangedAt&&Date.now()-Date.parse(user.displayNameChangedAt)<86400000?'Next change available '+base.localTime(new Date(Date.parse(user.displayNameChangedAt)+86400000).toISOString(),'short')+'.':'Can be changed once every 24 hours.'}</small></label><label>Discord username<input value="${user.discordUsername?'@'+esc(user.discordUsername):'Connected Discord account'}" readonly></label><button class="primary" type="submit">Save display name</button></div>
    </form>

    <div class="settings-grid settings-primary-grid">
      <form class="panel stack settings-preferences-card" method="post" action="/settings/preferences" id="preferences">
        <div class="panel-head"><div><h3>Match preferences</h3><span>Defaults used when browsing and creating competition.</span></div></div>
        <label>Platform</label><select name="platform"><option value="both" ${user.platformPreference==='both'?'selected':''}>Both</option><option value="pc" ${user.platformPreference==='pc'?'selected':''}>PC</option><option value="mobile" ${user.platformPreference==='mobile'?'selected':''}>Mobile</option></select>
        <label>Main region</label><select name="region">${db.settings.regions.map(r=>`<option ${user.mainRegion===r?'selected':''}>${esc(r)}</option>`).join('')}</select>
        <label>Acceptable regions</label><div class="check-grid">${db.settings.regions.map(r=>`<label><input type="checkbox" name="acceptableRegion" value="${esc(r)}" ${(user.acceptableRegions||[]).includes(r)?'checked':''}> ${esc(r)}</label>`).join('')}</div>
        <label>Personal maximum entry <small>Optional safety limit</small></label><input name="maxEntryTokens" type="number" min="0.5" step="0.01" value="${user.maxEntryCents?Number(user.maxEntryCents)/100:''}" placeholder="No personal limit">
        <small class="field-note">PrivateFrontier refuses match entries above your personal limit.</small>
        <button class="primary" type="submit">Save preferences</button>
      </form>

      <section class="panel settings-connections-card" id="connections">
        <div class="panel-head"><div><h3>Connections</h3><span>Your account links are visible here instead of being hidden on another page.</span></div></div>
        <div class="connection-list embedded-connections">
          ${connectionCard('discord','Discord',hideIdentity?'Connected Discord account':(connections.discord?.username?'@'+connections.discord.username:'Verified Discord account'),true,true)}
          ${connectionCard('roblox','Roblox',connections.roblox?.connected?(connections.roblox.username||'Connected Roblox account'):'Roblox verification is coming soon.',Boolean(connections.roblox?.connected),true)}
          ${connectionCard('twitch','Twitch',connections.twitch?.connected?(connections.twitch.username||'Connected Twitch account'):'OAuth connection coming later.',Boolean(connections.twitch?.connected),true)}
          ${connectionCard('x','X',connections.x?.connected?(connections.x.username||'Connected X account'):'OAuth connection coming later.',Boolean(connections.x?.connected),true)}
        </div>
        ${connections.roblox?.connected?`<div class="embedded-connection-danger"><span><b>Remove Roblox connection</b><small>Costs 2 Tokens and starts the unlink cooldown.</small></span><form method="post" action="/connections/roblox/remove" data-confirm="Remove this Roblox account for exactly 2 Tokens?"><button class="danger-outline small" type="submit">Remove for 2 Tokens</button></form></div>`:''}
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
        <label class="toggle-row"><span><b>Announcements</b><small>PrivateFrontier platform announcements</small></span><input type="checkbox" name="announcements" value="1" ${(user.notificationPreferences?.announcements??true)?'checked':''}></label>
      </div>
      <button class="primary" type="submit">Save notification preferences</button>
    </form>

    <section class="panel" id="sessions"><div class="panel-head"><h3>Sessions & devices</h3><form method="post" action="/settings/sessions/signout-others" data-confirm="Sign out every other PrivateFrontier session?"><button class="secondary small" type="submit">Sign out other sessions</button></form></div>
      <div class="session-list">${sessions.map((s,i)=>`<div><span><b>${i===0?'Current/recent session':'Session'}</b><small>${esc(s.userAgent||'Unknown device')} · ${esc(s.ip||'Unknown network')}</small></span><span>${base.localTime(s.lastSeenAt||s.createdAt,'relative')}</span></div>`).join('')||'<div class="empty">No active sessions.</div>'}</div>
    </section>
  </main>`});
}

function streamerSettingsPage(db,user,message=''){
  const sm=user.streamerMode||{};
  return base.layout({title:'Streamer Mode',user,active:'settings',body:`<main class="app-shell narrow streamer-settings-page">
    <section class="page-head"><div><div class="eyebrow">PRIVACY</div><h1>Streamer Mode</h1><p class="muted">Choose what PrivateFrontier hides while you stream or share your screen.</p></div><a class="button secondary" href="/settings">← Settings</a></section>
    ${notice(message)}
    <form class="panel streamer-settings-card" method="post" action="/settings/streamer">
      <div class="panel-head"><div><h3>Streamer Mode controls</h3><span>Changes apply across your own PrivateFrontier view.</span></div><a href="/settings/streamer-preview">Preview</a></div>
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
  <section class="panel streamer-preview"><div><small>USERNAME</small><b>${sm.enabled&&sm.hideUsername?'••••••••':'@'+esc(user.username)}</b></div><div><small>TOKEN BALANCE</small><b>${sm.enabled&&sm.hideBalance?'•••• Tokens':base.tokenIcon('inline')+money(userBalance(db,user.id))}</b></div><div><small>EARNINGS</small><b>${sm.enabled&&sm.hideEarnings?'•••• Tokens':base.tokenIcon('inline')+money(userStats(db,user.id).earnedCents)}</b></div><div><small>MATCH DETAILS</small><b>${sm.enabled&&sm.hideMatchDetails?'Hidden':'Visible'}</b></div></section></main>`});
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
  const mine=(db.notifications||[]).filter(n=>n.userId===user.id).slice().sort((a,b)=>Date.parse(b.createdAt||0)-Date.parse(a.createdAt||0));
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
  const referrals=(db.referrals||[]).filter(r=>r.referrerUserId===user.id).slice().reverse();
  const qualified=referrals.filter(r=>r.status==='qualified').length;
  return base.layout({title:'Referrals',user,active:'referrals',body:`<main class="app-shell"><section class="page-head"><div><div class="eyebrow">INVITE & EARN</div><h1>Referrals</h1><p class="muted">Referral rewards require a verified account and legitimate completed activity. Account creation alone never qualifies.</p></div></section>${notice(message)}
  <section class="referral-hero"><div><small>YOUR REFERRAL LINK</small><div class="copy-field"><input id="refLink" readonly value="/r/${esc(user.referralCode)}"><button class="primary" type="button" onclick="navigator.clipboard.writeText(location.origin+document.getElementById('refLink').value);this.textContent='Copied!'">Copy link</button></div></div><div class="referral-stats"><span><b>${referrals.length}</b><small>Invited</small></span><span><b>${qualified}</b><small>Qualified</small></span></div></section>
  <section class="panel"><div class="panel-head"><h3>Referral history</h3><span>Anti-abuse protected</span></div><div class="ledger">${referrals.map(r=>{const u=p(db,r.referredUserId);return `<div><span><b>@${esc(u?.username||'Pending')}</b><small>${esc(r.status)} · ${fmt(r.createdAt)}</small></span><strong>${r.rewardCents?money(r.rewardCents):'No reward yet'}</strong></div>`}).join('')||'<div class="empty">No referrals yet.</div>'}</div></section></main>`});
}

const TX_LABELS={
  match_lock:'Match entry locked',match_prize:'Match prize',match_refund:'Match refund',referral_reward:'Referral reward',
  tournament_prize:'Tournament prize',roblox_unlink:'Roblox unlink fee',admin_adjustment:'Staff adjustment',admin_credit:'Staff credit',
  test_credit:'Starting test balance',test_purchase_credit:'Approved Token request',gift_card_redeem:'Gift card'
};
function walletPage(db,user,message='',filter='all'){
  const available=userBalance(db,user.id), locked=userLockedBalance(db,user.id), total=available+locked;
  const streamer=Boolean(user.streamerMode?.enabled),hideBalance=streamer&&user.streamerMode?.hideBalance,hideAmounts=hideBalance||(streamer&&user.streamerMode?.hideEarnings);
  const shown=(cents)=>hideBalance?'•••• Tokens':money(cents);
  const groups={
    matches:new Set(['match_lock','match_prize']),
    refunds:new Set(['match_refund']),
    referrals:new Set(['referral_reward']),
    tournaments:new Set(['tournament_prize']),
    giftcards:new Set(['gift_card_redeem']),
    account:new Set(['roblox_unlink','admin_adjustment','admin_credit','test_credit','test_purchase_credit'])
  };
  const all=db.ledger.filter(e=>e.userId===user.id).slice().reverse();
  const valid=Object.keys(groups).includes(filter)?filter:'all';
  const tx=valid==='all'?all:all.filter(e=>groups[valid].has(e.type));
  const count=(key)=>key==='all'?all.length:all.filter(e=>groups[key].has(e.type)).length;
  const tab=(key,label)=>`<a class="${valid===key?'active':''}" href="/transactions?type=${key}#transactions"${valid===key?' aria-current="page"':''}>${label}<span class="tab-count">${count(key)}</span></a>`;
  const related=(t)=>t.matchId?`<a href="/matches/${esc(t.matchId)}">Match</a>`:t.referralId?`<a href="/referrals">Referral</a>`:t.tournamentId?`<a href="/tournaments/${esc(t.tournamentId)}">Tournament</a>`:t.supportId?`<a href="/support/${esc(t.supportId)}">Support ticket</a>`:'';
  const requests=(db.tokenPurchaseRequests||[]).filter(x=>x.userId===user.id).slice().reverse().slice(0,6);
  const pending=requests.find(x=>x.status==='pending');
  const amounts=[5,10,20,50,100];
  const m=db.settings.maintenance||{};
  const redeemPaused=Boolean(m.enabled||m.transactions||m.giftCards);
  const recentGifts=all.filter(e=>e.type==='gift_card_redeem').slice(0,3);
  return base.layout({title:'Wallet',user,active:'wallet',body:`<main class="app-shell wallet-shell">${notice(message)}
  <section class="wallet-hero"><div><div class="eyebrow">TOKEN WALLET</div><h1>${base.tokenIcon('large')}${shown(available)}</h1><p>Available · ${shown(locked)} locked in matches · ${shown(total)} total</p></div><div class="wallet-actions"><a class="button secondary" href="#redeem">Redeem gift card</a><a class="button token-buy-open" href="#tokenPurchase">Purchase Tokens</a><button class="button secondary disabled" type="button" disabled title="Withdrawals are disabled in Test Mode">Withdraw · disabled</button></div></section>
  <div class="notice-bar"><b>TEST MODE</b><span>Nothing here charges real money. Token requests need admin approval while payments are disabled.</span></div>

  <section class="wallet-action-grid">
    <section class="panel wallet-redeem-panel" id="redeem">
      <div class="panel-head"><div><small class="eyebrow">GIFT CARD</small><h3>Redeem a gift card</h3></div><span>${redeemPaused?'Temporarily paused':'Tokens are added instantly'}</span></div>
      <div class="panel-body">
        ${redeemPaused?`<div class="error">Gift card redemption is paused for maintenance. Your code will still work later.</div>`:`<form method="post" action="/wallet/redeem" class="wallet-redeem-form" autocomplete="off"><label for="giftCardCode">Gift card code</label><div class="wallet-redeem-row"><input id="giftCardCode" name="code" maxlength="40" placeholder="PF-XXXX-XXXX-XXXX" autocapitalize="characters" spellcheck="false" required><button class="primary" type="submit">Redeem</button></div></form>`}
        <ul class="wallet-redeem-rules"><li>Codes are not case sensitive and dashes are optional.</li><li>Each code works once per account.</li><li>After 5 wrong codes, redeeming pauses for 15 minutes.</li></ul>
        <div class="wallet-redeem-history"><small>RECENT GIFT CARDS</small>${recentGifts.length?recentGifts.map(t=>`<span><b>${hideAmounts?'••••':'+'+money(t.amountCents)}</b><em>${base.localTime(t.createdAt,'short')}</em></span>`).join(''):'<span class="muted">No gift cards redeemed yet.</span>'}</div>
      </div>
    </section>

    <section class="token-purchase-panel panel" id="tokenPurchase">
      <div class="panel-head"><div><small class="eyebrow">TOKENS</small><h3>Purchase Tokens</h3></div><span>${user.tokenPurchaseBlocked?'Requests disabled by staff':pending?'1 request pending':'Admin-approved test credit'}</span></div>
      ${user.tokenPurchaseBlocked?'<div class="panel-body"><div class="error">Token requests are disabled for this account. Contact support if you think this is a mistake.</div></div>':pending?`<div class="panel-body"><div class="token-request-pending"><b>Request pending</b><span>${money(pending.amountCents)} · submitted ${base.localTime(pending.createdAt,'short')}</span><small>An admin must approve or reject this request before you can submit another.</small></div></div>`:`<form method="post" action="/wallet/token-request" class="token-purchase-form">
        <div class="token-package-list">${amounts.map((amount,i)=>`<label class="token-package"><input type="radio" name="amountTokens" value="${amount}" ${i===1?'checked':''}>${base.tokenIcon('package')}<b>${amount} Tokens</b>${amount===10?'<em>MOST POPULAR</em>':''}<strong>$${amount.toFixed(2)}</strong></label>`).join('')}</div>
        <p class="token-purchase-note">Dollar amounts are reference values only in Test Mode. Submitting does not make a payment.</p>
        <button class="token-purchase-submit" type="submit">REQUEST TOKENS</button>
      </form>`}
      ${requests.length?`<details class="token-request-history"><summary>Recent Token requests (${requests.length})</summary><div>${requests.map(r=>`<span><b>${money(r.amountCents)}</b><small>${esc(String(r.status).toUpperCase())} · ${base.localTime(r.createdAt,'short')}${r.decisionReason?' · '+esc(r.decisionReason):''}</small></span>`).join('')}</div></details>`:''}
    </section>
  </section>

  <div class="section-title compact" id="transactions"><div><div class="eyebrow">HISTORY</div><h2>Transactions</h2></div><span class="muted">${tx.length} record${tx.length===1?'':'s'}</span></div>
  <nav class="tab-row transaction-tabs" aria-label="Transaction type">${tab('all','All')}${tab('matches','Matches')}${tab('refunds','Refunds')}${tab('tournaments','Tournaments')}${tab('giftcards','Gift cards')}${tab('referrals','Referrals')}${tab('account','Account')}</nav>
  <section class="panel"><div class="transaction-table">${tx.map(t=>`<div class="transaction-row"><code title="Transaction ID">${esc(t.id)}</code><span><b>${esc(t.note||TX_LABELS[t.type]||String(t.type).replaceAll('_',' '))}</b><small>${base.localTime(t.createdAt,'short')} · ${esc(TX_LABELS[t.type]||String(t.type).replaceAll('_',' '))}${related(t)?' · '+related(t):''}</small></span><strong class="${t.amountCents>=0?'positive':'negative'}">${hideAmounts?'••••':((t.amountCents>=0?'+':'')+money(t.amountCents))}</strong><button type="button" class="ghost small" data-copy="${esc(t.id)}">Copy ID</button></div>`).join('')||`<div class="empty-state"><b>No transactions here yet.</b><span>${valid==='giftcards'?'Redeem a gift card above and it will show up here.':'Entries appear as soon as Tokens move in or out of your wallet.'}</span></div>`}</div></section>
  </main>`});
}
function profilePage(db,user,target=user,message=''){
  const self=user.id===target.id,s=userStats(db,target.id),m=markerFor(db,user.id,target.id);
  const streamer=self&&Boolean(user.streamerMode?.enabled),hideName=streamer&&user.streamerMode?.hideUsername,hideEarnings=streamer&&user.streamerMode?.hideEarnings;
  const shownDisplay=hideName?'Streamer':(target.displayName||target.username),shownUsername=hideName?'hidden':target.username,shownDiscord=hideName?'hidden':target.discordUsername;
  const encounters=db.matches.filter(x=>x.status==='settled'&&participantForView(x,user.id)&&participantForView(x,target.id)&&sideFor(x,user.id)&&sideFor(x,target.id)&&sideFor(x,user.id)!==sideFor(x,target.id)).length;
  const connections=target.connections||{};
  const history=db.matches.filter(x=>x.status==='settled'&&participantForView(x,target.id)).slice().sort((x,y)=>new Date(y.settledAt||y.createdAt)-new Date(x.settledAt||x.createdAt)).slice(0,12);
  const tournamentHistory=(db.tournaments||[]).map(t=>{
    tournamentEngine.ensureTournament(t);
    const entrant=(t.entrants||[]).find(item=>tournamentEngine.entrantPlayerIds(db,t,item.id).includes(target.id));
    return entrant?{t,entrant}:null;
  }).filter(Boolean).sort((a,b)=>new Date(b.t.completedAt||b.t.startedAt||b.t.createdAt)-new Date(a.t.completedAt||a.t.startedAt||a.t.createdAt)).slice(0,8);
  const tournamentTitles=tournamentHistory.filter(x=>Number(x.entrant.placement)===1||x.entrant.status==='champion').length;
  const cosmetics=target.profileCosmetics||{avatar:'default',title:'competitor',border:'none'};
  const ownedAvatars=target.ownedAvatars||['default'],ownedTitles=target.ownedTitles||['competitor'],ownedBorders=target.ownedBorders||['none'];
  const historyRow=(match)=>{
    const side=sideFor(match,target.id),opposite=side==='creator'?'joiner':'creator';
    const opponents=sideIds(match,opposite).map(uid=>p(db,uid)).filter(Boolean);
    const won=(match.winnerPlayerIds||[]).includes(target.id)||match.winnerId===target.id;
    const opponentText=opponents.length?opponents.map(x=>'@'+x.username).join(' + '):'Unknown opponent';
    return `<a class="compact-match" href="/matches/${esc(match.id)}"><span class="mode-box">${esc(match.mode)}</span><span><b>${won?'WIN':'LOSS'} · ${esc(opponentText)}</b><small>${esc(match.region)} · ${money(match.entryCents)} / player · ${fmt(match.settledAt||match.createdAt)}</small></span><span class="status ${won?'settled':'cancelled'}">${won?'W':'L'}</span></a>`;
  };
  const cosmeticOption=(type,id,selected)=>`<label class="cosmetic-option ${selected===id?'selected':''}"><input type="radio" name="${type}" value="${esc(id)}" ${selected===id?'checked':''}><span class="cosmetic-swatch cosmetic-${type}-${esc(id)}">${type==='avatar'?initials(shownDisplay):type==='title'?esc(cosmeticLabels.title[id]||id):''}</span><b>${esc(cosmeticLabels[type][id]||id)}</b></label>`;
  return base.layout({title:`@${shownUsername}`,user,active:self?'profile':'',body:`<main class="app-shell">${notice(message)}
    <section class="inspect-hero profile-cosmetic-border profile-border-${esc(cosmetics.border||'none')}"><div class="inspect-avatar-wrap">${hideName?'<span class="avatar xl">ST</span>':avatar(target,'xl')}</div><div class="inspect-main"><div class="eyebrow">PLAYER PROFILE</div><h1>${esc(shownDisplay)}</h1><div class="profile-equipped-title">${esc(profileTitle(target))}</div><p class="profile-identity"><b>Username:</b> @${esc(shownUsername)} · <b>Discord:</b> ${shownDiscord?'@'+esc(shownDiscord):'Not shown'}</p><div class="profile-tags">${(self||user.isAdmin)?`<span>${esc(String(target.accountStanding||'good').toUpperCase())}</span>`:''}${target.discordId?'<span>DISCORD VERIFIED</span>':''}${target.mainRegion?`<span>${esc(target.mainRegion)}</span>`:''}${target.platformPreference?`<span>${esc(String(target.platformPreference).toUpperCase())}</span>`:''}</div></div>${self?'<div class="profile-self-actions"><button class="button primary" type="button" onclick="document.getElementById(\'profileCustomizeDialog\').showModal()">Customize Profile</button><a class="button secondary" href="/settings">Settings</a></div>':''}</section>

    ${self?`<dialog class="profile-customize-dialog" id="profileCustomizeDialog"><form method="post" action="/profile/customize" class="profile-customize-form"><header><div><small>PROFILE</small><h2>Customize</h2></div><button type="button" class="dialog-close" onclick="document.getElementById('profileCustomizeDialog').close()">×</button></header><div class="profile-customize-body">
      <aside class="customize-preview"><small>PREVIEW</small><div class="customize-avatar avatar avatar-skin-${esc(cosmetics.avatar||'default')} avatar-border-${esc(cosmetics.border||'none')}" id="customizeAvatar"><span>${initials(shownDisplay)}</span></div><b>${esc(shownDisplay)}</b><span id="customizeTitle">${esc(profileTitle(target))}</span></aside>
      <section class="customize-locker"><div class="customize-tabs"><button type="button" class="active" data-customize-tab="avatars">Avatars</button><button type="button" data-customize-tab="titles">Titles</button><button type="button" data-customize-tab="borders">Borders</button></div>
        <div class="customize-panel active" data-customize-panel="avatars"><div class="cosmetic-grid">${ownedAvatars.map(id=>cosmeticOption('avatar',id,cosmetics.avatar||'default')).join('')}</div></div>
        <div class="customize-panel" data-customize-panel="titles"><div class="cosmetic-grid">${ownedTitles.map(id=>cosmeticOption('title',id,cosmetics.title||'competitor')).join('')}</div></div>
        <div class="customize-panel" data-customize-panel="borders"><div class="cosmetic-grid">${ownedBorders.map(id=>cosmeticOption('border',id,cosmetics.border||'none')).join('')}</div></div>
      </section>
    </div><footer><button type="button" class="secondary" onclick="document.getElementById('profileCustomizeDialog').close()">Cancel</button><button class="primary" type="submit">Save Changes</button></footer></form></dialog>`:''}

    ${!self?`<section class="panel player-marker-card"><div><small>PRIVATE PLAYER MARKER</small><h3>${m?'Marked player':'Mark this player'}</h3><p>Only you can see this marker. The other player is never notified. You have ${encounters?'played this player '+encounters+' time(s).':'no settled match against this player yet.'}</p></div><form method="post" action="/players/${encodeURIComponent(target.username)}/marker"><input name="note" maxlength="120" value="${esc(m?.note||'')}" placeholder="Private note, e.g. Played before">${m?'<button class="secondary" name="action" value="save" type="submit">Update marker</button><button class="danger-outline" name="action" value="remove" type="submit">Remove</button>':'<button class="primary" name="action" value="save" type="submit">Mark player</button>'}</form></section>`:''}
    <section class="inspect-stats profile-stat-strip"><article class="stat"><small>WINS</small><b>${s.wins}</b></article><article class="stat"><small>LOSSES</small><b>${s.losses}</b></article><article class="stat"><small>WIN RATE</small><b>${s.matches?Math.round(s.wins/s.matches*100):0}%</b></article><article class="stat"><small>EARNED</small><b>${hideEarnings?'•••• Tokens':base.tokenIcon('inline')+money(s.earnedCents)}</b></article><article class="stat"><small>STREAK</small><b>${s.streak}</b></article></section>
    <div class="profile-grid"><section class="panel"><div class="panel-head"><h3>Connections</h3></div><div class="summary-list"><span><small>Discord</small><b>${connections.discord?.connected?'Connected':'Not connected'}</b></span><span><small>Roblox</small><b>${connections.roblox?.connected?'Connected':'Coming soon'}</b></span><span><small>Twitch</small><b>${connections.twitch?.connected?'Connected':'Coming soon'}</b></span><span><small>X</small><b>${connections.x?.connected?'Connected':'Coming soon'}</b></span></div></section><section class="panel"><div class="panel-head"><h3>${self?'Quick links':'Player actions'}</h3></div><div class="summary-list action-links">${(self?[['Settings','/settings'],['Wallet & gift cards','/wallet'],['Notifications','/notifications'],['Manage connections','/settings#connections']]:[['Report or contact support','/support?player='+encodeURIComponent(target.username)],['See the leaderboard','/leaderboard'],['Browse open matches','/matches'],['Search players','/search?q='+encodeURIComponent(target.username)]]).map(([label,href])=>`<a href="${href}"><small>${esc(label)}</small><b>→</b></a>`).join('')}</div></section></div>
    ${tournamentHistory.length?`<section class="panel profile-tournament-history"><div class="panel-head"><div><h3>Tournament history</h3><span>${tournamentTitles} championship${tournamentTitles===1?'':'s'}</span></div><a href="/tournaments?tab=past">All tournaments →</a></div><div class="profile-tournament-list">${tournamentHistory.map(({t,entrant})=>{const placement=Number(entrant.placement||0);const result=placement===1?'CHAMPION':placement?('#'+placement):String(entrant.status||'entered').replaceAll('_',' ').toUpperCase();return `<a href="/tournaments/${esc(t.id)}"><span class="profile-tournament-trophy">${placement===1?'♛':placement?placement:'•'}</span><span><b>${esc(t.title)}</b><small>${esc(tournamentEngine.formatLabel(t.format))} · ${esc(t.mode)} · ${fmt(t.completedAt||t.startedAt||t.createdAt)}</small></span><strong>${esc(result)}</strong></a>`}).join('')}</div></section>`:''}
    <section class="panel profile-history"><div class="panel-head"><h3>Match history</h3><span>${s.matches} settled</span></div>${streamer&&user.streamerMode?.hideMatchDetails?'<div class="empty">Match details are hidden by Streamer Mode preview.</div>':history.length?history.map(historyRow).join(''):'<div class="empty">No settled matches yet.</div>'}</section>
    ${self?`<script>(()=>{const d=document.getElementById('profileCustomizeDialog');if(!d)return;const tabs=[...d.querySelectorAll('[data-customize-tab]')],panels=[...d.querySelectorAll('[data-customize-panel]')];tabs.forEach(t=>t.onclick=()=>{tabs.forEach(x=>x.classList.toggle('active',x===t));panels.forEach(x=>x.classList.toggle('active',x.dataset.customizePanel===t.dataset.customizeTab))});d.querySelectorAll('input[name="avatar"]').forEach(i=>i.onchange=()=>{const a=document.getElementById('customizeAvatar');a.className='customize-avatar avatar avatar-skin-'+i.value+' avatar-border-'+(d.querySelector('input[name="border"]:checked')?.value||'none')});d.querySelectorAll('input[name="border"]').forEach(i=>i.onchange=()=>{const a=document.getElementById('customizeAvatar');a.className='customize-avatar avatar avatar-skin-'+(d.querySelector('input[name="avatar"]:checked')?.value||'default')+' avatar-border-'+i.value});d.querySelectorAll('input[name="title"]').forEach(i=>i.onchange=()=>{const label=i.closest('.cosmetic-option')?.querySelector('b')?.textContent||i.value;document.getElementById('customizeTitle').textContent=label});})();</script>`:''}
  </main>`});
}
function matchesPage(db,user,message='',filters={}){
  const mode=String(filters.mode||''),region=String(filters.region||''),platform=String(filters.platform||''),entry=String(filters.entry||'');
  const tab=String(filters.tab||'available')==='ongoing'?'ongoing':'available';
  const applyFilters=(items)=>{
    let out=items;
    if(mode)out=out.filter(m=>m.mode===mode);
    if(region)out=out.filter(m=>m.region===region);
    if(platform)out=out.filter(m=>m.platformPreference===platform||m.platformPreference==='both');
    if(entry)out=out.filter(m=>String(m.entryCents)===entry);
    return out.slice().reverse();
  };
  const availableAll=db.matches.filter(m=>m.status==='waiting'&&!participantForView(m,user.id)&&m.visibility!=='private');
  const ongoingAll=db.matches.filter(m=>['ready','active','confirming','disputed','staff_review'].includes(m.status)&&m.visibility!=='private'&&m.spectatorVisible!==false);
  const available=applyFilters(availableAll),ongoing=applyFilters(ongoingAll),shown=tab==='ongoing'?ongoing:available;
  const mine=db.matches.filter(m=>participantForView(m,user.id)).slice().reverse().slice(0,30);
  const recentMap=new Map();
  for(const m of db.matches.slice().reverse()){
    if(m.status!=='settled'||!participantForView(m,user.id))continue;
    const side=sideFor(m,user.id);
    const opponents=side==='creator'?sideIds(m,'joiner'):side==='joiner'?sideIds(m,'creator'):[];
    for(const oid of opponents){
      if(oid&&!recentMap.has(oid))recentMap.set(oid,m);
      if(recentMap.size>=6)break;
    }
    if(recentMap.size>=6)break;
  }
  const recent=[...recentMap.entries()].map(([userId,match])=>({player:p(db,userId),match,marker:markerFor(db,user.id,userId)})).filter(x=>x.player);
  const rosterLabel=(m,side,showPrivateMarkers=false)=>{
    const users=sideIds(m,side).map(uid=>p(db,uid)).filter(Boolean);
    if(!users.length)return side==='joiner'?'Open side':'Unknown';
    return users.map(x=>{
      const mark=showPrivateMarkers?markerFor(db,user.id,x.id):null;
      return '@'+esc(x.username)+(mark?' <em class="private-marker">★ MARKED</em>':'');
    }).join(' + ');
  };
  const card=m=>{
    const mismatch=user.platformPreference!=='both'&&m.platformPreference!=='both'&&user.platformPreference!==m.platformPreference;
    const expectedPlayers=m.mode==='2v2'?4:2,pool=Number(m.entryCents||0)*expectedPlayers,win=pool-Math.round(pool*.10);
    const creator=rosterLabel(m,'creator',true),joiner=rosterLabel(m,'joiner',true);
    return `<a class="match-card v9-match-card" href="/matches/${esc(m.id)}"><div class="match-card-top"><span class="mode-badge">${esc(m.mode)}</span><span class="region-badge">${esc(m.region)}</span><span class="platform-pill">${esc(String(m.platformPreference||'both').toUpperCase())}${m.strictPlatformLock?' · LOCKED':''}</span><span class="status ${esc(m.status)}">${esc(String(m.status).toUpperCase())}</span></div><div class="players-inline"><div><span class="avatar sm">${m.mode==='2v2'?'2V':'1V'}</span><span>${creator}</span></div><b>VS</b><div><span class="${joiner==='Open side'?'open-seat':''}">${joiner==='Open side'?'OPEN '+(m.mode==='2v2'?'TEAM':'SEAT'):joiner}</span></div></div><div class="match-card-bottom"><span><small>ENTRY / PLAYER</small><b>${money(m.entryCents)}</b></span><span><small>WINNING SIDE GETS</small><b>${money(win)}</b></span><span class="card-action">${tab==='ongoing'?'Watch / open →':mismatch&&!m.strictPlatformLock?'Preference warning →':'View →'}</span></div></a>`;
  };
  const compact=m=>{
    const side=sideFor(m,user.id),oppSide=side==='creator'?'joiner':'creator',opp=rosterLabel(m,oppSide);
    return `<a class="compact-match" href="/matches/${esc(m.id)}"><span class="mode-box">${esc(m.mode)}</span><span><b>${opp==='Open side'?'Waiting for opponent side':'vs '+opp}</b><small>${esc(m.region)} · ${money(m.entryCents)} / player · ${esc(String(m.platformPreference||'both').toUpperCase())}</small></span><span class="status ${esc(m.status)}">${esc(String(m.status).toUpperCase())}</span></a>`;
  };
  const tabHref=(next)=>`/matches?tab=${next}${mode?'&mode='+encodeURIComponent(mode):''}${region?'&region='+encodeURIComponent(region):''}${platform?'&platform='+encodeURIComponent(platform):''}${entry?'&entry='+encodeURIComponent(entry):''}`;
  return base.layout({title:'Matches',user,active:'matches',body:`<main class="app-shell live-matches-shell">${notice(message)}
    <section class="page-head matches-page-head"><div><div class="eyebrow">PLAY NOW</div><h1>Live Matches</h1><p class="muted">Browse open challenges or follow public matches already underway.</p></div><div class="page-head-actions"><form method="post" action="/matches/quick"><button class="secondary" type="submit">Quick Match</button></form><a class="button secondary" href="/matches/code">Join by code</a><a class="button primary" href="/matches/create">+ Create match</a></div></section>
    <div class="live-match-tabs"><a class="${tab==='available'?'active':''}" href="${tabHref('available')}">Available <span>${availableAll.length}</span></a><a class="${tab==='ongoing'?'active':''}" href="${tabHref('ongoing')}">Ongoing <span>${ongoingAll.length}</span></a></div>
    <form class="filter-bar" method="get" action="/matches"><input type="hidden" name="tab" value="${tab}"><select name="mode"><option value="">All modes</option>${db.settings.modes.map(x=>`<option value="${esc(x)}" ${mode===x?'selected':''}>${esc(x)}</option>`).join('')}</select><select name="region"><option value="">All regions</option>${db.settings.regions.map(x=>`<option value="${esc(x)}" ${region===x?'selected':''}>${esc(x)}</option>`).join('')}</select><select name="platform"><option value="">All platforms</option><option value="pc" ${platform==='pc'?'selected':''}>PC</option><option value="mobile" ${platform==='mobile'?'selected':''}>Mobile</option><option value="both" ${platform==='both'?'selected':''}>Both</option></select><select name="entry"><option value="">All entries</option>${[50,100,200,500,1000].map(x=>`<option value="${x}" ${entry===String(x)?'selected':''}>${money(x)}</option>`).join('')}</select><button class="secondary" type="submit">Save & apply</button><a class="filter-clear" href="/matches?reset=1&tab=${tab}">Reset</a></form>
    <div class="section-title compact"><h2>${tab==='ongoing'?'Ongoing matches':'Available matches'} <span class="count-badge">${shown.length}</span></h2><span class="field-note">${tab==='ongoing'?'Ready checks, active games and staff reviews':'Your filters are remembered.'}</span></div>
    ${shown.length?`<section class="cards-grid">${shown.map(card).join('')}</section>`:`<section class="panel empty-state"><b>${tab==='ongoing'?'No ongoing public matches right now.':'No public matches fit these filters.'}</b><span>${tab==='ongoing'?'Matches appear here as soon as a ready check begins.':'Try another filter, join by code, use Quick Match, or create a match.'}</span></section>`}
    ${recent.length?`<div class="section-title"><h2>Recent opponents</h2><span class="field-note">Your private markers are visible only to you.</span></div><section class="recent-opponents">${recent.map(x=>`<a class="panel recent-opponent" href="/players/${encodeURIComponent(x.player.username)}">${avatar(x.player,'sm')}<span><b>@${esc(x.player.username)}</b><small>Last played ${fmt(x.match.settledAt||x.match.createdAt)}</small></span>${x.marker?'<em class="private-marker">★ MARKED</em>':''}</a>`).join('')}</section>`:''}
    <div class="section-title"><h2>Your matches</h2></div><section class="panel">${mine.length?mine.map(compact).join(''):'<div class="empty">You have no matches yet.</div>'}</section>
  </main>`});
}
function participantForView(match,userId){return matchPlayerIds(match).includes(userId);}
function createMatchPage(db,user,message='',presetIndex=null){
  const last=user.lastMatchSettings||{},preset=Number.isInteger(presetIndex)?(user.savedMatchPresets||[])[presetIndex]||{}:{},values={...last,...preset};
  const balance=userBalance(db,user.id),choices=rosterChoices(db,user);
  const selectedMode=String(values.mode||'1v1'),selectedRegion=String(values.region||user.mainRegion||'EU'),selectedEntry=Number(values.entryCents||100);
  return base.layout({title:'Create Match',user,active:'matches',body:`<main class="app-shell create-match-compact">${notice(message)}
    <section class="page-head compact-create-head"><div><div class="eyebrow">CREATE MATCH</div><h1>Build your challenge</h1><p class="muted">Everything important is on one screen. Advanced options stay out of the way until you need them.</p></div><div class="page-head-actions"><a class="button secondary" href="/matches">← Matches</a><form method="post" action="/matches/quick"><button class="secondary" type="submit">Quick Match</button></form></div></section>
    ${(user.savedMatchPresets||[]).length?`<div class="preset-strip"><span>Saved</span>${user.savedMatchPresets.slice(0,2).map((x,i)=>`<a class="${user.favoritePresetIndex===i?'favorite':''}" href="/matches/create?preset=${i}">${user.favoritePresetIndex===i?'★ ':''}${esc(x.name||'Preset '+(i+1))}</a>`).join('')}</div>`:''}
    <form method="post" action="/matches/create" class="match-builder-shell" id="createMatchForm">
      <section class="panel match-builder-main">
        <div class="builder-section"><div class="builder-label"><b>Mode</b><small>Solo or 2-player team</small></div><div class="segmented-options">${db.settings.modes.map(v=>`<label><input type="radio" name="mode" value="${esc(v)}" ${selectedMode===v?'checked':''}><span>${esc(v)}</span></label>`).join('')}</div></div>
        <div class="builder-section two-v-two-inline" id="twoVTwoRoster"><div class="builder-label"><b>Teammate</b><small>Required for 2v2</small></div>${choices.length?`<select name="rosterChoice"><option value="">Choose team + teammate</option>${choices.map(x=>{const val=x.team.id+'|'+x.player.id;return `<option value="${esc(val)}" ${values.rosterChoice===val?'selected':''}>${esc(x.team.name)} · @${esc(x.player.username)}</option>`}).join('')}</select>`:'<a class="button secondary" href="/teams">Create / join a team first</a>'}</div>
        <div class="builder-grid">
          <div class="builder-field"><label>Region</label><div class="segmented-options mini">${db.settings.regions.map(v=>`<label><input type="radio" name="region" value="${esc(v)}" ${selectedRegion===v?'checked':''}><span>${esc(v)}</span></label>`).join('')}</div></div>
          <div class="builder-field"><label>Entry / player</label><div class="entry-compact">${db.settings.allowedEntriesCents.filter(v=>v>=Number(db.settings.minimumEntryCents||50)&&v<=Number(db.settings.maximumEntryCents||100000)).map(v=>`<label><input type="radio" name="entryPreset" value="${v}" ${selectedEntry===v?'checked':''}><span>${base.tokenIcon()}${tokenNumber(v)}</span></label>`).join('')}</div></div>
          <div class="builder-field"><label>First To</label><select name="firstTo">${db.settings.allowedFirstTo.map(v=>`<option value="${v}" ${Number(values.firstTo||5)===v?'selected':''}>FT${v}</option>`).join('')}</select></div>
          <div class="builder-field"><label>Ruleset</label><select name="ruleset">${db.settings.rulesets.map(v=>`<option value="${esc(v)}" ${String(values.ruleset||'Standard')===v?'selected':''}>${esc(v)}</option>`).join('')}</select></div>
          <div class="builder-field"><label>Platform</label><select name="platformPreference"><option value="both">Both</option><option value="pc" ${values.platformPreference==='pc'?'selected':''}>PC</option><option value="mobile" ${values.platformPreference==='mobile'?'selected':''}>Mobile</option></select></div>
          <div class="builder-field"><label>Visibility</label><select name="visibility"><option value="public">Public</option><option value="private" ${values.visibility==='private'?'selected':''}>Private code</option></select></div>
        </div>
        <details class="builder-advanced"><summary>Advanced options</summary><div class="builder-advanced-grid"><label>Custom entry<input type="number" name="customEntryTokens" min="${Number(db.settings.minimumEntryCents||50)/100}" max="${Number(db.settings.maximumEntryCents||100000)/100}" step="0.01" placeholder="Optional Tokens"></label><label class="check-line"><input type="checkbox" name="allIn" value="1"> All In</label><label class="check-line"><input type="checkbox" name="strictPlatformLock" value="1" ${values.strictPlatformLock?'checked':''}> Strict platform lock</label><label class="check-line"><input type="checkbox" name="spectatorVisible" value="1" ${values.spectatorVisible===false?'':'checked'}> Allow spectators</label><label>Save preset<input name="savePresetName" maxlength="24" placeholder="Optional name"></label></div></details>
        <button class="primary create-match-submit" type="submit">Create Match</button>
      </section>
      <aside class="panel match-builder-summary"><div class="panel-head"><h3>Match Summary</h3><span>Live preview</span></div><div class="builder-summary-core"><div><small>FORMAT</small><strong id="summaryFormat">1v1 · EU</strong></div><div><small>ENTRY</small><strong id="summaryEntry">${base.tokenIcon()}${tokenNumber(selectedEntry)} / player</strong></div><div><small>TOTAL POOL</small><strong id="summaryPool">—</strong></div><div><small>WINNING SIDE</small><strong id="summaryWin">—</strong></div><div><small>RULES</small><strong id="summaryRules">FT${Number(values.firstTo||5)} · ${esc(values.ruleset||'Standard')}</strong></div></div><div class="builder-balance"><small>YOUR AVAILABLE BALANCE</small><b>${money(balance)}</b><span>10% platform fee is taken from the total pool.</span></div></aside>
    </form>
    <script>(()=>{const f=document.getElementById('createMatchForm'),roster=document.getElementById('twoVTwoRoster'),format=document.getElementById('summaryFormat'),entryOut=document.getElementById('summaryEntry'),poolOut=document.getElementById('summaryPool'),winOut=document.getElementById('summaryWin'),rulesOut=document.getElementById('summaryRules');if(!f)return;const update=()=>{const mode=f.querySelector('input[name=mode]:checked')?.value||'1v1',region=f.querySelector('input[name=region]:checked')?.value||'EU';roster.style.display=mode==='2v2'?'grid':'none';let entry=Number(f.customEntryTokens.value||0);if(!entry)entry=Number(f.querySelector('input[name=entryPreset]:checked')?.value||100)/100;const all=f.allIn.checked;if(all)entry=${balance}/100;const players=mode==='2v2'?4:2,pool=entry*players,win=pool*.9;format.textContent=mode+' · '+region;entryOut.innerHTML='<span class="pf-token-icon" aria-hidden="true">PF</span>'+entry.toFixed(2).replace(/\.00$/,'')+' / player';poolOut.textContent=pool.toFixed(2).replace(/\.00$/,'')+' Tokens';winOut.textContent=win.toFixed(2).replace(/\.00$/,'')+' Tokens';rulesOut.textContent='FT'+f.firstTo.value+' · '+f.ruleset.value};f.addEventListener('input',update);f.addEventListener('change',update);f.addEventListener('submit',e=>{const mode=f.querySelector('input[name=mode]:checked')?.value;if(mode==='2v2'&&!f.rosterChoice?.value){e.preventDefault();alert('Choose your 2v2 teammate first.');return}if(f.allIn.checked&&!confirm('All In uses your available balance as the entry. Continue?'))e.preventDefault()});update()})()</script>
  </main>`});
}
function matchPage(db,user,m,message=''){
  const creatorIds=sideIds(m,'creator'),joinerIds=sideIds(m,'joiner'),allIds=matchPlayerIds(m);
  const a=p(db,m.creatorId),b=p(db,m.joinerId),participant=allIds.includes(user.id),captain=[m.creatorId,m.joinerId].includes(user.id);
  const mySide=sideFor(m,user.id),oppSide=mySide==='creator'?'joiner':mySide==='joiner'?'creator':null;
  const oppIds=oppSide?sideIds(m,oppSide):[],oppCaptain=oppSide==='creator'?a:oppSide==='joiner'?b:null;
  const ready=m.readyUserIds||[],selfReady=ready.includes(user.id),resultAt=m.resultAvailableAt?new Date(m.resultAvailableAt).getTime():0;
  const resultOpen=resultAt&&Date.now()>=resultAt;
  const platformMismatch=participant?false:(user.platformPreference!=='both'&&m.platformPreference!=='both'&&user.platformPreference!==m.platformPreference);
  const strictMismatch=platformMismatch&&m.strictPlatformLock;
  const report=(m.reports||[]).find(r=>r.reporterId===user.id);
  const evidenceRound=Number(m.evidenceRound||1);
  const currentEvidence=(m.evidence||[]).filter(e=>Number(e.round||1)===evidenceRound);
  const evidence=currentEvidence.find(e=>e.userId===user.id);
  const expectedPlayers=m.mode==='2v2'?4:2,pot=Number(m.entryCents||0)*expectedPlayers,fee=Math.round(pot*.10),winnerTake=pot-fee;
  const hideMatch=participant&&Boolean(user.streamerMode?.enabled&&user.streamerMode?.hideMatchDetails);
  const tournamentMatch=Boolean(m.tournamentId||m.source==='tournament'),tournament=tournamentMatch?(db.tournaments||[]).find(t=>t.id===m.tournamentId):null;
  const activeOffer=tournamentMatch?null:(db.matchOffers||[]).find(o=>o.sourceMatchId===m.id&&o.status==='pending'&&new Date(o.expiresAt||0).getTime()>Date.now());
  const workspaceMode=['ready','active','confirming','disputed','staff_review','settled'].includes(m.status);
  const shownMatchId=hideMatch?'mat_••••••••':m.id,shownPrivateCode=hideMatch?'••••••••':m.privateCode;
  const feed=[...(m.events||[]).map(x=>({...x,feedType:'event'})),...(m.chat||[]).map(x=>({...x,feedType:'chat'}))].sort((x,y)=>new Date(x.createdAt)-new Date(y.createdAt));
  const system=(x)=>`<div class="match-system-event"><span>●</span><b>${esc(x.text||x.type)}</b><small>${fmt(x.createdAt)}</small></div>`;
  const chat=(x)=>{const u=p(db,x.userId);return `<div class="match-chat-message"><b>@${esc(u?.username||'Player')}</b><p>${esc(x.content||'')}</p><small>${fmt(x.createdAt)}</small></div>`};
  const teamName=(side)=>{
    const teamId=side==='creator'?m.creatorTeamId:m.joinerTeamId,team=(db.teams||[]).find(t=>t.id===teamId);
    return team?.name||null;
  };
  const renderPlayer=(uid,side)=>{
    const player=p(db,uid),isCap=uid===(side==='creator'?m.creatorId:m.joinerId),isOpp=participant&&oppIds.includes(uid),mark=isOpp?markerFor(db,user.id,uid):null;
    return `<div class="roster-player">${avatar(player,'sm')}<span><b>@${esc(player?.username||'Unknown')} ${mark?'<em class="private-marker">★ MARKED</em>':''}</b><small>${isCap?'CAPTAIN · ':''}${ready.includes(uid)?'READY':'NOT READY'}${mark?.note?' · '+esc(mark.note):''}</small></span></div>`;
  };
  const renderSide=(side)=>{
    const ids=side==='creator'?creatorIds:joinerIds,name=teamName(side);
    return `<article class="team-side roster-side"><div class="team-side-head"><span>${name?esc(name):(m.mode==='2v2'?'2V2 SIDE':side==='creator'?'CREATING SIDE':'JOINING SIDE')}</span><span class="ready-pill ${ids.length&&ids.every(uid=>ready.includes(uid))?'is-ready':''}">${ids.length?(ids.filter(uid=>ready.includes(uid)).length+'/'+ids.length+' READY'):'OPEN'}</span></div>${ids.length?ids.map(uid=>renderPlayer(uid,side)).join(''):'<div class="open-roster">Waiting for opponent side…</div>'}</article>`;
  };
  const joinChoices=rosterChoices(db,user);
  let actions='';
  if(m.status==='waiting'){
    if(m.creatorId===user.id) actions=`<div class="neutral-box">Waiting for an opponent ${m.mode==='2v2'?'team':'player'}.${m.visibility==='private'?' Share the private code below.':''}</div><form method="post" action="/matches/${esc(m.id)}/cancel-before-start" data-confirm="Cancel this match and unlock every rostered entry?"><button class="danger-outline" type="submit">Cancel match</button></form>`;
    else if(participant) actions=`<div class="neutral-box">Your captain created this ${esc(m.mode)} match. Waiting for the opposing side to join.</div>`;
    else if(!participant){
      const joinRoster=m.mode==='2v2'?`<label>Your 2v2 teammate</label>${joinChoices.length?`<select name="rosterChoice" required><option value="">Choose team + teammate</option>${joinChoices.map(x=>`<option value="${esc(x.team.id+'|'+x.player.id)}">${esc(x.team.name)} · @${esc(x.player.username)}</option>`).join('')}</select><small class="field-note">Both players on your side need ${money(m.entryCents)} available. Every rostered player must Ready.</small>`:'<div class="error">You must be a Team Owner or Captain with another eligible member before captaining this 2v2. <a href="/teams">Open Teams</a></div>'}`:'';
      actions=strictMismatch?'<div class="error">This match is strictly locked to '+esc(m.platformPreference.toUpperCase())+' players. Every rostered player must be compatible.</div>':`<form method="post" action="/matches/${esc(m.id)}/join" class="stack">${joinRoster}${platformMismatch?'<input type="hidden" name="platformOverride" value="1"><div class="neutral-box">This host prefers '+esc(m.platformPreference.toUpperCase())+' players. You can still join because Strict Lock is off.</div>':''}<button class="primary big" type="submit" ${platformMismatch?`onclick="return confirm('This host prefers ${esc(m.platformPreference.toUpperCase())} players. Continue?')"`:''}>Join · ${money(m.entryCents)} / player</button></form>`;
    }
  } else if(m.status==='ready'&&participant){
    const required=allIds.length,done=ready.filter(uid=>allIds.includes(uid)).length;
    actions=(selfReady?`<div class="success">You are ready. ${done}/${required} rostered players ready.</div>`:`<form method="post" action="/matches/${esc(m.id)}/ready"><button class="primary big" type="submit">Ready</button></form>`)+(tournamentMatch?`<div class="neutral-box">Tournament match · staff handles forfeits and no-shows.</div>`:`<form method="post" action="/matches/${esc(m.id)}/cancel-before-start" data-confirm="Leave this ready check? Every rostered player will receive their locked entry back because play has not started."><button class="danger-outline" type="submit">Cancel before start</button></form>`);
  } else if(['active','confirming'].includes(m.status)&&participant){
    if(!captain) actions='<div class="neutral-box">Your captain submits the final result for your side. You can continue using match chat while you wait.</div>';
    else actions=report?'<div class="success">Your captain result is submitted. Waiting for the opposing captain.</div>':resultOpen?`<form class="stack" method="post" action="/matches/${esc(m.id)}/report"><label>Which side won?</label><div class="result-actions"><button class="primary" name="winnerId" value="${esc(m.creatorId)}" type="submit">${m.creatorId===user.id?'My side':'Creator side'} won</button><button class="secondary" name="winnerId" value="${esc(m.joinerId)}" type="submit">${m.joinerId===user.id?'My side':'Joining side'} won</button></div><label>If this conflicts with the other captain, what is the issue?</label><select name="disputeReason"><option value="different_winner">Different winner reported</option><option value="opponent_left">Opponent left</option><option value="rules">Rule/settings dispute</option><option value="cheating">Cheating</option><option value="technical">Technical issue</option><option value="other">Other</option></select></form>`:`<div class="neutral-box">Results unlock 2 minutes after the match starts. <b data-countdown="${resultAt}">Waiting…</b></div>`;
  } else if(['disputed','staff_review'].includes(m.status)&&participant){
    const creatorSubmitted=currentEvidence.some(e=>e.userId===m.creatorId),joinerSubmitted=currentEvidence.some(e=>e.userId===m.joinerId);
    const proofForm=captain&&!evidence&&m.status==='disputed'?`<form class="stack" method="post" action="/matches/${esc(m.id)}/evidence"><label>Proof link</label><input name="proofUrl" type="url" placeholder="https://streamable.com/..." required><label>Notes</label><textarea name="notes" maxlength="1000"></textarea><button class="primary" type="submit">Submit proof</button></form>`:captain&&evidence?'<div class="success">Your proof submission is recorded.</div>':'<div class="neutral-box">Only the two captains submit dispute proof. Teammates can follow the proof status here.</div>';
    actions=`<div class="error"><b>Match dispute · Evidence round ${evidenceRound}</b><br>${m.status==='staff_review'?'Staff review is required.':('Proof deadline: '+(m.disputeDeadlineAt?fmt(m.disputeDeadlineAt):'pending')+'.')}</div><div class="proof-status"><span>${esc(a?.username||'Creator captain')}: ${creatorSubmitted?'Submitted':'Waiting'}</span><span>${esc(b?.username||'Joining captain')}: ${joinerSubmitted?'Submitted':'Waiting'}</span></div>${proofForm}<a class="button secondary" href="/support?match=${encodeURIComponent(m.id)}">Had a technical problem? Open ticket</a>`;
  } else if(m.status==='settled'){
    const winnerIds=Array.isArray(m.winnerPlayerIds)&&m.winnerPlayerIds.length?m.winnerPlayerIds:(m.winnerId?[m.winnerId]:[]);
    const winnerNames=winnerIds.map(uid=>'@'+(p(db,uid)?.username||'Player')).join(' + ');
    const ownPayout=(m.winnerPayouts||[]).find(x=>x.userId===user.id)?.amountCents;
    const didWin=participant&&winnerIds.includes(user.id);
    const outcomeLabel=participant?(didWin?'VICTORY':'DEFEAT'):'FINAL RESULT';
    const resultSummary=`<div class="match-outcome-card ${participant?(didWin?'win':'loss'):'neutral'}"><small>${outcomeLabel}</small><b>${esc(winnerNames||'Winning side')} won</b><span>${tournamentMatch?'Tournament result confirmed · bracket advancement is automatic.':money(m.prizeCents||winnerTake)+' paid across the winning side.'+(ownPayout?' Your payout: '+money(ownPayout):'')}</span></div>`;
    let rematchControls='';
    if(tournamentMatch){
      rematchControls=`<div class="match-offer-state tournament-match-return"><span class="queue-pulse"></span><div><b>Tournament result recorded</b><small>The bracket advances automatically after this result.</small></div><a class="button secondary small" href="/tournaments/${esc(m.tournamentId)}">Back to bracket →</a></div>`;
    }else if(captain&&activeOffer){
      const from=p(db,activeOffer.fromUserId),double=activeOffer.type==='double';
      if(activeOffer.fromUserId===user.id){
        rematchControls=`<div class="match-offer-state"><span class="queue-pulse"></span><div><b>${double?'Double':'Rematch'} offer sent</b><small>Waiting for @${esc(p(db,activeOffer.toUserId)?.username||'opponent')} · expires ${fmt(activeOffer.expiresAt)}</small></div></div>`;
      }else if(activeOffer.toUserId===user.id){
        rematchControls=`<div class="match-offer-received"><div><small>OFFER FROM @${esc(from?.username||'opponent')}</small><h3>${double?'Double the stakes?':'Rematch?'}</h3><p>${double?'Same players and settings. Entry becomes '+money(activeOffer.entryCents)+' per player.':'Same players, entry and match settings.'} Both captains must accept.</p></div><div class="match-offer-actions"><form method="post" action="/match-offers/${esc(activeOffer.id)}/decline"><button class="secondary" type="submit">Decline</button></form><form method="post" action="/match-offers/${esc(activeOffer.id)}/accept"><button class="primary" type="submit">Accept</button></form></div></div>`;
      }
    }else if(captain){
      rematchControls=`<div class="post-match-actions post-match-actions-prominent"><form method="post" action="/matches/${esc(m.id)}/offer"><input type="hidden" name="type" value="rematch"><button class="secondary" type="submit">Rematch</button></form><button class="double-button" type="button" onclick="document.getElementById('doubleOfferDialog').showModal()">Double</button></div><dialog class="match-offer-dialog" id="doubleOfferDialog"><form method="post" action="/matches/${esc(m.id)}/offer"><input type="hidden" name="type" value="double"><div class="offer-dialog-mark">2×</div><h3>Double the stakes?</h3><p>A rematch will be offered at <b>${money(Number(m.entryCents||0)*2)} per player</b>. Same players and settings. Both captains must accept before anything starts.</p><div class="dialog-actions"><button class="secondary" type="button" onclick="document.getElementById('doubleOfferDialog').close()">Cancel</button><button class="primary" type="submit">Offer Double</button></div></form></dialog>`;
    }else if(participant){
      rematchControls='<div class="neutral-box">Your team captain can send a Rematch or Double offer from this result screen.</div>';
    }
    actions=resultSummary+rematchControls;
  } else if(m.status==='cancelled'||m.status==='no_contest') actions='<div class="neutral-box">This match ended without a winner and every rostered player received their locked entry back.</div>';

  const reportLinks=participant?oppIds.map(uid=>p(db,uid)).filter(Boolean).map(x=>`<a href="/support?match=${encodeURIComponent(m.id)}&player=${encodeURIComponent(x.username)}">Report @${esc(x.username)}</a>`).join(''):'';
  return base.layout({title:`${m.mode} ${m.region}`,user,active:'matches',body:`<main class="app-shell match-shell match-workspace-active">${notice(message)}
  <div class="match-id-line"><span><a href="/matches">← Matches</a>${tournamentMatch?`<a class="tournament-match-back" href="/tournaments/${esc(m.tournamentId)}">Tournament bracket</a>`:''}</span><span>${esc(shownMatchId)} ${hideMatch?'':`<button class="ghost small" data-copy="${esc(m.id)}">Copy</button>`}</span></div>
  <section class="match-workspace-grid">
  <aside class="panel match-workspace-left"><div class="panel-head"><div><h3>Match details</h3><span>Everything you need while playing</span></div></div><div class="summary-list match-workspace-details"><span><small>First to</small><b>${Number(m.firstTo||5)}</b></span><span><small>Entry / player</small><b>${money(m.entryCents)}</b></span><span><small>Winning side</small><b>${money(winnerTake)}</b></span><span><small>Visibility</small><b>${esc(m.visibility||'public')}</b></span><span><small>Spectators</small><b>${m.spectatorVisible?'Allowed':'Hidden'}</b></span><span><small>Ready players</small><b>${ready.filter(uid=>allIds.includes(uid)).length}/${allIds.length||expectedPlayers}</b></span><span><small>Created</small><b>${fmt(m.createdAt)}</b></span><span><small>Roblox server / ping</small><b>${m.robloxServerRegion?esc(m.robloxServerRegion)+(m.pingEvidenceMs?' · '+Number(m.pingEvidenceMs)+' ms':''):'Not connected yet'}</b></span></div><div class="match-workspace-links"><a class="button secondary small" href="/support?match=${encodeURIComponent(m.id)}">Support</a>${reportLinks}</div></aside>
  <div class="match-workspace-center">
  <section class="match-command"><div class="match-command-title"><div><div class="eyebrow">${tournamentMatch?'TOURNAMENT MATCH':m.visibility==='private'?'PRIVATE CODE MATCH':'COMPETITIVE MATCH'}</div><h1>${esc(m.mode)} · ${esc(m.region)}</h1><p>${esc(m.platformPreference||'both').toUpperCase()} ${m.strictPlatformLock?'· STRICT LOCK':'· PREFERENCE'} · ${esc(m.ruleset||'Standard')}</p></div><span class="status ${esc(m.status)}">${esc(m.status.toUpperCase())}</span></div>
  <div class="match-meta-grid"><div><small>ENTRY / PLAYER</small><b>${tournamentMatch?'FREE':money(m.entryCents)}</b></div><div><small>${tournamentMatch?'TOURNAMENT':'TOTAL POOL'}</small><b>${tournamentMatch?esc(tournament?.title||'Bracket Match'):money(pot)}</b></div><div><small>${tournamentMatch?'STAGE':'PLATFORM FEE'}</small><b>${tournamentMatch?'Stage '+Number(m.tournamentStageNumber||1):money(fee)+' · 10%'}</b></div><div><small>${tournamentMatch?'RESULT':'WINNING SIDE'}</small><b>${tournamentMatch?'Advances bracket':money(winnerTake)}</b></div>${m.privateCode?`<div><small>PRIVATE CODE</small><b>${esc(shownPrivateCode)} ${hideMatch?'':`<button class="ghost small" type="button" data-copy="${esc(m.privateCode)}">Copy</button>`}</b></div>`:''}</div>
  <div class="team-duel-grid">${renderSide('creator')}<div class="vs-core"><span>VS</span></div>${renderSide('joiner')}</div></section>
  <section class="panel action-panel"><div class="panel-head"><h3>Match controls</h3><div class="result-actions"><a href="/support?match=${encodeURIComponent(m.id)}">Support</a>${reportLinks}</div></div><div class="panel-body">${actions||'<div class="empty">Spectator view.</div>'}
  ${captain&&!tournamentMatch&&['active','confirming','disputed'].includes(m.status)?`<form method="post" action="/matches/${esc(m.id)}/cancel-vote"><button class="danger-outline" type="submit">${(m.cancelVotes||[]).includes(user.id)?'Cancel vote submitted':'Vote to cancel'}</button></form>`:''}
  ${m.visibility==='private'&&m.creatorId===user.id&&m.status==='waiting'?`<form method="post" action="/matches/${esc(m.id)}/regenerate-code"><button class="secondary" type="submit">Regenerate private code</button></form>`:''}</div></section>
  ${user.isAdmin&&(m.evidence||[]).length?`<section class="panel staff-proof-panel"><div class="panel-head"><h3>Staff evidence review</h3><span>Proof is private from the opposing side</span></div><div class="staff-proof-list">${(m.evidence||[]).map(ev=>{const who=p(db,ev.userId);return `<div><span><b>@${esc(who?.username||'Captain')}</b><small>Round ${Number(ev.round||1)} · Submitted ${fmt(ev.createdAt)}</small></span><a class="button secondary small" href="${esc(ev.url)}" target="_blank" rel="noopener">Open proof</a>${ev.notes?`<p>${esc(ev.notes)}</p>`:''}</div>`}).join('')}</div></section>`:''}

  ${user.isAdmin&&['disputed','staff_review'].includes(m.status)?`<section class="panel staff-match-controls"><div class="panel-head"><h3>Staff dispute controls</h3></div><form method="post" action="/admin/matches/${esc(m.id)}/v9-action" class="staff-control-grid"><select name="action" id="staffAction"><option value="extend">Extend evidence timer</option><option value="pause">Pause evidence timer</option><option value="resume">Resume evidence timer</option><option value="request_evidence">Request more evidence · new 3 min</option><option value="award_creator">Award creator side</option><option value="award_joiner">Award joining side</option><option value="no_contest">No contest + refund all</option></select><select name="extendMinutes" title="Evidence extension length"><option value="1">+1 min</option><option value="2">+2 min</option><option value="3" selected>+3 min</option></select><input name="reason" minlength="5" maxlength="500" placeholder="Required staff reason" required><button class="primary" type="submit">Apply action</button></form></section>`:''}
  </div>
  <aside class="panel match-workspace-chat"><div class="panel-head"><h3>Match chat & activity</h3><span>All rostered players · permanent timeline</span></div><div class="match-feed" id="matchFeed">${feed.map(x=>x.feedType==='event'?system(x):chat(x)).join('')||'<div class="empty">Match activity will appear here.</div>'}</div>${participant&&activeMatchStatuses.has(m.status)?`<form class="match-chat-form" method="post" action="/matches/${esc(m.id)}/chat"><input name="message" maxlength="500" placeholder="Message everyone in this match…" required><button class="primary" type="submit">Send</button></form>`:''}</aside>
  </section>
  <script>if(window.matchMedia("(min-width:1101px)").matches&&${workspaceMode?"true":"false"})document.body.classList.add("match-room-body");</script>
  <script>(()=>{document.querySelectorAll('[data-copy]').forEach(b=>b.onclick=()=>navigator.clipboard.writeText(b.dataset.copy));const countdown=document.querySelector('[data-countdown]');if(countdown){const tick=()=>{const s=Math.max(0,Math.ceil((Number(countdown.dataset.countdown)-Date.now())/1000));countdown.textContent=s?Math.floor(s/60)+':'+String(s%60).padStart(2,'0'):'Available now';if(s)setTimeout(tick,500)};tick()}const feed=document.getElementById('matchFeed'),initialControls=${JSON.stringify({status:String(m.status||''),ready:[...(m.readyUserIds||[])].sort(),reports:Number((m.reports||[]).length),evidenceRound:Number(m.evidenceRound||1),evidenceCount:currentEvidence.length,cancelVotes:[...(m.cancelVotes||[])].sort(),joinerPlayerIds:[...(m.joinerPlayerIds||[])].sort(),resultAvailableAt:m.resultAvailableAt||null,disputeDeadlineAt:m.disputeDeadlineAt||null,disputePausedAt:m.disputePausedAt||null})},initialKey=JSON.stringify(initialControls),escH=v=>String(v??'').replace(/[&<>"']/g,ch=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#039;'}[ch]));function renderLive(data){if(JSON.stringify(data.controls)!==initialKey){location.reload();return}if(!feed)return;const nearBottom=feed.scrollHeight-feed.scrollTop-feed.clientHeight<90;const items=[...(data.events||[]).map(x=>({...x,feedType:'event'})),...(data.chat||[]).map(x=>({...x,feedType:'chat'}))].sort((a,b)=>new Date(a.createdAt)-new Date(b.createdAt));feed.innerHTML=items.length?items.map(x=>x.feedType==='event'?'<div class="match-system-event"><span>●</span><b>'+escH(x.text||x.type)+'</b><small>'+new Date(x.createdAt).toLocaleString()+'</small></div>':'<div class="match-chat-message"><b>@'+escH(x.username||'Player')+'</b><p>'+escH(x.content||'')+'</p><small>'+new Date(x.createdAt).toLocaleString()+'</small></div>').join(''):'<div class="empty">Match activity will appear here.</div>';if(nearBottom)feed.scrollTop=feed.scrollHeight}const poll=()=>fetch('/matches/${esc(m.id)}/live',{headers:{accept:'application/json'}}).then(r=>r.ok?r.json():null).then(x=>x&&renderLive(x)).catch(()=>{});setInterval(poll,2500)})()</script></main>`});
}

function supportThreadPage(db,user,request,message=''){
  const support=require('./support');
  const requester=p(db,request.userId),staff=user.isAdmin,status=String(request.status||'open'),canReply=['open','escalated'].includes(status);
  const stage=support.ticketStage(request),claimer=support.staffNameForDiscordId(db,request.claimedByDiscordId);
  const deliveryLabel={delivered:'✓ Sent to Discord',sending:'Sending to Discord…',room_pending:'Waiting for the Discord room'};
  const renderMsg=m=>{const d=support.deliveryState(request,m);return `<div class="support-message ${m.authorRole==='staff'?'staff':'user'} ${m.kind==='system'?'system':''}" data-id="${esc(m.id)}"><div class="support-message-meta"><b>${esc(m.authorName||'System')}</b><span>${m.source==='discord'?'via Discord':'website'} · ${base.localTime(m.createdAt,'short')}</span></div>${m.content?`<p>${esc(m.content)}</p>`:''}${(m.attachments||[]).length?`<div class="attachment-list">${m.attachments.map(a=>a.kind==='image'?`<a href="${esc(a.url)}" target="_blank" rel="noopener"><img src="${esc(a.url)}" alt="${esc(a.name||'attachment')}"></a>`:`<a class="file-card" href="${esc(a.url)}" target="_blank" rel="noopener">📎 ${esc(a.name||'Attachment')}</a>`).join('')}</div>`:''}${d?`<small class="delivery ${d}">${deliveryLabel[d]}</small>`:''}</div>`};
  const reopen=request.reopenRequest||null;
  const resolvedAt=new Date(request.resolvedAt||0).getTime();
  const emergencyAvailable=!staff&&['resolved','closed'].includes(status)&&Number.isFinite(resolvedAt)&&resolvedAt>0&&Date.now()<=resolvedAt+30000;
  const claimedByMe=request.claimedByDiscordId&&(request.claimedByDiscordId===user.discordId||request.claimedByDiscordId==='web:'+user.id);
  const controls=`${staff&&canReply?`${claimedByMe?`<form method="post" action="/support/${esc(request.id)}/unclaim"><button class="ghost" type="submit">Unclaim</button></form>`:`<form method="post" action="/support/${esc(request.id)}/claim"${request.claimedByDiscordId?` data-confirm="Take over this ticket from ${esc(claimer||'another staff member')}?"`:''}><button class="secondary" type="submit">${request.claimedByDiscordId?'Take over':'Claim ticket'}</button></form>`}<button class="primary" type="button" data-reveal="resolveBox">Resolve ticket</button>`:''}
    ${!staff&&['resolved','closed'].includes(status)&&reopen?.status!=='pending'?`<button class="secondary" type="button" data-reveal="reopenBox">Request reopen</button>`:''}
    ${emergencyAvailable?`<form method="post" action="/support/${esc(request.id)}/emergency" data-confirm="Emergency Escalation is only for a serious unresolved problem immediately after resolution. Misuse may result in a warning. Escalate now?"><button class="danger-outline" type="submit">Emergency escalation</button></form>`:''}
    <a class="button secondary" href="/support/${esc(request.id)}/transcript">Transcript</a>
    ${(request.transcriptSnapshots||[]).length?`<a class="button secondary" href="/support/${esc(request.id)}/transcript?snapshot=latest">Resolution snapshot</a>`:''}`;
  const syncText=request.discordChannelId||request.discordThreadId?'Synced with Discord':canReply?'Creating the Discord room…':'Ticket closed';
  const stageHelp={new:staff?'Nobody has claimed this ticket yet.':'Staff will pick this up shortly.',waiting_staff:staff?'The player is waiting for a staff reply.':'Staff will reply here and in Discord.',waiting_player:staff?'Waiting for the player to answer.':'Staff replied. Answer below when you can.',escalated:'Higher-up staff review is required.',resolved:request.resolutionCategory?'Resolved: '+request.resolutionCategory+'.':'This ticket is resolved.'};
  return base.layout({title:`Support ${request.id}`,user,active:staff?'admin':'support',body:`<main class="app-shell support-chat-shell">${notice(message)}
  <section class="page-head"><div><div class="eyebrow">${staff?'<a href="/admin/support">SUPPORT QUEUE</a>':'<a href="/support">SUPPORT</a>'} / TICKET</div><h1>${esc(request.categoryLabel||request.category)}</h1><p class="muted"><span class="support-id-copy">${esc(request.id)} <button class="ghost small" type="button" data-copy="${esc(request.id)}">Copy</button></span> · opened ${base.localTime(request.createdAt,'short')}</p></div><div class="support-thread-actions"><span class="ticket-stage ${stage}">${esc(support.STAGE_LABELS[stage])}</span><a class="button secondary" href="${staff?'/admin/support':'/support'}">← Back</a></div></section>
  <section class="support-inline-controls panel"><div><b>${esc(stageHelp[stage]||'')}</b><small>${claimer?'Handled by '+esc(claimer)+(request.claimedAt?' since '+base.localTime(request.claimedAt,'short'):''):'Not claimed yet'}</small></div><div class="result-actions">${controls}</div></section>
  ${staff&&canReply?`<form id="resolveBox" hidden class="panel stack resolution-box" method="post" action="/support/${esc(request.id)}/resolve"><div class="panel-head"><h3>Resolve ticket</h3><button class="ghost small" type="button" data-reveal="resolveBox">Close</button></div><div class="panel-body stack"><label>Resolution category</label><select name="resolutionCategory"><option>Solved</option><option>Refunded</option><option>Rule Explained</option><option>Player Warned</option><option>No Action Required</option><option>Duplicate</option><option>Other</option></select><label>Why is this resolved? <small>The player sees this.</small></label><textarea name="resolutionReason" minlength="8" maxlength="1500" required></textarea><button class="primary" type="submit">Confirm resolution</button></div></form>`:''}
  ${!staff&&['resolved','closed'].includes(status)&&reopen?.status!=='pending'?`<form id="reopenBox" hidden method="post" action="/support/${esc(request.id)}/reopen-request" class="panel stack reopen-form-inline"><label>Why should this ticket be reopened?</label><textarea name="reason" minlength="10" maxlength="1500" required></textarea><label>What changed?</label><textarea name="whatChanged" minlength="5" maxlength="1500" required></textarea><label>New Streamable evidence <small>Optional</small></label><input name="evidenceUrl"><button class="secondary" type="submit">Submit reopen request</button></form>`:''}
  <section class="support-chat-layout"><article class="panel support-chat-panel"><div class="panel-head"><div><h3>Conversation</h3><span id="syncState">${syncText}</span></div></div>
  <div class="support-messages" id="supportMessages" aria-live="polite">${(request.messages||[]).map(renderMsg).join('')||'<div class="empty">No messages yet.</div>'}</div>
  ${canReply?`<form class="support-reply-form attachment-form" method="post" action="/support/${esc(request.id)}/reply" enctype="multipart/form-data"><textarea name="message" maxlength="2000" rows="3" placeholder="Reply to this ticket…"></textarea><div class="support-reply-row"><label class="attachment-picker">Attach images / PDF / text<input type="file" name="attachments" multiple accept="image/png,image/jpeg,image/webp,image/gif,application/pdf,text/plain"></label><button class="primary" type="submit">Send reply</button></div><small>Maximum 15 MB total. Executables, scripts and archives are blocked.</small></form>`:'<div class="neutral-box support-closed-note">This support request is resolved.</div>'}
  ${reopen?.status==='pending'?'<div class="neutral-box support-closed-note">Reopen request pending staff review.</div>':''}
  </article><aside class="support-thread-sidebar"><div class="summary-card"><small>PLAYER</small><strong>@${esc(requester?.username||'Unknown')}</strong><p>${requester?.discordUsername?'Discord @'+esc(requester.discordUsername):'Discord-linked account'}</p>${staff&&requester?`<a href="/admin/players?q=${encodeURIComponent(requester.username)}">Open in Players →</a>`:''}</div>${request.matchId?`<div class="summary-card"><small>MATCH</small><strong>${esc(request.matchId)}</strong><a href="/matches/${esc(request.matchId)}">Open match →</a></div>`:''}${request.resolutionReason?`<div class="summary-card"><small>RESOLUTION</small><strong>${esc(request.resolutionCategory||'Resolved')}</strong><p>${esc(request.resolutionReason)}</p></div>`:''}</aside></section>
  ${['resolved','closed'].includes(status)&&!request.feedback&&!staff?`<form class="panel ticket-feedback" method="post" action="/support/${esc(request.id)}/feedback"><h3>Was your issue resolved?</h3><select name="rating" aria-label="Optional rating"><option value="">Optional rating</option>${[5,4,3,2,1].map(n=>`<option value="${n}">${n}/5</option>`).join('')}</select><button class="secondary" name="resolved" value="yes">Yes</button><button class="secondary" name="resolved" value="no">No</button></form>`:''}
  <script>(()=>{const list=document.getElementById('supportMessages'),sync=document.getElementById('syncState'),initialStatus=${JSON.stringify(status)},initialClaim=${JSON.stringify(request.claimedByDiscordId||null)},initialReopen=${JSON.stringify(reopen?.status||null)},labels=${JSON.stringify(deliveryLabel)};let signature='';const escH=v=>String(v||'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#039;'}[c]));const fmt=v=>{const d=new Date(v);return isNaN(d)?'':d.toLocaleString(undefined,{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'})};const atBottom=()=>list.scrollHeight-list.scrollTop-list.clientHeight<60;list.scrollTop=list.scrollHeight;document.addEventListener('click',e=>{const b=e.target.closest('[data-reveal]');if(!b)return;const el=document.getElementById(b.dataset.reveal);if(el){el.hidden=!el.hidden;if(!el.hidden)el.querySelector('textarea,select,input')?.focus()}});function render(data){if(String(data.status||'')!==String(initialStatus)||String(data.claimedByDiscordId||'')!==String(initialClaim||'')||String(data.reopenStatus||'')!==String(initialReopen||'')){location.reload();return}sync.textContent=data.discordConnected?'Synced with Discord':(data.status==='open'||data.status==='escalated')?'Creating the Discord room…':'Ticket closed';const next=data.messages.map(m=>m.id+':'+(m.delivery||'')).join('|');if(next===signature)return;const stick=atBottom()||!signature;signature=next;list.innerHTML=data.messages.map(m=>'<div class="support-message '+(m.authorRole==='staff'?'staff':'user')+' '+(m.kind==='system'?'system':'')+'"><div class="support-message-meta"><b>'+escH(m.authorName||'System')+'</b><span>'+(m.source==='discord'?'via Discord':'website')+' · '+fmt(m.createdAt)+'</span></div>'+(m.content?'<p>'+escH(m.content)+'</p>':'')+((m.attachments||[]).length?'<div class="attachment-list">'+m.attachments.map(a=>a.kind==='image'?'<a href="'+escH(a.url)+'" target="_blank" rel="noopener"><img src="'+escH(a.url)+'" alt=""></a>':'<a class="file-card" href="'+escH(a.url)+'" target="_blank" rel="noopener">📎 '+escH(a.name||'Attachment')+'</a>').join('')+'</div>':'')+(m.delivery?'<small class="delivery '+m.delivery+'">'+labels[m.delivery]+'</small>':'')+'</div>').join('')||'<div class="empty">No messages yet.</div>';if(stick)list.scrollTop=list.scrollHeight}const poll=()=>{if(document.hidden)return;fetch('/support/${esc(request.id)}/messages',{headers:{accept:'application/json'}}).then(r=>r.ok?r.json():null).then(x=>x&&render(x)).catch(()=>{})};poll();setInterval(poll,3000)})()</script></main>`});
}

function adminPlatformPage(db,user,message=''){
  const m=db.settings.maintenance||{};
  const announcements=(db.announcements||[]).slice().reverse().slice(0,12);
  return base.layout({title:'Platform Controls',user,active:'admin',body:`<main class="app-shell">${notice(message)}
    <section class="page-head"><div><div class="eyebrow">OWNER CONTROL</div><h1>Platform controls</h1><p class="muted">Maintenance switches and announcements are audited. Disabling one feature does not require taking the whole site offline.</p></div></section>
    ${base.adminNav('platform')}
    <div class="settings-grid">
      <form class="panel stack" method="post" action="/admin/platform/maintenance">
        <div class="panel-head"><h3>Maintenance</h3><span>Feature-specific</span></div>
        <label class="toggle-row global-toggle"><span><b>Global maintenance</b><small>Pauses every feature below at once and shows the banner to all players.</small></span><input type="checkbox" name="enabled" value="1" ${m.enabled?'checked':''}></label>
        <label>Banner message</label><input name="message" maxlength="180" value="${esc(m.message||'')}" placeholder="Maintenance in progress">
        <div class="toggle-group"><small class="eyebrow">PAUSE ONE FEATURE</small>${Object.entries(MAINTENANCE_FEATURES).map(([key,f])=>`<label class="toggle-row"><span><b>${esc(f.label)}</b><small>${esc(f.help)}</small></span><input type="checkbox" name="${key}" value="1" ${m[key]?'checked':''}></label>`).join('')}</div>
        <button class="primary" type="submit">Save maintenance controls</button>
      </form>
      <form class="panel stack" method="post" action="/admin/announcements">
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
      <div class="panel-head"><div><h3>Match timeout rules</h3><span>Core competitive timers stay fixed: results unlock after 2 minutes and dispute proof lasts 3 minutes.</span></div></div>
      <div class="identity-fields">
        <label>Ready no-response · minutes<input name="readyTimeoutMinutes" type="number" min="2" max="30" step="1" value="${Math.round(Number(db.settings.readyTimeoutSeconds||600)/60)}" required></label>
        <label>Result no-response · minutes<input name="resultTimeoutMinutes" type="number" min="2" max="60" step="1" value="${Math.round(Number(db.settings.resultSubmissionTimeoutSeconds||600)/60)}" required></label>
        <label>Open match expires · minutes<input name="openMatchExpiryMinutes" type="number" min="5" max="1440" step="1" value="${Number(db.settings.openMatchExpiryMinutes||60)}" required></label>
        <label class="check-inline"><input type="checkbox" name="blockSameNetworkMatches" value="1" ${db.settings.blockSameNetworkMatches!==false?'checked':''}> Block matches between players on the same internet connection</label>
        <label>Result unlock<input value="2 minutes" readonly></label>
        <label>Dispute proof<input value="3 minutes" readonly></label>
        <button class="primary" type="submit">Save timeout rules</button>
      </div>
    </form>
    <section class="panel"><div class="panel-head"><h3>Recent announcements</h3><span>${announcements.length}</span></div><div class="announcement-list">${announcements.map(a=>`<div><span><b>${esc(a.title)}</b><small>${esc(a.message)} · ${fmt(a.createdAt)}</small></span>${a.href?`<a href="${esc(a.href)}">Open →</a>`:''}</div>`).join('')||'<div class="empty">No announcements yet.</div>'}</div></section>
  </main>`});
}

function auditPage(db,user,filters={}){
  const q=String(filters.q||'').trim().toLowerCase();
  const all=(db.auditLog||[]).slice().reverse();
  const matches=q?all.filter(row=>{const actor=p(db,row.actorUserId);const target=row.targetType==='user'?p(db,row.targetId):null;return [row.action,row.targetType,row.targetId,row.id,actor?.username,target?.username,row.actorDiscordId].some(v=>String(v||'').toLowerCase().includes(q))}):all;
  const rows=matches.slice(0,200);
  const link=(row)=>row.targetType==='match'?'/matches/'+row.targetId:row.targetType==='support'?'/support/'+row.targetId:row.targetType==='tournament'?'/tournaments/'+row.targetId:row.targetType==='user'&&p(db,row.targetId)?'/admin/players?q='+encodeURIComponent(p(db,row.targetId).username):row.targetType==='gift_card'?'/admin/gift-cards':'';
  return base.layout({title:'Audit Log',user,active:'admin',body:`<main class="app-shell admin-shell"><section class="page-head"><div><div class="eyebrow">IMMUTABLE HISTORY</div><h1>Audit log</h1><p class="muted">Every important Token, match, support, moderation, team and account action, newest first.</p></div></section>${base.adminNav('audit')}
    <form class="admin-filter-bar" method="get" action="/admin/audit"><input name="q" value="${esc(filters.q||'')}" placeholder="Search action, player, ticket or match ID" aria-label="Search the audit log"><button class="primary" type="submit">Search</button>${q?'<a class="button ghost" href="/admin/audit">Clear</a>':''}</form>
    <section class="panel audit-list">${rows.map(row=>{const actor=p(db,row.actorUserId);const target=row.targetType==='user'?p(db,row.targetId):null;const href=link(row);return `<div class="audit-row"><span class="audit-main"><b>${esc(String(row.action||'').replaceAll('_',' '))}</b><small>${actor?'@'+esc(actor.username):row.actorDiscordId?'Discord staff':'System'} · ${base.localTime(row.createdAt,'short')}</small></span><span class="audit-target"><small>${esc(String(row.targetType||'').replaceAll('_',' '))}</small>${href?`<a href="${href}">${target?'@'+esc(target.username):esc(row.targetId||'open')}</a>`:`<b>${esc(row.targetId||'—')}</b>`}</span><code title="Audit ID">${esc(row.id)}</code></div>`}).join('')||`<div class="empty-state"><b>${q?'Nothing matches that search.':'No audit entries yet.'}</b></div>`}</section>
    <p class="muted pager-note">Showing ${rows.length} of ${matches.length} entr${matches.length===1?'y':'ies'}.</p></main>`});
}

function searchPage(db,user,q=''){
  const query=String(q||'').trim().toLowerCase();
  const players=query?db.users.filter(u=>!u.bannedAt&&(u.username||'').toLowerCase().includes(query)).slice(0,10):[];
  const teams=query?db.teams.filter(t=>(t.name||'').toLowerCase().includes(query)).slice(0,10):[];
  const matches=query?db.matches.filter(m=>String(m.id).toLowerCase().includes(query)).slice(0,10):[];
  const tournaments=query?db.tournaments.filter(t=>String(t.id).toLowerCase().includes(query)||(t.title||'').toLowerCase().includes(query)).slice(0,10):[];
  return base.layout({title:'Search',user,active:'search',body:`<main class="app-shell narrow"><section class="page-head"><div><div class="eyebrow">GLOBAL SEARCH</div><h1>Find anything</h1><p class="muted">Players, teams, match IDs and tournaments.</p></div></section><form class="player-search"><input name="q" value="${esc(q)}" placeholder="Search"><button class="primary">Search</button></form>${query?`<section class="search-results">${players.map(x=>`<a class="panel search-result" href="/players/${encodeURIComponent(x.username)}"><b>@${esc(x.username)}</b><span>Player</span></a>`).join('')}${teams.map(x=>`<a class="panel search-result" href="/teams"><b>${esc(x.name)}</b><span>Team · ${esc(x.id)}</span></a>`).join('')}${matches.map(x=>`<a class="panel search-result" href="/matches/${esc(x.id)}"><b>${esc(x.id)}</b><span>Match · ${esc(x.status)}</span></a>`).join('')}${tournaments.map(x=>`<a class="panel search-result" href="/tournaments"><b>${esc(x.title)}</b><span>Tournament · ${esc(x.id)}</span></a>`).join('')}${!players.length&&!teams.length&&!matches.length&&!tournaments.length?'<div class="panel empty-state">No results.</div>':''}</section>`:''}</main>`});
}

function adminGiftCardsPage(db,user,message='',filters={}){
  const giftCards=require('./giftcards');
  const nowMs=Date.now();
  const totals=giftCards.giftCardTotals(db,nowMs);
  const status=['all','active','used_up','expired','disabled'].includes(filters.status)?filters.status:'all';
  const q=String(filters.q||'').trim().toLowerCase();
  const createdIds=String(filters.created||'').split(',').filter(Boolean);
  const all=(db.giftCards||[]).slice().reverse();
  const counts={all:all.length};
  for(const card of all){const s=giftCards.giftCardStatus(card,nowMs);counts[s]=(counts[s]||0)+1}
  let list=status==='all'?all:all.filter(card=>giftCards.giftCardStatus(card,nowMs)===status);
  if(q)list=list.filter(card=>giftCards.normalizeCode(card.code).includes(giftCards.normalizeCode(q))||String(card.label||'').toLowerCase().includes(q));
  const shownList=list.slice(0,200);
  const created=createdIds.map(cid=>all.find(card=>card.id===cid)).filter(Boolean);
  const statusLabel={active:'Active',used_up:'Used',expired:'Expired',disabled:'Disabled'};
  const tab=(key,label)=>`<a class="${status===key?'active':''}" href="/admin/gift-cards?status=${key}${q?'&q='+encodeURIComponent(q):''}">${label}<span class="tab-count">${counts[key]||0}</span></a>`;
  const row=(card)=>{
    const s=giftCards.giftCardStatus(card,nowMs),uses=(card.redemptions||[]).length,creator=p(db,card.createdByUserId);
    return `<article class="gift-card-row status-${s}">
      <div class="gift-card-code"><code>${esc(card.code)}</code><small>${card.label?esc(card.label)+' · ':''}by @${esc(creator?.username||'staff')} · ${base.localTime(card.createdAt,'short')}</small></div>
      <div class="gift-card-value"><b>${money(card.amountCents)}</b><small>per use</small></div>
      <div class="gift-card-uses"><b>${uses}/${Number(card.maxRedemptions||1)}</b><small>used</small></div>
      <div class="gift-card-expiry"><b>${card.expiresAt?base.localTime(card.expiresAt,'short'):'Never'}</b><small>expires</small></div>
      <span class="gift-status ${s}">${statusLabel[s]||s}</span>
      <div class="gift-card-actions"><button class="ghost small" type="button" data-copy="${esc(card.code)}">Copy</button>${card.disabledAt?`<form method="post" action="/admin/gift-cards/${esc(card.id)}/enable"><button class="secondary small" type="submit">Enable</button></form>`:`<form method="post" action="/admin/gift-cards/${esc(card.id)}/disable" data-confirm="Disable ${esc(card.code)}? Nobody will be able to redeem it until you enable it again. Tokens already redeemed stay in players' wallets." data-confirm-tone="danger"><input type="hidden" name="reason" value="Disabled from the gift card list"><button class="danger-outline small" type="submit">Disable</button></form>`}</div>
      ${uses?`<details class="gift-card-redemptions"><summary>Redeemed by ${uses} player${uses===1?'':'s'}</summary><div>${(card.redemptions||[]).slice().reverse().map(r=>{const u=p(db,r.userId);return `<span><a href="/players/${encodeURIComponent(u?.username||'')}">@${esc(u?.username||'unknown')}</a><small>${base.localTime(r.redeemedAt,'short')} · ${esc(r.transactionId||'')}</small></span>`}).join('')}</div></details>`:''}
    </article>`;
  };
  return base.layout({title:'Gift cards',user,active:'admin',body:`<main class="app-shell admin-shell">${notice(message)}
    <section class="page-head"><div><div class="eyebrow">OWNER CONTROL</div><h1>Gift cards</h1><p class="muted">Create codes that add Tokens to a player's wallet. Every redemption is recorded in the ledger and audit log.</p></div></section>
    ${base.adminNav('giftcards')}
    <section class="admin-command-stats admin-stats-4">
      <article class="stat"><div class="stat-label">ACTIVE CODES</div><div class="stat-value">${totals.active}</div><div class="stat-sub">${totals.count} created in total</div></article>
      <article class="stat"><div class="stat-label">REDEMPTIONS</div><div class="stat-value">${totals.redemptions}</div><div class="stat-sub">across all codes</div></article>
      <article class="stat"><div class="stat-label">TOKENS REDEEMED</div><div class="stat-value">${money(totals.redeemedCents)}</div><div class="stat-sub">added to wallets</div></article>
      <article class="stat"><div class="stat-label">STILL REDEEMABLE</div><div class="stat-value">${money(totals.outstandingCents)}</div><div class="stat-sub">on active codes</div></article>
    </section>
    <section class="admin-two-col">
      <form class="panel gift-card-create" method="post" action="/admin/gift-cards">
        <div class="panel-head"><div><small class="eyebrow">NEW</small><h3>Create gift cards</h3></div><span>Max 50 per batch</span></div>
        <div class="panel-body form-grid-2">
          <label><span>Value · Tokens</span><input type="number" name="amountTokens" min="0.01" max="1000" step="0.01" value="10" required></label>
          <label><span>Number of codes</span><input type="number" name="quantity" min="1" max="50" value="1" required></label>
          <label><span>Uses per code</span><input type="number" name="maxRedemptions" min="1" max="10000" value="1" required><small>1 = single-use. Higher = shared promo code (still once per player).</small></label>
          <label><span>Expires · optional</span><input type="datetime-local" name="expiresAtLocal" data-iso-target="expiresAt" data-min-now><input type="hidden" name="expiresAt"><input type="hidden" name="expiresAtTz"></label>
          <label><span>Label · optional</span><input name="label" maxlength="80" placeholder="Discord giveaway"></label>
          <label><span>Custom code · optional</span><input name="customCode" maxlength="24" placeholder="LAUNCH2026" autocapitalize="characters" spellcheck="false"><small>Only when creating one code.</small></label>
          <button class="primary span-2" type="submit">Create gift cards</button>
        </div>
      </form>
      <section class="panel gift-card-created">
        ${created.length?`<div class="panel-head"><div><small class="eyebrow">JUST CREATED</small><h3>${created.length} new code${created.length===1?'':'s'}</h3></div><button class="secondary small" type="button" data-copy="${esc(created.map(c=>c.code).join('\n'))}">Copy all</button></div><div class="gift-card-created-list">${created.map(c=>`<span><code>${esc(c.code)}</code><b>${money(c.amountCents)}</b></span>`).join('')}</div><p class="muted panel-foot">Share these codes privately. Anyone with a code can redeem it.</p>`
        :`<div class="panel-head"><div><small class="eyebrow">HOW IT WORKS</small><h3>Giving out Tokens</h3></div></div><ol class="admin-howto"><li><b>Create</b> one code per winner, or one shared code with several uses.</li><li><b>Share</b> the code privately, for example in a Discord DM.</li><li><b>Players redeem</b> it in Wallet → Redeem gift card. Tokens arrive instantly.</li><li><b>Disable</b> a code at any time if it leaks. Past redemptions are kept.</li></ol>`}
      </section>
    </section>
    <div class="section-title compact"><div><div class="eyebrow">ALL CODES</div><h2>Gift card list</h2></div><form class="inline-search" method="get" action="/admin/gift-cards"><input type="hidden" name="status" value="${status}"><input name="q" value="${esc(filters.q||'')}" placeholder="Search code or label" aria-label="Search gift cards"><button class="secondary small" type="submit">Search</button></form></div>
    <nav class="tab-row" aria-label="Gift card status">${tab('all','All')}${tab('active','Active')}${tab('used_up','Used')}${tab('expired','Expired')}${tab('disabled','Disabled')}</nav>
    <section class="panel gift-card-list">${shownList.length?shownList.map(row).join(''):`<div class="empty-state"><b>${all.length?'No gift cards match this filter.':'No gift cards yet.'}</b><span>${all.length?'Try another tab or clear the search.':'Create your first code with the form above.'}</span></div>`}${list.length>shownList.length?`<p class="muted panel-foot">Showing the newest 200 of ${list.length}. Search to narrow the list.</p>`:''}</section>
  </main>`});
}

module.exports={onboardingPage,settingsPage,streamerSettingsPage,streamerPreviewPage,connectionsPage,notificationsPage,referralsPage,walletPage,profilePage,matchesPage,createMatchPage,matchPage,supportThreadPage,adminPlatformPage,auditPage,searchPage,adminGiftCardsPage};
