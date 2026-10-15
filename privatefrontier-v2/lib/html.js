const { CSP_MARK, jsonForScript } = require('./csp');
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
function logoMark(cls=''){ return `<span class="pf-logo${cls?' '+cls:''}"><img src="/brand/logo-144.webp" alt="" decoding="async" width="144" height="144"></span>`; }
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
// Staff role tag: Staff (teal), Moderator (navy blue), Admin (orange/gold), each with a moving
// shine. badge=true gives the short chat badge (STAFF, MOD, ADMIN).
function roleTag(user,small=false,badge=false){
  const roles=require('./roles'),role=roles.roleOf(user);
  if(!role)return '';
  const label=roles.ROLE_LABELS[role];
  // The wrapper carries the pulsing glow (two glow layers that cross-fade, on the graphics side;
  // styles.css "Role tag glow"), the tag itself the colours and the shine.
  return `<span class="role-tag-wrap rg-${role}"><span class="role-tag role-${role}${small?' small':''}" title="TokenBlox ${label}">${badge?roles.CHAT_BADGES[role]:label}</span></span>`;
}
// "STAFF · MOD" style eyebrow for staff pages.
function staffEyebrow(user){
  const role=require('./roles').roleOf(user);
  return role==='owner'?'ADMIN CONTROL':role==='mod'?'STAFF · MODERATOR':'STAFF';
}
// One tab bar shared by every staff page, so staff always know where they are and can jump
// between areas. Only the areas this person's role allows are shown, plus a staff search.
// Safety tip shown in match rooms, on Create match and on tournament pages.
function recordTip(kind='match'){
  const text=kind==='tournament'?'Record every tournament match from start to finish. A recording is your best proof if a result is disputed.'
    :kind==='create'?'Start recording before the match begins. A recording is your best proof if a result is disputed.'
    :'A recording is your best proof if a result is disputed.';
  return `<p class="pf-record-tip pf-record-${kind}" role="note"><span class="pf-record-dot" aria-hidden="true"></span><span>${kind==='match'?'<b>Tip:</b> always record your games.':'<b>Tip: always record your games.</b>'} ${text}</span></p>`;
}
// Columns for the staff bar: one row up to 10 sections, otherwise full rows (14 → 7 + 7,
// 15 → 5 + 5 + 5) so the grid stays symmetrical; half and half when nothing divides evenly.
function navCols(n){
  if(n<=10)return Math.max(1,n);
  for(let c=Math.min(10,Math.ceil(n/2));c>=Math.ceil(n/3);c--)if(n%c===0)return c;
  return Math.min(10,Math.ceil(n/2));
}
function adminNav(active='',db=null,user=null){
  const roles=require('./roles');
  const items=[
    ['overview','/admin','Overview','admin_panel'],
    ['players','/admin/players','Players','admin_panel'],
    ['matches','/admin/matches','Matches','match_control'],
    ['disputes','/admin/disputes','Match Disputes','disputes'],
    ['appeals','/admin/appeals','Appeals',['disputes','suspend_ban']],
    ['support','/admin/support','Support','support'],
    ['tournaments','/admin/tournaments','Tournaments','tournaments'],
    ['giftcards','/admin/gift-cards','Gift cards','gift_cards'],
    ['platform','/admin/platform','Platform',['platform','announcements']],
    ['audit','/admin/audit','Audit log','audit'],
    ['roles','/admin/roles','Roles','roles'],
    ['activity','/admin/activity','Owner window','owner_activity'],
    ['finance','/admin/finance','Finance','finance_view'],
    ['analytics','/admin/analytics','Analytics','finance_view'],
    ['countries','/admin/countries','Country Restrictions','finance_view'],
    ['security','/admin/security','Security','security']
  ].filter(([,,,perm])=>!db||!user||[].concat(perm).some(p=>roles.canView(db,user,p)));
  return `<div class="admin-nav-wrap"><div class="admin-nav-scroller" data-scroller><button class="admin-nav-arrow prev" type="button" data-scroll-dir="-1" aria-label="Show earlier sections" hidden>‹</button><nav class="admin-nav admin-nav-grid" aria-label="Staff sections" data-drag-scroll style="--nav-cols:${navCols(items.length)}">${items.map(([key,href,label])=>`<a class="${active===key?'active':''}${key==='activity'||key==='roles'||key==='security'||key==='finance'||key==='countries'||key==='analytics'?' owner-tab':''}" href="${href}"${active===key?' aria-current="page"':''}>${label}</a>`).join('')}</nav><button class="admin-nav-arrow next" type="button" data-scroll-dir="1" aria-label="Show more sections" hidden>›</button></div>${(()=>{const can=(k)=>!db||!user||roles.can(db,user,k);const q=(key,href,label)=>`<a class="button ${active===key?'primary active':'secondary'} small" href="${href}"${active===key?' aria-current="page"':''}>${label}</a>`;const quick=[can('admin_panel')?q('players','/admin/players','Find a player'):'',can('shop')?q('shop','/admin/shop','Shop settings'):'',can('gift_store')?q('giftstore','/admin/gift-store','Gift card store'):'',can('support')?q('support','/admin/support','Support queue'):''].join('');return quick?`<div class="admin-quick">${quick}</div>`:''})()}<form class="admin-search" method="get" action="/admin/search" role="search"><input name="q" placeholder="Search players, matches, tickets, codes…" aria-label="Staff search" autocomplete="off"><button class="secondary small" type="submit">Search</button></form></div><!--/admin-nav-->`;
}
// Every staff page shows its section bar first, so the bar sits in exactly the same place on
// every page (page titles and descriptions differ in height and used to push it up and down).
function staffNavFirst(body){
  const start=body.indexOf('<div class="admin-nav-wrap">'),endMark='<!--/admin-nav-->',end=body.indexOf(endMark);
  if(start<0||end<start)return body;
  const open=/<main\b[^>]*>/.exec(body);
  if(!open||open.index>start)return body;
  const at=open.index+open[0].length;
  return body.slice(0,at)+body.slice(start,end)+body.slice(at,start)+body.slice(end+endMark.length);
}

