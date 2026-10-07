const { money, userBalance, userStats, matchPlayerIds } = require('./store');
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
function initials(name='PF'){ return name.slice(0,2).toUpperCase(); }
// Brand mark. Decorative: every placement sits next to "PrivateFrontier" text or a labelled link.
function logoMark(cls=''){ return `<span class="pf-logo${cls?' '+cls:''}"><img src="/brand/logo.png" alt="" decoding="async"></span>`; }
function tokenIcon(cls=''){ return `<span class="pf-token-icon${cls?' '+cls:''}" aria-hidden="true">PF</span>`; }
function heroLockup(){ return `<div class="hero-lockup">${logoMark('hero-logo')}<span class="hero-lockup-word">PRIVATE<b>FRONTIER</b></span></div>`; }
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
    ['players','/admin#players','Players'],
    ['support','/admin/support','Support'],
    ['tournaments','/admin#tournaments','Tournaments'],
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
  const navItem = (key, href, label, count = 0) => `<a class="${active===key?'active':''}" href="${href}"${active===key?' aria-current="page"':''}>${label}${count?`<span class="nav-count">${Math.min(99,count)}</span>`:''}</a>`;
  const navLinks = user ? [
    navItem('matches','/matches','Matches',user.unreadMatchCount),
    navItem('tournaments','/tournaments','Tournaments'),
    navItem('leaderboard','/leaderboard','Leaderboard'),
    navItem('teams','/teams','Teams',user.unreadTeamCount),
    navItem('referrals','/referrals','Referrals'),
    navItem('support','/support','Support',user.unreadSupportCount),
    user.isAdmin?navItem('admin','/admin','Admin'):''
  ].join('') : '';
  const sideLinks = user ? [
    { sec:'COMPETE', items:[['matches','/matches','Matches',user.unreadMatchCount],['tournaments','/tournaments','Tournaments'],['leaderboard','/leaderboard','Leaderboard']] },
    { sec:'COMMUNITY', items:[['teams','/teams','Teams',user.unreadTeamCount],['referrals','/referrals','Referrals']] },
    { sec:'PROFILE', items:[['support','/support','Support',user.unreadSupportCount],['profile','/profile','Profile'],['wallet','/wallet','Wallet'],user.isAdmin?['admin','/admin','Admin']:null].filter(Boolean) }
  ] : [];
  const sidebarNav = sideLinks.map(s=>`<div class="sidebar-section"><small>${s.sec}</small>${s.items.map(([k,h,l,c])=>`<a class="${active===k?'active':''}" href="${h}">${l}${c?`<span class="nav-count">${Math.min(99,c)}</span>`:''}</a>`).join('')}</div>`).join('');
  const nav = user ? `<aside class="sidebar"><a class="sidebar-brand" href="/dashboard" aria-label="PrivateFrontier home">${logoMark('brand-logo')}<span class="brand-word">PRIVATE<b>FRONTIER</b></span></a><nav class="sidebar-nav" aria-label="Main">${sidebarNav}</nav><div class="sidebar-footer"><a class="sidebar-tokens" href="/wallet">${tokenIcon('small')} Purchase Tokens</a></div></aside><div class="main-wrap"><header class="topbar"><form class="topbar-search" action="/search" method="get" autocomplete="off">${icons.search}<input id="globalPlayerSearch" type="search" name="q" placeholder="Search players..." aria-label="Search players" autocomplete="off"><div id="playerSearchPopover" class="player-search-popover" hidden></div></form><div class="topbar-right"><a class="balance-pill" href="/wallet" aria-label="Wallet balance">${tokenIcon('small')}${esc(headerBalance)}</a><a class="nav-icon-link notification-link ${active==='notifications'?'active':''}" href="/notifications" title="Notifications" aria-label="Notifications${unread?` (${unread} unread)`:''}">${icons.bell}${unread?`<span class="notification-badge">${unread>99?'99+':unread}</span>`:''}</a><a class="user-pill" href="/profile" aria-label="Your profile"><span class="mini-avatar">${initials(headerName)}</span><span><b>${esc(headerName)}</b><small>${esc(headerUsername)}</small></span></a><form method="post" action="/logout" data-confirm="Sign out of PrivateFrontier? Your Discord account will stay connected, and you can sign back in anytime."><button class="icon-btn" title="Sign out" aria-label="Sign out" type="submit">${icons.logout}</button></form><details class="mobile-nav"><summary class="icon-btn" aria-label="Open menu">${icons.menu}</summary><nav class="mobile-nav-panel" aria-label="Mobile">${navLinks}<hr><a href="/wallet">Wallet</a><a href="/settings">Settings</a></nav></details></div></header>` : '';
  const maintenanceBanner = maintenance?.enabled ? `<div class="maintenance-banner"><b>Maintenance</b><span>${esc(maintenance.message || 'Some PrivateFrontier features are temporarily limited.')}</span></div>` : '';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>${esc(title)} · PrivateFrontier</title><link rel="preload" href="/fonts/rubik-latin.woff2" as="font" type="font/woff2" crossorigin><link rel="icon" href="/brand/logo.png" sizes="any"><link rel="apple-touch-icon" href="/brand/logo.png"><link rel="stylesheet" href="/styles.css?v=36"></head><body class="${user?'app-body':'guest-body'}"><div class="reef-layer" aria-hidden="true">${robloxField()}</div>${nav}${maintenanceBanner}${flash?`<div class="flash">${esc(flash)}</div>`:''}${body}<footer class="footer">${logoMark('footer-logo')}<span>PrivateFrontier.gg</span><a href="/rules">Rules</a><span class="dot">•</span><a href="/support">Support</a><span class="dot">•</span><a href="/transactions">Transactions</a><span class="dot">•</span><span>Private access</span></footer>${user?'</div>':''}<script>(()=>{let pending=null;const dlg=document.createElement('dialog');dlg.className='pf-confirm';dlg.setAttribute('aria-labelledby','pfConfirmTitle');dlg.innerHTML='<form method="dialog"><h3 id="pfConfirmTitle"></h3><p></p><div class="pf-confirm-actions"><button value="cancel" class="secondary" type="submit">Cancel</button><button value="ok" type="submit">Confirm</button></div></form>';document.body.appendChild(dlg);document.addEventListener('submit',e=>{const f=e.target;if(!(f instanceof HTMLFormElement)||f.method==='dialog')return;const msg=f.dataset.confirm;if(!msg||f.dataset.confirmed==='1')return;e.preventDefault();e.stopImmediatePropagation();pending={form:f,submitter:e.submitter||null};const danger=f.dataset.confirmTone==='danger'||Boolean(f.querySelector('button.danger,button.danger-outline'));dlg.querySelector('h3').textContent=f.dataset.confirmTitle||(danger?'Please confirm':'Are you sure?');dlg.querySelector('p').textContent=msg;const ok=dlg.querySelector('[value=ok]');ok.textContent=f.dataset.confirmLabel||(e.submitter&&e.submitter.textContent.trim())||'Confirm';ok.className=danger?'danger':'primary';dlg.showModal();ok.focus()},true);dlg.addEventListener('close',()=>{const p=pending;pending=null;if(dlg.returnValue!=='ok'||!p)return;p.form.dataset.confirmed='1';if(p.form.requestSubmit)p.form.requestSubmit(p.submitter&&p.submitter.form===p.form?p.submitter:undefined);else p.form.submit();setTimeout(()=>{delete p.form.dataset.confirmed},1500)});document.addEventListener('submit',e=>{const f=e.target;if(e.defaultPrevented||!(f instanceof HTMLFormElement)||f.method==='dialog'||f.method==='get')return;const b=e.submitter||f.querySelector('button[type=submit],button:not([type])');if(!b)return;setTimeout(()=>{b.disabled=true;b.classList.add('is-loading');b.setAttribute('aria-busy','true')},0)});window.addEventListener('pageshow',()=>document.querySelectorAll('button.is-loading').forEach(b=>{b.disabled=false;b.classList.remove('is-loading');b.removeAttribute('aria-busy')}))})()</script><script>document.addEventListener('click',async e=>{const b=e.target.closest('[data-copy]');if(!b)return;try{await navigator.clipboard.writeText(b.dataset.copy);const old=b.textContent;b.textContent='Copied';setTimeout(()=>b.textContent=old,1000)}catch{}})</script><script>(()=>{const F={datetime:{weekday:'short',month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'},date:{month:'short',day:'numeric',year:'numeric'},time:{hour:'2-digit',minute:'2-digit'},short:{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'}};const pad=n=>String(n).padStart(2,'0');const rel=d=>{const s=Math.round((Date.now()-d)/1000),a=Math.abs(s);const u=a<60?[s,'second']:a<3600?[Math.round(s/60),'minute']:a<86400?[Math.round(s/3600),'hour']:[Math.round(s/86400),'day'];try{return new Intl.RelativeTimeFormat(undefined,{numeric:'auto'}).format(-u[0],u[1])}catch{return d.toLocaleString()}};document.querySelectorAll('time[data-local]').forEach(el=>{const d=new Date(el.getAttribute('datetime'));if(isNaN(d))return;const s=el.dataset.local;el.textContent=s==='relative'?rel(d):d.toLocaleString(undefined,F[s]||F.datetime);el.title=d.toLocaleString()});const tick=()=>document.querySelectorAll('[data-countdown]').forEach(el=>{const ms=new Date(el.dataset.countdown)-Date.now();if(ms<=0){el.textContent=el.dataset.done||'Now';return}const t=Math.floor(ms/1000),d=Math.floor(t/86400),h=Math.floor(t%86400/3600),m=Math.floor(t%3600/60),s=t%60;el.textContent=d?d+'d '+h+'h '+m+'m':h?h+'h '+pad(m)+'m':m+'m '+pad(s)+'s'});tick();setInterval(tick,1000);const localValue=d=>d.getFullYear()+'-'+pad(d.getMonth()+1)+'-'+pad(d.getDate())+'T'+pad(d.getHours())+':'+pad(d.getMinutes());document.querySelectorAll('input[data-iso-target]').forEach(inp=>{if(inp.hasAttribute('data-min-now'))inp.min=localValue(new Date(Date.now()+60000));if(inp.dataset.initial&&!inp.value){const d=new Date(inp.dataset.initial);if(!isNaN(d))inp.value=localValue(d)}});document.addEventListener('submit',e=>{e.target.querySelectorAll('input[data-iso-target]').forEach(inp=>{const name=inp.dataset.isoTarget,iso=e.target.querySelector('input[name="'+name+'"]'),tz=e.target.querySelector('input[name="'+name+'Tz"]');const d=inp.value?new Date(inp.value):null;if(iso)iso.value=d&&!isNaN(d)?d.toISOString():'';if(tz)tz.value=d&&!isNaN(d)?d.getTimezoneOffset():''})},true)})()</script><script>(()=>{const input=document.getElementById('globalPlayerSearch'),box=document.getElementById('playerSearchPopover');if(!input||!box)return;let timer=0,controller=null;const close=()=>{box.hidden=true;box.replaceChildren()};const render=(players,q)=>{box.replaceChildren();if(!q){close();return}const head=document.createElement('div');head.className='player-search-popover-head';head.textContent='PLAYERS';box.appendChild(head);if(!players.length){const empty=document.createElement('div');empty.className='player-search-empty';empty.textContent='No players found';box.appendChild(empty)}else players.forEach(p=>{const a=document.createElement('a');a.className='player-search-option';a.href='/players/'+encodeURIComponent(p.username);const av=document.createElement('span');av.className='mini-avatar';av.textContent=(p.displayName||p.username||'?').slice(0,2).toUpperCase();const info=document.createElement('span');const name=document.createElement('b');name.textContent=p.displayName||p.username;const meta=document.createElement('small');meta.textContent='@'+p.username+' · '+p.wins+'W '+p.losses+'L';info.append(name,meta);a.append(av,info);box.appendChild(a)});const all=document.createElement('a');all.className='player-search-all';all.href='/search?q='+encodeURIComponent(q);all.textContent='View search results →';box.appendChild(all);box.hidden=false};input.addEventListener('input',()=>{clearTimeout(timer);const q=input.value.trim();if(q.length<1){if(controller)controller.abort();close();return}timer=setTimeout(async()=>{if(controller)controller.abort();controller=new AbortController();try{const res=await fetch('/api/search/players?q='+encodeURIComponent(q),{headers:{Accept:'application/json'},signal:controller.signal});if(!res.ok)return close();const data=await res.json();render(Array.isArray(data.players)?data.players:[],q)}catch(err){if(err.name!=='AbortError')close()}},140)});input.addEventListener('focus',()=>{if(input.value.trim())input.dispatchEvent(new Event('input'))});document.addEventListener('click',e=>{if(!e.target.closest('.topbar-search'))close()});document.addEventListener('keydown',e=>{if(e.key==='Escape')close()})})()</script></body></html>`;
}

function accessPage(message='') { return layout({title:'Private Access',body:`<main class="access-shell"><section class="access-card"><div class="access-top"><div class="brand-large"><span>PRIVATE</span><b>FRONTIER</b></div><span class="private-badge">PRIVATE ACCESS</span></div><h1>Competitive matches.<br><em>For invited players.</em></h1><p class="muted">Enter an owner-issued code to access the private platform.</p>${message?`<div class="error">${esc(message)}</div>`:''}<form method="post" action="/access" class="stack"><label>Invitation code</label><input name="code" autocomplete="one-time-code" placeholder="PF-XXXX-XXXX" required><button class="primary big" type="submit">Continue</button></form><div class="legal-note"><span class="test-dot"></span> TEST MODE · No real-money deposits or withdrawals are enabled.</div></section></main>`}); }
function registerPage(code,message=''){ return layout({title:'Create Account',body:`<main class="access-shell"><section class="access-card wide"><div class="eyebrow">INVITE ACCEPTED</div><h2>Create your PrivateFrontier account</h2><p class="muted">Your code <strong>${esc(code)}</strong> is one-use and will be consumed after registration.</p>${message?`<div class="error">${esc(message)}</div>`:''}<form method="post" action="/register" class="stack"><input type="hidden" name="code" value="${esc(code)}"><label>Username</label><input name="username" minlength="3" maxlength="20" required><label>Email</label><input type="email" name="email" required><label>Password</label><input type="password" name="password" minlength="8" required><button class="primary big" type="submit">Create account</button></form><p class="tiny">Already a member? <a class="link" href="/login">Log in</a></p></section></main>`}); }
function loginPage(message=''){ return layout({title:'Login',body:`<main class="access-shell"><section class="access-card wide"><div class="eyebrow">MEMBER LOGIN</div><h2>Welcome back</h2><p class="muted">Sign in to access your matches and account.</p>${message?`<div class="error">${esc(message)}</div>`:''}<form method="post" action="/login" class="stack"><label>Email</label><input type="email" name="email" required><label>Password</label><input type="password" name="password" required><button class="primary big" type="submit">Log in</button></form><p class="tiny">Registration requires an owner-generated invitation.</p></section></main>`}); }

function discordLoginPage({message='',inviteUrl='',configured=true}={}){
  return layout({title:'Discord Access',body:`<main class="app-shell login-app"><header class="brandbar"><div class="brand">${logoMark('bar-logo')}<span>PRIVATE</span><b>FRONTIER</b></div><span class="access">DISCORD ACCESS</span><span class="sys-pill"><i class="sys-dot"></i>SYSTEM ONLINE</span></header><section class="verify-grid"><div class="verify-main"><section class="hero">${logoMark('login-emblem')}<h1>Join. Verify. Play.</h1><p>PrivateFrontier uses the official Discord server for access. Join the server, complete verification, then verify your access here.</p></section>${message?`<div class="status-strip status-error">${esc(message)}</div>`:''}<section class="steps"><article class="module"><div class="module-head"><span class="index">1</span><h2>Join the Discord server</h2></div><p>Already in the server? Skip to step 2.</p>${inviteUrl?`<a class="action muted-action" href="${esc(inviteUrl)}" target="_blank" rel="noopener">Join server</a>`:`<span class="action muted-action disabled-action">Invite not configured</span>`}</article><article class="module"><div class="module-head"><span class="index">2</span><h2>Verify your access</h2></div><p>After you receive the Verified role, continue below.</p>${configured?`<a class="action" href="/auth/discord"><span class="discord-dot">●</span> Verify & Continue</a>`:`<span class="action disabled-action">Login not configured</span>`}</article></section><div class="status-strip">TEST MODE · No real-money deposits or withdrawals are enabled.</div></div></section></main>`});
}

function discordAccessDeniedPage(message='Discord access required.',inviteUrl=''){
  return layout({title:'Discord Access Required',body:`<main class="access-shell"><section class="access-card banned-card">${logoMark('card-emblem')}<div class="private-badge danger-badge">ACCESS RESTRICTED</div><h2>PrivateFrontier access unavailable</h2><p class="muted">${esc(message)}</p>${inviteUrl?`<a class="button secondary big" href="${esc(inviteUrl)}" target="_blank" rel="noopener">Open PrivateFrontier Discord</a>`:''}<a class="button primary big" href="/login">Try Discord login again</a></section></main>`});
}

function bannedPage(message='Access blocked'){ return layout({title:'Access Blocked',body:`<main class="access-shell"><section class="access-card banned-card">${logoMark('card-emblem')}<div class="private-badge danger-badge">ACCESS BLOCKED</div><h2>PrivateFrontier access denied</h2><p class="muted">${esc(message)}</p><p class="tiny">If this was changed by mistake, contact the owner.</p></section></main>`}); }
function statCard(label,value,sub='',tone=''){ return `<article class="stat ${tone}"><div class="stat-label">${esc(label)}</div><div class="stat-value">${esc(value)}</div>${sub?`<div class="stat-sub">${esc(sub)}</div>`:''}</article>`; }
function userAvatar(u,size=''){
  const cosmetics=u?.profileCosmetics||{},skin=cosmetics.avatar||'default',border=cosmetics.border||'none';
  return `<span class="avatar ${size} avatar-skin-${esc(skin)} avatar-border-${esc(border)}"><span>${initials(u?.displayName||u?.username||'?')}</span></span>`;
}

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
  const rows=db.users.filter(u=>!u.isAdmin&&!u.leaderboardHiddenAt&&!u.profileHiddenAt&&!u.bannedAt).map(u=>({u,s:userStats(db,u.id)}));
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
  const valid=['earned','profit','wins','teams'].includes(metric)?metric:'earned';
  const isTeams=valid==='teams';
  const playerData=isTeams?null:leaderboardPlayerRows(db,valid);
  const teamData=isTeams?leaderboardTeamRows(db):null;
  const rows=isTeams?teamData:playerData.rows;
  const metricValue=(r)=>isTeams?money(r.earnedCents):valid==='wins'?String(r.s.wins):money(r.s[playerData.key]);
  const name=(r)=>isTeams?r.team.name:'@'+r.u.username;
  const sub=(r)=>isTeams?`${r.wins} wins`:`${r.s.wins} wins · ${r.s.losses} losses`;
  const face=(r,size)=>isTeams?`<span class="team-icon ${size}">${initials(r.team.name)}</span>`:userAvatar(r.u,size);
  const href=(r)=>isTeams?'/teams':`/players/${encodeURIComponent(r.u.username)}`;
  const metricLabel=valid==='wins'?'WINS':valid==='profit'?'PROFIT':valid==='teams'?'TEAM EARNED':'EARNED';
  const podiumOrder=[rows[1],rows[0],rows[2]].filter(Boolean);
  const podiumRanks=[2,1,3].filter((_,i)=>[rows[1],rows[0],rows[2]][i]);
  const podium=podiumOrder.length?`<section class="leader-podium">${podiumOrder.map((r,i)=>`<a class="leader-podium-card place-${podiumRanks[i]}" href="${href(r)}"><div class="podium-crown">${podiumRanks[i]===1?'♛':''}</div><div class="podium-avatar">${face(r,'xl')}</div><span class="podium-rank">${podiumRanks[i]}</span><h3>${esc(name(r))}</h3><small>${esc(sub(r))}</small><div class="podium-score"><span>${metricLabel}</span><strong>${esc(metricValue(r))}</strong></div><div class="podium-block"></div></a>`).join('')}</section>`:'<section class="panel empty-state"><b>No leaderboard data yet.</b></section>';
  const remaining=rows.slice(3,10);
  return layout({title:'Leaderboard',user,active:'leaderboard',body:`<main class="app-shell leaderboard-shell">
    <section class="leaderboard-hero-head"><div><div class="eyebrow">TOP PLAYERS</div><h1>Leaderboard</h1><p class="muted">The strongest records across settled PrivateFrontier competition.</p></div></section>
    <div class="leaderboard-tabs"><a class="${valid==='earned'?'active':''}" href="/leaderboard?metric=earned">Most Earned</a><a class="${valid==='profit'?'active':''}" href="/leaderboard?metric=profit">Most Profit</a><a class="${valid==='wins'?'active':''}" href="/leaderboard?metric=wins">Most Wins</a><a class="${valid==='teams'?'active':''}" href="/leaderboard?metric=teams">Most Earned Teams</a></div>
    ${podium}
    <section class="leaderboard-list">${remaining.map((r,i)=>`<a class="leaderboard-rank-row" href="${href(r)}"><b class="leaderboard-place">${i+4}</b>${face(r,'sm')}<span><strong>${esc(name(r))}</strong><small>${esc(sub(r))}</small></span><div><small>${metricLabel}</small><strong>${esc(metricValue(r))}</strong></div><em>Stats →</em></a>`).join('')||'<div class="panel empty">More ranked competitors will appear here.</div>'}</section>
  </main>`});
}

function walletPage(db,user){ const bal=userBalance(db,user.id), tx=db.ledger.filter(e=>e.userId===user.id).slice().reverse(); return layout({title:'Wallet',user,active:'wallet',body:`<main class="app-shell"><section class="wallet-hero"><div><div class="eyebrow">TEST WALLET</div><h1>${money(bal)}</h1><p>Available test balance</p></div><div class="wallet-actions"><button class="button secondary disabled" disabled>Add funds · coming later</button><button class="button secondary disabled" disabled>Withdraw · coming later</button></div></section><div class="notice-bar"><b>TEST MODE</b><span>This wallet is simulated. No funds have real-world value and no payment methods are connected.</span></div><section class="panel"><div class="panel-head"><h3>Transaction history</h3><span>${tx.length} entries</span></div><div class="ledger">${tx.map(t=>`<div><span><b>${esc(t.note||t.type.replaceAll('_',' '))}</b><small>${fmtDate(t.createdAt)} · ${esc(t.type.replaceAll('_',' '))}</small></span><strong class="${t.amountCents>=0?'positive':'negative'}">${t.amountCents>=0?'+':''}${money(t.amountCents)}</strong></div>`).join('')||`<div class="empty">No transactions.</div>`}</div></section></main>`}); }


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
      <span class="trn-pill">${esc(t.ruleset||'Standard')}</span>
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
  return layout({title:t.title,user,active:'tournaments',flash,body:`<main class="app-shell tournament-detail-shell"><section class="tournament-detail-hero"><div><div class="eyebrow">${esc(tournamentEngine.formatLabel(t.format))}</div><h1>${esc(t.title)}</h1><p>${esc(t.mode)} · ${esc(t.region)} · FT${Number(t.firstTo||5)} · ${esc(t.ruleset||'Standard')}</p><div class="trn-card-pills"><span class="trn-pill">${esc(String(t.status).toUpperCase())}</span><span class="trn-pill">${esc(phaseLabel)}</span><span class="trn-pill">${esc(String(t.seeding).toUpperCase())} SEEDING</span><span class="trn-pill">${t.checkInRequired?'CHECK-IN REQUIRED':'NO CHECK-IN'}</span></div><p class="tournament-format-hint">${esc(formatHint)}${endLabel}</p>${scheduleLine}</div><div class="tournament-detail-prize"><small>PRIZE</small><strong>${tokenIcon('small')} ${money(t.prizeCents||0)}</strong><span>${championName?'Champion: '+esc(championName):preStart?t.entrants.length+' registered':active.length+' active entrant'+(active.length===1?'':'s')}</span></div></section>${playerAction}${adminControls}${groupsBoard}${ladderBoard}${!ladder?`<section class="tournament-detail-grid"><div class="tournament-main-column"><div class="section-title compact"><div><div class="eyebrow">${esc(phaseLabel)}</div><h2>${t.format==='groups_bracket'&&t.phase==='groups'?'Scheduled group matches':t.format==='swiss'?'Swiss pairings':t.format==='round_robin'?'Round schedule':'Live bracket'}</h2></div><span class="muted">${esc(formatHint)}</span></div>${roundBoard}${!elimination&&t.format!=='groups_bracket'?standingsTable(standings):''}</div><aside class="tournament-roster-panel panel"><div class="panel-head"><div><small class="eyebrow">ENTRANTS</small><h3>${t.entrants.length}/${max} registered</h3></div></div><div class="tournament-entrant-list">${t.entrants.length?t.entrants.slice().sort((a,b)=>(a.seed||999)-(b.seed||999)||a.registrationIndex-b.registrationIndex).map(entrantCard).join(''):'<div class="empty">No entrants yet.</div>'}</div></aside></section>`:`<section class="panel tournament-roster-panel"><div class="panel-head"><div><small class="eyebrow">ENTRANTS</small><h3>${t.entrants.length}/${max} registered</h3></div></div><div class="tournament-entrant-list">${t.entrants.length?t.entrants.slice().sort((a,b)=>(a.seed||999)-(b.seed||999)||a.registrationIndex-b.registrationIndex).map(entrantCard).join(''):'<div class="empty">No entrants yet.</div>'}</div></section>`}</main>`});
}

function supportPage(db,user,message='',selectedMatchId='',selectedPlayer=''){
  const categories=[
    ['not_marking','Opponent Not Marking','Opponent is not confirming the correct match result.',true],
    ['cheating','Opponent Cheating','Report suspected cheating, exploits, macros or unfair assistance.',true],
    ['rules','Settings / Rule Issue','A disagreement about match settings or platform rules.',true],
    ['bugs','Bug Report','Something on the site or match flow is not working correctly.',false],
    ['payment','Payment / Withdrawal','Questions about payment or withdrawal features. Real-money payments are disabled in this build.',false],
    ['match_issue','Match Issue','Another issue tied to a specific PrivateFrontier match.',true],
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
          ${categories.map(([value,label,description,requiresMatch],i)=>`<label class="support-category"><input type="radio" name="category" value="${value}" data-match-required="${requiresMatch?'1':'0'}" ${selected?(value==='match_issue'?'checked':''):reportPlayer?(value==='general'?'checked':''):(i===0?'checked':'')}><span><b>${esc(label)}</b><small>${esc(description)}</small>${requiresMatch?'<em>Match link required</em>':''}</span></label>`).join('')}
        </div>
        <div class="support-fields">
          <label>PrivateFrontier match link <span class="field-note" id="matchRequirement">Required for this category</span></label>
          <div class="support-link-row"><input id="supportMatchLink" name="matchLink" value="${selected?`/matches/${esc(selected)}`:''}" placeholder="https://privatefrontier.gg/matches/mat_..."><button type="button" class="secondary" id="useCurrentMatch" ${selected?'':'disabled'}>Use selected match</button></div>
          <label>Streamable evidence <span class="field-note">Optional</span></label>
          <input name="evidenceUrl" placeholder="https://streamable.com/your-video">
          <label>Explain the issue</label>
          <textarea name="details" minlength="8" maxlength="3500" rows="7" placeholder="Tell staff what happened, what you expected, and anything they should check." required>${reportPlayer?'Player: @'+esc(reportPlayer)+'\n':''}</textarea>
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


function supportThreadPage(db,user,request,flash=''){
  const requester=player(db,request.userId);
  const messages=(request.messages||[]);
  const status=String(request.status||'open');
  const canReply=['open','escalated'].includes(status);
  const reopen=request.reopenRequest||null;
  const reopenPending=reopen?.status==='pending';
  const canRequestReopen=['resolved','closed'].includes(status)&&!reopenPending;
  return layout({title:`Support ${request.id}`,user,active:user.isAdmin?'admin':'support',flash,body:`<main class="app-shell support-chat-shell">
    <section class="page-head"><div><div class="eyebrow">LIVE SUPPORT</div><h1>${esc(request.categoryLabel||request.category)}</h1><p class="muted">${esc(request.id)} · Created ${fmtDate(request.createdAt)}</p></div><div class="support-thread-actions"><span class="status ${esc(request.status)}">${esc(request.status.toUpperCase())}</span><a class="button secondary" href="${user.isAdmin?'/admin/support':'/support'}">← Back</a></div></section>
    <section class="support-chat-layout">
      <article class="panel support-chat-panel">
        <div class="panel-head"><div><h3>Conversation</h3><span id="syncState">${(request.discordChannelId||request.discordThreadId)?'Synced with Discord':'Connecting to Discord ticket room…'}</span></div></div>
        <div class="support-messages" id="supportMessages">${messages.length?messages.map(m=>`<div class="support-message ${m.authorRole==='staff'?'staff':'user'}"><div class="support-message-meta"><b>${esc(m.authorName||'Unknown')}</b><span>${m.source==='discord'?'Discord':'Website'} · ${fmtDate(m.createdAt)}</span></div><p>${esc(m.content)}</p></div>`).join(''):`<div class="empty">No messages yet.</div>`}</div>
        ${canReply?`<form class="support-reply-form" method="post" action="/support/${esc(request.id)}/reply"><textarea name="message" maxlength="2000" rows="3" placeholder="Reply to this ticket…" required></textarea><button class="primary" type="submit">Send reply</button></form>`:`<div class="neutral-box support-closed-note">This support request is resolved.</div>`}
        ${reopenPending?`<div class="summary-card reopen-request-card"><small>REOPEN REQUEST</small><strong>Pending staff review</strong><p>Your request does not reopen the ticket automatically. Staff will review your explanation in Discord and either approve or deny it.</p><p><b>Reason:</b> ${esc(reopen.reason||'')}</p><p><b>What changed:</b> ${esc(reopen.whatChanged||'')}</p></div>`:canRequestReopen?`<section class="panel support-reopen-form"><div class="panel-head"><div><small class="eyebrow">REOPEN REQUEST</small><h3>Need this ticket reviewed again?</h3></div></div><div class="panel-body stack"><p class="muted">A reopen request never opens the ticket instantly. Staff must review and approve it first.</p><button class="secondary" type="button" onclick="if(confirm('Are you sure you want to request reopening this ticket? Only continue if the issue is still unresolved, came back after resolution, or you have important new information.')){this.hidden=true;document.getElementById('reopenForm-${esc(request.id)}').hidden=false}">Request Reopen</button><form id="reopenForm-${esc(request.id)}" method="post" action="/support/${esc(request.id)}/reopen-request" class="stack" hidden><div class="neutral-box">Explain exactly why staff should reopen the ticket. Your request will be reviewed in Discord before anything changes.</div><label>Why should this ticket be reopened?</label><textarea name="reason" minlength="10" maxlength="1500" rows="4" placeholder="Explain why the previous resolution no longer solves the issue." required></textarea><label>What changed since it was resolved?</label><textarea name="whatChanged" minlength="5" maxlength="1500" rows="3" placeholder="Describe new information, a recurring problem, or anything staff should review." required></textarea><label>New Streamable evidence <span class="field-note">Optional</span></label><input name="evidenceUrl" placeholder="https://streamable.com/your-video"><button class="secondary" type="submit">Submit Reopen Request</button></form></div></section>`:``}
      </article>
      <aside class="support-thread-sidebar">
        <div class="summary-card"><small>PLAYER</small><strong>@${esc(requester?.username||'Unknown')}</strong><p>${requester?.discordUsername?`Discord: @${esc(requester.discordUsername)}`:'Discord-linked account'}</p></div>
        ${request.matchId?`<div class="summary-card"><small>MATCH</small><strong>${esc(request.matchId)}</strong><a href="/matches/${esc(request.matchId)}">Open match →</a></div>`:''}
        ${request.evidenceUrl?`<div class="summary-card"><small>EVIDENCE</small><strong>Streamable</strong><a href="${esc(request.evidenceUrl)}" target="_blank" rel="noopener">Open evidence →</a></div>`:''}
        <div class="summary-card"><small>DISCORD SYNC</small><strong>${(request.discordChannelId||request.discordThreadId)?'Connected':'Pending'}</strong><p>Replies typed here and messages typed in the Discord ticket room share the same conversation.</p></div>
      </aside>
    </section>
    <script>
      (() => {
        const list=document.getElementById('supportMessages');
        const sync=document.getElementById('syncState');
        let signature='';
        const escapeHtml=(value)=>String(value).replace(/[&<>"']/g,ch=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#039;'}[ch]));
        const render=(data)=>{
          const next=JSON.stringify(data.messages);
          if(next===signature) return;
          signature=next;
          sync.textContent=data.discordConnected?'Synced with Discord':'Connecting to Discord ticket room…';
          list.innerHTML=data.messages.length?data.messages.map(m=>'<div class="support-message '+(m.authorRole==='staff'?'staff':'user')+'"><div class="support-message-meta"><b>'+escapeHtml(m.authorName||'Unknown')+'</b><span>'+escapeHtml(m.source==='discord'?'Discord':'Website')+' · '+new Date(m.createdAt).toLocaleString()+'</span></div><p>'+escapeHtml(m.content)+'</p></div>').join(''):'<div class="empty">No messages yet.</div>';
          list.scrollTop=list.scrollHeight;
        };
        const poll=()=>fetch('/support/${esc(request.id)}/messages',{headers:{accept:'application/json'}}).then(r=>r.ok?r.json():null).then(data=>{if(data)render(data)}).catch(()=>{});
        poll();
        setInterval(poll,3000);
      })();
    </script>
  </main>`});
}

function supportAdminPage(db,user,flash=''){
  const requests=(db.supportRequests||[]).slice().reverse();
  const openCount=requests.filter(r=>['open','escalated'].includes(String(r.status||'open'))).length;
  return layout({title:'Support Queue',user,active:'admin',flash,body:`<main class="app-shell">
    <section class="page-head"><div><div class="eyebrow">OWNER CONTROL</div><h1>Support queue</h1><p class="muted">Claim, resolve and inspect tickets here, with the same controls also available inside each live chat.</p></div></section>${adminNav('support')}
    <section class="stats-grid"><div class="stat"><div class="stat-label">OPEN</div><div class="stat-value">${openCount}</div></div><div class="stat"><div class="stat-label">TOTAL</div><div class="stat-value">${requests.length}</div></div></section>
    <section class="support-admin-list">${requests.length?requests.map(r=>{const requester=player(db,r.userId);const open=['open','escalated'].includes(String(r.status||'open'));return `<article class="panel support-admin-card">
      <div class="panel-head"><div><small>${esc(r.id)}</small><h3>${esc(r.categoryLabel||r.category)}</h3></div><span class="status ${esc(r.status)}">${esc(String(r.status).toUpperCase())}</span></div>
      <div class="support-admin-meta"><span><small>PLAYER</small><b>@${esc(requester?.username||'Unknown')}</b></span><span><small>CREATED</small><b>${esc(fmtDate(r.createdAt))}</b></span><span><small>CLAIM</small><b>${r.claimedByDiscordId?'Claimed':'Unclaimed'}</b></span>${r.matchId?`<span><small>MATCH</small><a href="/matches/${esc(r.matchId)}">${esc(r.matchId)}</a></span>`:''}</div>
      <p class="support-details">${esc(r.details)}</p>
      <div class="support-admin-actions"><a class="button primary small" href="/support/${esc(r.id)}">Open chat</a>${r.evidenceUrl?`<a class="button secondary small" href="${esc(r.evidenceUrl)}" target="_blank" rel="noopener">Open evidence</a>`:''}${r.matchId?`<a class="button secondary small" href="/matches/${esc(r.matchId)}">Open match</a>`:''}${open&&!r.claimedByDiscordId?`<form method="post" action="/support/${esc(r.id)}/claim"><button class="secondary small" type="submit">Claim Ticket</button></form>`:''}</div>
      ${open?`<details class="support-resolve-outside"><summary>Resolve Ticket</summary><form method="post" action="/support/${esc(r.id)}/resolve" class="stack"><label>Resolution category</label><select name="resolutionCategory"><option>Solved</option><option>Refunded</option><option>Rule Explained</option><option>Player Warned</option><option>No Action Required</option><option>Duplicate</option><option>Other</option></select><label>Required resolution reason</label><textarea name="resolutionReason" minlength="8" maxlength="1500" rows="3" required></textarea><button class="danger-outline small" type="submit">Confirm Resolution</button></form></details>`:`<div class="support-resolution-summary"><b>${esc(r.resolutionCategory||'Resolved')}</b><span>${esc(r.resolutionReason||'Reopen requires staff review.')}</span>${r.reopenRequest?.status==='pending'?'<em>Reopen request pending in Discord</em>':''}${r.feedback?`<em>Player feedback: ${r.feedback.resolved?'Resolved':'Not resolved'}${r.feedback.rating?' · '+r.feedback.rating+'/5':''}</em>`:''}</div>`}
    </article>`}).join(''):'<section class="panel empty-state"><b>No support requests yet.</b></section>'}</section>
  </main>`});
}

function rulesPage(db,user){ return layout({title:'Rules',user,active:'',body:`<main class="app-shell narrow"><section class="page-head"><div><div class="eyebrow">PLATFORM RULES</div><h1>Match rules</h1><p class="muted">A simple ruleset for PrivateFrontier testing. Replace with lawyer-reviewed production terms before any real-money launch.</p></div></section><section class="rules-list"><article><b>01</b><div><h3>Ready & result confirmation</h3><p>Every rostered player must personally Ready before play begins. In 2v2, the two captains submit the final winner. Matching reports settle automatically; conflicting reports create a dispute.</p></div></article><article><b>02</b><div><h3>Locked Tokens</h3><p>Captains lock their own entry when creating or joining. A selected 2v2 teammate only locks their own entry when they personally press Ready. Locked Tokens cannot be spent elsewhere until settlement or refund.</p></div></article><article><b>03</b><div><h3>Disputes</h3><p>During a dispute, entries remain locked. Captains submit Streamable proof during the evidence window. Staff can extend or pause review, award a side, or declare no contest with a recorded reason.</p></div></article><article><b>04</b><div><h3>Fair play</h3><p>Cheating, collusion, multi-account abuse, false result reporting and intentionally exploiting the platform can result in warnings, restrictions, suspension or removal.</p></div></article><article><b>05</b><div><h3>Private access</h3><p>Sign-in requires Discord membership and the configured verified role. Platform access can also be restricted by staff.</p></div></article><article><b>06</b><div><h3>Test environment</h3><p>Current Tokens are simulated platform credits only. Real payment, withdrawal and KYC logic is intentionally disabled.</p></div></article></section></main>`}); }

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
      <label><span>Format</span><select name="format" id="tournamentFormat">${formats.map(([v,l])=>`<option value="${v}">${l}</option>`).join('')}</select></label>
      <label><span>Mode</span><select name="mode">${db.settings.modes.map(x=>`<option value="${esc(x)}">${esc(x)}</option>`).join('')}</select></label>
      <label><span>Region</span><select name="region">${db.settings.regions.map(x=>`<option value="${esc(x)}">${esc(x)}</option>`).join('')}</select></label>
      <label><span>Ruleset</span><select name="ruleset">${db.settings.rulesets.map(x=>`<option value="${esc(x)}">${esc(x)}</option>`).join('')}</select></label>
      <label><span>First to</span><select name="firstTo">${db.settings.allowedFirstTo.map(x=>`<option value="${x}" ${x===5?'selected':''}>FT${x}</option>`).join('')}</select></label>
      <label><span>Entrants</span><input type="number" min="2" max="128" name="maxEntrants" value="16" required></label>
      <label><span>Prize Tokens</span><input type="number" min="0" step="0.01" name="prizeTokens" value="100"></label>
      <label><span>Seeding</span><select name="seeding"><option value="registration">Registration order</option><option value="random">Random</option><option value="ranked">PrivateFrontier ranking</option><option value="manual">Manual seed order</option></select></label>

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

function adminPage(db,user,flash=''){
  const disputes=db.matches.filter(m=>['disputed','staff_review'].includes(m.status));
  const activeMatches=db.matches.filter(m=>['waiting','ready','active','confirming','disputed','staff_review'].includes(m.status)).slice().reverse().slice(0,12);
  const blocked=db.users.filter(u=>u.bannedAt).length, hidden=db.users.filter(u=>u.profileHiddenAt||u.leaderboardHiddenAt).length;
  const linked=db.users.filter(u=>u.discordId).length;
  const queued=(db.matchmakingQueue||[]).length;
  const openSupport=(db.supportRequests||[]).filter(r=>['open','escalated'].includes(String(r.status||'open'))).length;
  const tokenRequests=(db.tokenPurchaseRequests||[]).slice().reverse();
  const pendingTokenRequests=tokenRequests.filter(r=>r.status==='pending');
  const circulation=db.ledger.filter(x=>x.userId).reduce((sum,x)=>sum+Number(x.amountCents||0),0);
  const cosmeticOptions={
    avatar:['cyan','scarlet','violet','gold','emerald'],
    title:['challenger','veteran','champion','elite'],
    border:['cyan','scarlet','gold','diamond']
  };
  return layout({title:'Admin',user,active:'admin',flash,body:`<main class="app-shell admin-command-center">
    <section class="page-head"><div><div class="eyebrow">OWNER CONTROL</div><h1>Admin Command Center</h1><p class="muted">Moderation, Token requests, live competition, cosmetics and platform operations.</p></div></section>
    ${adminNav('overview')}

    <section class="admin-command-stats">
      ${statCard('USERS',String(db.users.length))}
      ${statCard('ACTIVE MATCHES',String(activeMatches.length))}
      ${statCard('GIFT CARDS',String((db.giftCards||[]).filter(c=>!c.disabledAt&&!(c.expiresAt&&Date.parse(c.expiresAt)<=Date.now())&&(c.redemptions||[]).length<Number(c.maxRedemptions||1)).length),'active codes')}
      ${statCard('TOKEN REQUESTS',String(pendingTokenRequests.length),'pending',pendingTokenRequests.length?'bad':'good')}
      ${statCard('OPEN SUPPORT',String(openSupport))}
      ${statCard('TOKENS IN CIRCULATION',money(circulation))}
    </section>

    <section class="admin-ops-grid">
      <article class="panel"><div class="panel-head"><div><small class="eyebrow">REVIEW QUEUE</small><h3>Token requests</h3></div><span>${pendingTokenRequests.length} pending</span></div>
        <div class="admin-token-requests">${pendingTokenRequests.length?pendingTokenRequests.map(r=>{const target=player(db,r.userId);return `<div class="admin-token-request"><div>${userAvatar(target,'sm')}<span><b>@${esc(target?.username||'Unknown')}</b><small>${money(r.amountCents)} · ${fmtDate(r.createdAt)}${r.referralCode?' · code '+esc(r.referralCode):''}</small></span></div><div class="admin-token-request-actions"><form method="post" action="/admin/token-requests/${esc(r.id)}/approve"><button class="primary small" type="submit">Approve</button></form><form method="post" action="/admin/token-requests/${esc(r.id)}/reject"><input name="reason" minlength="5" maxlength="500" placeholder="Rejection reason" required><button class="danger-outline small" type="submit">Reject</button></form></div></div>`}).join(''):'<div class="empty">No Token requests waiting.</div>'}</div>
      </article>
      <article class="panel"><div class="panel-head"><div><small class="eyebrow">LIVE OPERATIONS</small><h3>Active matches</h3></div><span>${activeMatches.length} active</span></div><div class="admin-live-matches">${activeMatches.length?activeMatches.map(m=>{const a=player(db,m.creatorId),b=player(db,m.joinerId);return `<a href="/matches/${esc(m.id)}"><span class="status ${esc(m.status)}">${esc(String(m.status).toUpperCase())}</span><div><b>${esc(m.mode)} · ${esc(m.region)}</b><small>@${esc(a?.username||'Unknown')} vs ${b?'@'+esc(b.username):'Open'} · ${money(m.entryCents)}</small></div><em>Manage →</em></a>`}).join(''):'<div class="empty">No active matches.</div>'}</div></article>
    </section>

    <section class="panel moderation-panel" id="players"><div class="panel-head"><div><h3>Player administration</h3><span>Moderation, balances, Token requests and profile lockers</span></div><span>${blocked} blocked · ${hidden} hidden · ${linked} Discord-linked</span></div>
      <div class="moderation-list">${db.users.filter(u=>!u.isAdmin).map(u=>{const s=userStats(db,u.id),queue=(db.matchmakingQueue||[]).some(q=>q.userId===u.id);return `<article class="moderation-user">
        <div class="moderation-identity">${userAvatar(u,'sm')}<div><b>@${esc(u.username)}</b><small>${esc(u.discordUsername?'Discord @'+u.discordUsername:(u.email||'Discord-linked account'))}</small><small>IP: ${esc(u.lastIp||'not recorded')}</small></div></div>
        <div class="moderation-stats"><span>${s.wins}W ${s.losses}L</span><span>${money(userBalance(db,u.id))}</span>${queue?'<span>IN MATCHMAKING</span>':''}</div>
        <div class="moderation-flags">${u.bannedAt?'<span class="flag banned">BLOCKED</span>':''}${u.profileHiddenAt?'<span class="flag hidden">PROFILE HIDDEN</span>':''}${u.leaderboardHiddenAt?'<span class="flag hidden">LEADERBOARD HIDDEN</span>':''}${u.tokenPurchaseBlocked?'<span class="flag banned">TOKEN REQUESTS OFF</span>':''}<span class="flag">${esc(String(u.accountStanding||'good').toUpperCase())}</span></div>
        <div class="moderation-actions">
          <form method="post" action="/admin/users/${u.id}/${u.leaderboardHiddenAt?'show-leaderboard':'hide-leaderboard'}"><button class="ghost small" type="submit">${u.leaderboardHiddenAt?'Restore leaderboard':'Remove leaderboard'}</button></form>
          <form method="post" action="/admin/users/${u.id}/${u.profileHiddenAt?'show-profile':'hide-profile'}"><button class="ghost small" type="submit">${u.profileHiddenAt?'Show profile':'Hide profile'}</button></form>
          <form method="post" action="/admin/users/${u.id}/${u.bannedAt?'unban':'ban'}" data-confirm="${u.bannedAt?'Unblock this account and its stored IP bans?':'Block this account and ban its known IP addresses?'}"><button class="${u.bannedAt?'secondary':'danger-outline'} small" type="submit">${u.bannedAt?'Unblock':'Block account'}</button></form>
          <form method="post" action="/admin/users/${u.id}/token-requests/${u.tokenPurchaseBlocked?'unblock':'block'}"><button class="ghost small" type="submit">${u.tokenPurchaseBlocked?'Restore Token requests':'Block Token requests'}</button></form>
          ${queue?`<form method="post" action="/admin/users/${u.id}/matchmaking/clear"><button class="ghost small" type="submit">Clear matchmaking</button></form>`:''}
          <a class="button secondary small" href="/players/${encodeURIComponent(u.username)}">Inspect</a>
          <form method="post" action="/admin/users/${u.id}/standing"><select name="standing" class="compact-admin-select"><option value="good" ${u.accountStanding==='good'?'selected':''}>Good Standing</option><option value="warning" ${u.accountStanding==='warning'?'selected':''}>Warning</option><option value="restricted" ${u.accountStanding==='restricted'?'selected':''}>Restricted</option><option value="suspended" ${u.accountStanding==='suspended'?'selected':''}>Suspended</option></select><button class="ghost small" type="submit">Set</button></form>
          <details class="staff-note-control"><summary>Private staff note (${(u.staffNotes||[]).length})</summary><form method="post" action="/admin/users/${u.id}/note"><input name="note" maxlength="1000" placeholder="Only staff can see this" required><button class="secondary small" type="submit">Add note</button></form>${(u.staffNotes||[]).slice().reverse().slice(0,3).map(n=>`<small>${esc(n.text)} · ${esc(fmtDate(n.createdAt))}</small>`).join('')}</details>
          <details class="staff-note-control"><summary>Adjust Tokens</summary><form method="post" action="/admin/users/${u.id}/tokens" class="token-adjust-form"><input type="number" name="amountTokens" step="0.01" placeholder="+/- Tokens" required><input name="reason" minlength="5" maxlength="500" placeholder="Required reason" required><button class="secondary small" type="submit">Record adjustment</button></form></details>
          <details class="staff-note-control"><summary>Profile locker</summary><small>Unlocked: ${(u.ownedAvatars||[]).length} avatars · ${(u.ownedTitles||[]).length} titles · ${(u.ownedBorders||[]).length} borders</small>
            <form method="post" action="/admin/users/${u.id}/cosmetics" class="cosmetic-admin-form"><input type="hidden" name="type" value="avatar"><select name="item">${cosmeticOptions.avatar.map(x=>`<option value="${x}">${x}</option>`).join('')}</select><select name="action"><option value="grant">Grant avatar</option><option value="revoke">Revoke avatar</option></select><button class="secondary small" type="submit">Apply</button></form>
            <form method="post" action="/admin/users/${u.id}/cosmetics" class="cosmetic-admin-form"><input type="hidden" name="type" value="title"><select name="item">${cosmeticOptions.title.map(x=>`<option value="${x}">${x}</option>`).join('')}</select><select name="action"><option value="grant">Grant title</option><option value="revoke">Revoke title</option></select><button class="secondary small" type="submit">Apply</button></form>
            <form method="post" action="/admin/users/${u.id}/cosmetics" class="cosmetic-admin-form"><input type="hidden" name="type" value="border"><select name="item">${cosmeticOptions.border.map(x=>`<option value="${x}">${x}</option>`).join('')}</select><select name="action"><option value="grant">Grant border</option><option value="revoke">Revoke border</option></select><button class="secondary small" type="submit">Apply</button></form>
          </details>
        </div>
      </article>`}).join('')||'<div class="empty">No players yet.</div>'}</div>
    </section>

    <section class="admin-grid">
      <div class="panel"><div class="panel-head"><h3>Discord access</h3></div><div class="panel-body"><div class="summary-list"><span><small>Login method</small><b>Discord OAuth</b></span><span><small>Linked accounts</small><b>${linked}</b></span><span><small>Gate</small><b>Verified Discord role</b></span><span><small>Password login</small><b>Disabled</b></span></div></div></div>
      <div class="panel"><div class="panel-head"><h3>Disputes</h3><span>Reason required for every staff decision</span></div>${disputes.length?disputes.map(m=>{const a=player(db,m.creatorId),b=player(db,m.joinerId);return `<div class="dispute-card"><div><strong>${esc(m.mode)} ${esc(m.region)} ${money(m.entryCents)}</strong><span>@${esc(a?.username)} vs @${esc(b?.username)}</span></div><a class="button secondary small" href="/matches/${esc(m.id)}">Open dispute controls →</a></div>`}).join(''):`<div class="empty">No disputes.</div>`}</div>
    </section>

    ${tournamentAdminSection(db)}
  </main>`});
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
        <div class="home-brand-lockup">${logoMark('home-brand-logo')}<h1>PrivateFrontier</h1></div>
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
        <a class="home-game-card" href="/matches" aria-label="Play Roblox Frontier">
          <span class="home-roblox-mark" aria-hidden="true"><i></i></span>
          <span class="home-game-copy"><b>ROBLOX</b><small>Frontier</small></span>
          <span class="home-game-arrow">→</span>
        </a>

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
          <p>Join PrivateFrontier tournaments, outlast the competition, and earn Token prizes without an entry fee.</p>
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

function matchesPage(db,user,flash='',filters={}){ let available=db.matches.filter(m=>m.status==='waiting'&&m.creatorId!==user.id); if(filters.mode)available=available.filter(m=>m.mode===filters.mode); if(filters.region)available=available.filter(m=>m.region===filters.region); if(filters.entry)available=available.filter(m=>m.entryCents===Number(filters.entry)); available=available.slice().reverse(); const mine=db.matches.filter(m=>[m.creatorId,m.joinerId].includes(user.id)).slice().reverse(); return layout({title:'Matches',user,active:'matches',flash,body:`<main class="app-shell"><section class="page-head"><div><div class="eyebrow">MATCHMAKING</div><h1>Find your next match</h1><p class="muted">Browse open challenges or create your own.</p></div><a class="button primary" href="/matches/create">+ Create match</a></section><form class="filter-bar" method="get" action="/matches"><select name="mode"><option value="">All modes</option>${db.settings.modes.map(x=>`<option ${filters.mode===x?'selected':''}>${esc(x)}</option>`).join('')}</select><select name="region"><option value="">All regions</option>${db.settings.regions.map(x=>`<option ${filters.region===x?'selected':''}>${esc(x)}</option>`).join('')}</select><select name="entry"><option value="">All entries</option>${db.settings.allowedEntriesCents.map(x=>`<option value="${x}" ${String(filters.entry)===String(x)?'selected':''}>${money(x)}</option>`).join('')}</select><button class="secondary" type="submit">Apply filters</button><a class="filter-clear" href="/matches">Reset</a></form><div class="section-title compact"><h2>Open challenges <span class="count-badge">${available.length}</span></h2></div>${available.length?`<section class="cards-grid">${available.map(m=>matchCard(db,m,user)).join('')}</section>`:`<section class="panel empty-state"><b>No matches fit these filters.</b><span>Try another region/entry or create a challenge.</span></section>`}<div class="section-title"><h2>Your matches</h2></div><section class="panel">${mine.length?mine.map(m=>compactMatchRow(db,m,user)).join(''):`<div class="empty">You haven't created or joined a match yet.</div>`}</section></main>`}); }

function createMatchPage(db,user,message=''){ return layout({title:'Create Match',user,active:'matches',body:`<main class="app-shell narrow"><section class="page-head"><div><div class="eyebrow">CREATE CHALLENGE</div><h1>Set up a match</h1><p class="muted">Choose the format, rules and score target. Your entry is locked when you create the challenge.</p></div></section>${message?`<div class="error">${esc(message)}</div>`:''}<form method="post" action="/matches/create" class="create-layout"><section class="panel form-panel stack"><label>Mode</label><div class="radio-grid">${db.settings.modes.map((m,i)=>`<label class="choice"><input type="radio" name="mode" value="${esc(m)}" ${i===0?'checked':''}><span><b>${esc(m)}</b><small>${m==='1v1'?'Solo duel':'Captain vs captain'}</small></span></label>`).join('')}</div><label>Region</label><div class="radio-grid three">${db.settings.regions.map((r,i)=>`<label class="choice compact-choice"><input type="radio" name="region" value="${esc(r)}" ${i===0?'checked':''}><span>${esc(r)}</span></label>`).join('')}</div><label>Ruleset</label><div class="radio-grid">${db.settings.rulesets.map((r,i)=>`<label class="choice"><input type="radio" name="ruleset" value="${esc(r)}" ${i===0?'checked':''}><span><b>${esc(r)}</b><small>${r==='Competitive'?'Tighter competitive rules':'Default PrivateFrontier rules'}</small></span></label>`).join('')}</div><label>First to</label><div class="radio-grid three">${db.settings.allowedFirstTo.map((v,i)=>`<label class="choice compact-choice"><input type="radio" name="firstTo" value="${v}" ${i===1?'checked':''}><span>First to ${v}</span></label>`).join('')}</div><label>Entry per side</label><div class="radio-grid four">${db.settings.allowedEntriesCents.map((v,i)=>`<label class="choice compact-choice"><input type="radio" name="entryCents" value="${v}" ${i===1?'checked':''}><span>${money(v)}</span></label>`).join('')}</div><button class="primary big" type="submit">Create challenge</button></section><aside class="create-summary"><div class="summary-card"><small>READY CHECK</small><strong>Both players</strong><p>The match does not start until both captains press Ready.</p></div><div class="summary-card"><small>RESULT LOGIC</small><strong>2 confirmations</strong><p>Both captains submit a winner. A disagreement moves the match to admin review.</p></div><div class="summary-card"><small>YOUR BALANCE</small><strong>${money(userBalance(db,user.id))}</strong><p>Test credits only in this build.</p></div></aside></form></main>`}); }

function matchPage(db,user,m,flash=''){
  const a=player(db,m.creatorId), b=player(db,m.joinerId);
  const isParticipant=[m.creatorId,m.joinerId].includes(user.id);
  const isCreator=m.creatorId===user.id;
  const opp=isCreator?b:a;
  const pot=m.entryCents*2;
  const prize=Math.floor(pot*(100-db.settings.platformFeePercent)/100);
  const report=m.reports?.find(r=>r.reporterId===user.id);
  const firstTo=Number(m.firstTo||5);
  const ruleset=m.ruleset||'Standard';
  const readyUserIds=Array.isArray(m.readyUserIds)?m.readyUserIds:[];
  const selfReady=readyUserIds.includes(user.id);
  const creatorReady=readyUserIds.includes(m.creatorId);
  const joinerReady=m.joinerId?readyUserIds.includes(m.joinerId):false;
  const stageIndex=m.status==='waiting'?0:m.status==='ready'?1:['active','confirming','disputed'].includes(m.status)?2:3;
  const stageLabels=['Waiting for opponent','Ready up','Match started','Match concluded'];
  const timeline=stageLabels.map((label,i)=>`<div class="match-step ${i<stageIndex?'done':i===stageIndex?'current':''}"><span>${i<stageIndex?'✓':i===stageIndex?'•':i+1}</span><b>${label}</b></div>`).join('');
  let action='';

  if(m.status==='waiting'){
    action=isCreator
      ?`<div class="action-state action-state-split"><div class="waiting-copy"><div class="pulse-dot"></div><div><b>Waiting for an opponent</b><span>Share the invite link. Your ${money(m.entryCents)} entry is locked.</span></div></div><form method="post" action="/matches/${esc(m.id)}/cancel" data-confirm="Cancel this match and refund your entry?"><button class="danger-outline big" type="submit">Cancel match</button></form></div>`
      :`<form method="post" action="/matches/${esc(m.id)}/join"><button class="primary big wide-button" type="submit">Join match · ${money(m.entryCents)}</button></form>`;
  } else if(m.status==='ready'){
    if(isParticipant){
      const readyButton=selfReady
        ?`<div class="success"><b>You are ready.</b><br>Waiting for the other captain.</div>`
        :`<form method="post" action="/matches/${esc(m.id)}/ready"><button class="primary big wide-button" type="submit">Ready up</button></form>`;
      const exitButton=isCreator
        ?`<form method="post" action="/matches/${esc(m.id)}/cancel" data-confirm="Cancel this match and refund both locked entries?"><button class="danger-outline" type="submit">Cancel before start</button></form>`
        :`<form method="post" action="/matches/${esc(m.id)}/leave" data-confirm="Leave before the match starts and refund your entry?"><button class="danger-outline" type="submit">Leave match</button></form>`;
      action=`<div class="ready-action"><div><p class="result-kicker">READY CHECK</p><p class="result-question">Both captains must confirm before the match starts.</p></div>${readyButton}<div class="prestart-exit">${exitButton}</div></div>`;
    } else {
      action=`<div class="neutral-box">Both captains are completing the ready check.</div>`;
    }
  } else if(isParticipant&&['active','confirming'].includes(m.status)){
    action=report
      ?`<div class="success">Your result is locked in. Waiting for the other captain.</div>`
      :`<div><div class="result-head"><div><p class="result-kicker">RESULT CONFIRMATION</p><p class="result-question">Who won this match?</p></div></div><div class="result-actions"><form method="post" action="/matches/${esc(m.id)}/report"><input type="hidden" name="winnerId" value="${esc(user.id)}"><button class="primary big" type="submit">I won</button></form><form method="post" action="/matches/${esc(m.id)}/report"><input type="hidden" name="winnerId" value="${esc(opp?.id||'')}"><button class="secondary big" type="submit">Opponent won</button></form></div></div>`;
  } else if(m.status==='disputed'){
    action=`<div class="error"><b>Results do not match.</b><br>Funds stay locked while an admin reviews the dispute.</div>`;
  } else if(m.status==='settled'){
    const w=player(db,m.winnerId);
    action=`<div class="success"><b>@${esc(w?.username||'unknown')} won ${money(m.prizeCents||prize)}</b><br>The match has been settled.</div>`;
  } else if(m.status==='cancelled'){
    action=`<div class="neutral-box">This match was cancelled and locked entries were refunded.</div>`;
  }

  const standardRules=`<ul class="match-rule-list"><li>Play the selected first-to score exactly as shown.</li><li>Both captains must confirm the final winner.</li><li>Leaving after both players ready is not supported.</li><li>Conflicting results move the match to staff review.</li></ul>`;
  const competitiveRules=`<ul class="match-rule-list"><li>Use the agreed competitive settings for the full match.</li><li>No exploits, automation, macros or outside assistance.</li><li>Keep evidence if a rule violation or disconnect occurs.</li><li>Staff may void or settle a disputed match after review.</li></ul>`;

  return layout({title:`${m.mode} ${m.region}`,user,active:'matches',flash,body:`<main class="app-shell match-shell">
    <div class="match-id-line"><a href="/matches">← Back to matches</a><span>${esc(m.id)}</span></div>

    <section class="match-command">
      <div class="match-command-title"><div><div class="eyebrow">PRIVATE MATCH</div><h1>${esc(m.mode)} · ${esc(ruleset)}</h1><p>Created ${fmtDate(m.createdAt)}</p></div><span class="status ${esc(m.status)}">${esc(m.status.toUpperCase())}</span></div>

      <div class="match-meta-grid">
        <div><small>GAME</small><b>Frontier</b></div>
        <div><small>PLATFORM</small><b>Roblox</b></div>
        <div><small>REGION</small><b>${esc(m.region)}</b></div>
        <div><small>RULESET</small><b>${esc(ruleset)}</b></div>
        <div><small>FIRST TO</small><b>${firstTo}</b></div>
        <div><small>ENTRY</small><b>${money(m.entryCents)}</b></div>
        <div><small>PRIZE</small><b>${money(prize)}</b></div>
        <div class="invite-meta"><small>INVITE</small><button type="button" class="copy-link-btn" data-copy-current>Copy Link</button></div>
      </div>

      <div class="match-timeline">${timeline}</div>

      <div class="team-duel-grid">
        <article class="team-side creator-side"><div class="team-side-head"><span>CREATING SIDE</span><span class="ready-pill ${creatorReady?'is-ready':''}">${creatorReady?'READY':'NOT READY'}</span></div><div class="team-player-line">${userAvatar(a,'lg')}<div><strong>@${esc(a?.username||'Unknown')}</strong><small>Captain</small>${a&&!a.profileHiddenAt?`<a class="inspect-link" href="/players/${encodeURIComponent(a.username)}">Inspect profile</a>`:''}</div></div></article>
        <div class="vs-core"><span>VS</span><b>FT${firstTo}</b></div>
        <article class="team-side joining-side"><div class="team-side-head"><span>JOINING SIDE</span><span class="ready-pill ${joinerReady?'is-ready':''}">${b?(joinerReady?'READY':'NOT READY'):'OPEN'}</span></div><div class="team-player-line">${b?userAvatar(b,'lg'):'<span class="avatar lg">?</span>'}<div><strong>${b?`@${esc(b.username)}`:'Waiting...'}</strong><small>${b?'Captain':'Open seat'}</small>${b&&!b.profileHiddenAt?`<a class="inspect-link" href="/players/${encodeURIComponent(b.username)}">Inspect profile</a>`:''}</div></div></article>
      </div>
    </section>

    <section class="panel action-panel"><div class="panel-head"><h3>${m.status==='ready'?'Ready check':m.status==='waiting'?'Match status':'Result confirmation'}</h3><a href="/support?match=${encodeURIComponent(m.id)}">Need support?</a></div><div class="panel-body">${action||`<div class="empty">Spectator view only.</div>`}</div></section>

    <section class="panel match-rules-panel">
      <div class="panel-head"><div><small class="eyebrow">MATCH RULES</small><h3>Rules & match details</h3></div><a href="/rules">Full platform rules →</a></div>
      <div class="rules-layout">
        <div>
          <div class="rule-tabs"><button type="button" class="rule-tab active" data-rule-tab="selected">${esc(ruleset)}</button><button type="button" class="rule-tab" data-rule-tab="general">General</button></div>
          <div class="rule-panel active" data-rule-panel="selected">${ruleset==='Competitive'?competitiveRules:standardRules}</div>
          <div class="rule-panel" data-rule-panel="general">${standardRules}</div>
        </div>
        <aside class="match-detail-box"><small>MATCH ID</small><b>${esc(m.id)}</b><button type="button" class="ghost small" data-copy-text="${esc(m.id)}">Copy ID</button><small>SUPPORT</small><a class="button secondary" href="/support?match=${encodeURIComponent(m.id)}">Open support</a></aside>
      </div>
    </section>

    <script>
      (() => {
        const copy = async (text, button) => {
          try {
            await navigator.clipboard.writeText(text);
            const before = button.textContent;
            button.textContent = 'Copied!';
            button.classList.add('copied');
            setTimeout(() => { button.textContent = before; button.classList.remove('copied'); }, 1600);
          } catch {
            button.textContent = 'Copy failed';
          }
        };
        document.querySelectorAll('[data-copy-current]').forEach(btn => btn.addEventListener('click', () => copy(location.origin + location.pathname, btn)));
        document.querySelectorAll('[data-copy-text]').forEach(btn => btn.addEventListener('click', () => copy(btn.dataset.copyText, btn)));
        document.querySelectorAll('[data-rule-tab]').forEach(btn => btn.addEventListener('click', () => {
          document.querySelectorAll('[data-rule-tab]').forEach(x => x.classList.toggle('active', x === btn));
          document.querySelectorAll('[data-rule-panel]').forEach(x => x.classList.toggle('active', x.dataset.rulePanel === btn.dataset.ruleTab));
        }));
      })();
    </script>
  </main>`});
}

function liveMatchesPage(db,user,flash='',filters={}){
  const tab=filters.tab==='ongoing'?'ongoing':'available';
  const applyFilters=(items)=>{
    let list=items;
    if(filters.mode) list=list.filter(m=>m.mode===filters.mode);
    if(filters.region) list=list.filter(m=>m.region===filters.region);
    if(filters.entry) list=list.filter(m=>m.entryCents===Number(filters.entry));
    return list.slice().reverse();
  };
  const availableAll=db.matches.filter(m=>m.status==='waiting'&&m.visibility!=='private');
  const ongoingAll=db.matches.filter(m=>['ready','active','confirming','disputed','staff_review'].includes(m.status)&&m.visibility!=='private'&&m.spectatorVisible!==false);
  const shown=applyFilters(tab==='ongoing'?ongoingAll:availableAll);
  const mine=db.matches.filter(m=>matchPlayerIds(m).includes(user.id)).slice().reverse().slice(0,20);
  const href=(next)=>`/matches?tab=${next}${filters.mode?'&mode='+encodeURIComponent(filters.mode):''}${filters.region?'&region='+encodeURIComponent(filters.region):''}${filters.entry?'&entry='+encodeURIComponent(filters.entry):''}`;
  return layout({title:'Matches',user,active:'matches',flash,body:`<main class="app-shell live-matches-shell">
    <section class="page-head matches-page-head"><div><div class="eyebrow">PLAY NOW</div><h1>Live Matches</h1><p class="muted">Browse challenges waiting for players or watch matches already in progress.</p></div><div class="page-head-actions"><a class="button secondary" href="/matchmaking">Matchmaking</a><a class="button primary" href="/matches/create">+ Create match</a></div></section>
    <div class="live-match-tabs"><a class="${tab==='available'?'active':''}" href="${href('available')}">Available <span>${availableAll.length}</span></a><a class="${tab==='ongoing'?'active':''}" href="${href('ongoing')}">Ongoing <span>${ongoingAll.length}</span></a></div>
    <form class="filter-bar" method="get" action="/matches"><input type="hidden" name="tab" value="${tab}"><select name="mode"><option value="">All modes</option>${db.settings.modes.map(x=>`<option ${filters.mode===x?'selected':''}>${esc(x)}</option>`).join('')}</select><select name="region"><option value="">All regions</option>${db.settings.regions.map(x=>`<option ${filters.region===x?'selected':''}>${esc(x)}</option>`).join('')}</select><select name="entry"><option value="">All entries</option>${db.settings.allowedEntriesCents.map(x=>`<option value="${x}" ${String(filters.entry)===String(x)?'selected':''}>${money(x)}</option>`).join('')}</select><button class="secondary" type="submit">Apply filters</button><a class="filter-clear" href="/matches?tab=${tab}">Reset</a></form>
    <div class="section-title compact"><h2>${tab==='ongoing'?'Ongoing matches':'Available matches'} <span class="count-badge">${shown.length}</span></h2><span class="muted">${tab==='ongoing'?'Ready checks, active games and reviews':'Open public challenges'}</span></div>
    ${shown.length?`<section class="cards-grid">${shown.map(m=>matchCard(db,m,user)).join('')}</section>`:`<section class="panel empty-state"><b>${tab==='ongoing'?'No ongoing matches right now.':'No matches fit these filters.'}</b><span>${tab==='ongoing'?'Active matches will appear here automatically.':'Try another region/entry or create a challenge.'}</span></section>`}
    <div class="section-title"><h2>Your matches</h2></div><section class="panel">${mine.length?mine.map(m=>compactMatchRow(db,m,user)).join(''):`<div class="empty">You haven't created or joined a match yet.</div>`}</section>
  </main>`});
}

function createMatchPage(db,user,message=''){ return layout({title:'Create Match',user,active:'matches',body:`<main class="app-shell narrow"><section class="page-head"><div><div class="eyebrow">CREATE CHALLENGE</div><h1>Set up a match</h1><p class="muted">Choose the format, rules and score target. Your entry is locked when you create the challenge.</p></div></section>${message?`<div class="error">${esc(message)}</div>`:''}<form method="post" action="/matches/create" class="create-layout"><section class="panel form-panel stack"><label>Mode</label><div class="radio-grid">${db.settings.modes.map((m,i)=>`<label class="choice"><input type="radio" name="mode" value="${esc(m)}" ${i===0?'checked':''}><span><b>${esc(m)}</b><small>${m==='1v1'?'Solo duel':'Captain vs captain'}</small></span></label>`).join('')}</div><label>Region</label><div class="radio-grid three">${db.settings.regions.map((r,i)=>`<label class="choice compact-choice"><input type="radio" name="region" value="${esc(r)}" ${i===0?'checked':''}><span>${esc(r)}</span></label>`).join('')}</div><label>Ruleset</label><div class="radio-grid">${db.settings.rulesets.map((r,i)=>`<label class="choice"><input type="radio" name="ruleset" value="${esc(r)}" ${i===0?'checked':''}><span><b>${esc(r)}</b><small>${r==='Competitive'?'Tighter competitive rules':'Default PrivateFrontier rules'}</small></span></label>`).join('')}</div><label>First to</label><div class="radio-grid three">${db.settings.allowedFirstTo.map((v,i)=>`<label class="choice compact-choice"><input type="radio" name="firstTo" value="${v}" ${i===1?'checked':''}><span>First to ${v}</span></label>`).join('')}</div><label>Entry per side</label><div class="radio-grid four">${db.settings.allowedEntriesCents.map((v,i)=>`<label class="choice compact-choice"><input type="radio" name="entryCents" value="${v}" ${i===1?'checked':''}><span>${money(v)}</span></label>`).join('')}</div><button class="primary big" type="submit">Create challenge</button></section><aside class="create-summary"><div class="summary-card"><small>READY CHECK</small><strong>Both players</strong><p>The match does not start until both captains press Ready.</p></div><div class="summary-card"><small>RESULT LOGIC</small><strong>2 confirmations</strong><p>Both captains submit a winner. A disagreement moves the match to admin review.</p></div><div class="summary-card"><small>YOUR BALANCE</small><strong>${money(userBalance(db,user.id))}</strong><p>Test credits only in this build.</p></div></aside></form></main>`}); }

function matchPage(db,user,m,flash=''){
  const a=player(db,m.creatorId), b=player(db,m.joinerId);
  const isParticipant=[m.creatorId,m.joinerId].includes(user.id);
  const isCreator=m.creatorId===user.id;
  const opp=isCreator?b:a;
  const pot=m.entryCents*2;
  const prize=Math.floor(pot*(100-db.settings.platformFeePercent)/100);
  const report=m.reports?.find(r=>r.reporterId===user.id);
  const firstTo=Number(m.firstTo||5);
  const ruleset=m.ruleset||'Standard';
  const readyUserIds=Array.isArray(m.readyUserIds)?m.readyUserIds:[];
  const selfReady=readyUserIds.includes(user.id);
  const creatorReady=readyUserIds.includes(m.creatorId);
  const joinerReady=m.joinerId?readyUserIds.includes(m.joinerId):false;
  const stageIndex=m.status==='waiting'?0:m.status==='ready'?1:['active','confirming','disputed'].includes(m.status)?2:3;
  const stageLabels=['Waiting for opponent','Ready up','Match started','Match concluded'];
  const timeline=stageLabels.map((label,i)=>`<div class="match-step ${i<stageIndex?'done':i===stageIndex?'current':''}"><span>${i<stageIndex?'✓':i===stageIndex?'•':i+1}</span><b>${label}</b></div>`).join('');
  let action='';

  if(m.status==='waiting'){
    action=isCreator
      ?`<div class="action-state action-state-split"><div class="waiting-copy"><div class="pulse-dot"></div><div><b>Waiting for an opponent</b><span>Share the invite link. Your ${money(m.entryCents)} entry is locked.</span></div></div><form method="post" action="/matches/${esc(m.id)}/cancel" data-confirm="Cancel this match and refund your entry?"><button class="danger-outline big" type="submit">Cancel match</button></form></div>`
      :`<form method="post" action="/matches/${esc(m.id)}/join"><button class="primary big wide-button" type="submit">Join match · ${money(m.entryCents)}</button></form>`;
  } else if(m.status==='ready'){
    if(isParticipant){
      const readyButton=selfReady
        ?`<div class="success"><b>You are ready.</b><br>Waiting for the other captain.</div>`
        :`<form method="post" action="/matches/${esc(m.id)}/ready"><button class="primary big wide-button" type="submit">Ready up</button></form>`;
      const exitButton=isCreator
        ?`<form method="post" action="/matches/${esc(m.id)}/cancel" data-confirm="Cancel this match and refund both locked entries?"><button class="danger-outline" type="submit">Cancel before start</button></form>`
        :`<form method="post" action="/matches/${esc(m.id)}/leave" data-confirm="Leave before the match starts and refund your entry?"><button class="danger-outline" type="submit">Leave match</button></form>`;
      action=`<div class="ready-action"><div><p class="result-kicker">READY CHECK</p><p class="result-question">Both captains must confirm before the match starts.</p></div>${readyButton}<div class="prestart-exit">${exitButton}</div></div>`;
    } else {
      action=`<div class="neutral-box">Both captains are completing the ready check.</div>`;
    }
  } else if(isParticipant&&['active','confirming'].includes(m.status)){
    action=report
      ?`<div class="success">Your result is locked in. Waiting for the other captain.</div>`
      :`<div><div class="result-head"><div><p class="result-kicker">RESULT CONFIRMATION</p><p class="result-question">Who won this match?</p></div></div><div class="result-actions"><form method="post" action="/matches/${esc(m.id)}/report"><input type="hidden" name="winnerId" value="${esc(user.id)}"><button class="primary big" type="submit">I won</button></form><form method="post" action="/matches/${esc(m.id)}/report"><input type="hidden" name="winnerId" value="${esc(opp?.id||'')}"><button class="secondary big" type="submit">Opponent won</button></form></div></div>`;
  } else if(m.status==='disputed'){
    action=`<div class="error"><b>Results do not match.</b><br>Funds stay locked while an admin reviews the dispute.</div>`;
  } else if(m.status==='settled'){
    const w=player(db,m.winnerId);
    action=`<div class="success"><b>@${esc(w?.username||'unknown')} won ${money(m.prizeCents||prize)}</b><br>The match has been settled.</div>`;
  } else if(m.status==='cancelled'){
    action=`<div class="neutral-box">This match was cancelled and locked entries were refunded.</div>`;
  }

  const standardRules=`<ul class="match-rule-list"><li>Play the selected first-to score exactly as shown.</li><li>Both captains must confirm the final winner.</li><li>Leaving after both players ready is not supported.</li><li>Conflicting results move the match to staff review.</li></ul>`;
  const competitiveRules=`<ul class="match-rule-list"><li>Use the agreed competitive settings for the full match.</li><li>No exploits, automation, macros or outside assistance.</li><li>Keep evidence if a rule violation or disconnect occurs.</li><li>Staff may void or settle a disputed match after review.</li></ul>`;

  return layout({title:`${m.mode} ${m.region}`,user,active:'matches',flash,body:`<main class="app-shell match-shell">
    <div class="match-id-line"><a href="/matches">← Back to matches</a><span>${esc(m.id)}</span></div>

    <section class="match-command">
      <div class="match-command-title"><div><div class="eyebrow">PRIVATE MATCH</div><h1>${esc(m.mode)} · ${esc(ruleset)}</h1><p>Created ${fmtDate(m.createdAt)}</p></div><span class="status ${esc(m.status)}">${esc(m.status.toUpperCase())}</span></div>

      <div class="match-meta-grid">
        <div><small>GAME</small><b>Frontier</b></div>
        <div><small>PLATFORM</small><b>Roblox</b></div>
        <div><small>REGION</small><b>${esc(m.region)}</b></div>
        <div><small>RULESET</small><b>${esc(ruleset)}</b></div>
        <div><small>FIRST TO</small><b>${firstTo}</b></div>
        <div><small>ENTRY</small><b>${money(m.entryCents)}</b></div>
        <div><small>PRIZE</small><b>${money(prize)}</b></div>
        <div class="invite-meta"><small>INVITE</small><button type="button" class="copy-link-btn" data-copy-current>Copy Link</button></div>
      </div>

      <div class="match-timeline">${timeline}</div>

      <div class="team-duel-grid">
        <article class="team-side creator-side"><div class="team-side-head"><span>CREATING SIDE</span><span class="ready-pill ${creatorReady?'is-ready':''}">${creatorReady?'READY':'NOT READY'}</span></div><div class="team-player-line">${userAvatar(a,'lg')}<div><strong>@${esc(a?.username||'Unknown')}</strong><small>Captain</small>${a&&!a.profileHiddenAt?`<a class="inspect-link" href="/players/${encodeURIComponent(a.username)}">Inspect profile</a>`:''}</div></div></article>
        <div class="vs-core"><span>VS</span><b>FT${firstTo}</b></div>
        <article class="team-side joining-side"><div class="team-side-head"><span>JOINING SIDE</span><span class="ready-pill ${joinerReady?'is-ready':''}">${b?(joinerReady?'READY':'NOT READY'):'OPEN'}</span></div><div class="team-player-line">${b?userAvatar(b,'lg'):'<span class="avatar lg">?</span>'}<div><strong>${b?`@${esc(b.username)}`:'Waiting...'}</strong><small>${b?'Captain':'Open seat'}</small>${b&&!b.profileHiddenAt?`<a class="inspect-link" href="/players/${encodeURIComponent(b.username)}">Inspect profile</a>`:''}</div></div></article>
      </div>
    </section>

    <section class="panel action-panel"><div class="panel-head"><h3>${m.status==='ready'?'Ready check':m.status==='waiting'?'Match status':'Result confirmation'}</h3><a href="/support?match=${encodeURIComponent(m.id)}">Need support?</a></div><div class="panel-body">${action||`<div class="empty">Spectator view only.</div>`}</div></section>

    <section class="panel match-rules-panel">
      <div class="panel-head"><div><small class="eyebrow">MATCH RULES</small><h3>Rules & match details</h3></div><a href="/rules">Full platform rules →</a></div>
      <div class="rules-layout">
        <div>
          <div class="rule-tabs"><button type="button" class="rule-tab active" data-rule-tab="selected">${esc(ruleset)}</button><button type="button" class="rule-tab" data-rule-tab="general">General</button></div>
          <div class="rule-panel active" data-rule-panel="selected">${ruleset==='Competitive'?competitiveRules:standardRules}</div>
          <div class="rule-panel" data-rule-panel="general">${standardRules}</div>
        </div>
        <aside class="match-detail-box"><small>MATCH ID</small><b>${esc(m.id)}</b><button type="button" class="ghost small" data-copy-text="${esc(m.id)}">Copy ID</button><small>SUPPORT</small><a class="button secondary" href="/support?match=${encodeURIComponent(m.id)}">Open support</a></aside>
      </div>
    </section>

    <script>
      (() => {
        const copy = async (text, button) => {
          try {
            await navigator.clipboard.writeText(text);
            const before = button.textContent;
            button.textContent = 'Copied!';
            button.classList.add('copied');
            setTimeout(() => { button.textContent = before; button.classList.remove('copied'); }, 1600);
          } catch {
            button.textContent = 'Copy failed';
          }
        };
        document.querySelectorAll('[data-copy-current]').forEach(btn => btn.addEventListener('click', () => copy(location.origin + location.pathname, btn)));
        document.querySelectorAll('[data-copy-text]').forEach(btn => btn.addEventListener('click', () => copy(btn.dataset.copyText, btn)));
        document.querySelectorAll('[data-rule-tab]').forEach(btn => btn.addEventListener('click', () => {
          document.querySelectorAll('[data-rule-tab]').forEach(x => x.classList.toggle('active', x === btn));
          document.querySelectorAll('[data-rule-panel]').forEach(x => x.classList.toggle('active', x.dataset.rulePanel === btn.dataset.ruleTab));
        }));
      })();
    </script>
  </main>`});
}

function matchPage(db,user,m,flash=''){
  const a=player(db,m.creatorId), b=player(db,m.joinerId);
  const isParticipant=[m.creatorId,m.joinerId].includes(user.id);
  const isCreator=m.creatorId===user.id;
  const opp=isCreator?b:a;
  const pot=m.entryCents*2;
  const prize=Math.floor(pot*(100-db.settings.platformFeePercent)/100);
  const report=m.reports?.find(r=>r.reporterId===user.id);
  const firstTo=Number(m.firstTo||5);
  const ruleset=m.ruleset||'Standard';
  const readyUserIds=Array.isArray(m.readyUserIds)?m.readyUserIds:[];
  const selfReady=readyUserIds.includes(user.id);
  const creatorReady=readyUserIds.includes(m.creatorId);
  const joinerReady=m.joinerId?readyUserIds.includes(m.joinerId):false;
  const stageIndex=m.status==='waiting'?0:m.status==='ready'?1:['active','confirming','disputed'].includes(m.status)?2:3;
  const stageLabels=['Waiting for opponent','Ready up','Match started','Match concluded'];
  const timeline=stageLabels.map((label,i)=>`<div class="match-step ${i<stageIndex?'done':i===stageIndex?'current':''}"><span>${i<stageIndex?'✓':i===stageIndex?'•':i+1}</span><b>${label}</b></div>`).join('');
  let action='';

  if(m.status==='waiting'){
    action=isCreator
      ?`<div class="action-state action-state-split"><div class="waiting-copy"><div class="pulse-dot"></div><div><b>Waiting for an opponent</b><span>Share the invite link. Your ${money(m.entryCents)} entry is locked.</span></div></div><form method="post" action="/matches/${esc(m.id)}/cancel" data-confirm="Cancel this match and refund your entry?"><button class="danger-outline big" type="submit">Cancel match</button></form></div>`
      :`<form method="post" action="/matches/${esc(m.id)}/join"><button class="primary big wide-button" type="submit">Join match · ${money(m.entryCents)}</button></form>`;
  } else if(m.status==='ready'){
    if(isParticipant){
      const readyButton=selfReady
        ?`<div class="success"><b>You are ready.</b><br>Waiting for the other captain.</div>`
        :`<form method="post" action="/matches/${esc(m.id)}/ready"><button class="primary big wide-button" type="submit">Ready up</button></form>`;
      const exitButton=isCreator
        ?`<form method="post" action="/matches/${esc(m.id)}/cancel" data-confirm="Cancel this match and refund both locked entries?"><button class="danger-outline" type="submit">Cancel before start</button></form>`
        :`<form method="post" action="/matches/${esc(m.id)}/leave" data-confirm="Leave before the match starts and refund your entry?"><button class="danger-outline" type="submit">Leave match</button></form>`;
      action=`<div class="ready-action"><div><p class="result-kicker">READY CHECK</p><p class="result-question">Both captains must confirm before the match starts.</p></div>${readyButton}<div class="prestart-exit">${exitButton}</div></div>`;
    } else {
      action=`<div class="neutral-box">Both captains are completing the ready check.</div>`;
    }
  } else if(isParticipant&&['active','confirming'].includes(m.status)){
    action=report
      ?`<div class="success">Your result is locked in. Waiting for the other captain.</div>`
      :`<div><div class="result-head"><div><p class="result-kicker">RESULT CONFIRMATION</p><p class="result-question">Who won this match?</p></div></div><div class="result-actions"><form method="post" action="/matches/${esc(m.id)}/report"><input type="hidden" name="winnerId" value="${esc(user.id)}"><button class="primary big" type="submit">I won</button></form><form method="post" action="/matches/${esc(m.id)}/report"><input type="hidden" name="winnerId" value="${esc(opp?.id||'')}"><button class="secondary big" type="submit">Opponent won</button></form></div></div>`;
  } else if(m.status==='disputed'){
    action=`<div class="error"><b>Results do not match.</b><br>Funds stay locked while an admin reviews the dispute.</div>`;
  } else if(m.status==='settled'){
    const w=player(db,m.winnerId);
    action=`<div class="success"><b>@${esc(w?.username||'unknown')} won ${money(m.prizeCents||prize)}</b><br>The match has been settled.</div>`;
  } else if(m.status==='cancelled'){
    action=`<div class="neutral-box">This match was cancelled and locked entries were refunded.</div>`;
  }

  const standardRules=`<ul class="match-rule-list"><li>Play the selected first-to score exactly as shown.</li><li>Both captains must confirm the final winner.</li><li>Leaving after both players ready is not supported.</li><li>Conflicting results move the match to staff review.</li></ul>`;
  const competitiveRules=`<ul class="match-rule-list"><li>Use the agreed competitive settings for the full match.</li><li>No exploits, automation, macros or outside assistance.</li><li>Keep evidence if a rule violation or disconnect occurs.</li><li>Staff may void or settle a disputed match after review.</li></ul>`;

  return layout({title:`${m.mode} ${m.region}`,user,active:'matches',flash,body:`<main class="app-shell match-shell">
    <div class="match-id-line"><a href="/matches">← Back to matches</a><span>${esc(m.id)}</span></div>

    <section class="match-command">
      <div class="match-command-title"><div><div class="eyebrow">PRIVATE MATCH</div><h1>${esc(m.mode)} · ${esc(ruleset)}</h1><p>Created ${fmtDate(m.createdAt)}</p></div><span class="status ${esc(m.status)}">${esc(m.status.toUpperCase())}</span></div>

      <div class="match-meta-grid">
        <div><small>GAME</small><b>Frontier</b></div>
        <div><small>PLATFORM</small><b>Roblox</b></div>
        <div><small>REGION</small><b>${esc(m.region)}</b></div>
        <div><small>RULESET</small><b>${esc(ruleset)}</b></div>
        <div><small>FIRST TO</small><b>${firstTo}</b></div>
        <div><small>ENTRY</small><b>${money(m.entryCents)}</b></div>
        <div><small>PRIZE</small><b>${money(prize)}</b></div>
        <div class="invite-meta"><small>INVITE</small><button type="button" class="copy-link-btn" data-copy-current>Copy Link</button></div>
      </div>

      <div class="match-timeline">${timeline}</div>

      <div class="team-duel-grid">
        <article class="team-side creator-side"><div class="team-side-head"><span>CREATING SIDE</span><span class="ready-pill ${creatorReady?'is-ready':''}">${creatorReady?'READY':'NOT READY'}</span></div><div class="team-player-line">${userAvatar(a,'lg')}<div><strong>@${esc(a?.username||'Unknown')}</strong><small>Captain</small>${a&&!a.profileHiddenAt?`<a class="inspect-link" href="/players/${encodeURIComponent(a.username)}">Inspect profile</a>`:''}</div></div></article>
        <div class="vs-core"><span>VS</span><b>FT${firstTo}</b></div>
        <article class="team-side joining-side"><div class="team-side-head"><span>JOINING SIDE</span><span class="ready-pill ${joinerReady?'is-ready':''}">${b?(joinerReady?'READY':'NOT READY'):'OPEN'}</span></div><div class="team-player-line">${b?userAvatar(b,'lg'):'<span class="avatar lg">?</span>'}<div><strong>${b?`@${esc(b.username)}`:'Waiting...'}</strong><small>${b?'Captain':'Open seat'}</small>${b&&!b.profileHiddenAt?`<a class="inspect-link" href="/players/${encodeURIComponent(b.username)}">Inspect profile</a>`:''}</div></div></article>
      </div>
    </section>

    <section class="panel action-panel"><div class="panel-head"><h3>${m.status==='ready'?'Ready check':m.status==='waiting'?'Match status':'Result confirmation'}</h3><a href="/support?match=${encodeURIComponent(m.id)}">Need support?</a></div><div class="panel-body">${action||`<div class="empty">Spectator view only.</div>`}</div></section>

    <section class="panel match-rules-panel">
      <div class="panel-head"><div><small class="eyebrow">MATCH RULES</small><h3>Rules & match details</h3></div><a href="/rules">Full platform rules →</a></div>
      <div class="rules-layout">
        <div>
          <div class="rule-tabs"><button type="button" class="rule-tab active" data-rule-tab="selected">${esc(ruleset)}</button><button type="button" class="rule-tab" data-rule-tab="general">General</button></div>
          <div class="rule-panel active" data-rule-panel="selected">${ruleset==='Competitive'?competitiveRules:standardRules}</div>
          <div class="rule-panel" data-rule-panel="general">${standardRules}</div>
        </div>
        <aside class="match-detail-box"><small>MATCH ID</small><b>${esc(m.id)}</b><button type="button" class="ghost small" data-copy-text="${esc(m.id)}">Copy ID</button><small>SUPPORT</small><a class="button secondary" href="/support?match=${encodeURIComponent(m.id)}">Open support</a></aside>
      </div>
    </section>

    <script>
      (() => {
        const copy = async (text, button) => {
          try {
            await navigator.clipboard.writeText(text);
            const before = button.textContent;
            button.textContent = 'Copied!';
            button.classList.add('copied');
            setTimeout(() => { button.textContent = before; button.classList.remove('copied'); }, 1600);
          } catch {
            button.textContent = 'Copy failed';
          }
        };
        document.querySelectorAll('[data-copy-current]').forEach(btn => btn.addEventListener('click', () => copy(location.origin + location.pathname, btn)));
        document.querySelectorAll('[data-copy-text]').forEach(btn => btn.addEventListener('click', () => copy(btn.dataset.copyText, btn)));
        document.querySelectorAll('[data-rule-tab]').forEach(btn => btn.addEventListener('click', () => {
          document.querySelectorAll('[data-rule-tab]').forEach(x => x.classList.toggle('active', x === btn));
          document.querySelectorAll('[data-rule-panel]').forEach(x => x.classList.toggle('active', x.dataset.rulePanel === btn.dataset.ruleTab));
        }));
      })();
    </script>
  </main>`});
}

function profilePage(db,user,target=user){
  const s=userStats(db,target.id), bal=userBalance(db,target.id), self=target.id===user.id;
  const matches=db.matches.filter(m=>[m.creatorId,m.joinerId].includes(target.id)).slice().reverse().slice(0,12);
  const ranked=db.users.filter(u=>!u.isAdmin&&!u.leaderboardHiddenAt&&!u.profileHiddenAt&&!u.bannedAt)
    .map(u=>({u,s:userStats(db,u.id)})).sort((a,b)=>b.s.earnedCents-a.s.earnedCents);
  const rankIndex=ranked.findIndex(r=>r.u.id===target.id);
  const rank=rankIndex>=0?rankIndex+1:null;
  const visibility=(target.profileHiddenAt?'HIDDEN':target.leaderboardHiddenAt?'LEADERBOARD HIDDEN':'PUBLIC');
  return layout({title:`@${target.username}`,user,active:self?'profile':'players',body:`<main class="app-shell">
    <section class="inspect-hero">
      <div class="inspect-avatar-wrap">${userAvatar(target,'xl')}<span class="online-ring"></span></div>
      <div class="inspect-main">
        <div class="eyebrow">PLAYER PROFILE</div>
        <h1>@${esc(target.username)}</h1>
        <div class="profile-tags"><span>COMPETITOR</span>${target.discordId?'<span>DISCORD VERIFIED</span>':''}${rank?`<span>#${rank} GLOBAL</span>`:''}<span>${visibility}</span></div>
        <p>Joined ${new Date(target.createdAt).toLocaleDateString()}</p>
      </div>
      ${self?`<a class="button secondary profile-wallet" href="/wallet">Wallet <b>${money(bal)}</b></a>`:''}
    </section>
    <section class="inspect-stats">
      ${statCard('WINS',String(s.wins))}
      ${statCard('LOSSES',String(s.losses))}
      ${statCard('WIN RATE',`${pct(s.wins,s.matches)}%`)}
      ${statCard('EARNED',money(s.earnedCents))}
      ${statCard('PROFIT',money(s.profitCents),'',s.profitCents>=0?'good':'bad')}
      ${statCard('STREAK',String(s.streak))}
    </section>
    <div class="profile-grid inspect-grid">
      <section class="panel"><div class="panel-head"><h3>Match history</h3><span>${s.matches} settled</span></div>
        ${matches.length?matches.map(m=>compactMatchRow(db,m,target)).join(''):`<div class="empty">No match history yet.</div>`}
      </section>
      <aside class="panel profile-summary">
        <div class="panel-head"><h3>Overview</h3></div>
        <div class="summary-list">
          <span><small>Global rank</small><b>${rank?`#${rank}`:'Unranked'}</b></span>
          <span><small>Total matches</small><b>${s.matches}</b></span>
          <span><small>Total earned</small><b>${money(s.earnedCents)}</b></span>
          <span><small>Current streak</small><b>${s.streak}</b></span>
          <span><small>Profile status</small><b>${visibility}</b></span>
        </div>
      </aside>
    </div>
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

module.exports={esc,layout,tokenIcon,localTime,countdown,adminNav,accessPage,registerPage,loginPage,discordLoginPage,discordAccessDeniedPage,bannedPage,dashboardPage,matchesPage,liveMatchesPage,createMatchPage,matchPage,profilePage,playersPage,leaderboardPage,walletPage,teamsPage,createTeamPage,tournamentsPage,tournamentDetailPage,supportPage,supportThreadPage,supportAdminPage,rulesPage,adminPage};
