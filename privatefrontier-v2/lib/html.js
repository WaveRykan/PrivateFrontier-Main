const { money, userBalance, userStats, matchPlayerIds, MAINTENANCE_FEATURES, enabledGames, gameName } = require('./store');
const tournamentEngine = require('./tournaments');

function esc(value = '') { return String(value).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;').replaceAll("'",'&#039;'); }
function fmtDate(v){ try { return new Date(v).toLocaleString(); } catch { return ''; } }
// Times are rendered as UTC text and rewritten into the viewer's own timezone by the layout
// script, so a scheduled start reads correctly for EU, NA and ME players alike.
function localTime(iso, style='datetime'){
  const d=new Date(iso||'');
  if(!iso||!Number.isFinite(d.getTime())) return '';
  return `<time datetime="${d.toISOString()}" data-local="${esc(style)}">${d.toISOString().slice(0,16).replace('T',' ')} UTC</time>`;
}
function countdown(iso, doneLabel='Starting now'){
  const d=new Date(iso||'');
  if(!iso||!Number.isFinite(d.getTime())) return '';
  return `<span class="countdown" data-countdown="${d.toISOString()}" data-done="${esc(doneLabel)}"></span>`;
}
function pct(n,d){ return d ? Math.round((n/d)*100) : 0; }
function initials(name='TB'){ return name.slice(0,2).toUpperCase(); }
// Brand mark. Decorative: every placement sits next to "TokenBlox" text or a labelled link.
function logoMark(cls=''){ return `<span class="pf-logo${cls?' '+cls:''}"><img src="/brand/logo.png" alt="" decoding="async"></span>`; }
function tokenIcon(cls=''){ return `<span class="pf-token-icon${cls?' '+cls:''}" aria-hidden="true">TB</span>`; }
function heroLockup(){ return `<div class="hero-lockup">${logoMark('hero-logo')}<span class="hero-lockup-word">TOKEN<b>BLOX</b></span></div>`; }
// Animated Roblox-icon background field. A fixed set of squircle icons (dark tile +
// tilted metallic emblem with a hollow cutout) drifting across the whole background.
function robloxField(){
  const icons=[
    [4,-6,96,.16,60,-40,180,26,0],[12,18,64,.13,-50,70,-150,32,3],[22,4,120,.10,80,50,200,38,1],
    [33,30,52,.18,-70,-50,-120,24,5],[44,8,84,.12,50,80,160,30,2],[55,24,108,.09,-60,60,-180,42,7],
    [66,12,60,.17,70,-60,140,28,4],[78,28,92,.11,-80,50,200,34,1],[88,6,74,.14,60,-70,-160,30,6],
    [8,46,80,.13,50,60,180,32,2],[26,58,56,.16,-60,-50,-140,26,5],[40,52,100,.10,80,40,200,40,3],
    [54,64,68,.15,-50,70,160,28,0],[68,56,88,.12,60,-60,-180,36,4],[82,52,62,.17,-70,50,140,30,7],
    [16,78,72,.14,50,60,200,32,1],[38,86,94,.11,-60,-50,-160,38,5],[60,82,58,.16,70,-60,180,28,3],
    [76,88,82,.13,-50,70,-140,30,6],[92,74,66,.15,60,60,200,32,2]
  ];
  return `<div class="rbx-field">${icons.map(([x,y,s,o,dx,dy,spin,dur,delay])=>`<span class="rbx" style="left:${x}%;top:${y}%;--s:${s}px;--o:${o};--dx:${dx}px;--dy:${dy}px;--spin:${spin}deg;--dur:${dur}s;--delay:-${delay}s"><span class="rbx-emblem"><span class="rbx-cut"></span></span></span>`).join('')}</div>`;
}
function player(db,id){ return db.users.find(u=>u.id===id); }
// One tab bar shared by every admin page, so staff always know where they are and can
// jump between areas without going back to the overview first.
function adminNav(active=''){
  const items=[
    ['overview','/admin','Overview'],
    ['players','/admin/players','Players'],
    ['support','/admin/support','Support'],
    ['tournaments','/admin/tournaments','Tournaments'],
    ['giftcards','/admin/gift-cards','Gift cards'],
    ['platform','/admin/platform','Platform'],
    ['audit','/admin/audit','Audit log']
  ];
  return `<nav class="admin-nav" aria-label="Admin sections">${items.map(([key,href,label])=>`<a class="${active===key?'active':''}" href="${href}"${active===key?' aria-current="page"':''}>${label}</a>`).join('')}</nav>`;
}

function layout({ title, body, user=null, active='', flash='' }) {
  const unread = Math.max(0, Number(user?.unreadNotificationsCount || 0));
  const maintenance = user?.platformMaintenance;
  const streamer = Boolean(user?.streamerMode?.enabled);
  const headerBalance = streamer && user?.streamerMode?.hideBalance ? '•••• Tokens' : money(user?.balanceCents || 0);
  const headerName = streamer && user?.streamerMode?.hideUsername ? 'Streamer' : (user?.displayName || user?.username || 'Player');
  const headerUsername = streamer && user?.streamerMode?.hideUsername ? '@hidden' : '@' + (user?.username || 'player');
  const icon = (d) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
  const icons = {
    search: icon('<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>'),
    bell: icon('<path d="M6 8a6 6 0 1 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/>'),
    settings: icon('<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>'),
    logout: icon('<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="m16 17 5-5-5-5"/><path d="M21 12H9"/>'),
    menu: icon('<path d="M4 6h16M4 12h16M4 18h16"/>')
  };
  // One navigation list drives the desktop sidebar and the phone menu, so both always show
  // the same places in the same order.
  const navSections = user ? [
    { sec:'PLAY', items:[['dashboard','/dashboard','Home'],['matches','/matches','Matches',user.unreadMatchCount],['history','/history','Match history'],['tournaments','/tournaments','Tournaments'],['leaderboard','/leaderboard','Leaderboard']] },
    { sec:'SOCIAL', items:[['teams','/teams','Teams',user.unreadTeamCount],['referrals','/referrals','Referrals']] },
    { sec:'ACCOUNT', items:[['shop','/shop','Shop'],['wallet','/wallet','Wallet'],['notifications','/notifications','Notifications',unread],['profile','/profile','Profile'],['settings','/settings','Settings'],['support','/support','Support',user.unreadSupportCount]] },
    ...(user.isAdmin ? [{ sec:'STAFF', items:[['admin','/admin','Admin']] }] : [])
  ] : [];
  const navLink = ([k,h,l,c]) => `<a class="${active===k?'active':''}" href="${h}"${active===k?' aria-current="page"':''}>${l}${c?`<span class="nav-count">${Math.min(99,c)}</span>`:''}</a>`;
  const liveLinks = (Array.isArray(user?.activeMatches) ? user.activeMatches : []).map(m=>`<a class="nav-live-match ${m.status==='waiting'?'waiting':'live'}" href="/matches/${esc(m.id)}" title="${m.status==='waiting'?'Waiting for an opponent':'Live match'}"><i aria-hidden="true"></i>${esc(m.mode)}</a>`).join('');
  const withLive = (it) => navLink(it) + (it[0]==='matches' ? liveLinks : '');
  const sidebarNav = navSections.map(s=>`<div class="sidebar-section"><small>${s.sec}</small>${s.items.map(withLive).join('')}</div>`).join('');
  const mobileNav = navSections.map(s=>`<div class="mobile-nav-section"><small>${s.sec}</small>${s.items.map(withLive).join('')}</div>`).join('');
  const recent = Array.isArray(user?.recentNotifications) ? user.recentNotifications : [];
  const bellMenu = user ? `<details class="notif-menu"><summary class="nav-icon-link notification-link ${active==='notifications'?'active':''}" title="Notifications" aria-label="Notifications${unread?` (${unread} unread)`:''}">${icons.bell}${unread?`<span class="notification-badge">${unread>99?'99+':unread}</span>`:''}</summary><div class="notif-popover" role="menu"><div class="notif-popover-head"><b>Notifications</b>${unread?`<form method="post" action="/notifications/read-all"><button class="ghost small" type="submit">Mark all read</button></form>`:'<span class="muted">All caught up</span>'}</div>${recent.length?recent.map(n=>`<a class="notif-popover-row ${n.readAt?'':'unread'}" href="/notifications/${esc(n.id)}/open" role="menuitem"><span class="notification-dot"></span><span><b>${esc(n.title)}</b><small>${esc(n.message||'')}</small><em>${localTime(n.createdAt,'relative')}</em></span></a>`).join(''):'<div class="notif-popover-empty">No notifications yet.</div>'}<a class="notif-popover-all" href="/notifications">View all notifications →</a></div></details>` : '';
  const nav = user ? `<aside class="sidebar"><a class="sidebar-brand" href="/dashboard" aria-label="TokenBlox home">${logoMark('brand-logo')}<span class="brand-word">TOKEN<b>BLOX</b></span></a><nav class="sidebar-nav" aria-label="Main">${sidebarNav}</nav><div class="sidebar-footer"><a class="sidebar-tokens" href="/shop?tab=tokens">${tokenIcon('small')} Get Tokens</a></div></aside><div class="main-wrap"><header class="topbar"><form class="topbar-search" action="/search" method="get" autocomplete="off">${icons.search}<input id="globalPlayerSearch" type="search" name="q" placeholder="Search players, Discord or Roblox..." aria-label="Search players by name, Discord or Roblox" autocomplete="off"><div id="playerSearchPopover" class="player-search-popover" hidden></div></form><div class="topbar-right"><a class="balance-pill" href="/wallet" aria-label="Wallet balance">${tokenIcon('small')}${esc(headerBalance)}</a>${bellMenu}<a class="user-pill" href="/profile" aria-label="Your profile"><span class="mini-avatar">${initials(headerName)}</span><span><b class="${user&&!(streamer&&user.streamerMode?.hideUsername)&&Date.parse(user.vipUntil||0)>Date.now()?'vip-name':''}">${esc(headerName)}</b><small>${esc(headerUsername)}</small></span></a><form method="post" action="/logout" data-confirm="Sign out of TokenBlox? Your Discord account will stay connected, and you can sign back in anytime."><button class="icon-btn" title="Sign out" aria-label="Sign out" type="submit">${icons.logout}</button></form><details class="mobile-nav"><summary class="icon-btn" aria-label="Open menu">${icons.menu}</summary><nav class="mobile-nav-panel" aria-label="Mobile">${mobileNav}</nav></details></div></header>` : '';
  const pausedFeatures = maintenance && !maintenance.enabled ? Object.entries(MAINTENANCE_FEATURES).filter(([key]) => maintenance[key]).map(([, f]) => f.label) : [];
  const maintenanceBanner = maintenance?.enabled
    ? `<div class="maintenance-banner" role="status"><b>Maintenance</b><span>${esc(maintenance.message || 'Some TokenBlox features are temporarily limited.')}</span></div>`
    : pausedFeatures.length ? `<div class="maintenance-banner partial" role="status"><b>Paused right now</b><span>${esc(pausedFeatures.join(' · '))}${maintenance.message ? ' — ' + esc(maintenance.message) : ''}</span></div>` : '';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>${esc(title)} · TokenBlox</title><link rel="preload" href="/fonts/rubik-latin.woff2" as="font" type="font/woff2" crossorigin><link rel="icon" href="/brand/logo.png" sizes="any"><link rel="apple-touch-icon" href="/brand/logo.png"><link rel="stylesheet" href="/styles.css?v=55"></head><body class="${user?'app-body':'guest-body'}"><div class="reef-layer" aria-hidden="true">${robloxField()}</div>${nav}${maintenanceBanner}${flash?`<div class="flash">${esc(flash)}</div>`:''}${body}<footer class="footer site-footer"><div class="site-footer-links">${logoMark('footer-logo')}<b>TokenBlox</b><nav aria-label="Legal and help"><a href="/terms">Terms of Service</a><a href="/privacy">Privacy Policy</a><a href="/rules">Rules</a>${user?'<a href="/support">Support</a>':''}</nav></div><span class="site-footer-copy">© ${new Date().getFullYear()} TokenBlox. All rights reserved. 18+ only. Not affiliated with Roblox Corporation.</span></footer>${user?'</div>':''}<script>(()=>{let pending=null;const dlg=document.createElement('dialog');dlg.className='pf-confirm';dlg.setAttribute('aria-labelledby','pfConfirmTitle');dlg.innerHTML='<form method="dialog"><h3 id="pfConfirmTitle"></h3><p></p><div class="pf-confirm-actions"><button value="cancel" class="secondary" type="submit">Cancel</button><button value="ok" type="submit">Confirm</button></div></form>';document.body.appendChild(dlg);document.addEventListener('submit',e=>{const f=e.target;if(!(f instanceof HTMLFormElement)||f.method==='dialog')return;const msg=f.dataset.confirm;if(!msg||f.dataset.confirmed==='1')return;e.preventDefault();e.stopImmediatePropagation();pending={form:f,submitter:e.submitter||null};const danger=f.dataset.confirmTone==='danger'||Boolean(f.querySelector('button.danger,button.danger-outline'));dlg.querySelector('h3').textContent=f.dataset.confirmTitle||(danger?'Please confirm':'Are you sure?');dlg.querySelector('p').textContent=msg;const ok=dlg.querySelector('[value=ok]');ok.textContent=f.dataset.confirmLabel||(e.submitter&&e.submitter.textContent.trim())||'Confirm';ok.className=danger?'danger':'primary';dlg.showModal();ok.focus()},true);dlg.addEventListener('close',()=>{const p=pending;pending=null;if(dlg.returnValue!=='ok'||!p)return;p.form.dataset.confirmed='1';if(p.form.requestSubmit)p.form.requestSubmit(p.submitter&&p.submitter.form===p.form?p.submitter:undefined);else p.form.submit();setTimeout(()=>{delete p.form.dataset.confirmed},1500)});document.addEventListener('submit',e=>{const f=e.target;if(e.defaultPrevented||!(f instanceof HTMLFormElement)||f.method==='dialog'||f.method==='get')return;const b=e.submitter||f.querySelector('button[type=submit],button:not([type])');if(!b)return;setTimeout(()=>{b.disabled=true;b.classList.add('is-loading');b.setAttribute('aria-busy','true')},0)});window.addEventListener('pageshow',()=>document.querySelectorAll('button.is-loading').forEach(b=>{b.disabled=false;b.classList.remove('is-loading');b.removeAttribute('aria-busy')}))})()</script><script>(()=>{const menus='details.notif-menu,details.mobile-nav';document.addEventListener('click',e=>{document.querySelectorAll(menus+'[open]').forEach(d=>{if(!d.contains(e.target))d.open=false})});document.addEventListener('keydown',e=>{if(e.key==='Escape')document.querySelectorAll(menus+'[open]').forEach(d=>d.open=false)});document.querySelectorAll(menus).forEach(d=>d.addEventListener('toggle',()=>{if(d.open)document.querySelectorAll(menus+'[open]').forEach(o=>{if(o!==d)o.open=false})}))})()</script><script>document.addEventListener('click',async e=>{const b=e.target.closest('[data-copy]');if(!b)return;try{await navigator.clipboard.writeText(b.dataset.copy);const old=b.textContent;b.textContent='Copied';setTimeout(()=>b.textContent=old,1000)}catch{}})</script><script>(()=>{const F={datetime:{weekday:'short',month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'},date:{month:'short',day:'numeric',year:'numeric'},time:{hour:'2-digit',minute:'2-digit'},short:{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'}};const pad=n=>String(n).padStart(2,'0');const rel=d=>{const s=Math.round((Date.now()-d)/1000),a=Math.abs(s);const u=a<60?[s,'second']:a<3600?[Math.round(s/60),'minute']:a<86400?[Math.round(s/3600),'hour']:[Math.round(s/86400),'day'];try{return new Intl.RelativeTimeFormat(undefined,{numeric:'auto'}).format(-u[0],u[1])}catch{return d.toLocaleString()}};window.pfLocalize=(root=document)=>root.querySelectorAll('time[data-local]').forEach(el=>{const d=new Date(el.getAttribute('datetime'));if(isNaN(d))return;const s=el.dataset.local;el.textContent=s==='relative'?rel(d):d.toLocaleString(undefined,F[s]||F.datetime);el.title=d.toLocaleString()});window.pfLocalize();const tick=()=>document.querySelectorAll('[data-countdown]').forEach(el=>{const ms=new Date(el.dataset.countdown)-Date.now();if(ms<=0){el.textContent=el.dataset.done||'Now';return}const t=Math.floor(ms/1000),d=Math.floor(t/86400),h=Math.floor(t%86400/3600),m=Math.floor(t%3600/60),s=t%60;el.textContent=d?d+'d '+h+'h '+m+'m':h?h+'h '+pad(m)+'m':m+'m '+pad(s)+'s'});tick();setInterval(tick,1000);const localValue=d=>d.getFullYear()+'-'+pad(d.getMonth()+1)+'-'+pad(d.getDate())+'T'+pad(d.getHours())+':'+pad(d.getMinutes());document.querySelectorAll('input[data-iso-target]').forEach(inp=>{if(inp.hasAttribute('data-min-now'))inp.min=localValue(new Date(Date.now()+60000));if(inp.dataset.initial&&!inp.value){const d=new Date(inp.dataset.initial);if(!isNaN(d))inp.value=localValue(d)}});document.addEventListener('submit',e=>{e.target.querySelectorAll('input[data-iso-target]').forEach(inp=>{const name=inp.dataset.isoTarget,iso=e.target.querySelector('input[name="'+name+'"]'),tz=e.target.querySelector('input[name="'+name+'Tz"]');const d=inp.value?new Date(inp.value):null;if(iso)iso.value=d&&!isNaN(d)?d.toISOString():'';if(tz)tz.value=d&&!isNaN(d)?d.getTimezoneOffset():''})},true)})()</script><script>(()=>{const input=document.getElementById('globalPlayerSearch'),box=document.getElementById('playerSearchPopover');if(!input||!box)return;let timer=0,controller=null;const close=()=>{box.hidden=true;box.replaceChildren()};const render=(players,q)=>{box.replaceChildren();if(!q){close();return}const head=document.createElement('div');head.className='player-search-popover-head';head.textContent='PLAYERS';box.appendChild(head);if(!players.length){const empty=document.createElement('div');empty.className='player-search-empty';empty.textContent='No players found';box.appendChild(empty)}else players.forEach(p=>{const a=document.createElement('a');a.className='player-search-option';a.href='/players/'+encodeURIComponent(p.username);const av=document.createElement('span');av.className='mini-avatar';av.textContent=(p.displayName||p.username||'?').slice(0,2).toUpperCase();const info=document.createElement('span');const name=document.createElement('b');name.textContent=p.displayName||p.username;const meta=document.createElement('small');meta.textContent='@'+p.username+' · '+p.wins+'W '+p.losses+'L'+(p.matchedOn&&p.matchedOn!=='username'&&p.matchedOn!=='display name'?' · '+p.matchedOn:'');if(p.vip)name.className='vip-name';info.append(name,meta);a.append(av,info);box.appendChild(a)});const all=document.createElement('a');all.className='player-search-all';all.href='/search?q='+encodeURIComponent(q);all.textContent='View search results →';box.appendChild(all);box.hidden=false};input.addEventListener('input',()=>{clearTimeout(timer);const q=input.value.trim();if(q.length<1){if(controller)controller.abort();close();return}timer=setTimeout(async()=>{if(controller)controller.abort();controller=new AbortController();try{const res=await fetch('/api/search/players?q='+encodeURIComponent(q),{headers:{Accept:'application/json'},signal:controller.signal});if(!res.ok)return close();const data=await res.json();render(Array.isArray(data.players)?data.players:[],q)}catch(err){if(err.name!=='AbortError')close()}},140)});input.addEventListener('focus',()=>{if(input.value.trim())input.dispatchEvent(new Event('input'))});document.addEventListener('click',e=>{if(!e.target.closest('.topbar-search'))close()});document.addEventListener('keydown',e=>{if(e.key==='Escape')close()})})()</script>${user?'<script src="/app.js?v=3" defer></script>':''}</body></html>`;
}

function discordLoginPage({message='',inviteUrl='',configured=true}={}){
  return layout({title:'Discord Access',body:`<main class="app-shell login-app"><header class="brandbar"><div class="brand">${logoMark('bar-logo')}<span>TOKEN</span><b>BLOX</b></div><span class="access">DISCORD ACCESS</span><span class="sys-pill"><i class="sys-dot"></i>SYSTEM ONLINE</span></header><section class="verify-grid"><div class="verify-main"><section class="hero">${logoMark('login-emblem')}<h1>Join. Verify. Play.</h1><p>TokenBlox uses the official Discord server for access. Join the server, complete verification, then verify your access here.</p></section>${message?`<div class="status-strip status-error">${esc(message)}</div>`:''}<section class="steps"><article class="module"><div class="module-head"><span class="index">1</span><h2>Join the Discord server</h2></div><p>Already in the server? Skip to step 2.</p>${inviteUrl?`<a class="action muted-action" href="${esc(inviteUrl)}" target="_blank" rel="noopener">Join server</a>`:`<span class="action muted-action disabled-action">Invite not configured</span>`}</article><article class="module"><div class="module-head"><span class="index">2</span><h2>Verify your access</h2></div><p>After you receive the Verified role, continue below.</p>${configured?`<a class="action" href="/auth/discord"><span class="discord-dot">●</span> Verify & Continue</a>`:`<span class="action disabled-action">Login not configured</span>`}</article></section><div class="status-strip">TEST MODE · No real-money deposits or withdrawals are enabled.</div></div></section></main>`});
}

function discordAccessDeniedPage(message='Discord access required.',inviteUrl=''){
  return layout({title:'Discord Access Required',body:`<main class="access-shell"><section class="access-card banned-card">${logoMark('card-emblem')}<div class="private-badge danger-badge">ACCESS RESTRICTED</div><h2>TokenBlox access unavailable</h2><p class="muted">${esc(message)}</p>${inviteUrl?`<a class="button secondary big" href="${esc(inviteUrl)}" target="_blank" rel="noopener">Open TokenBlox Discord</a>`:''}<a class="button primary big" href="/login">Try Discord login again</a></section></main>`});
}

// One friendly page for every "could not show this" case, inside the normal app shell when
// the visitor is signed in, so the sidebar is still there to get back to work.
function errorPage({status=404,title='',message='',user=null,actions=''}={}){
  const defaults={
    403:['No access','This page is for staff only.'],
    404:['Page not found','That page does not exist, or the link is out of date.'],
    429:['Slow down a little','Too many requests came from your connection in a short time. Wait a minute and try again.'],
    500:['Something went wrong','The page hit an error. Nothing was changed. Try again in a moment.'],
    503:['Temporarily unavailable','This part of TokenBlox is paused for maintenance.']
  };
  const [defTitle,defMessage]=defaults[status]||defaults[404];
  const buttons=actions||`<a class="button primary" href="${user?'/dashboard':'/'}">Go home</a>${user?'<a class="button secondary" href="/support">Contact support</a>':''}`;
  return layout({title:title||defTitle,user,body:`<main class="${user?'app-shell narrow':'access-shell'} error-shell"><section class="${user?'panel':'access-card'} error-card"><span class="error-code">${esc(String(status))}</span><h1>${esc(title||defTitle)}</h1><p class="muted">${esc(message||defMessage)}</p><div class="error-actions">${buttons}</div></section></main>`});
}
function bannedPage(message='Access blocked'){ return layout({title:'Access Blocked',body:`<main class="access-shell"><section class="access-card banned-card">${logoMark('card-emblem')}<div class="private-badge danger-badge">ACCESS BLOCKED</div><h2>TokenBlox access denied</h2><p class="muted">${esc(message)}</p><p class="tiny">If this was changed by mistake, contact the owner.</p></section></main>`}); }
function statCard(label,value,sub='',tone=''){ return `<article class="stat ${tone}"><div class="stat-label">${esc(label)}</div><div class="stat-value">${esc(value)}</div>${sub?`<div class="stat-sub">${esc(sub)}</div>`:''}</article>`; }
function userAvatar(u,size=''){
  const cosmetics=u?.profileCosmetics||{},skin=cosmetics.avatar||'default',border=cosmetics.border||'none',art=require('./shop').avatarArt(skin);
  return `<span class="avatar ${size} avatar-skin-${esc(skin)} avatar-border-${esc(border)}${art?' has-art':''}">${art}<span>${initials(u?.displayName||u?.username||'?')}</span></span>`;
}
// VIP players get a gold main username everywhere it is shown.
function vipClass(u){ return require('./shop').isVip(u)?' vip-name':''; }

function matchCard(db,m,user=null){
  const creatorIds=Array.isArray(m.creatorPlayerIds)&&m.creatorPlayerIds.length?m.creatorPlayerIds:(m.creatorId?[m.creatorId]:[]);
  const joinerIds=Array.isArray(m.joinerPlayerIds)&&m.joinerPlayerIds.length?m.joinerPlayerIds:(m.joinerId?[m.joinerId]:[]);
  const creators=creatorIds.map(id=>player(db,id)).filter(Boolean),joiners=joinerIds.map(id=>player(db,id)).filter(Boolean);
  const expected=m.mode==='2v2'?4:2,pot=(m.entryCents||0)*expected,prize=Math.floor(pot*(100-db.settings.platformFeePercent)/100),mine=user&&matchPlayerIds(m).includes(user.id);
  const marked=(uid)=>Boolean(user&&(db.playerMarkers||[]).some(x=>x.ownerUserId===user.id&&x.targetUserId===uid));
  const roster=(list,openLabel)=>list.length?list.map(x=>`<span>@${esc(x.username)}${marked(x.id)?' <em class="private-marker">★ MARKED</em>':''}</span>`).join('<small> + </small>'):`<span class="open-seat">${openLabel}</span>`;
  return `<a class="match-card" href="/matches/${esc(m.id)}"><div class="match-card-top"><span class="mode-badge">${esc(m.mode)}</span><span class="region-badge">${esc(m.region)}</span><span class="status ${esc(m.status)}">${esc(m.status.toUpperCase())}</span></div><div class="players-inline"><div>${creators.length?userAvatar(creators[0],'sm'):'<span class="avatar sm">?</span>'}<span>${roster(creators,'CREATOR')}</span></div><b>VS</b><div>${joiners.length?userAvatar(joiners[0],'sm'):'<span class="avatar sm">?</span>'}<span>${roster(joiners,m.mode==='2v2'?'OPEN TEAM':'OPEN SEAT')}</span></div></div><div class="match-card-bottom"><span><small>ENTRY / PLAYER</small><b>${money(m.entryCents)}</b></span><span><small>WINNING SIDE</small><b>${money(prize)}</b></span><span class="card-action">${mine?'Open':'View'} →</span></div></a>`;
}
function compactMatchRow(db,m,user=null){
  const creatorIds=Array.isArray(m?.creatorPlayerIds)&&m.creatorPlayerIds.length?m.creatorPlayerIds:(m?.creatorId?[m.creatorId]:[]);
  const joinerIds=Array.isArray(m?.joinerPlayerIds)&&m.joinerPlayerIds.length?m.joinerPlayerIds:(m?.joinerId?[m.joinerId]:[]);
  const ownCreator=user?creatorIds.includes(user.id):false;
  const opponentIds=user?(ownCreator?joinerIds:creatorIds):joinerIds;
  const opponents=opponentIds.map(id=>player(db,id)).filter(Boolean);
  const label=opponents.length?opponents.map(x=>'@'+esc(x.username)).join(' + '):'Waiting for opponent';
  const status=String(m?.status||'waiting');
  return `<a class="compact-match" href="/matches/${esc(m?.id||'')}"><span class="mode-box">${esc(m?.mode||'Match')}</span><span><b>${label==='Waiting for opponent'?label:'vs '+label}</b><small>${esc(m?.region||'—')} · ${money(m?.entryCents||0)} / player</small></span><span class="status ${esc(status)}">${esc(status.toUpperCase())}</span></a>`;
}

function leaderboardPlayerRows(db,metric='earned'){
  const eligible=db.users.filter(u=>!u.isAdmin&&!u.leaderboardHiddenAt&&!u.profileHiddenAt&&!u.bannedAt);
  if(metric==='rating'){
    const prog=require('./progression');
    const rows=eligible.filter(u=>Number(u.ratedMatches||0)>=prog.PLACEMENT_MATCHES).map(u=>({u,s:userStats(db,u.id),rating:prog.ratingOf(u),tier:prog.tierFor(u)})).sort((a,b)=>b.rating-a.rating||String(a.u.username).localeCompare(String(b.u.username)));
    return {rows,key:'rating'};
  }
  if(metric==='month'){
    // This calendar month (UTC): Token result from matches and wins. Resets on the 1st.
    const d=new Date(),start=Date.UTC(d.getUTCFullYear(),d.getUTCMonth(),1);
    const rows=eligible.map(u=>{
      let net=0,wins=0,losses=0;
      for(const e of db.ledger||[])if(e.userId===u.id&&e.matchId&&['match_lock','match_refund','match_prize'].includes(e.type)&&Date.parse(e.createdAt||0)>=start)net+=Number(e.amountCents||0);
      for(const m of db.matches||[]){if(m.status!=='settled'||Date.parse(m.settledAt||0)<start||!matchPlayerIds(m).includes(u.id))continue;const won=(m.winnerPlayerIds||[m.winnerId]).includes(u.id);if(won)wins++;else losses++}
      return {u,s:{...userStats(db,u.id),monthNetCents:net,monthWins:wins,monthLosses:losses}};
    }).filter(r=>r.s.monthWins+r.s.monthLosses>0).sort((a,b)=>b.s.monthNetCents-a.s.monthNetCents||b.s.monthWins-a.s.monthWins);
    return {rows,key:'monthNetCents'};
  }
  const rows=eligible.map(u=>({u,s:userStats(db,u.id)}));
  const key=metric==='wins'?'wins':metric==='profit'?'profitCents':'earnedCents';
  rows.sort((a,b)=>b.s[key]-a.s[key]||b.s.wins-a.s.wins||String(a.u.username).localeCompare(String(b.u.username)));
  return {rows,key};
}
function leaderboardTeamRows(db){
  const rows=(db.teams||[]).map(team=>{
    let earnedCents=0,wins=0,losses=0;
    for(const m of db.matches||[]){
      if(m.status!=='settled')continue;
      const creator=m.creatorTeamId===team.id,joiner=m.joinerTeamId===team.id;
      if(!creator&&!joiner)continue;
      const won=creator?m.winnerId===m.creatorId:m.winnerId===m.joinerId;
      if(won){wins++;earnedCents+=Number(m.prizeCents||0)}else losses++;
    }
    return {team,earnedCents,wins,losses};
  }).sort((a,b)=>b.earnedCents-a.earnedCents||b.wins-a.wins||String(a.team.name).localeCompare(String(b.team.name)));
  return rows;
}
function leaderboardRows(db,metric='earned'){
  if(metric==='teams'){
    const rows=leaderboardTeamRows(db);
    return rows.slice(0,10).map((r,i)=>`<div class="leader-row"><span class="rank-num ${i<3?'top':''}">${i+1}</span><span class="team-icon mini-team-icon">${initials(r.team.name)}</span><span class="leader-name"><b>${esc(r.team.name)}</b><small>${r.wins}W · ${r.losses}L</small></span><strong>${money(r.earnedCents)}</strong></div>`).join('')||`<div class="empty">No ranked teams yet.</div>`;
  }
  const {rows,key}=leaderboardPlayerRows(db,metric);
  return rows.slice(0,10).map((r,i)=>`<a class="leader-row" href="/players/${encodeURIComponent(r.u.username)}"><span class="rank-num ${i<3?'top':''}">${i+1}</span>${userAvatar(r.u,'sm')}<span class="leader-name"><b>@${esc(r.u.username)}</b><small>${r.s.wins}W · ${r.s.losses}L</small></span><strong>${metric==='wins'?r.s.wins:money(r.s[key])}</strong></a>`).join('') || `<div class="empty">No ranked players yet.</div>`;
}
function leaderboardPage(db,user,metric='earned'){
  const valid=['month','rating','earned','profit','wins','teams'].includes(metric)?metric:'month';
  const isTeams=valid==='teams';
  const playerData=isTeams?null:leaderboardPlayerRows(db,valid);
  const teamData=isTeams?leaderboardTeamRows(db):null;
  const rows=isTeams?teamData:playerData.rows;
  const signed=(c)=>(c>0?'+':c<0?'−':'')+money(Math.abs(c));
  const metricValue=(r)=>isTeams?money(r.earnedCents):valid==='rating'?String(r.rating):valid==='month'?signed(r.s.monthNetCents):valid==='wins'?String(r.s.wins):money(r.s[playerData.key]);
  const name=(r)=>isTeams?r.team.name:'@'+r.u.username;
  const sub=(r)=>isTeams?`${r.wins} wins`:valid==='rating'?`${r.tier.name} · ${r.s.wins}W ${r.s.losses}L`:valid==='month'?`${r.s.monthWins} wins · ${r.s.monthLosses} losses this month`:`${r.s.wins} wins · ${r.s.losses} losses`;
  const face=(r,size)=>isTeams?`<span class="team-icon ${size}">${initials(r.team.name)}</span>`:userAvatar(r.u,size);
  const href=(r)=>isTeams?'/teams':`/players/${encodeURIComponent(r.u.username)}`;
  const metricLabel=valid==='rating'?'RATING':valid==='month'?'THIS MONTH':valid==='wins'?'WINS':valid==='profit'?'PROFIT':valid==='teams'?'TEAM EARNED':'EARNED';
  const podiumOrder=rows.length?[rows[1]||null,rows[0],rows[2]||null]:[];
  const podiumRanks=[2,1,3];
  const podium=podiumOrder.length?`<section class="leader-podium">${podiumOrder.map((r,i)=>!r?`<div class="leader-podium-card place-${podiumRanks[i]} open-spot" aria-hidden="true"><div class="podium-crown"></div><div class="podium-avatar"><span class="avatar xl">?</span></div><span class="podium-rank">${podiumRanks[i]}</span><h3>Open spot</h3><small>Play to take it</small><div class="podium-block"></div></div>`:`<a class="leader-podium-card place-${podiumRanks[i]}" href="${href(r)}"><div class="podium-crown">${podiumRanks[i]===1?'♛':''}</div><div class="podium-avatar">${face(r,'xl')}</div><span class="podium-rank">${podiumRanks[i]}</span><h3 class="${vipClass(r.u)}">${esc(name(r))}</h3><small>${esc(sub(r))}</small><div class="podium-score"><span>${metricLabel}</span><strong>${esc(metricValue(r))}</strong></div><div class="podium-block"></div></a>`).join('')}</section>`:`<section class="panel empty-state"><b>${valid==='month'?'Nobody has finished a match this month yet.':valid==='rating'?'Nobody has finished placement yet.':'No leaderboard data yet.'}</b><span>${valid==='month'?'Be the first: finish a match to appear here.':'Play matches to climb.'}</span></section>`;
  const remaining=rows.slice(3,10);
  return layout({title:'Leaderboard',user,active:'leaderboard',body:`<main class="app-shell leaderboard-shell">
    <section class="leaderboard-hero-head"><div><div class="eyebrow">TOP PLAYERS</div><h1>Leaderboard</h1><p class="muted">${valid==='month'?'Best Token results from matches this month. Starts fresh on the 1st (UTC).':valid==='rating'?'Skill rating from every rated match. Play '+require('./progression').PLACEMENT_MATCHES+' matches to get ranked.':'The strongest records across settled TokenBlox competition.'}</p></div></section>
    <div class="leaderboard-tabs"><a class="${valid==='month'?'active':''}" href="/leaderboard?metric=month">This month</a><a class="${valid==='rating'?'active':''}" href="/leaderboard?metric=rating">Rating</a><a class="${valid==='earned'?'active':''}" href="/leaderboard?metric=earned">Most Earned</a><a class="${valid==='profit'?'active':''}" href="/leaderboard?metric=profit">Most Profit</a><a class="${valid==='wins'?'active':''}" href="/leaderboard?metric=wins">Most Wins</a><a class="${valid==='teams'?'active':''}" href="/leaderboard?metric=teams">Most Earned Teams</a></div>
    ${podium}
    <section class="leaderboard-list">${remaining.map((r,i)=>`<a class="leaderboard-rank-row" href="${href(r)}"><b class="leaderboard-place">${i+4}</b>${face(r,'sm')}<span><strong class="${vipClass(r.u)}">${esc(name(r))}</strong><small>${esc(sub(r))}</small></span><div><small>${metricLabel}</small><strong>${esc(metricValue(r))}</strong></div><em>Stats →</em></a>`).join('')||'<div class="panel empty">More ranked competitors will appear here.</div>'}</section>
  </main>`});
}

function createTeamPage(db,user,message=''){
  return layout({title:'Create Team',user,active:'teams',body:`<main class="app-shell narrow team-create-shell">
    <section class="page-head"><div><div class="eyebrow">2V2 TEAMS</div><h1>Create a 2-player team</h1><p class="muted">Your team is exactly you + one teammate. Either player can use the completed team for 2v2 matches.</p></div><a class="button secondary" href="/teams">← My teams</a></section>
    ${message?`<div class="error">${esc(message)}</div>`:''}
    <form class="panel form-panel stack team-create-panel" method="post" action="/teams/create">
      <label>Team name</label>
      <input name="name" minlength="2" maxlength="28" placeholder="Frontier Elite" required>
      <div class="team-create-note"><b>2 players maximum</b><span>You are player 1. After creating the team, invite exactly one teammate to fill the second slot.</span></div>
      <button class="primary big" type="submit">Create 2v2 team</button>
    </form>
  </main>`});
}

function teamsPage(db,user,flash=''){
  const teams=(db.teams||[]).filter(t=>(t.memberIds||[]).includes(user.id));
  const invites=(db.teamInvites||[]).filter(x=>x.invitedUserId===user.id&&x.status==='pending').map(x=>({invite:x,team:db.teams.find(t=>t.id===x.teamId)})).filter(x=>x.team&&(x.team.memberIds||[]).length<2);
  const card=(team)=>{
    const owner=player(db,team.ownerId);
    const members=(team.memberIds||[]).map(id=>player(db,id)).filter(Boolean);
    const owned=team.ownerId===user.id;
    const full=members.length===2;
    const overCapacity=members.length>2;
    const teammate=members.find(m=>m.id!==team.ownerId);
    const activity=(team.activity||[]).slice().reverse().slice(0,6);
    return `<article class="panel team-card team-card-2v2">
      <div class="team-card-head"><div class="team-icon">${initials(team.name)}</div><div><small>2V2 TEAM</small><h3>${esc(team.name)}</h3><p>${team.wins||0}W · ${team.losses||0}L · ${members.length}/2 players · ${esc(team.id)}</p></div><span class="team-owner-pill">Owner @${esc(owner?.username||'Unknown')}</span></div>
      ${overCapacity?`<div class="error team-capacity-warning"><b>Legacy team is over the new 2-player limit.</b><span>Remove extra members before using this team in 2v2 matches.</span></div>`:''}
      <div class="team-roster-2v2">
        <div class="team-slot filled">${owner?userAvatar(owner,'sm'):'<span class="avatar sm">?</span>'}<span><small>PLAYER 1 · OWNER</small><b>@${esc(owner?.username||'Unknown')}</b></span></div>
        <div class="team-slot ${teammate?'filled':'open'}">${teammate?userAvatar(teammate,'sm'):'<span class="team-open-plus">+</span>'}<span><small>PLAYER 2 · TEAMMATE</small><b>${teammate?'@'+esc(teammate.username):'Open teammate slot'}</b></span>${owned&&teammate?`<div class="team-member-controls"><form method="post" action="/teams/${esc(team.id)}/remove"><input type="hidden" name="memberId" value="${esc(teammate.id)}"><button class="ghost small" type="submit">Remove</button></form><form method="post" action="/teams/${esc(team.id)}/transfer" data-confirm="Transfer team ownership to @${esc(teammate.username)}?"><input type="hidden" name="memberId" value="${esc(teammate.id)}"><button class="ghost small" type="submit">Transfer Owner</button></form></div>`:''}</span></div>
      </div>
      ${owned&&!full&&!overCapacity?`<form class="team-invite-form" method="post" action="/teams/${esc(team.id)}/invite"><input name="username" placeholder="Invite your one teammate by @username" required><button class="secondary" type="submit">Invite teammate</button></form>`:full?'<div class="team-ready-strip"><span>✓</span><div><b>2/2 · Team ready</b><small>Either player can captain this roster in Create Match or Quick Match.</small></div></div>':''}
      ${activity.length?`<details class="team-activity"><summary>Recent team activity</summary><div>${activity.map(a=>`<span><b>${esc(a.text||a.type)}</b><small>${esc(fmtDate(a.createdAt))}</small></span>`).join('')}</div></details>`:''}
      <div class="team-footer-actions">${owned?`<form method="post" action="/teams/${esc(team.id)}/delete" data-confirm="Delete this team permanently?"><button class="danger-outline small" type="submit">Delete team</button></form>`:`<form method="post" action="/teams/${esc(team.id)}/leave" data-confirm="Leave this team?"><button class="danger-outline small" type="submit">Leave team</button></form>`}<button class="ghost small" type="button" data-copy-text="${esc(team.id)}">Copy Team ID</button></div>
    </article>`;
  };
  return layout({title:'Teams',user,active:'teams',flash,body:`<main class="app-shell"><section class="page-head"><div><div class="eyebrow">2V2 ROSTERS</div><h1>Your teams</h1><p class="muted">Each team is exactly two players: you and one teammate. No five-player squads, no extra roster slots.</p></div><a class="button primary" href="/teams/create">+ New 2v2 team</a></section>
    ${invites.length?`<section class="panel team-invites"><div class="panel-head"><h3>Team invites</h3><span>${invites.length} pending</span></div>${invites.map(({invite,team})=>`<div class="team-invite-row"><div><b>${esc(team.name)}</b><small>One teammate slot · invited ${fmtDate(invite.createdAt)} · expires ${fmtDate(invite.expiresAt)}</small></div><div class="result-actions"><form method="post" action="/teams/invites/${esc(invite.id)}/accept"><button class="primary small" type="submit">Accept</button></form><form method="post" action="/teams/invites/${esc(invite.id)}/decline"><button class="secondary small" type="submit">Decline</button></form></div></div>`).join('')}</section>`:''}
    <section class="team-grid">${teams.length?teams.map(card).join(''):`<section class="panel empty-state"><b>You do not have a 2v2 team yet.</b><span>Create one, then invite exactly one teammate.</span><a class="button primary small-btn" href="/teams/create">Create team</a></section>`}</section>
    <script>document.querySelectorAll('[data-copy-text]').forEach(b=>b.onclick=async()=>{await navigator.clipboard.writeText(b.dataset.copyText);b.textContent='Copied';setTimeout(()=>b.textContent='Copy Team ID',1200)})</script>
  </main>`});
}

function tournamentsPage(db,user,flash='',filters={}){
  const tab = filters.tab === 'past' ? 'past' : 'live';
  const region = String(filters.region || '').trim();
  const q = String(filters.q || '').trim().toLowerCase();
  const qs = (extra='') => `/tournaments?tab=${tab}${region?'&region='+encodeURIComponent(region):''}${q?'&q='+encodeURIComponent(q):''}${extra}`;
  let list = db.tournaments.slice().reverse();
  list = list.filter(t => tab === 'past' ? ['completed','cancelled'].includes(t.status) : !['completed','cancelled'].includes(t.status));
  if (region) list = list.filter(t => t.region === region);
  if (q) list = list.filter(t => (t.title||'').toLowerCase().includes(q) || (t.mode||'').toLowerCase().includes(q) || (t.region||'').toLowerCase().includes(q) || tournamentEngine.formatLabel(t.format).toLowerCase().includes(q));
  const regions = db.settings.regions;
  const regionPill = (r) => `<a class="trn-region-pill ${region===r?'active':''}" href="/tournaments?tab=${tab}${r?'&region='+r:''}${q?'&q='+encodeURIComponent(q):''}">${esc(r)}</a>`;
  return layout({title:'Tournaments',user,active:'tournaments',flash,body:`<main class="app-shell trn-lobby">
    <section class="tournament-feature">
      <div class="tournament-stack">${list.slice(0,3).map((t,i)=>{tournamentEngine.ensureTournament(t);return `<a class="tournament-mini-card mini-${i}" href="/tournaments/${esc(t.id)}"><div><span>${esc(t.mode||'1v1')}</span><b>${esc(t.title||'Tournament')}</b></div><small>${t.entrants.length}/${t.maxEntrants||'—'} ${t.mode==='2v2'?'teams':'players'}${t.startsAt&&['open','full','checkin'].includes(t.status)?' · starts '+localTime(t.startsAt,'short'):''}</small><div><em>FREE ENTRY</em><strong>🏆 ${money(t.prizeCents||0)} prize</strong></div></a>`}).join('')}</div>
      <div class="tournament-feature-copy"><span class="feature-pill">🏆 FREE-TO-ENTER TOURNAMENTS</span><h1>Free to Enter,<br>Win Tokens</h1><p>Join free-to-enter tournaments across multiple formats, climb the bracket, and compete for Token prizes.</p><ul><li>No entry fee — verified players can join</li><li>Bracket and leaderboard formats</li><li>Solo and team events supported</li></ul><a class="button tournament-cta" href="#tournament-list">Browse Tournaments</a></div>
    </section>
    <section class="trn-head" id="tournament-list">
      <div class="trn-head-titles"><div class="eyebrow">FREE EVENTS</div><h1>Tournaments</h1><p class="muted">Private events run separately from paid-entry match challenges.</p></div>
      <div class="trn-head-controls">
        <div class="trn-tabs">
          <a class="trn-tab ${tab==='live'?'active':''}" href="/tournaments?tab=live${region?'&region='+encodeURIComponent(region):''}${q?'&q='+encodeURIComponent(q):''}">Live Tournaments</a>
          <a class="trn-tab ${tab==='past'?'active':''}" href="/tournaments?tab=past${region?'&region='+encodeURIComponent(region):''}${q?'&q='+encodeURIComponent(q):''}">Past Tournaments</a>
        </div>
        <form class="trn-search" method="get" action="/tournaments">
          <input type="hidden" name="tab" value="${tab}">
          ${region?`<input type="hidden" name="region" value="${esc(region)}">`:''}
          <input name="q" value="${esc(filters.q||'')}" placeholder="Search tournaments" autocomplete="off">
          <button type="submit">Search</button>
        </form>
      </div>
    </section>
    <div class="trn-filters">
      <div class="trn-region-pills">
        <a class="trn-region-pill ${region===''?'active':''}" href="/tournaments?tab=${tab}${q?'&q='+encodeURIComponent(q):''}">All</a>
        ${regions.map(regionPill).join('')}
      </div>
      <span class="trn-count">${list.length} event${list.length===1?'':'s'}</span>
    </div>
    ${list.length?`<section class="trn-grid">${list.map(t=>tournamentCard(db,t,user)).join('')}</section>`:`<section class="panel empty-state"><b>No tournaments match these filters.</b><span>${tab==='past'?'No completed tournaments yet.':'The owner can create a free-entry tournament from the admin panel.'}</span></section>`}
  </main>`});
}
function tournamentCard(db,t,user){
  tournamentEngine.ensureTournament(t);
  const joined=t.entrants.some(entrant=>tournamentEngine.entrantPlayerIds(db,t,entrant.id).includes(user.id));
  const championName=t.championEntrantId?tournamentEngine.entrantName(db,t,t.championEntrantId):null;
  const registered=t.entrants.length, max=t.maxEntrants||t.maxPlayers||0;
  const progress=max?Math.round((registered/max)*100):0;
  const preStart=['open','full','checkin'].includes(t.status);
  const scheduled=preStart&&t.startsAt&&!t.scheduleMissedAt;
  const timeStat=scheduled?['STARTS',t.startsAt]:t.status==='running'&&t.startedAt?['STARTED',t.startedAt]:t.status==='completed'&&t.completedAt?['ENDED',t.completedAt]:['POSTED',t.createdAt];
  const runningLabel=t.format==='most_wins'?'Most Wins Live':t.format==='points_race'?'Points Race Live':t.format==='swiss'?'Swiss Live':t.format==='round_robin'?'Round Robin Live':t.format==='groups_bracket'?(t.phase==='groups'?'Groups Live':'Playoffs Live'):'Bracket Live';
  const statusLabel=t.status==='completed'?'Completed':t.status==='running'?runningLabel:t.status==='checkin'?'Check-in':t.status==='cancelled'?'Cancelled':registered>=max?'Registration Full':'Registration Open';
  const badgeClass=t.status==='completed'?'done':t.status==='running'?'open':t.status==='cancelled'?'full':'open';
  return `<article class="trn-card">
    <div class="trn-card-head"><h2 class="trn-card-title">${esc(t.title)}</h2><span class="trn-reg-badge ${badgeClass}">${esc(statusLabel)}</span></div>
    <p class="trn-card-sub">${esc(tournamentEngine.formatLabel(t.format))} · ${esc(t.mode)} · ${esc(t.region)}</p>
    <div class="trn-card-pills">
      <span class="trn-pill">${esc(t.region)}</span>
      <span class="trn-pill">${esc(t.mode)}</span>
      <span class="trn-pill">FT${Number(t.firstTo||5)}</span>
      
    </div>
    <div class="trn-card-stats">
      <div class="trn-stat"><small>${timeStat[0]}</small><b>${localTime(timeStat[1],'short')||'—'}</b></div>
      <div class="trn-stat"><small>PRIZE POOL</small><b>${tokenIcon('tiny')} ${money(t.prizeCents)}</b></div>
    </div>
    <div class="trn-progress">
      <div class="trn-progress-top"><span>${registered} of ${max} ${t.mode==='2v2'?'teams':'players'} registered</span><span>${progress}%</span></div>
      <div class="trn-progress-bar"><span style="width:${progress}%"></span></div>
    </div>
    <div class="trn-card-foot">
      <div class="trn-fee"><small>ENTRY FEE</small><b class="trn-free">FREE</b></div>
      <div class="trn-prize"><small>${t.status==='completed'?'CHAMPION':scheduled?'STARTS IN':'FORMAT'}</small><b>${t.status==='completed'?esc(championName||'Complete'):scheduled?countdown(t.startsAt):esc(tournamentEngine.formatLabel(t.format))}</b></div>
    </div>
    <a class="trn-cta" href="/tournaments/${esc(t.id)}">${joined?'Open my tournament':'View tournament'}</a>
  </article>`;
}

function tournamentDetailPage(db,user,t,flash=''){
  tournamentEngine.ensureTournament(t);
  const entrant=t.entrants.find(item=>tournamentEngine.entrantPlayerIds(db,t,item.id).includes(user.id))||null;
  const ownedTeams=(db.teams||[]).filter(team=>team.ownerId===user.id&&(team.memberIds||[]).length===2);
  const max=t.maxEntrants||t.maxPlayers||0;
  const lossLimit=tournamentEngine.lossLimit(t);
  const active=tournamentEngine.activeEntrants(t);
  const championName=t.championEntrantId?tournamentEngine.entrantName(db,t,t.championEntrantId):null;
  const ladder=tournamentEngine.isLadderFormat(t);
  const elimination=tournamentEngine.isEliminationFormat(t);
  const standings=tournamentEngine.standings(db,t);
  const entrantPlayers=entrant?tournamentEngine.entrantPlayerIds(db,t,entrant.id):[];
  const queued=entrant&&(t.ladderQueue||[]).includes(entrant.id);
  const activeTournamentMatch=entrant?(db.matches||[]).find(m=>m.tournamentId===t.id&&!['settled','cancelled','no_contest'].includes(String(m.status))&&matchPlayerIds(m).some(uid=>entrantPlayers.includes(uid))):null;
  const formatHint=t.format==='single_elimination'?'One loss eliminates you.'
    :t.format==='double_elimination'?'First loss moves you to the elimination side. The second loss eliminates you.'
    :t.format==='round_robin'?'Every entrant plays the full scheduled field. Final placement comes from the standings.'
    :t.format==='swiss'?Number(t.swissRounds||3)+' Swiss rounds. Players are paired against similar records while repeats are avoided when possible.'
    :t.format==='most_wins'?'Play as many eligible matches as possible. Most wins takes first place.'
    :t.format==='points_race'?Number(t.pointsPerWin||0)+' points per win · '+Number(t.pointsPerLoss||0)+' per loss. Highest points wins.'
    :'Group stage first, then the best entrants advance to a knockout bracket.';

  const recordFor=(item)=>{
    if(t.format==='groups_bracket'&&t.phase==='groups') return {wins:Number(item.groupWins||0),losses:Number(item.groupLosses||0),points:Number(item.groupPoints||0),played:Number(item.groupWins||0)+Number(item.groupLosses||0)};
    return {wins:Number(item.wins||0),losses:Number(item.losses||0),points:Number(item.points||0),played:Number(item.matchesPlayed||Number(item.wins||0)+Number(item.losses||0))};
  };
  const entrantCard=(item)=>{
    const name=tournamentEngine.entrantName(db,t,item.id);
    const ids=tournamentEngine.entrantPlayerIds(db,t,item.id);
    const players=ids.map(uid=>player(db,uid)).filter(Boolean);
    const rec=recordFor(item);
    const recordText=elimination?rec.wins+'W · '+rec.losses+'/'+(lossLimit||1)+' losses':t.format==='most_wins'?rec.wins+'W · '+rec.losses+'L':rec.points+' pts · '+rec.wins+'W '+rec.losses+'L';
    const preStart=user.isAdmin&&['open','full','checkin'].includes(t.status);
    const preStartControls=preStart?`<details class="tournament-entrant-admin"><summary>Manage</summary><div>
      ${t.seeding==='manual'?`<form method="post" action="/admin/tournaments/${esc(t.id)}/entrants/${encodeURIComponent(item.id)}/seed"><input type="number" min="1" max="128" name="seed" value="${item.seed||item.registrationIndex+1}" required><button class="secondary small" type="submit">Set seed</button></form>`:''}
      <form method="post" action="/admin/tournaments/${esc(t.id)}/entrants/${encodeURIComponent(item.id)}/remove" data-confirm="Remove this entrant before the tournament starts?"><input name="reason" minlength="5" maxlength="300" placeholder="Removal reason" required><button class="danger-outline small" type="submit">Remove entrant</button></form>
    </div></details>`:'';
    const dq=user.isAdmin&&t.status==='running'&&!['champion','disqualified','withdrawn','no_show'].includes(String(item.status))?`<details class="tournament-dq"><summary>DQ</summary><form method="post" action="/admin/tournaments/${esc(t.id)}/entrants/${encodeURIComponent(item.id)}/disqualify"><input name="reason" minlength="5" maxlength="300" placeholder="Required reason" required><button class="danger-outline small" type="submit">Disqualify</button></form></details>`:'';
    return `<article class="tournament-entrant ${item.status==='champion'?'champion':''} ${['eliminated','no_show','disqualified'].includes(item.status)?'eliminated':''}">
      <span class="tournament-seed">${item.seed?'#'+item.seed:'—'}</span>
      <div class="tournament-entrant-main"><b>${esc(name)}</b><small>${item.type==='team'?players.map(p=>'@'+p.username).join(' + '):'@'+esc(players[0]?.username||name)}${item.groupId?' · '+esc((t.groups||[]).find(g=>g.id===item.groupId)?.label||item.groupId):''}</small></div>
      <div class="tournament-entrant-record"><strong>${esc(recordText)}</strong><span>${rec.played} played</span></div>
      <em>${esc(String(item.status||'registered').replaceAll('_',' '))}</em>${preStartControls}${dq}
    </article>`;
  };

  const matchCard=(stage,node)=>{
    const a=node.entrantAId?tournamentEngine.entrantName(db,t,node.entrantAId):'TBD';
    const b=node.entrantBId?tournamentEngine.entrantName(db,t,node.entrantBId):'BYE';
    const winner=node.winnerEntrantId?tournamentEngine.entrantName(db,t,node.winnerEntrantId):null;
    const unresolved=!node.winnerEntrantId&&node.entrantAId&&node.entrantBId;
    const adminForm=user.isAdmin&&unresolved?`<form class="tournament-force-result" method="post" action="/admin/tournaments/${esc(t.id)}/bracket/${esc(node.id)}/winner"><select name="winnerEntrantId" required><option value="">Staff winner / forfeit</option><option value="${esc(node.entrantAId)}">${esc(a)}</option><option value="${esc(node.entrantBId)}">${esc(b)}</option></select><input name="reason" minlength="5" maxlength="300" placeholder="Required staff reason" required><button class="danger-outline small" type="submit">Record result</button></form>`:'';
    const stageType=stage.kind==='group'?(t.groups||[]).find(g=>g.id===node.groupId)?.label||'GROUP':stage.kind==='swiss'?'SWISS':stage.kind==='round_robin'?'ROUND ROBIN':node.lossGroup==='final'?'CROSS-BRACKET FINAL':node.lossGroup===1?'1-LOSS SIDE':node.lossGroup===0&&t.format==='double_elimination'?'UNBEATEN SIDE':'BRACKET';
    return `<article class="bracket-match ${esc(node.status)}"><div class="bracket-match-meta"><span>${esc(stageType)}</span><em>${esc(String(node.status||'pending').toUpperCase())}</em></div><div class="bracket-slot ${winner&&winner===a?'winner':''}"><b>${esc(a)}</b><span>${node.winnerEntrantId===node.entrantAId?'WINNER':''}</span></div><div class="bracket-slot ${winner&&winner===b?'winner':''}"><b>${esc(b)}</b><span>${node.winnerEntrantId===node.entrantBId?'WINNER':''}</span></div><div class="bracket-match-actions">${node.matchId?`<a href="/matches/${esc(node.matchId)}">Open match →</a>`:node.status==='bye'?'<span>Automatic bye</span>':node.issue?`<span class="danger-text">${esc(node.issue)}</span>`:'<span>Waiting</span>'}</div>${adminForm}</article>`;
  };

  const roundBoard=t.bracketStages.length?`<div class="tournament-bracket-scroll"><div class="tournament-bracket">${t.bracketStages.map(stage=>`<section class="bracket-stage"><header><span>${esc(String(stage.kind||'elimination').replaceAll('_',' ').toUpperCase())}</span><h3>${esc(stage.label)}</h3><small>${stage.completedAt?'Complete':'In progress'}</small></header><div class="bracket-stage-matches">${stage.matches.map(node=>matchCard(stage,node)).join('')}</div></section>`).join('')}</div></div>`:`<section class="panel empty-state"><b>Competition has not generated matches yet.</b><span>Matches appear automatically when staff starts the tournament.</span></section>`;
  const standingsTable=(rows,label='Standings')=>`<section class="panel tournament-standings"><div class="panel-head"><div><small class="eyebrow">LIVE TABLE</small><h3>${esc(label)}</h3></div></div><div class="tournament-standing-list">${rows.map(row=>`<div class="tournament-standing-row"><b>#${row.rank}</b><span><strong>${esc(row.name)}</strong><small>${row.played} played</small></span><span>${row.wins}W</span><span>${row.losses}L</span><strong>${row.points} pts</strong></div>`).join('')||'<div class="empty">No results yet.</div>'}</div></section>`;
  const groupsBoard=t.format==='groups_bracket'&&t.phase==='groups'?`<div class="tournament-groups-grid">${(t.groups||[]).map(group=>standingsTable(tournamentEngine.standings(db,t,{groupId:group.id}),group.label)).join('')}</div>`:'';
  const ladderMatches=(t.ladderMatches||[]).slice().reverse().slice(0,12);
  const ladderBoard=ladder?`<section class="tournament-ladder-grid">${standingsTable(standings,t.format==='most_wins'?'Most Wins standings':'Points Race standings')}<section class="panel"><div class="panel-head"><div><small class="eyebrow">RECENT</small><h3>Open-format matches</h3></div><span>${(t.ladderMatches||[]).length} created</span></div><div class="tournament-ladder-matches">${ladderMatches.map(node=>{const a=tournamentEngine.entrantName(db,t,node.entrantAId),b=tournamentEngine.entrantName(db,t,node.entrantBId);return `<a href="${node.matchId?'/matches/'+esc(node.matchId):'#'}"><span>${esc(a)} vs ${esc(b)}</span><strong>${node.winnerEntrantId?'Winner: '+esc(tournamentEngine.entrantName(db,t,node.winnerEntrantId)):esc(String(node.status||'active'))}</strong></a>`}).join('')||'<div class="empty">No ladder matches yet.</div>'}</div></section></section>`:'';

  const preStart=['open','full','checkin'].includes(t.status);
  const withdrawControl=entrant&&preStart?`<form class="tournament-withdraw" method="post" action="/tournaments/${esc(t.id)}/withdraw" data-confirm="${t.mode==='2v2'?'Withdraw your team from this tournament? Your teammate will be notified and the slot opens for someone else.':'Leave this tournament? Your slot opens for someone else.'}" data-confirm-tone="danger"><button class="ghost small" type="submit">${t.mode==='2v2'?'Withdraw team':'Leave tournament'}</button></form>`:'';
  const scheduleLine=preStart
    ?(t.startsAt
      ?(t.scheduleMissedAt
        ?`<div class="tournament-schedule warn"><b>Did not start on time</b><span>Scheduled for ${localTime(t.startsAt)}. ${esc(t.scheduleIssue||'')} Staff will start, reschedule or cancel it.</span></div>`
        :`<div class="tournament-schedule"><b>Starts ${localTime(t.startsAt)}</b><span>in ${countdown(t.startsAt)}${t.checkInRequired&&t.status!=='checkin'?` · check-in opens ${Number(t.checkInLeadMinutes||15)} min before`:''}${t.status==='checkin'?' · check-in is open now':''}</span></div>`)
      :`<div class="tournament-schedule muted"><b>No fixed start time</b><span>Staff will start it manually${t.checkInRequired?' after check-in':''}.</span></div>`)
    :t.startedAt?`<div class="tournament-schedule muted"><b>Started ${localTime(t.startedAt)}</b>${t.completedAt?`<span>Ended ${localTime(t.completedAt)}</span>`:''}</div>`:'';

  let playerAction='';
  if(['open','full'].includes(t.status)&&!entrant){
    if(t.mode==='2v2'){
      playerAction=ownedTeams.length?`<form class="tournament-join-box" method="post" action="/tournaments/${esc(t.id)}/join"><div><small>REGISTER YOUR 2V2 TEAM</small><b>Owner + exactly one teammate</b></div><select name="teamId" required><option value="">Choose team</option>${ownedTeams.map(team=>`<option value="${esc(team.id)}">${esc(team.name)} · 2/2</option>`).join('')}</select><button class="primary" type="submit">Register team</button></form>`:`<div class="tournament-join-box"><div><small>2V2 TEAM REQUIRED</small><b>Create a full 2-player team first.</b></div><a class="button secondary" href="/teams">Manage teams</a></div>`;
    }else playerAction=`<form class="tournament-join-box" method="post" action="/tournaments/${esc(t.id)}/join"><div><small>FREE REGISTRATION</small><b>Claim one of the remaining slots.</b></div><button class="primary" type="submit">Register now</button></form>`;
  }else if(entrant&&t.status==='checkin'){
    const checked=entrant.checkedInUserIds.includes(user.id);
    playerAction=checked?`<div class="tournament-join-box success"><div><small>CHECK-IN</small><b>You are checked in${entrant.checkedInAt?' · roster complete':' · waiting for teammate'}.</b></div>${withdrawControl}</div>`:`<div class="tournament-join-box"><div><small>CHECK-IN OPEN</small><b>Confirm that you are here and ready to play.</b>${t.startsAt&&!t.scheduleMissedAt?`<span>Players who are not checked in at ${localTime(t.startsAt,'time')} lose their slot.</span>`:''}</div><div class="tournament-join-actions"><form method="post" action="/tournaments/${esc(t.id)}/check-in"><button class="primary" type="submit">Check in</button></form>${withdrawControl}</div></div>`;
  }else if(entrant&&t.status==='running'&&ladder&&t.pausedAt){
    playerAction=`<div class="tournament-join-box"><div><small>TOURNAMENT PAUSED</small><b>Staff paused open matchmaking.</b><span>Your standings are saved and search will return when the tournament resumes.</span></div></div>`;
  }else if(entrant&&t.status==='running'&&ladder){
    playerAction=activeTournamentMatch?`<div class="tournament-join-box success"><div><small>YOUR OPEN MATCH</small><b>An opponent has been found.</b></div><a class="button primary" href="/matches/${esc(activeTournamentMatch.id)}">Open match</a></div>`:queued?`<form class="tournament-join-box" method="post" action="/tournaments/${esc(t.id)}/leave-queue"><div><small>SEARCHING</small><b>Waiting for an eligible opponent.</b><span>Repeat-opponent limits and cooldowns are enforced automatically.</span></div><button class="danger-outline" type="submit">Cancel search</button></form>`:`<form class="tournament-join-box" method="post" action="/tournaments/${esc(t.id)}/queue"><div><small>${t.format==='most_wins'?'MOST WINS':'POINTS RACE'}</small><b>Find your next tournament match.</b><span>${Number(t.maxOpponentRepeats||2)} max scored match${Number(t.maxOpponentRepeats||2)===1?'':'es'} per opponent · ${Number(t.repeatCooldownMinutes||0)}m repeat cooldown.</span></div><button class="primary" type="submit">Find opponent</button></form>`;
  }else if(entrant&&preStart){
    playerAction=`<div class="tournament-join-box success"><div><small>YOU ARE REGISTERED</small><b>${t.mode==='2v2'?esc(tournamentEngine.entrantName(db,t,entrant.id))+' holds a slot.':'Your slot is saved.'}</b><span>${t.checkInRequired?'Check-in opens before the start. You will get a notification.':'You will get a notification when it starts.'}</span></div>${withdrawControl}</div>`;
  }else if(entrant){
    const rec=recordFor(entrant);
    playerAction=`<div class="tournament-join-box success"><div><small>YOUR STATUS</small><b>${esc(String(entrant.status||'registered').replaceAll('_',' '))} · ${rec.wins}W / ${rec.losses}L${!elimination?' · '+rec.points+' pts':''}</b></div></div>`;
  }else if(t.status==='checkin'){
    playerAction=`<div class="tournament-join-box"><div><small>REGISTRATION CLOSED</small><b>Check-in is underway for registered players.</b></div></div>`;
  }

  const canManualFinalize=['round_robin','swiss','most_wins','points_race'].includes(t.format)&&t.status==='running';
  const adminControls=user.isAdmin?`<section class="panel tournament-admin-controls"><div class="panel-head"><div><small class="eyebrow">ADMIN</small><h3>Tournament controls</h3></div><span>${t.scheduleMissedAt&&preStart?'Missed its start time · choose what happens next':t.needsAdmin?'Competition needs staff attention':t.pausedAt?'PAUSED':''}</span></div>${preStart?`<div class="tournament-schedule-admin"><form class="tournament-schedule-form" method="post" action="/admin/tournaments/${esc(t.id)}/schedule"><label><span>Start time · your local time</span><input type="datetime-local" name="startsAtLocal" data-iso-target="startsAt" data-min-now${t.startsAt?` data-initial="${esc(t.startsAt)}"`:''} required></label><input type="hidden" name="startsAt"><input type="hidden" name="startsAtTz">${t.checkInRequired?`<label><span>Check-in opens</span><select name="checkInLeadMinutes">${[10,15,30,60].map(n=>`<option value="${n}" ${Number(t.checkInLeadMinutes||15)===n?'selected':''}>${n===60?'1 hour':n+' min'} before</option>`).join('')}</select></label>`:''}<button class="secondary" type="submit">${t.startsAt?'Save new start time':'Set start time'}</button></form>${t.startsAt?`<form method="post" action="/admin/tournaments/${esc(t.id)}/schedule" data-confirm="Remove the scheduled start? The tournament will only start when staff press Start."><input type="hidden" name="clear" value="1"><button class="ghost" type="submit">Remove start time</button></form>`:''}</div>`:''}<div class="tournament-admin-actions">${t.status==='checkin'?`<form method="post" action="/admin/tournaments/${esc(t.id)}/reopen-registration" data-confirm="Reopen registration? Current check-ins will reset."><button class="secondary" type="submit">Reopen registration</button></form>`:''}${['open','full'].includes(t.status)&&t.checkInRequired?`<form method="post" action="/admin/tournaments/${esc(t.id)}/open-checkin"><button class="secondary" type="submit">Open check-in</button></form>`:''}${['open','full','checkin'].includes(t.status)?`<form method="post" action="/admin/tournaments/${esc(t.id)}/start" data-confirm="Start this tournament now? Registration will close."><button class="primary" type="submit">Start tournament</button></form>`:''}${t.status==='running'&&!t.pausedAt?`<form method="post" action="/admin/tournaments/${esc(t.id)}/pause"><button class="secondary" type="submit">Pause</button></form>`:''}${t.status==='running'&&t.pausedAt?`<form method="post" action="/admin/tournaments/${esc(t.id)}/resume"><button class="primary" type="submit">Resume</button></form>`:''}${canManualFinalize?`<form class="tournament-finalize-form" method="post" action="/admin/tournaments/${esc(t.id)}/finalize" data-confirm="Finalize using the current standings?"><input name="reason" minlength="5" maxlength="300" placeholder="Finalization reason" required><button class="secondary" type="submit">Finalize standings</button></form>`:''}${!['completed','cancelled'].includes(t.status)?`<form class="tournament-cancel-form" method="post" action="/admin/tournaments/${esc(t.id)}/cancel" data-confirm="Cancel this tournament?"><input name="reason" minlength="5" maxlength="300" placeholder="Cancellation reason" required><button class="danger-outline" type="submit">Cancel tournament</button></form>`:''}</div></section>`:'';

  const phaseLabel=t.pausedAt?'PAUSED':t.format==='groups_bracket'?(t.phase==='groups'?'GROUP STAGE':'KNOCKOUT BRACKET'):ladder?'OPEN MATCH WINDOW':t.format==='swiss'?'SWISS ROUNDS':t.format==='round_robin'?'ROUND ROBIN':'BRACKET';
  const endLabel=t.endsAt?` · Ends ${localTime(t.endsAt)}`:'';
  return layout({title:t.title,user,active:'tournaments',flash,body:`<main class="app-shell tournament-detail-shell"><section class="tournament-detail-hero"><div><div class="eyebrow">${esc(tournamentEngine.formatLabel(t.format))}</div><h1>${esc(t.title)}</h1><p>${esc(t.mode)} · ${esc(t.region)} · First to ${Number(t.firstTo||5)}</p><div class="trn-card-pills"><span class="trn-pill">${esc(String(t.status).toUpperCase())}</span><span class="trn-pill">${esc(phaseLabel)}</span><span class="trn-pill">${esc(String(t.seeding).toUpperCase())} SEEDING</span><span class="trn-pill">${t.checkInRequired?'CHECK-IN REQUIRED':'NO CHECK-IN'}</span></div><p class="tournament-format-hint">${esc(formatHint)}${endLabel}</p>${scheduleLine}</div><div class="tournament-detail-prize"><small>PRIZE</small><strong>${tokenIcon('small')} ${money(t.prizeCents||0)}</strong><span>${championName?'Champion: '+esc(championName):preStart?t.entrants.length+' registered':active.length+' active entrant'+(active.length===1?'':'s')}</span></div></section>${playerAction}${adminControls}${groupsBoard}${ladderBoard}${!ladder?`<section class="tournament-detail-grid"><div class="tournament-main-column"><div class="section-title compact"><div><div class="eyebrow">${esc(phaseLabel)}</div><h2>${t.format==='groups_bracket'&&t.phase==='groups'?'Scheduled group matches':t.format==='swiss'?'Swiss pairings':t.format==='round_robin'?'Round schedule':'Live bracket'}</h2></div><span class="muted">${esc(formatHint)}</span></div>${roundBoard}${!elimination&&t.format!=='groups_bracket'?standingsTable(standings):''}</div><aside class="tournament-roster-panel panel"><div class="panel-head"><div><small class="eyebrow">ENTRANTS</small><h3>${t.entrants.length}/${max} registered</h3></div></div><div class="tournament-entrant-list">${t.entrants.length?t.entrants.slice().sort((a,b)=>(a.seed||999)-(b.seed||999)||a.registrationIndex-b.registrationIndex).map(entrantCard).join(''):'<div class="empty">No entrants yet.</div>'}</div></aside></section>`:`<section class="panel tournament-roster-panel"><div class="panel-head"><div><small class="eyebrow">ENTRANTS</small><h3>${t.entrants.length}/${max} registered</h3></div></div><div class="tournament-entrant-list">${t.entrants.length?t.entrants.slice().sort((a,b)=>(a.seed||999)-(b.seed||999)||a.registrationIndex-b.registrationIndex).map(entrantCard).join(''):'<div class="empty">No entrants yet.</div>'}</div></section>`}</main>`});
}

function supportPage(db,user,message='',selectedMatchId='',selectedPlayer='',topic=''){
  const categories=[
    ['not_marking','Opponent Not Marking','Opponent is not confirming the correct match result.',true],
    ['cheating','Opponent Cheating','Report suspected cheating, exploits, macros or unfair assistance.',true],
    ['rules','Settings / Rule Issue','A disagreement about match settings or platform rules.',true],
    ['bugs','Bug Report','Something on the site or match flow is not working correctly.',false],
    ['payment','Payment / Withdrawal','Questions about payment or withdrawal features. Real-money payments are disabled in this build.',false],
    ['match_issue','Match Issue','Another issue tied to a specific TokenBlox match.',true],
    ['tournament','Tournament Issue','Questions or problems involving a tournament.',false],
    ['account','Account Issue','Login, profile, access or account-related problems.',false],
    ['general','General Support','Anything that does not fit another category.',false]
  ];
  const selected=selectedMatchId&&db.matches.find(m=>m.id===selectedMatchId)?selectedMatchId:'';
  const reportPlayer=String(selectedPlayer||'').trim().replace(/^@/,'').slice(0,20);
  const open=(db.supportRequests||[]).filter(r=>r.userId===user.id&&['open','escalated'].includes(String(r.status||'open'))).slice().reverse().slice(0,5);
  const ok=String(message||'').startsWith('Support request ');
  return layout({title:'Support',user,active:'support',body:`<main class="app-shell">
    <section class="page-head support-head"><div><div class="eyebrow">PLAYER SUPPORT</div><h1>How can we help?</h1><p class="muted">Choose the issue type and include the match link when the problem is tied to a match.</p></div></section>
    ${message?`<div class="${ok?'success':'error'}">${esc(message)}</div>`:''}
    <form method="post" action="/support" class="support-layout" data-confirm="Are you sure you want to open this support ticket? Please review the category, match link, evidence, and details before submitting.">
      <section class="panel support-form-panel">
        <div class="panel-head"><div><small class="eyebrow">STEP 1</small><h3>Select a category</h3></div></div>
        <div class="support-category-grid">
          ${categories.map(([value,label,description,requiresMatch],i)=>`<label class="support-category"><input type="radio" name="category" value="${value}" data-match-required="${requiresMatch?'1':'0'}" ${selected?(value==='match_issue'?'checked':''):topic==='username'?(value==='account'?'checked':''):reportPlayer?(value==='general'?'checked':''):(i===0?'checked':'')}><span><b>${esc(label)}</b><small>${esc(description)}</small>${requiresMatch?'<em>Match link required</em>':''}</span></label>`).join('')}
        </div>
        <div class="support-fields">
          <label>TokenBlox match link <span class="field-note" id="matchRequirement">Required for this category</span></label>
          <div class="support-link-row"><input id="supportMatchLink" name="matchLink" value="${selected?`/matches/${esc(selected)}`:''}" placeholder="https://privatefrontier.gg/matches/mat_..."><button type="button" class="secondary" id="useCurrentMatch" ${selected?'':'disabled'}>Use selected match</button></div>
          <label>Streamable evidence <span class="field-note">Optional</span></label>
          <input name="evidenceUrl" placeholder="https://streamable.com/your-video">
          <label>Explain the issue</label>
          <textarea name="details" minlength="8" maxlength="3500" rows="7" placeholder="Tell staff what happened, what you expected, and anything they should check." required>${topic==='username'?'Username change request. Current username: @'+esc(user.username)+'\nNew username I would like: ':reportPlayer?'Player: @'+esc(reportPlayer)+'\n':''}</textarea>
          <button class="primary big" type="submit">Submit support request</button>
        </div>
      </section>
      <aside class="support-sidebar">
        <div class="summary-card"><small>MATCH SUPPORT</small><strong>Use the exact match link</strong><p>Open the match page, press Copy Link, and paste it here. This lets staff inspect the correct match immediately.</p></div>
        <div class="summary-card"><small>EVIDENCE</small><strong>Use Streamable</strong><p>Video evidence must use a Streamable link so staff can open the same clip from Discord or the website.</p></div>
        <div class="summary-card"><small>OPEN REQUESTS</small><strong>${open.length}</strong><p>You can have up to 5 open website support requests at once.</p></div>
      </aside>
    </form>
    <section class="panel support-history"><div class="panel-head"><h3>Your open requests</h3><span>Latest 5</span></div>${open.length?open.map(r=>`<a class="support-history-row" href="/support/${esc(r.id)}"><div><b>${esc(r.categoryLabel||r.category)}</b><small>${esc(r.id)} · ${fmtDate(r.createdAt)}</small></div><span class="status ${esc(r.status)}">${esc(r.status.toUpperCase())}</span><span class="support-chat-link">${(r.discordChannelId||r.discordThreadId)?'Discord synced':'Waiting for Discord'} · Open chat →</span></a>`).join(''):'<div class="empty">No open support requests.</div>'}</section>
    <script>
      (() => {
        const radios=[...document.querySelectorAll('[data-match-required]')];
        const input=document.getElementById('supportMatchLink');
        const note=document.getElementById('matchRequirement');
        const selected='${esc(selected)}';
        const sync=()=>{
          const active=radios.find(r=>r.checked);
          const required=active?.dataset.matchRequired==='1';
          input.required=required;
          note.textContent=required?'Required for this category':'Optional for this category';
        };
        radios.forEach(r=>r.addEventListener('change',sync));
        sync();
        document.getElementById('useCurrentMatch')?.addEventListener('click',()=>{
          if(selected) input.value=location.origin+'/matches/'+selected;
        });
      })();
    </script>
  </main>`});
}


// Rules page: general match rules, each game's rules, then how the platform works.
// Readable without signing in (it is linked from every footer).
// The game rules + General rules tabs shown in match rooms and on tournament pages.
function rulesTabs(db,gameId,{title='Rules',more=true}={}){
  const matchRules=require('./rules');
  const list=(items)=>`<ol class="rule-list">${items.map(r=>`<li>${esc(r)}</li>`).join('')}</ol>`;
  const gName=require('./store').gameName(db,gameId);
  return `<div class="rules-tabs" data-tabset><div class="rules-tabs-head">${title?`<h3>${esc(title)}</h3>`:''}<div class="pill-tabs" role="tablist"><button type="button" class="active" data-tab="game" role="tab" aria-selected="true">${esc(gName)}</button><button type="button" data-tab="general" role="tab" aria-selected="false">General</button></div></div><div data-tab-panel="game">${list(matchRules.gameRules(db,gameId))}</div><div data-tab-panel="general" hidden>${list(matchRules.generalRules(db))}</div>${more?'<a class="rules-tabs-more" href="/rules">See all rules →</a>':''}</div>`;
}
function rulesPage(db,user){
  const matchRules=require('./rules');
  const list=(items)=>`<ol class="rule-list">${items.map(r=>`<li>${esc(r)}</li>`).join('')}</ol>`;
  const games=enabledGames(db);
  const platform=[
    ['Ready and results','Every player must press Ready before play begins. Captains report the result. Matching reports settle automatically; conflicting reports open a 3-minute evidence window.'],
    ['Locked Tokens','Your entry is locked when you create or join a match, and stays locked until the match is settled, cancelled or refunded. Matches nobody joins expire and refund automatically.'],
    ['Disputes and staff','Use "Call staff" inside the match. Staff join the match chat, review the evidence and decide. Staff decisions are final.'],
    ['Fair play','Cheating, collusion, using more than one account, account sharing, false reports and exploiting bugs lead to warnings, restrictions, reversed results or a ban.'],
    ['Access','You must be 18 or older and a verified member of the TokenBlox Discord server.'],
    ['Tokens','Tokens and items are for use on TokenBlox only. They have no cash value and are non-refundable. See the Terms of Service.']
  ];
  const tabs=[['/terms','Terms of Service'],['/privacy','Privacy Policy'],['/rules','Rules']].map(([h,l])=>`<a class="${h==='/rules'?'active':''}" href="${h}"${h==='/rules'?' aria-current="page"':''}>${l}</a>`).join('');
  return layout({title:'Rules',user,active:'',body:`<main class="${user?'app-shell':'access-shell legal-guest'} legal-shell rules-shell">
    <header class="legal-head"><div class="eyebrow">RULES</div><h1>Match rules</h1><p class="muted">These rules apply to every match and tournament. They are also shown inside each match.</p><nav class="legal-tabs" aria-label="Legal pages">${tabs}</nav></header>
    <div class="rules-columns">
      <section class="panel rules-card"><div class="panel-head"><h3>General rules</h3><span>Every game</span></div>${list(matchRules.generalRules(db))}</section>
      ${games.map(g=>`<section class="panel rules-card"><div class="panel-head"><h3>${esc(g.name)} rules</h3><span>${esc(g.platform||'Roblox')}</span></div>${list(matchRules.gameRules(db,g.id))}</section>`).join('')}
    </div>
    <section class="panel rules-card"><div class="panel-head"><h3>How TokenBlox works</h3></div><div class="rules-list">${platform.map(([t,b],i)=>`<article><b>${String(i+1).padStart(2,'0')}</b><div><h3>${esc(t)}</h3><p>${esc(b)}</p></div></article>`).join('')}</div></section>
  </main>`}); }

function tournamentAdminSection(db){
  const formats=[
    ['single_elimination','Single Elimination'],
    ['double_elimination','Double Elimination'],
    ['round_robin','Round Robin'],
    ['swiss','Swiss'],
    ['most_wins','Most Wins · unlimited matches'],
    ['points_race','Points Race · unlimited matches'],
    ['groups_bracket','Groups → Bracket']
  ];
  const templates=(db.tournamentTemplates||[]).slice().reverse();
  return `<section class="panel tournament-admin-builder" id="tournaments"><div class="panel-head"><div><h3>Tournament creator</h3><span>Piece 5B · brackets, leagues, Swiss, open ladders, groups and staff controls</span></div><a class="button secondary small" href="/tournaments">Open tournaments</a></div>
    <div class="tournament-format-guide">
      <button type="button" data-trn-preset="single_elimination">1-loss bracket</button>
      <button type="button" data-trn-preset="double_elimination">2-loss bracket</button>
      <button type="button" data-trn-preset="most_wins">Most wins</button>
      <button type="button" data-trn-preset="groups_bracket">Groups + playoffs</button>
    </div>
    ${templates.length?`<div class="tournament-template-library"><div class="tournament-template-head"><div><small class="eyebrow">SAVED</small><h4>Tournament templates</h4></div><span>${templates.length} saved</span></div><div class="tournament-template-grid">${templates.map(template=>`<article><div><b>${esc(template.name||template.title||'Tournament template')}</b><small>${esc(tournamentEngine.formatLabel(template.format))} · ${esc(template.mode)} · ${esc(template.region)} · ${template.maxEntrants} entrants</small></div><div class="tournament-template-actions"><form method="post" action="/admin/tournaments"><input type="hidden" name="title" value="${esc(template.title||template.name||'Tournament')}"><input type="hidden" name="format" value="${esc(template.format)}"><input type="hidden" name="mode" value="${esc(template.mode)}"><input type="hidden" name="region" value="${esc(template.region)}"><input type="hidden" name="ruleset" value="${esc(template.ruleset||'Standard')}"><input type="hidden" name="firstTo" value="${Number(template.firstTo||5)}"><input type="hidden" name="maxEntrants" value="${Number(template.maxEntrants||16)}"><input type="hidden" name="prizeTokens" value="${Number(template.prizeTokens||0)}"><input type="hidden" name="seeding" value="${esc(template.seeding||'registration')}">${template.checkInRequired?'<input type="hidden" name="checkInRequired" value="1">':''}<input type="hidden" name="checkInLeadMinutes" value="${Number(template.checkInLeadMinutes||15)}">${template.spectatorVisible?'<input type="hidden" name="spectatorVisible" value="1">':''}<input type="hidden" name="swissRounds" value="${Number(template.swissRounds||4)}"><input type="hidden" name="openDurationMinutes" value="${Number(template.openDurationMinutes??60)}"><input type="hidden" name="maxOpponentRepeats" value="${Number(template.maxOpponentRepeats||2)}"><input type="hidden" name="repeatCooldownMinutes" value="${Number(template.repeatCooldownMinutes||10)}"><input type="hidden" name="pointsPerWin" value="${Number(template.pointsPerWin??3)}"><input type="hidden" name="pointsPerLoss" value="${Number(template.pointsPerLoss??0)}"><input type="hidden" name="groupSize" value="${Number(template.groupSize||4)}"><input type="hidden" name="advancePerGroup" value="${Number(template.advancePerGroup||2)}"><button class="secondary small" type="submit">Create copy</button></form><form method="post" action="/admin/tournament-templates/${esc(template.id)}/delete" data-confirm="Delete this tournament template?"><button class="ghost small" type="submit">Delete</button></form></div></article>`).join('')}</div></div>`:''}
    <form class="tournament-form tournament-form-v3" method="post" action="/admin/tournaments" id="tournamentBuilder">
      <label class="span-2"><span>Title</span><input name="title" placeholder="Friday Cup" maxlength="60" required></label>
      ${enabledGames(db).length>1?`<label><span>Game</span><select name="gameId">${enabledGames(db).map(g=>`<option value="${esc(g.id)}">${esc(g.name)}</option>`).join('')}</select></label>`:`<input type="hidden" name="gameId" value="${esc(enabledGames(db)[0].id)}">`}
      <label><span>Format</span><select name="format" id="tournamentFormat">${formats.map(([v,l])=>`<option value="${v}">${l}</option>`).join('')}</select></label>
      <label><span>Mode</span><select name="mode">${db.settings.modes.map(x=>`<option value="${esc(x)}">${esc(x)}</option>`).join('')}</select></label>
      <label><span>Region</span><select name="region">${db.settings.regions.map(x=>`<option value="${esc(x)}">${esc(x)}</option>`).join('')}</select></label>
      <input type="hidden" name="ruleset" value="Standard">
      <label><span>First to</span><select name="firstTo">${db.settings.allowedFirstTo.map(x=>`<option value="${x}" ${x===5?'selected':''}>FT${x}</option>`).join('')}</select></label>
      <label><span>Entrants</span><input type="number" min="2" max="128" name="maxEntrants" value="16" required></label>
      <label><span>Prize Tokens</span><input type="number" min="0" step="0.01" name="prizeTokens" value="100"></label>
      <label><span>Seeding</span><select name="seeding"><option value="registration">Registration order</option><option value="random">Random</option><option value="ranked">TokenBlox ranking</option><option value="manual">Manual seed order</option></select></label>

      <fieldset class="tournament-advanced-fields tournament-schedule-fields span-2">
        <legend>Start time</legend>
        <label><span>Starts at · your local time</span><input type="datetime-local" name="startsAtLocal" data-iso-target="startsAt" data-min-now></label>
        <input type="hidden" name="startsAt"><input type="hidden" name="startsAtTz">
        <label><span>Check-in opens</span><select name="checkInLeadMinutes"><option value="10">10 min before start</option><option value="15" selected>15 min before start</option><option value="30">30 min before start</option><option value="60">1 hour before start</option></select></label>
        <p>Leave the start time empty to start manually. With a start time, check-in opens on its own and the tournament starts itself. If too few players are ready, it waits for staff instead.</p>
      </fieldset>

      <fieldset class="tournament-advanced-fields span-2" data-format-fields="swiss">
        <legend>Swiss options</legend>
        <label><span>Swiss rounds</span><input type="number" min="2" max="10" name="swissRounds" value="4"></label>
        <p>Pairs similar records each round and avoids repeat opponents when possible.</p>
      </fieldset>

      <fieldset class="tournament-advanced-fields span-2" data-format-fields="most_wins points_race">
        <legend>Open-match options</legend>
        <label><span>Match window</span><select name="openDurationMinutes"><option value="0">Manual finish</option><option value="30">30 minutes</option><option value="60" selected>1 hour</option><option value="120">2 hours</option><option value="240">4 hours</option><option value="1440">24 hours</option></select></label>
        <label><span>Max scored matches / opponent</span><input type="number" min="1" max="20" name="maxOpponentRepeats" value="2"></label>
        <label><span>Repeat cooldown (minutes)</span><input type="number" min="0" max="1440" name="repeatCooldownMinutes" value="10"></label>
        <p>Players can keep queueing for tournament matches. Anti-farming limits are enforced automatically.</p>
      </fieldset>

      <fieldset class="tournament-advanced-fields span-2" data-format-fields="round_robin swiss points_race groups_bracket">
        <legend>Points</legend>
        <label><span>Points per win</span><input type="number" min="0" max="100" name="pointsPerWin" value="3"></label>
        <label><span>Points per loss</span><input type="number" min="0" max="100" name="pointsPerLoss" value="0"></label>
      </fieldset>

      <fieldset class="tournament-advanced-fields span-2" data-format-fields="groups_bracket">
        <legend>Group stage</legend>
        <label><span>Target group size</span><input type="number" min="3" max="8" name="groupSize" value="4"></label>
        <label><span>Advance per group</span><input type="number" min="1" max="7" name="advancePerGroup" value="2"></label>
        <p>Each group plays round-robin. The best entrants automatically enter a single-elimination playoff bracket.</p>
      </fieldset>

      <label class="tournament-form-check"><input type="checkbox" name="checkInRequired" value="1" checked><span>Require check-in</span></label>
      <label class="tournament-form-check"><input type="checkbox" name="spectatorVisible" value="1" checked><span>Public spectating</span></label>
      <div class="tournament-template-save span-2"><label><input type="checkbox" name="saveTemplate" value="1"><span>Save these settings as a reusable template</span></label><input name="templateName" maxlength="60" placeholder="Template name · optional"></div>
      <button class="primary tournament-create-button span-2" type="submit">Create tournament</button>
    </form>
    <div class="admin-tournament-list">${db.tournaments.slice().reverse().map(t=>{tournamentEngine.ensureTournament(t);const champion=t.championEntrantId?tournamentEngine.entrantName(db,t,t.championEntrantId):null;return `<div class="admin-tournament-row"><div><b>${esc(t.title)}</b><small>${esc(tournamentEngine.formatLabel(t.format))} · ${esc(t.mode)} · ${esc(t.status)}${t.pausedAt?' · PAUSED':''} · ${money(t.prizeCents||0)} prize · ${t.entrants.length}/${t.maxEntrants}${t.startsAt&&['open','full','checkin'].includes(t.status)?' · starts '+localTime(t.startsAt):''}</small></div><div class="result-actions">${champion?`<span class="success compact-success">Champion ${esc(champion)}</span>`:t.scheduleMissedAt&&['open','full','checkin'].includes(t.status)?'<span class="error compact-success">Missed start time</span>':t.needsAdmin?'<span class="error compact-success">Needs staff result</span>':''}<a class="button secondary small" href="/tournaments/${esc(t.id)}">Manage →</a></div></div>`}).join('')||'<div class="empty">No tournaments yet.</div>'}</div>
    <script>(()=>{const form=document.getElementById('tournamentBuilder'),format=document.getElementById('tournamentFormat');if(!form||!format)return;const groups=[...form.querySelectorAll('[data-format-fields]')];const sync=()=>groups.forEach(el=>el.hidden=!el.dataset.formatFields.split(' ').includes(format.value));format.addEventListener('change',sync);document.querySelectorAll('[data-trn-preset]').forEach(btn=>btn.addEventListener('click',()=>{format.value=btn.dataset.trnPreset;sync();form.scrollIntoView({behavior:'smooth',block:'center'})}));sync()})();</script>
  </section>`;
}

function dashboardPage(db,user,flash=''){
  const nowMs=Date.now();
  const fmtCount=(value)=>new Intl.NumberFormat('en-US',{maximumFractionDigits:0}).format(Number(value||0));
  const fmtTokens=(cents)=>{
    const value=Number(cents||0)/100;
    return new Intl.NumberFormat('en-US',{maximumFractionDigits:2}).format(value);
  };
  const onlinePlayers=(db.users||[]).filter(u=>{
    if(u.bannedAt)return false;
    const seen=new Date(u.lastSeenAt||0).getTime();
    return Number.isFinite(seen)&&seen>0&&nowMs-seen<=15*60*1000;
  }).length;
  const verifiedPlayers=(db.users||[]).filter(u=>u.discordId&&!u.bannedAt).length;
  const settledMatches=(db.matches||[]).filter(m=>m.status==='settled');
  const activeMatches=(db.matches||[]).filter(m=>['ready','active','confirming','disputed','staff_review'].includes(String(m.status||''))).length;
  const tokensWonCents=(db.ledger||[])
    .filter(e=>['match_prize','tournament_prize'].includes(String(e.type||'')))
    .reduce((sum,e)=>sum+Math.max(0,Number(e.amountCents||0)),0);
  const liveTournaments=(db.tournaments||[])
    .filter(t=>t.status!=='completed')
    .slice()
    .reverse()
    .slice(0,3);
  const topPlayers=leaderboardPlayerRows(db,'earned').rows.slice(0,7);

  const tournamentCards=liveTournaments.length
    ? liveTournaments.map((t,i)=>{
        const registered=(t.playerIds||[]).length,max=Number(t.maxPlayers||0),pctFull=max?Math.min(100,Math.round(registered/max*100)):0;
        return `<a class="home-tournament-card home-tournament-card-${i}" href="/tournaments">
          <div class="home-tournament-card-top"><span class="home-game-chip">RBX</span><b>${esc(t.title||'Tournament')}</b><em>${esc(String(t.status||'open').toUpperCase())}</em></div>
          <div class="home-tournament-card-meta"><span>${registered}/${max||'—'} players</span><span>${esc(t.mode||'Open')}</span></div>
          <div class="home-tournament-progress"><span style="width:${pctFull}%"></span></div>
          <div class="home-tournament-card-bottom"><strong>FREE ENTRY</strong><b>${tokenIcon('tiny')} ${fmtTokens(t.prizeCents)} prize</b></div>
        </a>`;
      }).join('')
    : `<div class="home-tournament-empty"><div class="home-empty-icon">+</div><b>No live tournaments right now</b><span>New tournaments created by staff will appear here automatically.</span></div>`;

  const leaderboardRowsHome=topPlayers.length
    ? topPlayers.map((row,i)=>`<a class="home-leader-row ${i===0?'is-first':''}" href="/players/${encodeURIComponent(row.u.username)}">
        <span class="home-leader-rank">${i===0?'♛':i+1}</span>
        ${userAvatar(row.u,'sm')}
        <span class="home-leader-name"><b>@${esc(row.u.username)}</b><small>${fmtCount(row.s.wins)} win${row.s.wins===1?'':'s'}</small></span>
        <strong>${tokenIcon('tiny')} ${fmtTokens(row.s.earnedCents)}</strong>
      </a>`).join('')
    : `<div class="home-leader-empty"><b>No ranked players yet</b><span>Settled matches will populate the leaderboard.</span></div>`;

  return layout({title:'Home',user,active:'dashboard',flash,body:`<main class="home-dashboard">
    <section class="home-hero">
      <div class="home-hero-inner">
        <div class="home-online-pill"><i></i><b>${fmtCount(onlinePlayers)}</b> Player${onlinePlayers===1?'':'s'} Online</div>
        <div class="home-brand-lockup">${logoMark('home-brand-logo')}<h1>TokenBlox</h1></div>
        <h2>Play <span class="home-matches-word">Matches</span>, Win <span class="home-token-word">Tokens</span></h2>
        <p>Compete with <b>${fmtCount(verifiedPlayers)}</b> verified player${verifiedPlayers===1?'':'s'} in matches and free-to-enter tournaments.</p>

        <div class="home-hero-stats">
          <span><b>▶</b><strong>${fmtCount(settledMatches.length)}</strong> Matches Played</span>
          <span>${tokenIcon('tiny')}<strong>${fmtTokens(tokensWonCents)}</strong> Tokens Won</span>
          <span><b>◎</b><strong>${fmtCount(activeMatches)}</strong> Active Matches</span>
        </div>

        <div class="home-hero-actions">
          <a class="home-primary-button" href="/matches">⚔ Play Now</a>
          <a class="home-secondary-button" href="/discord">Join Discord</a>
        </div>

        <div class="home-game-heading">Select Your Game</div>
        <div class="home-game-list">${enabledGames(db).map(g=>`<a class="home-game-card" href="/matches${enabledGames(db).length>1?'?game='+encodeURIComponent(g.id):''}" aria-label="Play ${esc(g.platform)} ${esc(g.name)}">
          <span class="home-roblox-mark" aria-hidden="true"><i></i></span>
          <span class="home-game-copy"><b>${esc(String(g.platform||'Roblox').toUpperCase())}</b><small>${esc(g.name)}</small></span>
          <span class="home-game-arrow">→</span>
        </a>`).join('')}</div>

        <a class="home-discover" href="#home-tournaments"><span>DISCOVER</span><b>⌄</b></a>
      </div>
    </section>

    <section class="home-section home-tournaments" id="home-tournaments">
      <div class="home-section-inner home-split">
        <div class="home-tournament-visual">
          <div class="home-tournament-stack">${tournamentCards}</div>
        </div>
        <div class="home-section-copy">
          <span class="home-section-pill">🏆 FREE-TO-ENTER TOURNAMENTS</span>
          <h2>Free to Enter,<br>Win Tokens</h2>
          <p>Join TokenBlox tournaments, outlast the competition, and earn Token prizes without an entry fee.</p>
          <ul>
            <li><span>⚡</span>No entry fee — verified players can join</li>
            <li><span>↗</span>Live standings and tournament results</li>
            <li><span>⚔</span>Solo and team competition supported</li>
          </ul>
          <a class="home-primary-button" href="/tournaments">🏆 Browse Tournaments</a>
        </div>
      </div>
    </section>

    <section class="home-section home-rankings">
      <div class="home-section-inner home-split home-split-rankings">
        <div class="home-section-copy">
          <span class="home-section-pill">♛ LEADERBOARD</span>
          <h2>Rise Through<br>The Rankings</h2>
          <p>Every settled match builds your record. Climb the platform leaderboards and earn your place at the top.</p>
          <ul>
            <li><span>★</span>Global ranking across verified players</li>
            <li><span>🏆</span>Tournament results feed your profile</li>
            <li><span>${tokenIcon('tiny')}</span>Top earners are featured automatically</li>
          </ul>
          <a class="home-primary-button" href="/leaderboard">View Leaderboard</a>
        </div>
        <div class="home-leaderboard-card">
          <header><div><span>🏆</span><b>Global Leaderboard</b></div><small>MOST EARNED</small></header>
          <div class="home-leaderboard-list">${leaderboardRowsHome}</div>
          <a class="home-leaderboard-more" href="/leaderboard">View Full Leaderboard →</a>
        </div>
      </div>
    </section>

    <section class="home-final-cta">
      <div>
        <h2>Ready to compete?</h2>
        <p>Find your next match or join a free tournament.</p>
        <div>
          <a class="home-primary-button" href="/tournaments">⚔ Find a Tournament</a>
          <a class="home-secondary-button" href="/discord">Join Community</a>
        </div>
      </div>
    </section>
  </main>`});
}

function playersPage(db,user,query=''){
  const q=String(query||'').trim().toLowerCase();
  let players=db.users.filter(u=>!u.isAdmin&&!u.profileHiddenAt&&!u.bannedAt);
  if(q) players=players.filter(u=>u.username.toLowerCase().includes(q));
  players=players.slice(0,30);
  return layout({title:'Players',user,active:'players',body:`<main class="app-shell">
    <section class="page-head players-head"><div><div class="eyebrow">PLAYER INSPECT</div><h1>Find a player</h1><p class="muted">Search profiles, records and match history.</p></div></section>
    <form class="player-search" method="get" action="/players"><input name="q" value="${esc(query)}" placeholder="Search username" autocomplete="off"><button class="primary" type="submit">Search</button></form>
    <section class="player-results">${players.map(p=>{const s=userStats(db,p.id);return `<a class="player-inspect-card" href="/players/${encodeURIComponent(p.username)}">${userAvatar(p,'lg')}<div><small>PLAYER</small><h3>@${esc(p.username)}</h3><p>${s.wins} wins <span>•</span> ${pct(s.wins,s.matches)}% win rate</p></div><div class="inspect-metrics"><b>${money(s.earnedCents)}</b><small>earned</small></div><span class="inspect-arrow">Inspect →</span></a>`}).join('')||`<div class="panel empty-state"><b>No players found.</b><span>Try another username.</span></div>`}</section>
  </main>`});
}

module.exports={esc,layout,rulesTabs,tokenIcon,localTime,countdown,adminNav,statCard,userAvatar,tournamentAdminSection,errorPage,discordLoginPage,discordAccessDeniedPage,bannedPage,dashboardPage,playersPage,leaderboardPage,teamsPage,createTeamPage,tournamentsPage,tournamentDetailPage,supportPage,rulesPage};