// guest: signed-out visitors get the guest shell (top bar with Login, the public pages in the
// sidebar). hideRobloxBanner: pages that are the Roblox step themselves.
function layout({ title, body, user=null, active='', flash='', guest=false, hideRobloxBanner=false }) {
  const guestShell = !user && guest;
  body = staffNavFirst(String(body));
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
  // One icon per sidebar item (the live 1v1 / 2v2 shortcuts have their own dot).
  const navIcons = {
    matches: icon('<path d="M14.5 17.5 3 6V3h3l11.5 11.5"/><path d="m13 19 6-6M16 16l4 4M19 21l2-2"/><path d="M9.5 6.5 14 2h3v3l-4.5 4.5"/><path d="m5 14-2 2 3 3 2-2"/>'),
    history: icon('<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5M12 7v5l3 2"/>'),
    tournaments: icon('<path d="M8 21h8M12 17v4M7 4h10v5a5 5 0 0 1-10 0zM17 5h3a3 3 0 0 1-3 4M7 5H4a3 3 0 0 0 3 4"/>'),
    leaderboard: icon('<path d="M4 20V11h5v9M9 20V5h6v15M15 20v-7h5v7M2 20h20"/>'),
    teams: icon('<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.9M16 3.1a4 4 0 0 1 0 7.8"/>'),
    referrals: icon('<circle cx="9" cy="7" r="4"/><path d="M2 21v-2a4 4 0 0 1 4-4h6a4 4 0 0 1 4 4v2M19 8v6M22 11h-6"/>'),
    giveaways: icon('<rect x="3" y="8" width="18" height="4" rx="1"/><path d="M12 8v13M19 12v7a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2v-7"/><path d="M7.5 8a2.5 2.5 0 0 1 0-5C11 3 12 8 12 8s1-5 4.5-5a2.5 2.5 0 0 1 0 5"/>'),
    shop: icon('<path d="M6 2 3 6v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6l-3-4z"/><path d="M3 6h18M16 10a4 4 0 0 1-8 0"/>'),
    giftstore: icon('<rect x="2" y="5" width="20" height="14" rx="2"/><path d="M2 10h20M7 15h4"/>'),
    wallet: icon('<path d="M20 12V8H6a2 2 0 0 1 0-4h12v4"/><path d="M4 6v12a2 2 0 0 0 2 2h14v-4"/><path d="M18 12a2 2 0 0 0 0 4h4v-4z"/>'),
    profile: icon('<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>'),
    home: icon('<path d="m3 11 9-8 9 8"/><path d="M5 10v10h14V10"/><path d="M10 20v-6h4v6"/>'),
    dashboard: icon('<path d="m3 11 9-8 9 8"/><path d="M5 10v10h14V10"/><path d="M10 20v-6h4v6"/>'),
    support: icon('<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="3.5"/><path d="m5.6 5.6 4 4M14.4 14.4l4 4M18.4 5.6l-4 4M9.6 14.4l-4 4"/>'),
    admin: icon('<path d="M12 3 4 6v6c0 5 3.5 8 8 9 4.5-1 8-4 8-9V6z"/><path d="m9 12 2 2 4-4"/>')
  };
  // One navigation list drives the desktop sidebar and the phone menu, so both always show
  // the same places in the same order.
  const navSections = user ? [
    // Home is the logo (and a Home link until Roblox is linked), Notifications is the bell and
    // Settings is the gear in the top bar.
    { sec:'PLAY', tone:'play', items:[...(require('./onboarding').robloxConnected(user)?[]:[['dashboard','/dashboard','Home']]),['matches','/matches','Matches',user.unreadMatchCount],['history','/history','Match history'],['tournaments','/tournaments','Tournaments'],['leaderboard','/leaderboard','Leaderboard']] },
    { sec:'SOCIAL', tone:'social', items:[['teams','/teams','Teams',user.unreadTeamCount],['giveaways','/giveaways','Giveaways'],['referrals','/referrals','Referrals']] },
    { sec:'ACCOUNT', tone:'account', items:[['shop','/shop','Shop'],['giftstore','/gift-cards','Gift cards'],['wallet','/wallet','Wallet'],['profile','/profile','Profile'],['support','/support','Support',user.unreadSupportCount]] },
    ...(user.isAdmin ? [{ sec:'STAFF', tone:'staff', items:[['admin','/admin','Admin']] }] : [])
  ] : guestShell ? [
    // Guests browse tournaments and the leaderboard; the rest asks them to log in (data-login-required).
    { sec:'PLAY', tone:'play', items:[['home','/','Home'],['tournaments','/tournaments','Tournaments'],['leaderboard','/leaderboard','Leaderboard'],['matches','/matches','Matches',0,true],['history','/history','Match history',0,true]] }
  ] : [];
  const navLink = ([k,h,l,c,locked]) => `<a class="nav-item${active===k?' active':''}${locked?' locked':''}" href="${h}"${active===k?' aria-current="page"':''}${locked?' data-login-required title="Log in with Discord to open this"':''}><i class="nav-icon">${navIcons[k]||''}</i><span class="nav-label">${l}</span>${c?`<span class="nav-count">${Math.min(99,c)}</span>`:''}</a>`;
  const liveLinks = (Array.isArray(user?.activeMatches) ? user.activeMatches : []).map(m=>`<a class="nav-live-match ${m.status==='waiting'?'waiting':'live'}" href="/matches/${esc(m.id)}" title="${m.status==='waiting'?'Waiting for an opponent':'Live match'}"><i aria-hidden="true"></i>${esc(m.mode)}</a>`).join('');
  const withLive = (it) => navLink(it) + (it[0]==='matches' ? liveLinks : '');
  const sidebarNav = navSections.map(s=>`<div class="sidebar-section nav-tone-${s.tone}"><small class="nav-category">${s.sec}</small>${s.items.map(withLive).join('')}</div>`).join('');
  const mobileNav = navSections.map(s=>`<div class="mobile-nav-section nav-tone-${s.tone}"><small class="nav-category">${s.sec}</small>${s.items.map(withLive).join('')}</div>`).join('');
  const recent = Array.isArray(user?.recentNotifications) ? user.recentNotifications : [];
  const bellMenu = user ? `<details class="notif-menu"><summary class="nav-icon-link notification-link ${active==='notifications'?'active':''}" title="Notifications" aria-label="Notifications${unread?` (${unread} unread)`:''}">${icons.bell}${unread?`<span class="notification-badge">${unread>99?'99+':unread}</span>`:''}</summary><div class="notif-popover" role="menu"><div class="notif-popover-head"><b>Notifications</b><div class="notif-head-actions">${unread?`<form method="post" action="/notifications/read-all"><button class="ghost small" type="submit">Mark all read</button></form>`:'<span class="muted">All caught up</span>'}<a class="notif-settings" href="/notifications" title="Open the notifications inbox" aria-label="Open the notifications inbox">${icons.settings}</a></div></div>${recent.length?recent.map(n=>`<a class="notif-popover-row ${n.readAt?'':'unread'}" href="/notifications/${esc(n.id)}/open" role="menuitem"><span class="notification-dot"></span><span><b>${esc(n.title)}</b><small>${esc(n.message||'')}</small><em>${localTime(n.createdAt,'relative')}</em></span></a>`).join(''):'<div class="notif-popover-empty">No notifications yet.</div>'}<a class="notif-popover-all" href="/notifications">View all notifications →</a></div></details>` : '';
  const social = user || guestShell ? socialLinksHtml(user?._db || require('./store').loadDb()) : '';
  const nav = user ? `<aside class="sidebar"><a class="sidebar-brand" href="/dashboard" aria-label="TokenBlox: Home">${logoMark('brand-logo')}<span class="brand-word">TOKEN<b>BLOX</b></span></a><nav class="sidebar-nav" aria-label="Main">${sidebarNav}</nav><div class="sidebar-footer"><button type="button" class="sidebar-tokens" data-open-dialog="tokenPop">${tokenIcon('small')} Get Tokens</button></div></aside><div class="main-wrap"><header class="topbar"><form class="topbar-search" action="/search" method="get" autocomplete="off">${icons.search}<input id="globalPlayerSearch" type="search" name="q" placeholder="Search players, Discord or Roblox..." aria-label="Search players by name, Discord or Roblox" autocomplete="off"><div id="playerSearchPopover" class="player-search-popover" hidden></div></form><div class="topbar-right">${social}<button type="button" class="balance-pill" data-open-dialog="tokenPop" aria-label="Your Tokens: buy, tip or redeem" title="Buy, tip or redeem Tokens">${tokenIcon('small')}${esc(headerBalance)}</button>${bellMenu}<a class="user-pill" href="/profile" aria-label="Your profile">${streamer&&user?.streamerMode?.hideUsername?`<span class="mini-avatar">${initials(headerName)}</span>`:userAvatar(user,'pill-avatar')}<span><b class="${user&&!(streamer&&user.streamerMode?.hideUsername)?vipClass(user).trim():''}">${esc(headerName)}</b>${headerName===user?.username?'':`<small>${esc(headerUsername)}</small>`}</span></a><a class="icon-btn topbar-settings${active==='settings'?' active':''}" href="/settings" title="Settings" aria-label="Settings">${icons.settings}</a><form method="post" action="/logout" data-confirm="Sign out of TokenBlox? Your Discord account will stay connected, and you can sign back in anytime."><button class="icon-btn" title="Sign out" aria-label="Sign out" type="submit">${icons.logout}</button></form><details class="mobile-nav"><summary class="icon-btn" aria-label="Open menu">${icons.menu}</summary><nav class="mobile-nav-panel" aria-label="Mobile">${mobileNav}</nav></details></div></header>` : '';
  const guestNav = guestShell ? `<aside class="sidebar"><a class="sidebar-brand" href="/" aria-label="TokenBlox home">${logoMark('brand-logo')}<span class="brand-word">TOKEN<b>BLOX</b></span></a><nav class="sidebar-nav" aria-label="Main">${sidebarNav}</nav></aside><div class="main-wrap"><header class="topbar guest-topbar"><a class="topbar-brand" href="/" aria-label="TokenBlox home">${logoMark('brand-logo')}<span class="brand-word">TOKEN<b>BLOX</b></span></a><div class="topbar-right">${social}<a class="button discord-login" href="/auth/discord" data-login-link rel="nofollow">${brandIcon('discord')}<span>Login</span></a><details class="mobile-nav"><summary class="icon-btn" aria-label="Open menu">${icons.menu}</summary><nav class="mobile-nav-panel" aria-label="Mobile">${mobileNav}</nav></details></div></header>` : '';
  // Signed in without Roblox: one slim warning under the top bar until Roblox is connected.
  const robloxBanner = user && !user.isAdmin && !hideRobloxBanner && !user.connections?.roblox?.connected && require('./connections').configured('roblox')
    ? `<div class="roblox-banner" role="status"><span class="roblox-banner-text"><b>Roblox Account Not Connected</b><span>Connect your Roblox account to unlock all features.</span></span><a class="button small roblox-banner-cta" href="/connections/roblox?from=settings" data-roblox-connect>Connect</a></div>` : '';
  const pausedFeatures = maintenance && !maintenance.enabled ? Object.entries(MAINTENANCE_FEATURES).filter(([key]) => maintenance[key]).map(([, f]) => f.label) : [];
  // Wind-down (finance review, October 2026): shown first, above any maintenance notice.
  const windDownBanner = maintenance?.windDown ? '<div class="maintenance-banner" role="status"><b>Winding down</b><span>New purchases, matches, tournaments, tips and the Shop are closed. Withdrawals, refunds, gift card redemption and the gift card store stay open.</span></div>' : '';
  const maintenanceBanner = windDownBanner + (maintenance?.enabled
    ? `<div class="maintenance-banner" role="status"><b>Maintenance</b><span>${esc(maintenance.message || 'Some TokenBlox features are temporarily limited.')}</span></div>`
    : pausedFeatures.length ? `<div class="maintenance-banner partial" role="status"><b>Paused right now</b><span>${esc(pausedFeatures.join(' · '))}${maintenance.message ? ' — ' + esc(maintenance.message) : ''}</span></div>` : '');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>${esc(title)} · TokenBlox</title><link rel="preload" href="/fonts/rubik-latin.woff2" as="font" type="font/woff2" crossorigin><link rel="icon" href="/brand/logo-144.webp" type="image/webp" sizes="144x144"><link rel="apple-touch-icon" href="/brand/logo-256.png"><link rel="stylesheet" href="/styles.css?v=${require('./assets').version('/styles.css')}" data-pf-asset><script nonce="${CSP_MARK}" data-layout>document.documentElement.style.setProperty('--pf-clock',(Date.now()/1000%86400).toFixed(2)+'s');try{const r=document.referrer?new URL(document.referrer):null;if((performance.getEntriesByType('navigation')[0]||{}).type!=='reload'&&!(r&&r.origin===location.origin&&r.pathname===location.pathname))document.documentElement.classList.add('pf-open')}catch{}try{const n=performance.getEntriesByType('navigation')[0];if(n&&n.deliveryType==='navigational-prefetch'&&Date.now()-${Date.now()}>${require('./prefetch').MAX_AGE_MS})location.reload()}catch{}</script></head><body class="${user||guestShell?'app-body':'guest-body'}${guestShell?' guest-app':''}"${user?' data-signed-in="1"':''}${guestShell?' data-guest="1"':''}${user&&!user.isAdmin&&!user.connections?.roblox?.connected&&require('./connections').configured('roblox')?' data-needs-roblox="1" data-roblox-free="'+esc(require('./onboarding').ROBLOX_FREE_ACTIONS.source)+'"':''}><div class="reef-layer" aria-hidden="true">${robloxField()}</div>${nav}${guestNav}${robloxBanner}${maintenanceBanner}${user&&require('./sandbox').on()?'<div class="sandbox-banner" role="note"><b>SANDBOX</b> Test money only. Nothing real is charged or paid out.</div>':''}${user&&user.previewRole?`<div class="preview-banner" role="status"><b>PREVIEW</b><span>You are seeing TokenBlox as a ${esc(require('./roles').ROLE_LABELS[user.previewRole])} would (role permissions only). Read-only: nothing can be changed. Ends ${localTime(user.previewUntil,'time')}.</span><form method="post" action="/admin/preview/exit"><button class="button small" type="submit">Exit preview</button></form></div>`:''}${flash?`<div class="flash">${esc(flash)}</div>`:''}${body}${user&&user._db?require('./v9html').tokenPopup(user._db,user):''}<footer class="footer site-footer"><div class="site-footer-links">${logoMark('footer-logo')}<b>TokenBlox</b><nav aria-label="Legal and help"><a href="/terms">Terms of Service</a><a href="/privacy">Privacy Policy</a><a href="/rules">Rules</a>${user?'<a href="/support">Support</a>':''}</nav>${user?`<div class="footer-search" role="search"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg><input type="search" id="settingsSearch" placeholder="Search settings and options…" aria-label="Search settings and options" autocomplete="off" aria-controls="settingsSearchList" aria-expanded="false"><div class="footer-search-pop" id="settingsSearchList" role="listbox" hidden></div><script type="application/json" id="settingsIndex">${JSON.stringify(require('./settingsIndex').indexFor(user._db||null,user)).replace(/</g,'\\u003c')}</script></div>`:''}</div><span class="site-footer-copy">© ${new Date().getFullYear()} TokenBlox. All rights reserved. 18+ only. Not affiliated with Roblox Corporation.</span></footer>${user||guestShell?'</div>':''}<script nonce="${CSP_MARK}" data-layout>(()=>{let pending=null;const dlg=document.createElement('dialog');dlg.className='pf-confirm';dlg.dataset.keep='1';dlg.setAttribute('aria-labelledby','pfConfirmTitle');dlg.innerHTML='<form method="dialog"><h3 id="pfConfirmTitle"></h3><p></p><div class="pf-confirm-actions"><button value="cancel" class="secondary" type="submit">Cancel</button><button value="ok" type="submit">Confirm</button></div></form>';document.body.appendChild(dlg);document.addEventListener('submit',e=>{const f=e.target;if(!(f instanceof HTMLFormElement)||f.method==='dialog')return;const msg=f.dataset.confirm;if(!msg||f.dataset.confirmed==='1')return;e.preventDefault();e.stopImmediatePropagation();pending={form:f,submitter:e.submitter||null};const danger=f.dataset.confirmTone==='danger'||Boolean(f.querySelector('button.danger,button.danger-outline'));dlg.querySelector('h3').textContent=f.dataset.confirmTitle||(danger?'Please confirm':'Are you sure?');dlg.querySelector('p').textContent=msg;const ok=dlg.querySelector('[value=ok]');ok.textContent=f.dataset.confirmLabel||(e.submitter&&e.submitter.textContent.trim())||'Confirm';ok.className=danger?'danger':'primary';dlg.showModal();ok.focus()},true);dlg.addEventListener('close',()=>{const p=pending;pending=null;if(dlg.returnValue!=='ok'||!p)return;p.form.dataset.confirmed='1';if(p.form.requestSubmit)p.form.requestSubmit(p.submitter&&p.submitter.form===p.form?p.submitter:undefined);else p.form.submit();setTimeout(()=>{delete p.form.dataset.confirmed},1500)});document.addEventListener('submit',e=>{const f=e.target;if(e.defaultPrevented||!(f instanceof HTMLFormElement)||f.method==='dialog'||f.method==='get')return;const b=e.submitter||f.querySelector('button[type=submit],button:not([type])');if(!b)return;setTimeout(()=>{b.disabled=true;b.classList.add('is-loading');b.setAttribute('aria-busy','true')},0)});window.addEventListener('pageshow',()=>document.querySelectorAll('button.is-loading').forEach(b=>{b.disabled=false;b.classList.remove('is-loading');b.removeAttribute('aria-busy')}))})()</script><script nonce="${CSP_MARK}" data-layout>(()=>{const menus='details.notif-menu,details.mobile-nav,details.sticker-picker';document.addEventListener('click',e=>{document.querySelectorAll(menus+'[open]').forEach(d=>{if(!d.contains(e.target))d.open=false})});document.addEventListener('keydown',e=>{if(e.key==='Escape')document.querySelectorAll(menus+'[open]').forEach(d=>d.open=false)});document.addEventListener('toggle',e=>{const d=e.target;if(!(d instanceof HTMLDetailsElement)||!d.matches(menus)||!d.open)return;document.querySelectorAll(menus+'[open]').forEach(o=>{if(o!==d)o.open=false})},true)})()</script><script nonce="${CSP_MARK}" data-layout>document.addEventListener('click',async e=>{const b=e.target.closest('[data-copy]');if(!b||b.dataset.copied)return;try{await navigator.clipboard.writeText(b.dataset.copy);const old=b.innerHTML;b.dataset.copied='1';(b.querySelector('b')||b).textContent='Copied';setTimeout(()=>{b.innerHTML=old;delete b.dataset.copied},1000)}catch{}})</script><script nonce="${CSP_MARK}" data-layout>(()=>{const F={datetime:{weekday:'short',month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'},date:{month:'short',day:'numeric',year:'numeric'},time:{hour:'2-digit',minute:'2-digit'},short:{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'}};const pad=n=>String(n).padStart(2,'0');const T={year:'numeric',month:'numeric',day:'numeric',hour:'numeric',minute:'numeric',second:'numeric'};const rel=(d,c)=>{const s=Math.round((Date.now()-d)/1000),a=Math.abs(s);const u=a<60?[s,'second']:a<3600?[Math.round(s/60),'minute']:a<86400?[Math.round(s/3600),'hour']:[Math.round(s/86400),'day'];try{return(c.rel||(c.rel=new Intl.RelativeTimeFormat(undefined,{numeric:'auto'}))).format(-u[0],u[1])}catch{return d.toLocaleString()}};let C=null,Z=0;window.pfLocalize=(root=document)=>{const z=new Date().getTimezoneOffset();if(!C||z!==Z){C=new Map();Z=z}const c=C,fmt=o=>c.get(o)||c.set(o,new Intl.DateTimeFormat(undefined,o)).get(o);root.querySelectorAll('time[data-local]').forEach(el=>{const d=new Date(el.getAttribute('datetime'));if(isNaN(d))return;const s=el.dataset.local;el.textContent=s==='relative'?rel(d,c):fmt(F[s]||F.datetime).format(d);el.title=fmt(T).format(d)})};window.pfLocalize();document.addEventListener('pf:page',()=>{window.pfLocalize();initInputs();tick()});const cdText=el=>{const ms=new Date(el.dataset.countdown)-Date.now();if(ms<=0)return el.dataset.done||'Now';const t=Math.floor(ms/1000),d=Math.floor(t/86400),h=Math.floor(t%86400/3600),m=Math.floor(t%3600/60),s=t%60;return d?d+'d '+h+'h '+m+'m':h?h+'h '+pad(m)+'m':m+'m '+pad(s)+'s'};const cdSet=el=>{const v=cdText(el);if(el.textContent!==v)el.textContent=v};const cdOn=new Set(),cdAll=new Set();const cdIO=window.IntersectionObserver?new IntersectionObserver(es=>es.forEach(e=>{if(e.isIntersecting){cdOn.add(e.target);cdSet(e.target)}else cdOn.delete(e.target)})):null;const tick=()=>document.querySelectorAll('[data-countdown]').forEach(el=>{if(!cdIO){cdSet(el);return}if(!el.__pfCd){el.__pfCd=1;cdSet(el);cdIO.observe(el);cdAll.add(el)}});tick();setInterval(()=>{if(cdIO)cdAll.forEach(el=>{if(!el.isConnected){cdAll.delete(el);cdOn.delete(el);cdIO.unobserve(el)}});if(document.hidden)return;tick();cdOn.forEach(cdSet)},1000);document.addEventListener('pf:leave',()=>{if(cdIO){cdIO.disconnect();cdOn.clear();cdAll.clear();document.querySelectorAll('[data-countdown]').forEach(el=>{el.__pfCd=0})}});const localValue=d=>d.getFullYear()+'-'+pad(d.getMonth()+1)+'-'+pad(d.getDate())+'T'+pad(d.getHours())+':'+pad(d.getMinutes());function initInputs(){document.querySelectorAll('input[data-iso-target]').forEach(inp=>{if(inp.hasAttribute('data-min-now'))inp.min=localValue(new Date(Date.now()+60000));if(inp.dataset.initial&&!inp.value){const d=new Date(inp.dataset.initial);if(!isNaN(d))inp.value=localValue(d)}})}initInputs();document.addEventListener('submit',e=>{e.target.querySelectorAll('input[data-iso-target]').forEach(inp=>{const name=inp.dataset.isoTarget,iso=e.target.querySelector('input[name="'+name+'"]'),tz=e.target.querySelector('input[name="'+name+'Tz"]');const d=inp.value?new Date(inp.value):null;if(iso)iso.value=d&&!isNaN(d)?d.toISOString():'';if(tz)tz.value=d&&!isNaN(d)?d.getTimezoneOffset():''})},true)})()</script><script nonce="${CSP_MARK}" data-layout>(()=>{let timer=0,controller=null;const box=()=>document.getElementById('playerSearchPopover');const close=()=>{const b=box();if(b){b.hidden=true;b.replaceChildren()}};const render=(players,q)=>{const b=box();if(!b)return;b.replaceChildren();if(!q){close();return}const head=document.createElement('div');head.className='player-search-popover-head';head.textContent='PLAYERS';b.appendChild(head);if(!players.length){const empty=document.createElement('div');empty.className='player-search-empty';empty.textContent='No players found';b.appendChild(empty)}else players.forEach(p=>{const a=document.createElement('a');a.className='player-search-option';a.href='/players/'+encodeURIComponent(p.username);const av=document.createElement('span');av.className='mini-avatar';av.textContent=(p.displayName||p.username||'?').slice(0,2).toUpperCase();const info=document.createElement('span');const name=document.createElement('b');name.textContent=p.displayName||p.username;const meta=document.createElement('small');meta.textContent='@'+p.username+' · '+p.wins+'W '+p.losses+'L'+(p.matchedOn&&p.matchedOn!=='username'&&p.matchedOn!=='display name'?' · '+p.matchedOn:'');if(p.vip)name.className='vip-name';info.append(name,meta);a.append(av,info);b.appendChild(a)});const all=document.createElement('a');all.className='player-search-all';all.href='/search?q='+encodeURIComponent(q);all.textContent='View search results →';b.appendChild(all);b.hidden=false};const search=input=>{clearTimeout(timer);const q=input.value.trim();if(q.length<1){if(controller)controller.abort();close();return}timer=setTimeout(async()=>{if(controller)controller.abort();controller=new AbortController();try{const res=await fetch('/api/search/players?q='+encodeURIComponent(q),{headers:{Accept:'application/json'},signal:controller.signal});if(!res.ok)return close();const data=await res.json();render(Array.isArray(data.players)?data.players:[],q)}catch(err){if(err.name!=='AbortError')close()}},140)};document.addEventListener('input',e=>{if(e.target.id==='globalPlayerSearch')search(e.target)});document.addEventListener('focusin',e=>{if(e.target.id==='globalPlayerSearch'&&e.target.value.trim())search(e.target)});document.addEventListener('click',e=>{if(!e.target.closest('.topbar-search'))close()});document.addEventListener('keydown',e=>{if(e.key==='Escape')close()});document.addEventListener('pf:leave',()=>{clearTimeout(timer);if(controller)controller.abort()})})()</script>${user||guestShell?'<script src="/app.js?v='+require('./assets').version('/app.js')+'" defer data-pf-asset></script>':''}</body></html>`;
}

function discordLoginPage({message='',inviteUrl='',configured=true}={}){
  return layout({title:'Discord Access',body:`<main class="app-shell login-app"><header class="brandbar"><div class="brand">${logoMark('bar-logo')}<span>TOKEN</span><b>BLOX</b></div><span class="access">DISCORD ACCESS</span></header><section class="verify-grid"><div class="verify-main"><section class="hero">${logoMark('login-emblem')}<h1>Join. Sign in. Play.</h1><p>TokenBlox uses the official Discord server for access. Join the server, then sign in here with the same Discord account.</p></section>${message?`<div class="status-strip status-error">${esc(message)}</div>`:''}<section class="steps"><article class="module"><div class="module-head"><span class="index">1</span><h2>Join the Discord server</h2></div><p>Already in the server? Skip to step 2.</p>${inviteUrl?`<a class="action muted-action" href="${esc(inviteUrl)}" target="_blank" rel="noopener">Join server</a>`:`<span class="action muted-action disabled-action">Invite not configured</span>`}</article><article class="module"><div class="module-head"><span class="index">2</span><h2>Sign in with Discord</h2></div><p>Use the Discord account that is in the server.</p>${configured?`<a class="action" href="/auth/discord"><span class="discord-dot">●</span> Sign in with Discord</a>`:`<span class="action disabled-action">Login not configured</span>`}</article></section><div class="status-strip">18+ only. By signing in you confirm that you are 18 or older (or the age of majority where you live, if higher) and accept the <a href="/terms">Terms of Service</a>, <a href="/privacy">Privacy Policy</a> and <a href="/rules">Rules</a>.</div></div></section></main>`});
}

function discordAccessDeniedPage(message='Discord access required.',inviteUrl=''){
  return layout({title:'Discord Access Required',body:`<main class="access-shell"><section class="access-card banned-card">${logoMark('card-emblem')}<div class="private-badge danger-badge">ACCESS RESTRICTED</div><h2>TokenBlox access unavailable</h2><p class="muted">${esc(message)}</p>${inviteUrl?`<a class="button secondary big" href="${esc(inviteUrl)}" target="_blank" rel="noopener">Open TokenBlox Discord</a>`:''}<a class="button primary big" href="/login">Try Discord login again</a><a class="button ghost big" href="/appeal">Appeal a ban</a></section></main>`});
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
// The answer to an action whose save failed (group commit: the batch it was in could not be
// written). Nothing it changed was kept, so the person goes back to the same form and presses the
// button again; the form's _idem / requestKey is forgotten by the server, so that runs it fresh.
// `back` is a same-site path (the page the form was on); with app.js loaded, the button goes back
// in the browser's history instead, which keeps what was typed in the form.
function notSavedPage({user=null,back='/'}={}){
  const href=/^\/(?!\/)[^\s"'<>\\]*$/.test(String(back||''))?String(back):'/';
  return errorPage({status:503,user,title:'Not saved, please try again',message:'Something went wrong while saving, so nothing from that action was kept. Go back and press the button again.',actions:`<a class="button primary" href="${esc(href)}" data-history-back>Go back and try again</a>${user?'<a class="button secondary" href="/support">Contact support</a>':''}`});
}
function bannedPage(message='Access blocked'){ return layout({title:'Access Blocked',body:`<main class="access-shell"><section class="access-card banned-card">${logoMark('card-emblem')}<div class="private-badge danger-badge">ACCESS BLOCKED</div><h2>TokenBlox access denied</h2><p class="muted">${esc(message)}</p><p class="tiny">If you think this is a mistake, contact TokenBlox support in Discord.</p><a class="button secondary big" href="/appeal">Appeal this ban</a></section></main>`}); }
function statCard(label,value,sub='',tone=''){ return `<article class="stat ${tone}"><div class="stat-label">${esc(label)}</div><div class="stat-value">${esc(value)}</div>${sub?`<div class="stat-sub">${esc(sub)}</div>`:''}</article>`; }
// Brand icons for linked accounts (Discord, Roblox, Twitch, X), drawn in the current colour.
const BRAND_PATHS={
  discord:'M19.3 5.3A16.6 16.6 0 0 0 15.2 4l-.5 1a15 15 0 0 0-5.4 0l-.5-1a16.5 16.5 0 0 0-4.1 1.3C2.1 9.2 1.4 13 1.7 16.8a16.7 16.7 0 0 0 5 2.6l1.1-1.7a10.8 10.8 0 0 1-1.7-.8l.4-.3a11.9 11.9 0 0 0 11 0l.4.3c-.5.3-1.1.6-1.7.8l1.1 1.7a16.6 16.6 0 0 0 5-2.6c.4-4.4-.6-8.2-3-11.5zM8.7 14.5c-1 0-1.8-.9-1.8-2s.8-2 1.8-2 1.8.9 1.8 2-.8 2-1.8 2zm6.6 0c-1 0-1.8-.9-1.8-2s.8-2 1.8-2 1.8.9 1.8 2-.8 2-1.8 2z',
  roblox:'M5.2 2 2 18.8 18.8 22 22 5.2zm8.6 12.8-4.6-.9.9-4.6 4.6.9z',
  twitch:'M11.571 4.714h1.715v5.143H11.57zm4.715 0H18v5.143h-1.714zM6 0 1.714 4.286v15.428h5.143V24l4.286-4.286h3.428L22.286 12V0zm14.571 11.143-3.428 3.428h-3.429l-3 3v-3H6.857V1.714h13.714z',
  x:'M18.901 1.153h3.68l-8.04 9.19L24 22.846h-7.406l-5.8-7.584-6.638 7.584H.474l8.6-9.83L0 1.154h7.594l5.243 6.932zM17.61 20.644h2.039L6.486 3.24H4.298z'
};
// Social network icons (top bar); drawn with even-odd fill so their cut-outs show.
const SOCIAL_PATHS={
  youtube:'M23 7.2a3 3 0 0 0-2.1-2.1C19 4.6 12 4.6 12 4.6s-7 0-8.9.5A3 3 0 0 0 1 7.2 31 31 0 0 0 .5 12a31 31 0 0 0 .5 4.8 3 3 0 0 0 2.1 2.1c1.9.5 8.9.5 8.9.5s7 0 8.9-.5a3 3 0 0 0 2.1-2.1 31 31 0 0 0 .5-4.8 31 31 0 0 0-.5-4.8zM9.7 15.1V8.9l5.8 3.1z',
  tiktok:'M16.6 2h-3.4v13.2a3 3 0 1 1-2.6-3V8.7a6.5 6.5 0 1 0 6 6.5V8.6a8.2 8.2 0 0 0 4.4 1.3V6.5a4.6 4.6 0 0 1-4.4-4.5z',
  instagram:'M7 2h10a5 5 0 0 1 5 5v10a5 5 0 0 1-5 5H7a5 5 0 0 1-5-5V7a5 5 0 0 1 5-5zm0 2a3 3 0 0 0-3 3v10a3 3 0 0 0 3 3h10a3 3 0 0 0 3-3V7a3 3 0 0 0-3-3zm5 3.5a4.5 4.5 0 1 1 0 9 4.5 4.5 0 0 1 0-9zm0 2a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5zM17.5 5.5a1 1 0 1 1 0 2 1 1 0 0 1 0-2z'
};
function brandIcon(key){ const d=BRAND_PATHS[key]; return d?`<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" focusable="false"><path fill="currentColor" d="${d}"/></svg>`:''; }
function socialIcon(key){ const d=SOCIAL_PATHS[key]; return d?`<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" focusable="false"><path fill="currentColor" fill-rule="evenodd" d="${d}"/></svg>`:brandIcon(key); }
function socialLinksHtml(db){
  const list=require('./social').links(db);
  return list.length?`<nav class="topbar-social" aria-label="TokenBlox on social media">${list.map(l=>`<a class="icon-btn social-${esc(l.key)}" href="${esc(l.url)}" target="_blank" rel="noopener noreferrer" title="${esc(l.label)}" aria-label="TokenBlox on ${esc(l.label)}">${socialIcon(l.key)}</a>`).join('')}</nav>`:'';
}
function userAvatar(u,size=''){
  const cosmetics=u?.profileCosmetics||{},skin=cosmetics.avatar||'default',border=cosmetics.border||'none',art=require('./shop').avatarArt(skin);
  return `<span class="avatar ${size} avatar-skin-${esc(skin)} avatar-border-${esc(border)}${art?' has-art':''}">${art}<span>${esc(initials(u?.displayName||u?.username||'?'))}</span></span>`;
}
// VIP players get a gold main username everywhere it is shown.
function vipClass(u){ const shop=require('./shop'); return shop.isVip(u)?' vip-name vip-style-'+shop.vipNameStyle(u):''; }

function matchCard(db,m,user=null){
  const creatorIds=Array.isArray(m.creatorPlayerIds)&&m.creatorPlayerIds.length?m.creatorPlayerIds:(m.creatorId?[m.creatorId]:[]);
  const joinerIds=Array.isArray(m.joinerPlayerIds)&&m.joinerPlayerIds.length?m.joinerPlayerIds:(m.joinerId?[m.joinerId]:[]);
  const creators=creatorIds.map(id=>player(db,id)).filter(Boolean),joiners=joinerIds.map(id=>player(db,id)).filter(Boolean);
  const expected=m.mode==='2v2'?4:2,pot=(m.entryCents||0)*expected,prize=Math.floor(pot*(100-db.settings.platformFeePercent)/100),mine=user&&matchPlayerIds(m).includes(user.id);
  const marked=(uid)=>Boolean(user&&(db.playerMarkers||[]).some(x=>x.ownerUserId===user.id&&x.targetUserId===uid));
  const roster=(list,openLabel)=>list.length?list.map(x=>`<span>@${esc(x.username)}${marked(x.id)?' <em class="private-marker">★ MARKED</em>':''}</span>`).join('<small> + </small>'):`<span class="open-seat">${openLabel}</span>`;
  return `<a class="match-card" href="/matches/${esc(m.id)}"><div class="match-card-top"><span class="mode-badge">${esc(m.mode)}</span><span class="region-badge">${esc(m.region)}</span><span class="status ${esc(m.status)}">${esc(m.status.toUpperCase())}</span></div><div class="players-inline"><div>${creators.length?userAvatar(creators[0],'sm'):'<span class="avatar sm">?</span>'}<span>${roster(creators,'CREATOR')}</span></div><b>VS</b><div>${joiners.length?userAvatar(joiners[0],'sm'):'<span class="avatar sm">?</span>'}<span>${roster(joiners,m.mode==='2v2'?'OPEN TEAM':'OPEN SEAT')}</span></div></div><div class="match-card-bottom"><span><small>ENTRY / PLAYER</small><b>${(m.free?'Free':money(m.entryCents))}</b></span><span><small>WINNING SIDE</small><b>${(m.free?'Rank only':money(prize))}</b></span><span class="card-action">${mine?'Open':'View'} →</span></div></a>`;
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

// Built from one index of every player's matches and ledger entries (lib/store.js statsIndex),
// and kept as a snapshot: a busy leaderboard never scans everything once per visitor.
function leaderboardPlayerRows(db,metric='earned'){
  const d0=new Date(),monthKey=d0.getUTCFullYear()+'-'+d0.getUTCMonth();
  // Exact while nothing changed; while the site is busy rebuilt at most every 15 seconds.
  return require('./store').snapshot(db,'lb:'+metric+':'+monthKey,15000,()=>buildLeaderboardRows(db,metric));
}
function buildLeaderboardRows(db,metric){
  const idx=require('./store').statsIndex(db);
  const eligible=db.users.filter(u=>!u.isAdmin&&!u.leaderboardHiddenAt&&!u.profileHiddenAt&&!u.bannedAt);
  if(metric==='rating'){
    const prog=require('./progression');
    const rows=eligible.filter(u=>Number(u.ratedMatches||0)>=prog.PLACEMENT_MATCHES).map(u=>({u,s:userStats(db,u.id,idx),rating:prog.ratingOf(u),tier:prog.tierFor(u)})).sort((a,b)=>b.rating-a.rating||String(a.u.username).localeCompare(String(b.u.username)));
    return {rows,key:'rating'};
  }
  if(metric==='month'){
    // This calendar month (UTC): Token result from matches and wins. Resets on the 1st.
    const d=new Date(),start=Date.UTC(d.getUTCFullYear(),d.getUTCMonth(),1);
    const rows=eligible.map(u=>{
      let net=0,wins=0,losses=0;
      for(const e of idx.ledgerByUser.get(u.id)||[])if(e.userId===u.id&&e.matchId&&['match_lock','match_refund','match_prize','decision_reversal'].includes(e.type)&&Date.parse(e.createdAt||0)>=start)net+=Number(e.amountCents||0);
      for(const m of idx.matchesByUser.get(u.id)||[]){if(m.status!=='settled'||Date.parse(m.settledAt||0)<start)continue;const won=(m.winnerPlayerIds||[m.winnerId]).includes(u.id);if(won)wins++;else losses++}
      return {u,s:{...userStats(db,u.id,idx),monthNetCents:net,monthWins:wins,monthLosses:losses}};
    }).filter(r=>r.s.monthWins+r.s.monthLosses>0).sort((a,b)=>b.s.monthNetCents-a.s.monthNetCents||b.s.monthWins-a.s.monthWins);
    return {rows,key:'monthNetCents'};
  }
  const rows=eligible.map(u=>({u,s:userStats(db,u.id,idx)}));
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
    return rows.slice(0,10).map((r,i)=>`<div class="leader-row"><span class="rank-num ${i<3?'top':''}">${i+1}</span><span class="team-icon mini-team-icon">${esc(initials(r.team.name))}</span><span class="leader-name"><b>${esc(r.team.name)}</b><small>${r.wins}W · ${r.losses}L</small></span><strong>${money(r.earnedCents)}</strong></div>`).join('')||`<div class="empty">No ranked teams yet.</div>`;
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
  const sub=(r)=>isTeams?`${r.wins} wins`:valid==='rating'?`${r.rating} rating · ${r.s.wins}W ${r.s.losses}L`:valid==='month'?`${r.s.monthWins} wins · ${r.s.monthLosses} losses this month`:`${r.s.wins} wins · ${r.s.losses} losses`;
  const face=(r,size)=>isTeams?`<span class="team-icon ${size}">${esc(initials(r.team.name))}</span>`:userAvatar(r.u,size);
  const href=(r)=>isTeams?'/teams':`/players/${encodeURIComponent(r.u.username)}`;
  const metricLabel=valid==='rating'?'RATING':valid==='month'?'THIS MONTH':valid==='wins'?'WINS':valid==='profit'?'PROFIT':valid==='teams'?'TEAM EARNED':'EARNED';
  const podiumOrder=rows.length?[rows[1]||null,rows[0],rows[2]||null]:[];
  const podiumRanks=[2,1,3];
  const podium=podiumOrder.length?`<section class="leader-podium">${podiumOrder.map((r,i)=>!r?`<div class="leader-podium-card place-${podiumRanks[i]} open-spot" aria-hidden="true"><div class="podium-crown"></div><div class="podium-avatar"><span class="avatar xl">?</span></div><span class="podium-rank">${podiumRanks[i]}</span><h3>Open spot</h3><small>Play to take it</small><div class="podium-block"></div></div>`:`<a class="leader-podium-card place-${podiumRanks[i]}" href="${href(r)}"><div class="podium-crown">${podiumRanks[i]===1?'♛':''}</div><div class="podium-avatar">${face(r,'xl')}</div><span class="podium-rank">${podiumRanks[i]}</span><h3 class="${vipClass(r.u)}">${esc(name(r))}</h3><small>${esc(sub(r))}</small><div class="podium-score"><span>${metricLabel}</span><strong>${esc(metricValue(r))}</strong></div><div class="podium-block"></div></a>`).join('')}</section>`:`<section class="panel empty-state"><b>${valid==='month'?'Nobody has finished a match this month yet.':valid==='rating'?'Nobody has finished placement yet.':'No leaderboard data yet.'}</b><span>${valid==='month'?'Be the first: finish a match to appear here.':'Play matches to climb.'}</span></section>`;
  const remaining=rows.slice(3,10);
  return layout({title:'Leaderboard',user,active:'leaderboard',guest:true,body:`<main class="app-shell leaderboard-shell">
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
      <label for="teamName">Team name</label>
      <input id="teamName" name="name" minlength="2" maxlength="28" placeholder="Night Owls" required>
      <div class="team-create-note"><b>2 players maximum</b><span>You are player 1. After creating the team, invite exactly one teammate to fill the second slot.</span></div>
      <button class="primary big" type="submit">Create 2v2 team</button>
    </form>
  </main>`});
}

function teamsPage(db,user,flash=''){
  const teams=(db.teams||[]).filter(t=>(t.memberIds||[]).includes(user.id));
  const invites=(db.teamInvites||[]).filter(x=>x.invitedUserId===user.id&&x.status==='pending'&&!(x.expiresAt&&Date.parse(x.expiresAt)<=Date.now())).map(x=>({invite:x,team:db.teams.find(t=>t.id===x.teamId)})).filter(x=>x.team&&(x.team.memberIds||[]).length<2);
  const card=(team)=>{
    const owner=player(db,team.ownerId);
    const members=(team.memberIds||[]).map(id=>player(db,id)).filter(Boolean);
    const owned=team.ownerId===user.id;
    const full=members.length===2;
    const overCapacity=members.length>2;
    const teammate=members.find(m=>m.id!==team.ownerId);
    const activity=(team.activity||[]).slice().reverse().slice(0,6);
    return `<article class="panel team-card team-card-2v2">
      <div class="team-card-head"><div class="team-icon">${esc(initials(team.name))}</div><div><small>2V2 TEAM</small><h3>${esc(team.name)}</h3><p>${team.wins||0}W · ${team.losses||0}L · ${members.length}/2 players · ${esc(team.id)}</p></div><span class="team-owner-pill">Owner @${esc(owner?.username||'Unknown')}</span></div>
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
    <script nonce="${CSP_MARK}" data-soft>document.querySelectorAll('[data-copy-text]').forEach(b=>b.onclick=async()=>{try{await navigator.clipboard.writeText(b.dataset.copyText)}catch{b.textContent='Copy failed';setTimeout(()=>b.textContent='Copy Team ID',1200);return}b.textContent='Copied';setTimeout(()=>b.textContent='Copy Team ID',1200)})</script>
  </main>`});
}

function tournamentsPage(db,user,flash='',filters={}){
  const tab = filters.tab === 'past' ? 'past' : 'live';
  const region = String(filters.region || '').trim();
  const q = String(filters.q || '').trim().toLowerCase();
  const qs = (extra='') => `/tournaments?tab=${tab}${region?'&region='+encodeURIComponent(region):''}${q?'&q='+encodeURIComponent(q):''}${extra}`;
  let list = db.tournaments.filter(t => !t.deletedAt).slice().reverse();
  list = list.filter(t => tab === 'past' ? ['completed','cancelled'].includes(t.status) : !['completed','cancelled'].includes(t.status));
  if (region) list = list.filter(t => t.region === region);
  if (q) list = list.filter(t => (t.title||'').toLowerCase().includes(q) || (t.mode||'').toLowerCase().includes(q) || (t.region||'').toLowerCase().includes(q) || tournamentEngine.formatLabel(t.format).toLowerCase().includes(q));
  const regions = db.settings.regions;
  const liveList = db.tournaments.filter(t => !t.deletedAt).slice().reverse().filter(t => !['completed','cancelled'].includes(t.status));
  const regionPill = (r) => `<a class="trn-region-pill ${region===r?'active':''}" href="/tournaments?tab=${tab}${r?'&region='+r:''}${q?'&q='+encodeURIComponent(q):''}">${esc(r)}</a>`;
  return layout({title:'Tournaments',user,active:'tournaments',flash,guest:true,body:`<main class="app-shell trn-lobby">
    <section class="tournament-feature trn-hero">
      <div class="trn-hero-side">${liveList.length?`<div class="trn-hero-list">${liveList.slice(0,3).map(t=>{tournamentEngine.ensureTournament(t);const reg=t.entrants.length,max=t.maxEntrants||0;return `<a class="trn-hero-card" href="/tournaments/${esc(t.id)}"><div><b>${esc(t.title||'Tournament')}</b><small>${esc(tournamentEngine.formatLabel(t.format))} · ${esc(t.mode)} · ${esc(t.region)}</small></div><div class="trn-hero-card-meta"><span>${reg}/${max} ${t.mode==='2v2'?'teams':'players'}</span><strong>${tokenIcon('tiny')} ${tournamentEngine.prizeMoney(t,t.prizeCents||0)}</strong></div></a>`}).join('')}</div>`:`<div class="home-tournament-empty trn-hero-empty"><div class="home-empty-icon">+</div><b>No live tournaments right now</b><span>New tournaments created by staff will appear here automatically.</span></div>`}</div>
      <div class="tournament-feature-copy"><span class="feature-pill">🏆 FREE-TO-ENTER TOURNAMENTS</span><h1>Free to Enter, Win Tokens</h1><p>Join free tournaments across multiple formats, climb the bracket and compete for Token prizes.</p><ul><li>No entry fee · verified players can join</li><li>Groups, brackets and leaderboard formats</li><li>Solo and team events</li></ul><a class="button tournament-cta" href="#tournament-list">Browse Tournaments</a></div>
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
  const joined=Boolean(user)&&t.entrants.some(entrant=>tournamentEngine.entrantPlayerIds(db,t,entrant.id).includes(user.id));
  const championName=t.championEntrantId?tournamentEngine.entrantName(db,t,t.championEntrantId):null;
  const registered=t.entrants.length, max=t.maxEntrants||t.maxPlayers||0;
  const progress=max?Math.round((registered/max)*100):0;
  const preStart=['open','full','checkin'].includes(t.status);
  const scheduled=preStart&&t.startsAt&&!t.scheduleMissedAt;
  const timeStat=scheduled?['STARTS',t.startsAt]:t.status==='running'&&t.startedAt?['STARTED',t.startedAt]:t.status==='completed'&&t.completedAt?['ENDED',t.completedAt]:['POSTED',t.createdAt];
  const runningLabel=t.format==='most_wins'?'Most Wins Live':t.format==='points_race'?'Points Race Live':t.format==='swiss'?'Swiss Live':t.format==='round_robin'?'Round Robin Live':t.format==='groups_bracket'?(t.phase==='groups'?'Groups Live':'Playoffs Live'):'Bracket Live';
  const statusLabel=t.status==='completed'?'Completed':t.status==='running'?runningLabel:t.status==='checkin'?'Check-in':t.status==='cancelled'?'Cancelled':registered>=max?'Registration Full':'Registration Open';
  const badgeClass=t.status==='completed'?'done':t.status==='running'?'open':t.status==='cancelled'?'full':'open';
  return `<article class="trn-card trn-card-link">
    <div class="trn-card-head"><h2 class="trn-card-title">${esc(t.title)}</h2><span class="trn-reg-badge ${badgeClass}">${esc(statusLabel)}</span></div>
    <p class="trn-card-sub">${esc(tournamentEngine.formatLabel(t.format))} · ${esc(t.mode)} · ${esc(t.region)}</p>
    <div class="trn-card-pills">
      <span class="trn-pill">${esc(t.region)}</span>
      <span class="trn-pill">${esc(t.mode)}</span>
      <span class="trn-pill">FT${esc(t.firstToLabel||String(t.firstTo||5))}</span>${t.gameMode?`<span class="trn-pill">${esc(t.gameMode)}</span>`:''}
    </div>
    <div class="trn-card-stats">
      <div class="trn-stat"><small>${timeStat[0]}</small><b>${localTime(timeStat[1],'short')||'—'}</b></div>
      <div class="trn-stat"><small>PRIZE POOL</small><b>${tokenIcon('tiny')} ${tournamentEngine.prizeMoney(t,t.prizeCents)}</b></div>
    </div>
    <div class="trn-progress">
      <div class="trn-progress-top"><span>${registered} of ${max} ${t.mode==='2v2'?'teams':'players'} registered</span><span>${progress}%</span></div>
      <div class="trn-progress-bar"><span style="width:${progress}%"></span></div>
    </div>
    <div class="trn-card-foot">
      <div class="trn-fee"><small>ENTRY FEE</small><b class="trn-free">FREE</b></div>
      <div class="trn-prize"><small>${t.status==='completed'?'CHAMPION':scheduled?'STARTS IN':'FORMAT'}</small><b>${t.status==='completed'?esc(championName||'Complete'):scheduled?countdown(t.startsAt):esc(tournamentEngine.formatLabel(t.format))}</b></div>
    </div>
    <a class="trn-cta" href="/tournaments/${esc(t.id)}" aria-label="${esc(t.title)}: ${joined?'open my tournament':'view tournament'}">${joined?'Open my tournament':'View tournament'}</a>
    ${require('./tournamenthtml').deleteTournamentForm(db,user,t,'/tournaments?tab=past')}
  </article>`;
}

// The first page signed-out visitors see: no sign-in wall, just the way to the public pages.

function tournamentDetailPage(db,user,t,flash=''){ return require('./tournamenthtml').tournamentDetailPage(db,user,t,flash); }

function supportPage(db,user,message='',selectedMatchId='',selectedPlayer='',topic=''){
  const categories=[
    ['not_marking','Opponent Not Marking','Opponent is not confirming the correct match result.',true],
    ['cheating','Opponent Cheating','Report suspected cheating, exploits, macros or unfair assistance.',true],
    ['rules','Settings / Rule Issue','A disagreement about match settings or platform rules.',true],
    ['bugs','Bug Report','Something on the site or match flow is not working correctly.',false],
    ['payment','Payment / Withdrawal','Token purchases (Plisio), gift cards, Real Money withdrawals, refunds and payment problems. Include your order or withdrawal ID.',false],
    ['match_issue','Match Issue','Another issue tied to a specific TokenBlox match.',true],
    ['tournament','Tournament Issue','Questions or problems involving a tournament.',false],
    ['account','Account Issue','Login, profile, access or account-related problems.',false],
    ['general','General Support','Anything that does not fit another category.',false]
  ];
  const selected=selectedMatchId&&db.matches.find(m=>m.id===selectedMatchId)?selectedMatchId:'';
  const reportPlayer=String(selectedPlayer||'').trim().replace(/^@/,'').slice(0,20);
  // Tickets opened on the website or in Discord (the same Discord account) are both the player's.
  const mine=(db.supportRequests||[]).filter(r=>require('./support').isTicketOwner(r,user));
  const openReq=mine.filter(r=>['open','escalated'].includes(String(r.status||'open'))).sort((a,b)=>Date.parse(b.createdAt||0)-Date.parse(a.createdAt||0))[0]||null;
  const recent=mine.filter(r=>r!==openReq&&!['open','escalated'].includes(String(r.status||'open'))).sort((a,b)=>Date.parse(b.resolvedAt||b.updatedAt||b.createdAt||0)-Date.parse(a.resolvedAt||a.updatedAt||a.createdAt||0)).slice(0,3);
  const ok=String(message||'').startsWith('Support request ');
  const vip=require('./shop').isVip(user);
  // Your request: the one open ticket (one at a time), its chat and cancel, and the latest closed ones.
  const reqCard=`<section class="sp-card sp-request"><div class="sp-card-head"><small>YOUR REQUEST</small><span class="sp-count${openReq?' on':''}">${openReq?'1':'0'} of 1 open</span></div><div class="sp-meter"><i style="width:${openReq?100:0}%"></i></div>
    ${openReq?`<a class="sp-ticket" href="/support/${esc(openReq.id)}"><div><b>${esc(openReq.categoryLabel||openReq.category)}</b><small>${esc(openReq.id)} · sent ${localTime(openReq.createdAt,'short')}</small></div><span class="status ${esc(openReq.status)}">${esc(String(openReq.status).toUpperCase())}</span></a>
    <div class="sp-ticket-actions"><a class="button primary" href="/support/${esc(openReq.id)}">Open chat</a>${String(openReq.status)==='open'&&!openReq.claimedByDiscordId?`<form method="post" action="/support/${esc(openReq.id)}/cancel" data-confirm="Cancel this ticket? Staff will not pick it up. You can open a new one any time." data-confirm-tone="danger" data-confirm-title="Cancel the ticket?"><button class="secondary" type="submit">Cancel</button></form>`:''}</div>`
    :'<p class="sp-none"><span class="sp-dot" aria-hidden="true"></span>No open request. You can send one now.</p>'}
    ${recent.length?`<div class="sp-recent"><small>RECENT</small>${recent.map(r=>`<a href="/support/${esc(r.id)}"><b>${esc(r.categoryLabel||r.category)}</b><span>${esc(String(r.status||'').replace(/_/g,' '))} · ${localTime(r.resolvedAt||r.updatedAt||r.createdAt,'date')}</span></a>`).join('')}</div>`:''}
    <p class="sp-note">One request at a time. If staff have not picked it up within 30 minutes it closes, and you can send a new one.</p></section>`;
  // Tips that rotate every few seconds (public/app.js [data-tips]); every one is a real rule.
  const tips=[
    ['🔗','Copy the exact match link','On the match page press Copy Link and paste it here, so staff open the right match straight away.'],
    ['🎬','Record your matches','A Streamable clip is the fastest way to settle a dispute. Staff open the same clip on the website and in Discord.'],
    ['⏱','Report the result right away','Press Victory or Defeat when the match ends. If the other side does not answer, your result counts after 5 minutes (3 when anyone in the match has VIP).'],
    ['🚨','Call staff from the match room','While a match is being played, use Call staff inside the match room. Each player can call once per match.'],
    ['💬','Answers come in Discord','When a staff member picks up your request, a private Discord room opens with just you and them.'],
    ['♛','VIP goes first','VIP requests sit at the top of the staff queue and are marked VIP on the website and in Discord.'],
    ['🔒','Never share your password','Staff will never ask for your Discord or Roblox password, or for a gift card code you bought.'],
    ['📜','Check the rules','Every game has its own match rules on the Rules page. Most disputes are settled by them.']
  ];
  const tipsCard=`<section class="sp-card sp-tips" data-tips aria-roledescription="carousel" aria-label="Tips for players"><div class="sp-card-head"><small>PLAYER TIPS</small><div class="sp-tip-nav"><button type="button" class="icon-btn" data-tip-prev aria-label="Previous tip">‹</button><button type="button" class="icon-btn" data-tip-next aria-label="Next tip">›</button></div></div>
    <div class="sp-tip-stage" aria-live="polite">${tips.map(([icon,head,text],i)=>`<article class="sp-tip${i===0?' on':''}"${i===0?'':' hidden'}><span class="sp-tip-icon" aria-hidden="true">${icon}</span><b>${esc(head)}</b><p>${esc(text)}</p></article>`).join('')}</div>
    <div class="sp-tip-dots">${tips.map((t,i)=>`<button type="button" class="${i===0?'on':''}" data-tip-dot="${i}" aria-label="Tip ${i+1}"></button>`).join('')}</div><a class="sp-tip-more" href="/rules">Read the rules →</a></section>`;
  const checklist=`<div class="sp-checklist"><small>QUICK CHECKLIST</small>
    <div class="sp-check"><span class="sp-ic" aria-hidden="true">🔗</span><div><b>Match link</b><small>Match page → Copy Link, then paste it above.</small></div><a class="sp-mini" href="/history">Find match</a></div>
    <div class="sp-check"><span class="sp-ic p" aria-hidden="true">🎬</span><div><b>Streamable</b><small>Staff open the same clip in Discord or here.</small></div><a class="sp-mini" href="https://streamable.com" target="_blank" rel="noopener">Open ↗</a></div>
    <div class="sp-check"><span class="sp-ic" aria-hidden="true">💬</span><div><b>Discord answers</b><small>A private room opens when staff pick it up.</small></div></div>
    <div class="sp-check"><span class="sp-ic v" aria-hidden="true">♛</span><div><b>VIP first</b><small>${vip?'You are VIP: your requests are at the top of the queue.':'VIP requests are at the top of the staff queue.'}</small></div>${vip?'':'<a class="sp-mini" href="/vip">VIP perks</a>'}</div></div>`;
  return layout({title:'Support',user,active:'support',body:`<main class="app-shell sp-page">
    <div class="sp-main">
    <section class="page-head support-head"><div><div class="eyebrow">PLAYER SUPPORT</div><h1>How can we help?</h1><p class="muted">Choose the issue type and include the match link when the problem is tied to a match.</p></div></section>${vip?'<div class="vip-support-banner"><span class="vip-crown" aria-hidden="true">♛</span><div><b>VIP priority support</b><small>Your tickets go to the top of the staff queue and are marked VIP on the website and in Discord.</small></div></div>':''}
    ${message?`<div class="${ok?'success':'error'}">${esc(message)}</div>`:''}
    <form method="post" action="/support" class="support-layout sp-form" data-confirm="Are you sure you want to open this support ticket? Please review the category, match link, evidence, and details before submitting.">
      <section class="panel support-form-panel">
        <div class="panel-head"><div><small class="eyebrow">STEP 1</small><h3>Select a category</h3></div></div>
        <div class="support-category-grid">
          ${categories.map(([value,label,description,requiresMatch],i)=>`<label class="support-category" data-cat="${value}"><input type="radio" name="category" value="${value}" data-match-required="${requiresMatch?'1':'0'}" ${selected?(value==='match_issue'?'checked':''):topic==='username'?(value==='account'?'checked':''):reportPlayer?(value==='general'?'checked':''):(i===0?'checked':'')}><span><b>${esc(label)}</b><small>${esc(description)}</small>${requiresMatch?'<em>Match link required</em>':''}</span></label>`).join('')}
        </div>
        <div class="support-fields sp-fields">
          <div class="sp-col">
            <label for="supportMatchLink">TokenBlox match link <span class="field-note" id="matchRequirement">Required for this category</span></label>
            <div class="support-link-row"><input id="supportMatchLink" name="matchLink" value="${selected?`/matches/${esc(selected)}`:''}" placeholder="https://tokenblox.site/matches/mat_..."><button type="button" class="secondary" id="useCurrentMatch" ${selected?'':'disabled'}>Use selected match</button></div>
            <label for="supportEvidence">Streamable evidence <span class="field-note">Optional</span></label>
            <input id="supportEvidence" name="evidenceUrl" placeholder="https://streamable.com/your-video">
            ${checklist}
          </div>
          <div class="sp-col sp-message">
            <label for="supportDetails">Explain the issue</label>
            <textarea id="supportDetails" name="details" minlength="8" maxlength="3500" rows="7" placeholder="Tell staff what happened, what you expected, and anything they should check." required>${topic==='username'?'Username change request. Current username: @'+esc(user.username)+'\nNew username I would like: ':reportPlayer?'Player: @'+esc(reportPlayer)+'\n':''}</textarea>
            <button class="primary big" type="submit">Submit support request</button>
          </div>
        </div>
      </section>
    </form>
    </div>
    <aside class="sp-side">${reqCard}${tipsCard}</aside>
    <script nonce="${CSP_MARK}" data-soft>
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
// Rules block with tabs. A tournament can add its own rules (an extra tab, shown first) or
// replace the normal rules completely (only its own list is shown).
function rulesTabs(db,gameId,{title='Rules',more=true,extraRules=[],replace=false,extraLabel='This tournament'}={}){
  const matchRules=require('./rules');
  const list=(items)=>`<ol class="rule-list">${items.map(r=>`<li>${esc(r)}</li>`).join('')}</ol>`;
  const gName=require('./store').gameName(db,gameId);
  const extra=(extraRules||[]).filter(Boolean);
  if(replace&&extra.length)return `<div class="rules-tabs"><div class="rules-tabs-head">${title?`<h3>${esc(title)}</h3>`:''}<span class="rules-only-tag">${esc(extraLabel)} rules only</span></div>${list(extra)}</div>`;
  const tabs=[...(extra.length?[['event',extraLabel,extra]]:[]),['game',enabledGames(db).length>1?gName:'Game',matchRules.gameRules(db,gameId)],['general','General',matchRules.generalRules(db)]];
  return `<div class="rules-tabs" data-tabset><div class="rules-tabs-head">${title?`<h3>${esc(title)}</h3>`:''}<div class="pill-tabs" role="tablist">${tabs.map(([k,l],i)=>`<button type="button"${i?'':' class="active"'} data-tab="${k}" role="tab" aria-selected="${i?'false':'true'}">${esc(l)}</button>`).join('')}</div></div>${tabs.map(([k,,items],i)=>`<div data-tab-panel="${k}"${i?' hidden':''}>${list(items)}</div>`).join('')}${more?'<a class="rules-tabs-more" href="/rules">See all rules →</a>':''}</div>`;
}
function rulesPage(db,user){
  const matchRules=require('./rules');
  const list=(items)=>`<ol class="rule-list">${items.map(r=>`<li>${esc(r)}</li>`).join('')}</ol>`;
  const games=enabledGames(db);
  const platform=[
    ['Ready and results','Every player must press Ready before play begins. Captains report the result. Matching reports settle automatically; if both captains claim the win, both sides get 5 minutes to send proof and staff decide.'],
    ['Locked Tokens','Your entry is locked when you create or join a match (a 2v2 teammate\'s entry locks when they press Ready, unless their captain pays it), and stays locked until the match is settled, cancelled or refunded. Matches nobody joins expire and refund automatically.'],
    ['Disputes and staff','Use "Call staff" inside the match. Staff join the match chat, review the evidence and decide. Each player can appeal a staff decision on a regular match once, from the match page, within 48 hours of it; a different staff member reviews the appeal. Tournament decisions go through Support.'],
    ['Fair play','Cheating, collusion, using more than one account, account sharing, false reports and exploiting bugs lead to warnings, restrictions, reversed results or a ban.'],
    ['Access','You must be 18 or older (or the age of majority where you live, if higher) and a verified member of the TokenBlox Discord server.'],
    ['Tokens','Tokens and items are for use on TokenBlox only and cannot be withdrawn or cashed out. Purchases are final if you change your mind, without limiting your legal rights. Only Real Money (cash-prize winnings and Real Money awards) can be withdrawn. See the Terms of Service.']
  ];
  // What happens in each common situation (owner request, October 2026): every case ends in a
  // victory, a defeat, a cancellation with refunds, a no-contest or a staff review.
  const outcomes=[
    ['A player disconnects','The match continues: there is no pause. The opponent gets the point for the round being played, and the result is reported as usual (victory or defeat).'],
    ['A player never joins','In a regular match, the side that is present calls staff; staff review it and may award the match to that side. Tournament matches that start right away have a no-show claim 7 minutes after the start: if the other side does not press "I\'m here" within 3 minutes, staff decide.'],
    ['A player fails the Ready check','A joining player who does not press Ready within 4 minutes is removed and their entry is returned; the match reopens for a new opponent. If the match has not started when its time runs out, it is cancelled and every entry is returned.'],
    ['A player goes AFK','The match continues with no pause or extra time, and that player is responsible for the rounds lost. The result is reported as usual (victory or defeat).'],
    ['A player does not confirm the result','After one captain reports, the other has 5 minutes (3 if anyone in the match has VIP) to answer. If they do not answer, the reported result stands; if staff were called before the deadline, staff review it. If nobody reports within 25 minutes of the start, staff review the match. If there is still no result and no staff decision 24 hours later, a regular match ends as a no-contest: every entry is returned and no fee is taken.'],
    ['Both sides claim victory','Both sides get 5 minutes to send proof in the match chat, then staff decide. If the proof is not enough, staff can ask for a rematch: if one side agrees and the other refuses, the side that agreed wins; if both refuse or a side does not vote, staff decide.'],
    ['Evidence is missing or contradictory','Staff decide on what is available: they can award the match, ask for a rematch or declare a no-contest (every entry returned, no fee). A side without a recording may not be decided in its favour.'],
    ['Someone cheats, colludes or sends fake evidence','Staff give the match to the other side or void it (no-contest). If it comes to light after the match ended, the owner can correct a Token result, and Real Money winnings under review stay on hold and cannot be withdrawn. The accounts involved can be restricted, suspended or banned.'],
    ['A match is cancelled before it starts','Every entry is returned in the same form and no fee is taken.'],
    ['Roblox or TokenBlox interrupts the match','If the server becomes unplayable, keep your evidence and call staff before restarting or leaving; staff decide whether to award the match, ask for a rematch or declare a no-contest. If TokenBlox itself is offline or restarting, the Ready, open-match, result, no-show, proof and no-result timers are extended by the time it was down, and a scheduled tournament whose check-in was running starts later by the same time.'],
    ['Staff pause, cancel, award or declare a no-contest','A pause stops the proof timer until staff resume it. A cancellation or a no-contest returns every entry in the same form with no fee. An award gives the match to the chosen side, which is paid as usual (Real Money winnings are held for at least 3 days). Each player can appeal a staff decision on a regular match once within 48 hours.']
  ];
  const tabs=[['/terms','Terms of Service'],['/privacy','Privacy Policy'],['/rules','Rules'],['/how-it-works','How it works']].map(([h,l])=>`<a class="${h==='/rules'?'active':''}" href="${h}"${h==='/rules'?' aria-current="page"':''}>${l}</a>`).join('');
  return layout({title:'Rules',user,active:'',body:`<main class="${user?'app-shell':'access-shell legal-guest'} legal-shell rules-shell">
    <header class="legal-head"><div class="eyebrow">RULES</div><h1>Match rules</h1><p class="muted">These rules apply to every match and tournament. They are also shown inside each match.</p><nav class="legal-tabs" aria-label="Legal pages">${tabs}</nav></header>
    <div class="rules-columns">
      <section class="panel rules-card"><div class="panel-head"><h3>General rules</h3><span>Every game</span></div>${list(matchRules.generalRules(db))}</section>
      ${games.map(g=>`<section class="panel rules-card"><div class="panel-head"><h3>Game rules</h3><span>${games.length>1?esc(g.name)+' · ':''}${esc(g.platform||'Roblox')}</span></div>${list(matchRules.gameRules(db,g.id))}</section>`).join('')}
    </div>
    <section class="panel rules-card"><div class="panel-head"><h3>How TokenBlox works</h3></div><div class="rules-list">${platform.map(([t,b],i)=>`<article><b>${String(i+1).padStart(2,'0')}</b><div><h3>${esc(t)}</h3><p>${esc(b)}</p></div></article>`).join('')}</div></section>
    <section class="panel rules-card" id="what-happens"><div class="panel-head"><h3>What happens when…</h3><span>Outcomes in regular matches</span></div><div class="rules-list">${outcomes.map(([t,b],i)=>`<article><b>${String(i+1).padStart(2,'0')}</b><div><h3>${esc(t)}</h3><p>${esc(b)}</p></div></article>`).join('')}</div></section>
  </main>`}); }

function tournamentAdminSection(db){
  const templates=(db.tournamentTemplates||[]).slice().reverse();
  const th=require('./tournamenthtml');
  return `<section class="panel tournament-admin-builder" id="tournaments"><div class="panel-head"><div><h3>Tournament creator</h3><span>Pick a format, set the prizes and how matches are played. Everything can be edited until the tournament starts.</span></div><a class="button secondary small" href="/tournaments">Open tournaments</a></div>
    ${templates.length?`<div class="tournament-template-library"><div class="tournament-template-head"><div><small class="eyebrow">SAVED</small><h4>Tournament templates</h4></div><span>${templates.length} saved</span></div><div class="tournament-template-grid">${templates.map(template=>`<article><div><b>${esc(template.name||template.title||'Tournament template')}</b><small>${esc(tournamentEngine.formatLabel(template.format))} · ${esc(template.mode)} · ${esc(template.region)} · ${Number(template.maxEntrants||16)} entrants${Number(template.prizeTokens)?' · '+esc(String(template.prizeTokens))+' Tokens':''}</small></div><div class="tournament-template-actions"><form method="post" action="/admin/tournament-templates/${esc(template.id)}/create"><button class="secondary small" type="submit">Create copy</button></form><form method="post" action="/admin/tournament-templates/${esc(template.id)}/delete" data-confirm="Delete this tournament template?"><button class="ghost small" type="submit">Delete</button></form></div></article>`).join('')}</div></div>`:''}
    ${th.settingsForm(db,null,{action:'/admin/tournaments',submit:'Create tournament',id:'tournamentBuilder'})}
    <div class="admin-tournament-list">${db.tournaments.filter(t=>!t.deletedAt).slice().reverse().map(t=>{tournamentEngine.ensureTournament(t);const champion=t.championEntrantId?tournamentEngine.entrantName(db,t,t.championEntrantId):null;return `<div class="admin-tournament-row"><div><b>${esc(t.title)}</b><small>${esc(tournamentEngine.formatLabel(t.format))} · ${esc(t.mode)} · ${esc(t.status)}${t.pausedAt?' · PAUSED':''} · ${tournamentEngine.prizeMoney(t,t.prizeCents||0)} prize · ${t.entrants.length}/${t.maxEntrants}${t.startsAt&&['open','full','checkin'].includes(t.status)?' · starts '+localTime(t.startsAt):''}</small></div><div class="result-actions">${champion?`<span class="success compact-success">Champion ${esc(champion)}</span>`:t.scheduleMissedAt&&['open','full','checkin'].includes(t.status)?'<span class="error compact-success">Missed start time</span>':t.needsAdmin&&!['completed','cancelled'].includes(t.status)?'<span class="error compact-success">Needs staff result</span>':''}<a class="button secondary small" href="/tournaments/${esc(t.id)}#staff">Manage →</a>${['completed','cancelled'].includes(t.status)?`<form method="post" action="/admin/tournaments/${esc(t.id)}/delete" data-confirm="Delete this past tournament from every list? Prizes already paid and player stats stay as they are." data-confirm-tone="danger" data-confirm-title="Delete the tournament?"><button class="danger-outline small" type="submit">Delete</button></form>`:''}</div></div>`}).join('')||'<div class="empty">No tournaments yet.</div>'}</div>
  </section>`;
}
// Home "How it works" band (owner pick, October 2026: F1 = S1 stat tiles, H1 step cards with
// arrows, W2 feature cards). Every "Learn more" opens the How it works page inside Legal and
// nowhere else; step 1 also links straight to Roblox verification (guests are asked to log in).
const HOME_ICONS={
  shield:'<path d="M12 3 4.5 6v6c0 4.6 3.2 7.8 7.5 9 4.3-1.2 7.5-4.4 7.5-9V6z"/><path d="m8.8 12.2 2.2 2.2 4.3-4.6"/>',
  pad:'<path d="M7 9.5v4M5 11.5h4M15.5 10.5h.01M17.5 12.5h.01"/><path d="M6.5 6.5h11a4 4 0 0 1 3.9 4.9l-1.1 4.9a2.3 2.3 0 0 1-4 1L14.5 15h-5l-1.8 2.3a2.3 2.3 0 0 1-4-1l-1.1-4.9a4 4 0 0 1 3.9-4.9z"/>',
  trophy:'<path d="M8 4h8v5a4 4 0 0 1-8 0z"/><path d="M8 6H5a2 2 0 0 0 2 4h1M16 6h3a2 2 0 0 1-2 4h-1M12 13v4M8.5 20h7M9.5 17h5"/>',
  check:'<circle cx="12" cy="12" r="8.5"/><path d="m8.5 12.3 2.4 2.4 4.7-5"/>',
  chart:'<path d="M5 19V11M10 19V6M15 19v-5M20 19V9"/>',
  flag:'<path d="M5 21V4M5 4h11l-2 4 2 4H5"/>',
  users:'<circle cx="9" cy="8" r="3.2"/><path d="M3.5 19a5.5 5.5 0 0 1 11 0M16 5.3a3.2 3.2 0 0 1 0 5.4M17.5 13.7a5.5 5.5 0 0 1 3 5.3"/>'
};
const homeIcon=(k)=>`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${HOME_ICONS[k]}</svg>`;
const HOW_LINK='/how-it-works';
function homeHowItWorks(db,user){
  const linked=Boolean(user&&user.connections?.roblox?.connected);
  const verify=linked?'<span class="hw-verified">'+homeIcon('check')+'Verified</span>'
    :`<a class="hw-verify" href="/connections/roblox"${user?'':' data-login-required'}>Verify now</a>`;
  const steps=[
    ['verify','green','shield','Verify your account','Sign in with Discord and link your Roblox account.',verify],
    ['play','cyan','pad','Play matches','Join 1v1 and 2v2 matches and free-to-enter tournaments.',''],
    ['tokens','gold','trophy','Win Tokens','Confirmed wins add Tokens and move you up the leaderboard.','']
  ];
  return `<section class="hw-band" aria-labelledby="hwTitle">
    <div class="hw-head"><h3 id="hwTitle">How it works</h3><span>Get started in 3 simple steps</span></div>
    <div class="hw-steps">${steps.map(([id,tone,icon,title,text,extra],i)=>`<div class="hw-step tone-${tone}"><span class="hw-num">${i+1}</span><span class="hw-badge">${homeIcon(icon)}</span><h4>${title}</h4><p>${text}</p><div class="hw-foot"><a class="hw-more" href="${HOW_LINK}#${id}">Learn more <span aria-hidden="true">›</span></a>${extra}</div></div>`).join('')}</div>
  </section>`;
}
function dashboardPage(db,user,flash=''){
  const nowMs=Date.now();
  const fmtCount=(value)=>new Intl.NumberFormat('en-US',{maximumFractionDigits:0}).format(Number(value||0));
  const fmtTokens=(cents)=>{
    const value=Number(cents||0)/100;
    return new Intl.NumberFormat('en-US',{maximumFractionDigits:2}).format(value);
  };
  // Site-wide totals for every visitor: one snapshot (lib/store.js), rebuilt when the data
  // changed and at least once a minute (the "online" window moves with time).
  const {onlinePlayers,verifiedPlayers,settledCount,activeMatches,tokensWonCents}=require('./store').snapshot(db,'home',15000,()=>({
    onlinePlayers:(db.users||[]).filter(u=>{
      if(u.bannedAt)return false;
      const seen=new Date(u.lastSeenAt||0).getTime();
      return Number.isFinite(seen)&&seen>0&&nowMs-seen<=15*60*1000;
    }).length,
    verifiedPlayers:(db.users||[]).filter(u=>u.discordId&&!u.bannedAt).length,
    settledCount:(db.matches||[]).filter(m=>m.status==='settled').length,
    activeMatches:(db.matches||[]).filter(m=>['ready','active','confirming','disputed','staff_review'].includes(String(m.status||''))).length,
    tokensWonCents:(db.ledger||[])
      .filter(e=>['match_prize','tournament_prize'].includes(String(e.type||'')))
      .reduce((sum,e)=>sum+Math.max(0,Number(e.amountCents||0)),0)
  }),Math.floor(nowMs/60000));
  const liveTournaments=(db.tournaments||[])
    .filter(t=>!t.deletedAt&&!['completed','cancelled'].includes(t.status))
    .slice()
    .reverse()
    .slice(0,3);
  const topPlayers=leaderboardPlayerRows(db,'earned').rows.slice(0,7);

  const tournamentCards=liveTournaments.length
    ? liveTournaments.map((t,i)=>{
        // Entries, not players: a 2v2 slot is a team (as on the tournaments list; tournament review, October 2026).
        const registered=Array.isArray(t.entrants)?t.entrants.filter(e=>!['withdrawn','no_show'].includes(String(e.status))).length:(t.playerIds||[]).length,max=Number(t.maxEntrants||t.maxPlayers||0),pctFull=max?Math.min(100,Math.round(registered/max*100)):0;
        return `<a class="home-tournament-card home-tournament-card-${i}" href="/tournaments">
          <div class="home-tournament-card-top"><span class="home-game-chip">RBX</span><b>${esc(t.title||'Tournament')}</b><em>${esc(String(t.status||'open').toUpperCase())}</em></div>
          <div class="home-tournament-card-meta"><span>${registered}/${max||'—'} ${t.mode==='2v2'?'teams':'players'}</span><span>${esc(t.mode||'Open')}</span></div>
          <div class="home-tournament-progress"><span style="width:${pctFull}%"></span></div>
          <div class="home-tournament-card-bottom"><strong>FREE ENTRY</strong><b>${tokenIcon('tiny')} ${fmtTokens(t.prizeCents)} ${t.prizeType==='bonus'?'Bonus Token ':''}prize</b></div>
        </a>`;
      }).join('')
    : `<div class="home-tournament-empty"><div class="home-empty-icon">+</div><b>No live tournaments right now</b><span>New tournaments created by staff will appear here automatically.</span></div>`;

  const leaderboardRowsHome=topPlayers.length
    ? topPlayers.map((row,i)=>`<a class="home-leader-row ${i===0?'is-first':''}" href="/players/${encodeURIComponent(row.u.username)}"${user?'':' data-login-required'}>
        <span class="home-leader-rank">${i===0?'♛':i+1}</span>
        ${userAvatar(row.u,'sm')}
        <span class="home-leader-name"><b>@${esc(row.u.username)}</b><small>${fmtCount(row.s.wins)} win${row.s.wins===1?'':'s'}</small></span>
        <strong>${tokenIcon('tiny')} ${fmtTokens(row.s.earnedCents)}</strong>
      </a>`).join('')
    : `<div class="home-leader-empty"><b>No ranked players yet</b><span>Settled matches will populate the leaderboard.</span></div>`;

  const needsLogin=user?'':' data-login-required';
  return layout({title:'Home',user,guest:!user,active:user?'dashboard':'home',flash,body:`<main class="home-dashboard">
    ${require('./guide').card(db,user)}
    <section class="home-hero">
      <div class="home-hero-inner">
        <div class="home-online-pill"><i></i><b>${fmtCount(onlinePlayers)}</b> Player${onlinePlayers===1?'':'s'} Online</div>
        <div class="home-brand-lockup">${logoMark('home-brand-logo')}<h1>TokenBlox</h1></div>
        <h2>Play <span class="home-matches-word">Matches</span>, Win <span class="home-token-word">Tokens</span></h2>
        <p>Compete with <b>${fmtCount(verifiedPlayers)}</b> verified player${verifiedPlayers===1?'':'s'} in matches and free-to-enter tournaments.</p>

        <div class="home-stat-tiles">
          <div class="tone-green"><span class="hw-badge">${homeIcon('users')}</span><span><b>${fmtCount(onlinePlayers)}<i class="hw-live" aria-hidden="true"></i></b><small>Players Online</small></span></div>
          <div class="tone-cyan"><span class="hw-badge">${homeIcon('pad')}</span><span><b>${fmtCount(settledCount)}</b><small>Matches Played</small></span></div>
          <div class="tone-gold"><span class="hw-badge">${tokenIcon('small')}</span><span><b>${fmtTokens(tokensWonCents)}</b><small>Tokens Won</small></span></div>
          <div class="tone-purple"><span class="hw-badge">${homeIcon('trophy')}</span><span><b>${fmtCount(activeMatches)}</b><small>Active Matches</small></span></div>
        </div>

        <div class="home-hero-actions">
          <a class="home-primary-button" href="/matches"${needsLogin}>⚔ Play Now</a>
          <a class="home-secondary-button" href="/discord">Join Discord</a>
        </div>

        <div class="home-game-heading">Select Your Game</div>
        <div class="home-game-list">${enabledGames(db).map(g=>`<a class="home-game-card" href="/matches${enabledGames(db).length>1?'?game='+encodeURIComponent(g.id):''}"${needsLogin} aria-label="Play ${esc(g.platform)} ${esc(g.name)}">
          <span class="home-roblox-mark" aria-hidden="true"><i></i></span>
          <span class="home-game-copy"><b>${esc(String(g.platform||'Roblox').toUpperCase())}</b>${enabledGames(db).length>1?`<small>${esc(g.name)}</small>`:''}</span>
          <span class="home-game-arrow">→</span>
        </a>`).join('')}</div>

        ${homeHowItWorks(db,user)}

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
  const idx=players.length?require('./store').statsIndex(db):null; // one index for the listed players (performance, October 2026)
  return layout({title:'Players',user,active:'players',body:`<main class="app-shell">
    <section class="page-head players-head"><div><div class="eyebrow">PLAYER INSPECT</div><h1>Find a player</h1><p class="muted">Search profiles, records and match history.</p></div></section>
    <form class="player-search" method="get" action="/players"><input name="q" value="${esc(query)}" placeholder="Search username" autocomplete="off"><button class="primary" type="submit">Search</button></form>
    <section class="player-results">${players.map(p=>{const s=userStats(db,p.id,idx);return `<a class="player-inspect-card" href="/players/${encodeURIComponent(p.username)}">${userAvatar(p,'lg')}<div><small>PLAYER</small><h3>@${esc(p.username)}</h3><p>${s.wins} wins <span>•</span> ${pct(s.wins,s.matches)}% win rate</p></div><div class="inspect-metrics"><b>${money(s.earnedCents)}</b><small>earned</small></div><span class="inspect-arrow">Inspect →</span></a>`}).join('')||`<div class="panel empty-state"><b>No players found.</b><span>Try another username.</span></div>`}</section>
  </main>`});
}

// A staff page opened with "can view" only (server.js requireView): the main area is marked
// read-only and says so. The server refuses the actions; this only keeps the page honest.
function markViewOnly(html,label){
  const m=/<main\b([^>]*)>/.exec(html);
  if(!m)return html;
  const bar=`<div class="view-only-bar" role="note"><b>VIEW ONLY</b><span>Your role can see ${esc(label)} but not change it. Buttons on this page are switched off; ask the owner if you need more.</span></div>`;
  return html.slice(0,m.index)+'<main data-view-only="1"'+m[1]+'>'+bar+html.slice(m.index+m[0].length);
}
module.exports={ notSavedPage, markViewOnly, recordTip, brandIcon, logoMark, roleTag, staffEyebrow,esc,layout,rulesTabs,tokenIcon,localTime,countdown,adminNav,statCard,userAvatar,tournamentAdminSection,errorPage,discordLoginPage,discordAccessDeniedPage,bannedPage,dashboardPage,playersPage,leaderboardPage,teamsPage,createTeamPage,tournamentsPage,tournamentDetailPage,supportPage,rulesPage};
