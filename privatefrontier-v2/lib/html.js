const { money, userBalance, userStats } = require('./store');

function esc(value = '') { return String(value).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;').replaceAll("'",'&#039;'); }
function fmtDate(v){ try { return new Date(v).toLocaleString(); } catch { return ''; } }
function pct(n,d){ return d ? Math.round((n/d)*100) : 0; }
function initials(name='PF'){ return name.slice(0,2).toUpperCase(); }
function player(db,id){ return db.users.find(u=>u.id===id); }

function layout({ title, body, user=null, active='', flash='' }) {
  const streamer=user?.streamerMode?.enabled;
  const shownBalance=streamer&&user?.streamerMode?.hideTokenBalance?'••• Tokens':money(user?.balanceCents||0);
  const shownUsername=streamer&&user?.streamerMode?.hideUsername?'Anonymous':'@'+esc(user?.username||'');
  const nav = user ? `<header class="topbar">
    <a class="brand" href="/dashboard"><span class="brand-mark">PF</span><span class="brand-word">PRIVATE<b>FRONTIER</b></span></a>
    <nav>
      <a class="${active==='dashboard'?'active':''}" href="/dashboard">Discover</a>
      <a class="${active==='matches'?'active':''}" href="/matches">Matches</a>
      <a class="${active==='tournaments'?'active':''}" href="/tournaments">Tournaments</a>
      <a class="${active==='leaderboard'?'active':''}" href="/leaderboard">Leaderboard</a>
      <a class="${active==='players'?'active':''}" href="/players">Players</a>
      <a class="${active==='teams'?'active':''}" href="/teams">Teams</a>
      <a class="${active==='wallet'?'active':''}" href="/wallet">Tokens</a>
      <a class="${active==='support'?'active':''}" href="/support">Support</a>
      <a class="${active==='referrals'?'active':''}" href="/referrals">Referrals</a>
      ${user.isAdmin?`<a class="${active==='admin'?'active':''}" href="/admin">Admin</a>`:''}
    </nav>
    <div class="account-mini">
      <form class="top-search" method="get" action="/search"><input name="q" maxlength="80" placeholder="Search…" aria-label="Search players, teams and matches"><button type="submit">⌕</button></form>
      <a class="icon-btn nav-icon-link notification-link" href="/notifications" title="Notifications">●${user.unreadNotifications?`<span class="nav-badge">${Math.min(99,user.unreadNotifications)}</span>`:''}</a>
      <a class="balance-pill" href="/wallet">${shownBalance}<span>TOKENS</span></a>
      <a class="user-pill" href="/profile"><span class="mini-avatar">${initials(streamer&&user.streamerMode.hideUsername?'PF':user.username)}</span>${shownUsername}</a>
      <a class="icon-btn nav-icon-link" href="/settings" title="Settings">⚙</a>
      <form method="post" action="/logout" onsubmit="return confirm('Sign out of PrivateFrontier? Your Discord account will stay connected, and you can sign back in anytime.')"><button class="icon-btn" title="Sign out" type="submit">↗</button></form>
    </div>
  </header>` : '';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>${esc(title)} · PrivateFrontier</title><link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin><link href="https://fonts.googleapis.com/css2?family=Rubik:wght@400;500;600;700;800;900&display=swap" rel="stylesheet"><link rel="stylesheet" href="/styles.css"></head><body><div class="ambient-layer" aria-hidden="true"><i class="ambient-orb orb-one"></i><i class="ambient-orb orb-two"></i><i class="ambient-streak"></i></div>${nav}${flash?`<div class="flash">${esc(flash)}</div>`:''}${body}<footer><span>PrivateFrontier.gg</span><a href="/rules">Rules</a><span class="dot">•</span><a href="/support">Support</a><span class="dot">•</span><a href="/connections">Connections</a><span class="dot">•</span><a href="/settings">Settings</a><span class="dot">•</span><span>Private access</span></footer></body></html>`;
}

function accessPage(message='') { return layout({title:'Private Access',body:`<main class="access-shell"><section class="access-card"><div class="access-top"><div class="brand-large"><span>PRIVATE</span><b>FRONTIER</b></div><span class="private-badge">PRIVATE ACCESS</span></div><h1>Competitive matches.<br><em>For invited players.</em></h1><p class="muted">Enter an owner-issued code to access the private platform.</p>${message?`<div class="error">${esc(message)}</div>`:''}<form method="post" action="/access" class="stack"><label>Invitation code</label><input name="code" autocomplete="one-time-code" placeholder="PF-XXXX-XXXX" required><button class="primary big" type="submit">Continue</button></form><div class="legal-note"><span class="test-dot"></span> TEST MODE · No real-money deposits or withdrawals are enabled.</div></section></main>`}); }
function registerPage(code,message=''){ return layout({title:'Create Account',body:`<main class="access-shell"><section class="access-card wide"><div class="eyebrow">INVITE ACCEPTED</div><h2>Create your PrivateFrontier account</h2><p class="muted">Your code <strong>${esc(code)}</strong> is one-use and will be consumed after registration.</p>${message?`<div class="error">${esc(message)}</div>`:''}<form method="post" action="/register" class="stack"><input type="hidden" name="code" value="${esc(code)}"><label>Username</label><input name="username" minlength="3" maxlength="20" required><label>Email</label><input type="email" name="email" required><label>Password</label><input type="password" name="password" minlength="8" required><button class="primary big" type="submit">Create account</button></form><p class="tiny">Already a member? <a class="link" href="/login">Log in</a></p></section></main>`}); }
function loginPage(message=''){ return layout({title:'Login',body:`<main class="access-shell"><section class="access-card wide"><div class="eyebrow">MEMBER LOGIN</div><h2>Welcome back</h2><p class="muted">Sign in to access your matches and account.</p>${message?`<div class="error">${esc(message)}</div>`:''}<form method="post" action="/login" class="stack"><label>Email</label><input type="email" name="email" required><label>Password</label><input type="password" name="password" required><button class="primary big" type="submit">Log in</button></form><p class="tiny">Registration requires an owner-generated invitation.</p></section></main>`}); }

function discordLoginPage({message='',inviteUrl='',configured=true}={}){
  return layout({title:'Discord Access',body:`<main class="access-shell"><section class="access-card discord-login-card"><div class="access-top"><div class="brand-large"><span>PRIVATE</span><b>FRONTIER</b></div><span class="private-badge">DISCORD ACCESS</span></div><h1>Join. Verify. Play.</h1><p class="muted">PrivateFrontier uses the official Discord server for access. Join the server first, complete server verification, then verify your access here.</p>${message?`<div class="error">${esc(message)}</div>`:''}<div class="discord-access-steps"><div class="discord-access-step"><span class="step-number">1</span><div><b>Join the Discord server</b><small>Already in the server? Skip to step 2.</small></div>${inviteUrl?`<a class="button secondary" href="${esc(inviteUrl)}" target="_blank" rel="noopener">Join server</a>`:`<span class="step-missing">Invite not configured</span>`}</div><div class="discord-access-step"><span class="step-number">2</span><div><b>Verify your access</b><small>After you receive the Verified role, continue below.</small></div>${configured?`<a class="button discord-auth-button" href="/auth/discord"><span class="discord-dot">●</span> Verify & Continue</a>`:`<span class="step-missing">Login not configured</span>`}</div></div><div class="discord-login-notes"><span>✓ Discord membership checked on every sign-in</span><span>✓ Verified role required</span><span>✓ Restricted accounts cannot enter</span></div><div class="legal-note"><span class="test-dot"></span> TEST MODE · No real-money deposits or withdrawals are enabled.</div></section></main>`});
}

function discordAccessDeniedPage(message='Discord access required.',inviteUrl=''){
  return layout({title:'Discord Access Required',body:`<main class="access-shell"><section class="access-card banned-card"><div class="private-badge danger-badge">ACCESS RESTRICTED</div><h2>PrivateFrontier access unavailable</h2><p class="muted">${esc(message)}</p>${inviteUrl?`<a class="button secondary big" href="${esc(inviteUrl)}" target="_blank" rel="noopener">Open PrivateFrontier Discord</a>`:''}<a class="button primary big" href="/login">Try Discord login again</a></section></main>`});
}

function bannedPage(message='Access blocked'){ return layout({title:'Access Blocked',body:`<main class="access-shell"><section class="access-card banned-card"><div class="private-badge danger-badge">ACCESS BLOCKED</div><h2>PrivateFrontier access denied</h2><p class="muted">${esc(message)}</p><p class="tiny">If this was changed by mistake, contact the owner.</p></section></main>`}); }
function statCard(label,value,sub='',tone=''){ return `<article class="stat ${tone}"><div class="stat-label">${esc(label)}</div><div class="stat-value">${esc(value)}</div>${sub?`<div class="stat-sub">${esc(sub)}</div>`:''}</article>`; }
function userAvatar(u,size=''){ return `<span class="avatar ${size}">${initials(u?.username || '?')}</span>`; }

function matchCard(db,m,user=null){ const a=player(db,m.creatorId), b=player(db,m.joinerId); const pot=(m.entryCents||0)*2; const prize=Math.floor(pot*(100-db.settings.platformFeePercent)/100); const mine=user && [m.creatorId,m.joinerId].includes(user.id); return `<a class="match-card" href="/matches/${esc(m.id)}"><div class="match-card-top"><span class="mode-badge">${esc(m.mode)}</span><span class="region-badge">${esc(m.region)}</span><span class="status ${esc(m.status)}">${esc(m.status.toUpperCase())}</span></div><div class="players-inline"><div>${userAvatar(a,'sm')}<span>@${esc(a?.username||'Unknown')}</span></div><b>VS</b><div>${b?`${userAvatar(b,'sm')}<span>@${esc(b.username)}</span>`:`<span class="open-seat">OPEN SEAT</span>`}</div></div><div class="match-card-bottom"><span><small>ENTRY</small><b>${money(m.entryCents)}</b></span><span><small>WINNER GETS</small><b>${money(prize)}</b></span><span class="card-action">${mine?'Open':'View'} →</span></div></a>`; }

function leaderboardRows(db,metric='earned'){ const rows=db.users.filter(u=>!u.isAdmin&&!u.leaderboardHiddenAt&&!u.profileHiddenAt&&!u.bannedAt).map(u=>({u,s:userStats(db,u.id)})); const key=metric==='wins'?'wins':metric==='profit'?'profitCents':'earnedCents'; rows.sort((a,b)=>b.s[key]-a.s[key]); return rows.slice(0,10).map((r,i)=>`<a class="leader-row" href="/players/${encodeURIComponent(r.u.username)}"><span class="rank-num ${i<3?'top':''}">${i+1}</span>${userAvatar(r.u,'sm')}<span class="leader-name"><b>@${esc(r.u.username)}</b><small>${r.s.wins}W · ${r.s.losses}L</small></span><strong>${metric==='wins'?r.s.wins:money(r.s[key])}</strong></a>`).join('') || `<div class="empty">No ranked players yet.</div>`; }

function dashboardPage(db,user,flash=''){ const s=userStats(db,user.id), balance=userBalance(db,user.id); const open=db.matches.filter(m=>m.status==='waiting'&&m.creatorId!==user.id).slice(-6).reverse(); const mine=db.matches.filter(m=>[m.creatorId,m.joinerId].includes(user.id)&&['waiting','ready','active','confirming','disputed'].includes(m.status)).slice(-4).reverse(); const completed=db.matches.filter(m=>m.status==='settled').length; const platformEarned=db.matches.filter(m=>m.status==='settled').reduce((x,m)=>x+(m.feeCents||0),0); return layout({title:'Discover',user,active:'dashboard',flash,body:`<main class="app-shell"><section class="hero-banner"><div><div class="eyebrow">PRIVATE COMPETITIVE HUB</div><h1>Play matches.<br><span>Build your record.</span></h1><p>Invite-only 1v1 and 2v2 competition across EU, NA and ME.</p><div class="hero-actions"><a class="button primary" href="/matches/create">Create a match</a><a class="button secondary" href="/matches">Browse matches</a></div></div><div class="hero-side"><div class="wallet-card"><small>YOUR TEST BALANCE</small><strong>${money(balance)}</strong><a href="/wallet">Open wallet →</a></div><div class="record-mini"><span><small>RECORD</small><b>${s.wins}W ${s.losses}L</b></span><span><small>WIN RATE</small><b>${pct(s.wins,s.matches)}%</b></span><span><small>STREAK</small><b>${s.streak}</b></span></div></div></section>
<section class="platform-strip"><span><b>${db.users.filter(u=>!u.isAdmin&&!u.profileHiddenAt&&!u.bannedAt).length}</b><small>PRIVATE PLAYERS</small></span><span><b>${completed}</b><small>MATCHES SETTLED</small></span><span><b>${money(db.ledger.filter(e=>e.type==='match_prize').reduce((x,e)=>x+e.amountCents,0))}</b><small>TEST PRIZES WON</small></span><span><b>${money(platformEarned)}</b><small>TEST FEES</small></span></section>
<div class="section-title"><div><div class="eyebrow">DISCOVER</div><h2>Open challenges</h2></div><a href="/matches">View all →</a></div>${open.length?`<section class="cards-grid">${open.map(m=>matchCard(db,m,user)).join('')}</section>`:`<section class="panel empty-state"><b>No open challenges right now.</b><span>Create one and it will appear here.</span><a class="button primary small-btn" href="/matches/create">Create match</a></section>`}
<div class="dashboard-grid"><section><div class="section-title compact"><div><div class="eyebrow">YOUR ACTIVITY</div><h2>Active matches</h2></div></div><div class="panel">${mine.length?mine.map(m=>compactMatchRow(db,m,user)).join(''):`<div class="empty">Nothing active.</div>`}</div></section><section><div class="section-title compact"><div><div class="eyebrow">TOP PLAYERS</div><h2>Leaderboard</h2></div><a href="/leaderboard">Full board →</a></div><div class="panel">${leaderboardRows(db,'earned')}</div></section></div></main>`}); }

function compactMatchRow(db,m,user=null){ const a=player(db,m.creatorId),b=player(db,m.joinerId), opp=user?(m.creatorId===user.id?b:a):b; return `<a class="compact-match" href="/matches/${esc(m.id)}"><span class="mode-box">${esc(m.mode)}</span><span><b>${opp?`vs @${esc(opp.username)}`:'Waiting for opponent'}</b><small>${esc(m.region)} · ${money(m.entryCents)} entry</small></span><span class="status ${esc(m.status)}">${esc(m.status.toUpperCase())}</span></a>`; }

function matchesPage(db,user,flash='',filters={}){
  let available=db.matches.filter(m=>m.status==='waiting'&&m.creatorId!==user.id&&(m.visibility||'public')==='public');
  if(filters.mode) available=available.filter(m=>m.mode===filters.mode);
  if(filters.region) available=available.filter(m=>m.region===filters.region);
  if(filters.platform) available=available.filter(m=>(m.platformPreference||'Both')===filters.platform);
  if(filters.entry) available=available.filter(m=>m.entryCents===Number(filters.entry));
  available=available.slice().reverse();
  const mine=db.matches.filter(m=>[m.creatorId,m.joinerId].includes(user.id)).slice().reverse();
  const presets=Array.isArray(user.quickMatchPresets)?user.quickMatchPresets:[];
  return layout({title:'Matches',user,active:'matches',flash,body:`<main class="app-shell">
    <section class="page-head"><div><div class="eyebrow">MATCHMAKING</div><h1>Find your next match</h1><p class="muted">Public challenges, private codes, Quick Match and saved presets.</p></div><a class="button primary" href="/matches/create">+ Create match</a></section>

    <section class="quick-match-strip panel">
      <div><small class="eyebrow">QUICK MATCH</small><h3>Reuse your latest settings</h3><p class="muted">One click recreates your most recent match setup, including entry, region and platform preference.</p></div>
      <form method="post" action="/matches/quick"><button class="primary" type="submit" ${user.lastMatchSettings?'':'disabled'}>Quick Match</button></form>
      <div class="quick-presets">${[0,1].map(i=>{const p=presets[i];return p?`<form method="post" action="/matches/quick/${i+1}"><button class="secondary small" type="submit">${esc(p.name||('Preset '+(i+1)))}</button></form>`:`<span class="preset-empty">Preset ${i+1} empty</span>`}).join('')}</div>
    </section>

    <section class="panel private-code-panel">
      <div><small class="eyebrow">PRIVATE MATCH</small><h3>Join with a code</h3><p class="muted">Private matches never appear in the public challenge list.</p></div>
      <form method="post" action="/matches/join-code" class="inline-form"><input name="code" minlength="7" maxlength="7" placeholder="ABC1234" required><button class="secondary" type="submit">Open private match</button></form>
    </section>

    <form class="filter-bar" method="get" action="/matches">
      <select name="mode"><option value="">All modes</option>${db.settings.modes.map(x=>`<option ${filters.mode===x?'selected':''}>${esc(x)}</option>`).join('')}</select>
      <select name="region"><option value="">All regions</option>${db.settings.regions.map(x=>`<option ${filters.region===x?'selected':''}>${esc(x)}</option>`).join('')}</select>
      <select name="platform"><option value="">All platforms</option>${db.settings.platforms.map(x=>`<option ${filters.platform===x?'selected':''}>${esc(x)}</option>`).join('')}</select>
      <select name="entry"><option value="">All entries</option>${db.settings.allowedEntriesCents.map(x=>`<option value="${x}" ${String(filters.entry)===String(x)?'selected':''}>${money(x)}</option>`).join('')}</select>
      <button class="secondary" type="submit">Apply filters</button><a class="filter-clear" href="/matches">Reset</a>
    </form>

    <div class="section-title compact"><h2>Open challenges <span class="count-badge">${available.length}</span></h2></div>
    ${available.length?`<section class="cards-grid">${available.map(m=>matchCard(db,m,user)).join('')}</section>`:`<section class="panel empty-state"><b>No public matches fit these filters.</b><span>Try another filter, use a private code, or create a challenge.</span></section>`}

    <div class="section-title"><h2>Your matches</h2></div>
    <section class="panel">${mine.length?mine.map(m=>compactMatchRow(db,m,user)).join(''):`<div class="empty">You haven't created or joined a match yet.</div>`}</section>
  </main>`});
}

function createMatchPage(db,user,message=''){
  const balance=userBalance(db,user.id);
  const last=user.lastMatchSettings||null;
  const presets=Array.isArray(user.quickMatchPresets)?user.quickMatchPresets:[];
  return layout({title:'Create Match',user,active:'matches',body:`<main class="app-shell narrow">
    <section class="page-head"><div><div class="eyebrow">CREATE CHALLENGE</div><h1>Set up a match</h1><p class="muted">Choose the format, platform and Token entry. Both players ready up before the match starts.</p></div></section>
    ${message?`<div class="error">${esc(message)}</div>`:''}
    <form method="post" action="/matches/create" class="create-layout" id="createMatchForm">
      <section class="panel form-panel stack">
        <label>Mode</label>
        <div class="radio-grid">${db.settings.modes.map((m,i)=>`<label class="choice"><input type="radio" name="mode" value="${esc(m)}" ${i===0?'checked':''}><span><b>${esc(m)}</b><small>${m==='1v1'?'Solo duel':'Team captains'}</small></span></label>`).join('')}</div>

        <label>Region</label>
        <div class="radio-grid three">${db.settings.regions.map(r=>`<label class="choice compact-choice"><input type="radio" name="region" value="${esc(r)}" ${(user.primaryRegion||db.settings.regions[0])===r?'checked':''}><span>${esc(r)}</span></label>`).join('')}</div>

        <label>Ruleset</label>
        <div class="radio-grid">${db.settings.rulesets.map((r,i)=>`<label class="choice"><input type="radio" name="ruleset" value="${esc(r)}" ${i===0?'checked':''}><span><b>${esc(r)}</b><small>${r==='Competitive'?'Tighter competitive rules':'Default PrivateFrontier rules'}</small></span></label>`).join('')}</div>

        <label>First to</label>
        <div class="radio-grid three">${db.settings.allowedFirstTo.map((v,i)=>`<label class="choice compact-choice"><input type="radio" name="firstTo" value="${v}" ${i===1?'checked':''}><span>First to ${v}</span></label>`).join('')}</div>

        <label>Platform preference</label>
        <div class="radio-grid three">${db.settings.platforms.map(p=>`<label class="choice compact-choice"><input type="radio" name="platformPreference" value="${esc(p)}" ${p==='Both'?'checked':''}><span>${esc(p)}</span></label>`).join('')}</div>
        <label class="switch-line"><input type="checkbox" name="platformLock"><span><b>Strict platform lock</b><small>When enabled, players on a different platform cannot join. Without it, your platform choice is only a preference and they will see a warning.</small></span></label>

        <label>Match visibility</label>
        <div class="radio-grid"><label class="choice"><input type="radio" name="visibility" value="public" checked><span><b>Public</b><small>Appears in open challenges.</small></span></label><label class="choice"><input type="radio" name="visibility" value="private"><span><b>Private</b><small>Join code required.</small></span></label></div>

        <label>Select Entry Fee <span class="field-note">Min: ${money(db.settings.minimumEntryCents||50)}</span></label>
        <input type="hidden" id="entryMode" name="entryMode" value="fixed">
        <div class="token-preset-row">${[50,100,200,500,1000].map((v,i)=>`<button type="button" class="token-preset ${i===0?'active':''}" data-cents="${v}">◉ ${(v/100).toFixed(v%100?1:0)}</button>`).join('')}</div>
        <div class="entry-custom-row"><span class="token-prefix">◉</span><input id="entryTokens" name="entryTokens" type="number" min="0.5" step="0.01" value="0.5" required><button type="button" class="secondary" id="allInBtn">All In</button></div>

        <div class="match-summary-box">
          <h3>Match Summary</h3>
          <div class="summary-grid"><span><small>Entry Fee (per player)</small><b id="sumEntry">◉ 0.5</b></span><span><small>Total Pool (2 players)</small><b id="sumPool">◉ 1.00</b></span></div>
          <div class="winner-summary"><span><small>Winner Takes</small><strong id="sumWinner">◉ 0.90</strong></span><span><small>Platform Fee (10%)</small><b id="sumFee">◉ 0.10</b></span></div>
        </div>

        <button class="primary big" type="submit" id="createMatchBtn">Create Match</button>
      </section>

      <aside class="create-summary">
        <div class="summary-card"><small>READY CHECK</small><strong>Both players</strong><p>The match begins only after both players press Ready.</p></div>
        <div class="summary-card"><small>RESULT TIMER</small><strong>2 minutes</strong><p>Result submission unlocks two minutes after the match starts.</p></div>
        <div class="summary-card"><small>DISPUTED RESULT</small><strong>3-minute proof window</strong><p>Conflicting results require evidence. If only one side submits proof before time expires, that side wins automatically.</p></div>
        <div class="summary-card"><small>YOUR BALANCE</small><strong>${money(balance)}</strong><p>Tokens are locked while the match is unresolved.</p></div>
        ${last?`<div class="summary-card"><small>QUICK MATCH PRESETS</small><strong>Save latest setup</strong><form method="post" action="/matches/presets/save" class="preset-save"><select name="slot"><option value="1">Preset 1</option><option value="2">Preset 2</option></select><input name="name" maxlength="24" placeholder="My preset"><button class="secondary small" type="submit">Save</button></form><p>${presets.filter(Boolean).length}/2 saved.</p></div>`:''}
      </aside>
    </form>
    <script>
      (()=>{
        const balance=${Number(balance||0)};
        const feePercent=${Number(db.settings.platformFeePercent||10)};
        const input=document.getElementById('entryTokens');
        const mode=document.getElementById('entryMode');
        const presets=[...document.querySelectorAll('.token-preset')];
        const fmt=v=>Number(v).toFixed(2).replace(/\.00$/,'').replace(/(\.\d)0$/,'$1');
        const sync=()=>{
          const cents=Math.max(0,Math.round(Number(input.value||0)*100));
          const pool=cents*2, fee=Math.floor(pool*feePercent/100), winner=pool-fee;
          document.getElementById('sumEntry').textContent='◉ '+fmt(cents/100);
          document.getElementById('sumPool').textContent='◉ '+(pool/100).toFixed(2);
          document.getElementById('sumFee').textContent='◉ '+(fee/100).toFixed(2);
          document.getElementById('sumWinner').textContent='◉ '+(winner/100).toFixed(2);
        };
        presets.forEach(btn=>btn.addEventListener('click',()=>{presets.forEach(x=>x.classList.remove('active'));btn.classList.add('active');mode.value='fixed';input.value=(Number(btn.dataset.cents)/100).toFixed(2);sync()}));
        input.addEventListener('input',()=>{mode.value='fixed';presets.forEach(x=>x.classList.remove('active'));sync()});
        document.getElementById('allInBtn').addEventListener('click',()=>{if(!confirm('Use your entire available Token balance as the match entry?'))return;mode.value='allin';input.value=(balance/100).toFixed(2);presets.forEach(x=>x.classList.remove('active'));sync()});
        document.getElementById('createMatchForm').addEventListener('submit',e=>{if(mode.value==='allin'&&!confirm('You are entering your entire available balance. Continue?'))e.preventDefault()});
        sync();
      })();
    </script>
  </main>`});
}

function matchPage(db,user,m,flash='',options={}){
  const a=player(db,m.creatorId), b=player(db,m.joinerId);
  const participants=[m.creatorId,m.joinerId].filter(Boolean);
  const isParticipant=participants.includes(user.id);
  const isCreator=m.creatorId===user.id;
  const opp=isCreator?b:a;
  const pot=Number(m.entryCents||0)*2;
  const prize=Math.floor(pot*(100-Number(db.settings.platformFeePercent||10))/100);
  const report=(m.reports||[]).find(r=>r.reporterId===user.id);
  const readyUserIds=Array.isArray(m.readyUserIds)?m.readyUserIds:[];
  const selfReady=readyUserIds.includes(user.id);
  const playedBefore=opp?db.matches.filter(x=>x.id!==m.id&&[x.creatorId,x.joinerId].includes(user.id)&&[x.creatorId,x.joinerId].includes(opp.id)&&['settled','cancelled','disputed','staff_review'].includes(x.status)).length:0;
  const marked=opp?db.playerMarkers.some(x=>x.ownerUserId===user.id&&x.targetUserId===opp.id):false;
  const platformMismatch=!isCreator&&m.status==='waiting'&&m.platformPreference&&m.platformPreference!=='Both'&&(user.preferredPlatform||'Both')!=='Both'&&(user.preferredPlatform||'Both')!==m.platformPreference;
  const chat=(m.chatMessages||[]);
  const timeline=(m.timeline||[]);
  const resultUnlocked=!m.resultAvailableAt||Date.now()>=new Date(m.resultAvailableAt).getTime();
  const myEvidence=(m.evidenceSubmissions||[]).some(x=>x.userId===user.id);
  const evidenceRemaining=m.evidenceDeadlineAt?Math.max(0,new Date(m.evidenceDeadlineAt).getTime()-Date.now()):0;
  const privateCode=options.code||'';

  let action='';
  if(m.status==='waiting'){
    if(isCreator){
      action=`<div class="action-state action-state-split"><div class="waiting-copy"><div class="pulse-dot"></div><div><b>Waiting for an opponent</b><span>Your ${money(m.entryCents)} entry is locked.</span></div></div><div class="action-row">${m.visibility==='private'?`<div class="private-code-box"><small>PRIVATE JOIN CODE</small><strong>${esc(m.joinCode||'')}</strong><button type="button" class="ghost small" onclick="navigator.clipboard.writeText('${esc(m.joinCode||'')}')">Copy</button><form method="post" action="/matches/${esc(m.id)}/regenerate-code" onsubmit="return confirm('Regenerate the private join code? The old code will stop working.')"><button class="ghost small" type="submit">Regenerate</button></form></div>`:''}<form method="post" action="/matches/${esc(m.id)}/cancel" onsubmit="return confirm('Cancel this match and refund your entry?')"><button class="danger-outline" type="submit">Cancel match</button></form></div></div>`;
    } else {
      action=`${platformMismatch&&!m.platformLock?`<div class="warning-box">This host prefers <b>${esc(m.platformPreference)}</b> players. Your saved platform is <b>${esc(user.preferredPlatform||'Both')}</b>. You can still join because Strict Platform Lock is off.</div>`:''}<form method="post" action="/matches/${esc(m.id)}/join" onsubmit="${platformMismatch&&!m.platformLock?"return confirm('This host prefers "+esc(m.platformPreference)+" players. Join anyway?')":'return true'}"><input type="hidden" name="code" value="${esc(privateCode)}"><button class="primary big wide-button" type="submit" ${m.platformLock&&platformMismatch?'disabled':''}>Join match · ${money(m.entryCents)}</button></form>`;
    }
  } else if(m.status==='ready'&&isParticipant){
    action=selfReady?`<div class="success">You are ready. Waiting for the other player.</div>`:`<form method="post" action="/matches/${esc(m.id)}/ready"><button class="primary big wide-button" type="submit">Ready up</button></form>`;
    action+=isCreator?`<form method="post" action="/matches/${esc(m.id)}/cancel" onsubmit="return confirm('Cancel before the match starts and refund both entries?')"><button class="danger-outline small" type="submit">Cancel before start</button></form>`:`<form method="post" action="/matches/${esc(m.id)}/leave" onsubmit="return confirm('Leave before the match starts and refund your entry?')"><button class="danger-outline small" type="submit">Leave before start</button></form>`;
  } else if(isParticipant&&['active','confirming'].includes(m.status)){
    if(report) action=`<div class="success">Your result is locked in. Waiting for the other player.</div>`;
    else {
      const opponentId=opp?.id||'';
      action=`<div class="result-box"><small class="eyebrow">MATCH RESULT</small><h3>Who won?</h3><p class="muted" id="resultTimerText">${resultUnlocked?'Result submission is available now.':'Results unlock 2 minutes after match start.'}</p><div class="result-actions"><form method="post" action="/matches/${esc(m.id)}/report"><input type="hidden" name="winnerId" value="${esc(user.id)}"><button class="primary" type="submit" ${resultUnlocked?'':'disabled'} data-result-btn>I won</button></form><form method="post" action="/matches/${esc(m.id)}/report"><input type="hidden" name="winnerId" value="${esc(opponentId)}"><button class="secondary" type="submit" ${resultUnlocked?'':'disabled'} data-result-btn>Opponent won</button></form></div></div>`;
    }
    action+=`<form method="post" action="/matches/${esc(m.id)}/vote-cancel" onsubmit="return confirm('Vote to cancel this match? It will cancel only if both players vote yes.')"><button class="ghost" type="submit">Vote to cancel</button></form>`;
  } else if(isParticipant&&m.status==='disputed'){
    action=`<div class="warning-box"><b>Conflicting results</b><p>Both players claimed a different winner. Proof is required within 3 minutes. If only one side submits proof, that player wins automatically. If both or neither submit proof, staff reviews the dispute.</p><b id="evidenceTimer">${Math.ceil(evidenceRemaining/1000)}s remaining</b></div>${myEvidence?`<div class="success">Your proof was submitted. The opponent can only see that proof exists, not the proof itself.</div>`:`<form method="post" action="/matches/${esc(m.id)}/evidence" class="stack"><label>Streamable proof</label><input name="evidenceUrl" placeholder="https://streamable.com/..." required><label>Note <span class="field-note">Optional</span></label><textarea name="note" maxlength="1000" rows="3" placeholder="Explain what the proof shows."></textarea><button class="primary" type="submit">Submit proof</button></form>`}<a class="button secondary" href="/support?match=${esc(m.id)}">Having a technical issue? Open support</a>`;
  } else if(isParticipant&&m.status==='staff_review'){
    action=`<div class="warning-box"><b>Staff review required</b><p>The automatic evidence stage could not decide the match. Staff will review the dispute.</p></div><a class="button secondary" href="/support?match=${esc(m.id)}">Open support for this match</a>`;
  } else if(m.status==='settled'){
    const winner=player(db,m.winnerId);
    action=`<div class="success"><b>Match settled</b><br>${winner?'@'+esc(winner.username):'Winner'} received ${money(m.prizeCents||prize)}.</div>${isParticipant?`<form method="post" action="/matches/${esc(m.id)}/rematch" onsubmit="return confirm('Create a private rematch with the same settings and notify your opponent?')"><button class="secondary" type="submit">Rematch</button></form>`:''}`;
  } else if(m.status==='cancelled'){
    action=`<div class="neutral-box"><b>Match cancelled</b><br>${esc(m.cancelReason||'Locked entries were refunded.')}</div>`;
  }

  const chatHtml=chat.length?chat.map(msg=>`<div class="match-chat-message ${msg.role==='system'?'system':''}"><div><b>${esc(msg.authorName||'Unknown')}</b><small>${fmtDate(msg.createdAt)}</small></div><p>${esc(msg.content||'')}</p></div>`).join(''):`<div class="empty">No messages yet.</div>`;
  const timelineHtml=timeline.length?timeline.slice().reverse().map(evt=>`<div class="timeline-row"><span class="timeline-dot"></span><div><b>${esc(evt.text||evt.type)}</b><small>${fmtDate(evt.createdAt)}</small></div></div>`).join(''):`<div class="empty">No activity yet.</div>`;

  return layout({title:'Match '+m.id,user,active:'matches',flash,body:`<main class="app-shell">
    <section class="page-head"><div><div class="eyebrow">${m.visibility==='private'?'PRIVATE MATCH':'MATCH ROOM'}</div><h1>${esc(m.mode)} · ${esc(m.region)}</h1><p class="muted">${esc(m.id)} · ${esc(m.ruleset||'Standard')} · First to ${esc(m.firstTo||5)}</p></div><div class="match-head-actions"><span class="status ${esc(m.status)}">${esc(String(m.status).replaceAll('_',' ').toUpperCase())}</span><button class="secondary" type="button" onclick="navigator.clipboard.writeText(location.href)">Copy Link</button></div></section>

    <section class="match-room-grid">
      <article class="panel match-main-card">
        <div class="versus-stage"><div class="player-side">${userAvatar(a)}<b>@${esc(a?.username||'Unknown')}</b><small>${esc(a?.preferredPlatform||'Both')} · ${esc(a?.primaryRegion||m.region)}</small></div><div class="versus-center"><span>VS</span><strong>First to ${esc(m.firstTo||5)}</strong></div><div class="player-side">${b?userAvatar(b):'<span class="avatar">?</span>'}<b>${b?'@'+esc(b.username):'Open seat'}</b><small>${b?esc(b.preferredPlatform||'Both'):'Waiting'}</small></div></div>
        <div class="match-meta-grid"><span><small>ENTRY</small><b>${money(m.entryCents)}</b></span><span><small>TOTAL POOL</small><b>${money(pot)}</b></span><span><small>WINNER TAKES</small><b>${money(prize)}</b></span><span><small>FEE</small><b>${Number(db.settings.platformFeePercent||10)}%</b></span><span><small>PLATFORM</small><b>${esc(m.platformPreference||'Both')}${m.platformLock?' · Locked':' · Preferred'}</b></span><span><small>VISIBILITY</small><b>${esc(m.visibility||'public')}</b></span></div>
        <div class="match-action-panel">${action}</div>
      </article>

      <aside class="match-side-stack">
        ${opp&&isParticipant?`<div class="summary-card"><small>OPPONENT MEMORY</small><strong>${marked?'★ Marked player':'Not marked'}</strong><p>${playedBefore?'You have played this player '+playedBefore+' time'+(playedBefore===1?'':'s')+' before.':'No previous completed/cancelled matches found between you.'}</p><form method="post" action="/players/${encodeURIComponent(opp.username)}/mark"><button class="ghost small" type="submit">${marked?'Remove private marker':'Mark player privately'}</button></form><p class="tiny">Only you can see this marker.</p></div>`:''}
        <div class="summary-card"><small>READY CHECK</small><strong>${readyUserIds.length}/${m.joinerId?2:1}</strong><p>Entries remain locked until settlement or refund.</p></div>
        <div class="summary-card"><small>SUPPORT</small><strong>Match-linked help</strong><p>Opening support from here automatically links this match.</p><a href="/support?match=${esc(m.id)}">Open ticket →</a></div>
      </aside>
    </section>

    ${isParticipant&&m.joinerId?`<section class="match-comms-grid">
      <article class="panel match-chat-panel"><div class="panel-head"><div><h3>Match chat</h3><span>Only match players can read this conversation.</span></div></div><div class="match-chat-list" id="matchChatList">${chatHtml}</div>${['ready','active','confirming','disputed','staff_review'].includes(m.status)?`<form method="post" action="/matches/${esc(m.id)}/chat" class="match-chat-form"><input name="message" maxlength="1000" placeholder="Message your opponent…" required><button class="primary" type="submit">Send</button></form>`:''}</article>
      <aside class="panel match-timeline-panel"><div class="panel-head"><h3>Match activity</h3><span>Important actions cannot be edited.</span></div><div class="timeline-list">${timelineHtml}</div></aside>
    </section>
    <script>
      (()=>{
        const unlock=${m.resultAvailableAt?JSON.stringify(m.resultAvailableAt):'null'};
        const deadline=${m.evidenceDeadlineAt?JSON.stringify(m.evidenceDeadlineAt):'null'};
        const tick=()=>{
          if(unlock){
            const left=new Date(unlock).getTime()-Date.now();
            const el=document.getElementById('resultTimerText');
            if(el){
              if(left<=0){el.textContent='Result submission is available now.';document.querySelectorAll('[data-result-btn]').forEach(b=>b.disabled=false)}
              else el.textContent='Results unlock in '+Math.ceil(left/1000)+'s.';
            }
          }
          if(deadline){
            const left=Math.max(0,new Date(deadline).getTime()-Date.now());
            const el=document.getElementById('evidenceTimer');
            if(el) el.textContent=Math.ceil(left/1000)+'s remaining';
          }
        };
        tick();setInterval(tick,1000);
        const list=document.getElementById('matchChatList');
        let sig='';
        const escHtml=v=>String(v).replace(/[&<>"']/g,ch=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#039;'}[ch]));
        const poll=()=>fetch('/matches/${esc(m.id)}/messages',{headers:{accept:'application/json'}}).then(r=>r.ok?r.json():null).then(data=>{
          if(!data||!list)return;
          const next=JSON.stringify(data.chatMessages);
          if(next!==sig){sig=next;list.innerHTML=data.chatMessages.length?data.chatMessages.map(x=>'<div class="match-chat-message '+(x.role==='system'?'system':'')+'"><div><b>'+escHtml(x.authorName||'Unknown')+'</b><small>'+new Date(x.createdAt).toLocaleString()+'</small></div><p>'+escHtml(x.content||'')+'</p></div>').join(''):'<div class="empty">No messages yet.</div>';list.scrollTop=list.scrollHeight}
        }).catch(()=>{});
        poll();setInterval(poll,3000);
      })();
    </script>`:''}
  </main>`});
}

function profilePage(db,user,target=user,flash=''){
  const s=userStats(db,target.id), bal=userBalance(db,target.id), self=target.id===user.id;
  const matches=db.matches.filter(m=>[m.creatorId,m.joinerId].includes(target.id)).slice().reverse().slice(0,12);
  const ranked=db.users.filter(u=>!u.isAdmin&&!u.leaderboardHiddenAt&&!u.profileHiddenAt&&!u.bannedAt)
    .map(u=>({u,s:userStats(db,u.id)})).sort((a,b)=>b.s.earnedCents-a.s.earnedCents);
  const rankIndex=ranked.findIndex(r=>r.u.id===target.id), rank=rankIndex>=0?rankIndex+1:null;
  const visibility=(target.profileHiddenAt?'HIDDEN':target.leaderboardHiddenAt?'LEADERBOARD HIDDEN':'PUBLIC');
  const marker=!self&&db.playerMarkers.some(x=>x.ownerUserId===user.id&&x.targetUserId===target.id);
  const played=!self?db.matches.filter(m=>[m.creatorId,m.joinerId].includes(user.id)&&[m.creatorId,m.joinerId].includes(target.id)&&['settled','cancelled','disputed','staff_review'].includes(m.status)).length:0;
  const streamSelf=self&&target.streamerMode?.enabled;
  const displayUser=streamSelf&&target.streamerMode?.hideUsername?'Anonymous':('@'+target.username);
  const shownEarned=streamSelf&&target.streamerMode?.hideEarnings?'•••':money(s.earnedCents);
  return layout({title:self?'Profile':('@'+target.username),user,active:self?'profile':'players',flash,body:`<main class="app-shell">
    <section class="inspect-hero">
      <div class="inspect-avatar-wrap">${userAvatar(target,'xl')}<span class="online-ring"></span></div>
      <div class="inspect-main">
        <div class="eyebrow">PLAYER PROFILE</div>
        <h1>${esc(target.displayName||target.username)}</h1>
        <p class="profile-usernames"><b>PrivateFrontier:</b> ${esc(displayUser)} ${target.discordUsername?`<span>·</span> <b>Discord:</b> @${esc(target.discordUsername)}`:''}</p>
        <div class="profile-tags"><span>COMPETITOR</span>${target.discordId?'<span>DISCORD VERIFIED</span>':''}${rank?`<span>#${rank} GLOBAL</span>`:''}<span>${visibility}</span>${marker?'<span>★ PRIVATELY MARKED</span>':''}</div>
        <p>Joined ${new Date(target.createdAt).toLocaleDateString()}</p>
      </div>
      <div class="profile-hero-actions">
        ${self?`<a class="button secondary" href="/settings">Edit profile</a><a class="button secondary" href="/connections">Connections</a><a class="button secondary" href="/transactions">Transactions</a>`:`<form method="post" action="/players/${encodeURIComponent(target.username)}/mark"><button class="secondary" type="submit">${marker?'Remove private marker':'★ Mark player privately'}</button></form>`}
      </div>
    </section>
    ${!self?`<div class="notice-bar"><b>PRIVATE MEMORY</b><span>${played>0?`You have played this player ${played} time${played===1?'':'s'} before.`:'No previous completed/cancelled matches found between you.'} ${marker?'Only you can see your marker.':'You can mark them privately so you recognize them later.'}</span></div>`:''}
    <section class="inspect-stats">
      ${statCard('WINS',String(s.wins))}
      ${statCard('LOSSES',String(s.losses))}
      ${statCard('WIN RATE',pct(s.wins,s.matches)+'%')}
      ${statCard('EARNED',shownEarned)}
      ${statCard('PROFIT',streamSelf&&target.streamerMode?.hideEarnings?'•••':money(s.profitCents),'',s.profitCents>=0?'good':'bad')}
      ${statCard('STREAK',String(s.streak))}
    </section>
    <div class="profile-grid inspect-grid">
      <section class="panel"><div class="panel-head"><h3>Match history</h3><span>${s.matches} settled</span></div>
        ${matches.length?matches.map(m=>compactMatchRow(db,m,target)).join(''):`<div class="empty">No match history yet.</div>`}
      </section>
      <aside class="panel profile-summary">
        <div class="panel-head"><h3>Overview</h3></div>
        <div class="summary-list">
          <span><small>Display name</small><b>${esc(target.displayName||target.username)}</b></span>
          <span><small>Discord username</small><b>${target.discordUsername?'@'+esc(target.discordUsername):'Not available'}</b></span>
          <span><small>Main platform</small><b>${esc(target.preferredPlatform||'Both')}</b></span>
          <span><small>Main region</small><b>${esc(target.primaryRegion||'Not set')}</b></span>
          <span><small>Global rank</small><b>${rank?'#'+rank:'Unranked'}</b></span>
          <span><small>Total matches</small><b>${s.matches}</b></span>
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

function leaderboardPage(db,user,metric='earned'){ const valid=['earned','profit','wins'].includes(metric)?metric:'earned'; return layout({title:'Leaderboard',user,active:'leaderboard',body:`<main class="app-shell"><section class="page-head"><div><div class="eyebrow">TOP PLAYERS</div><h1>Leaderboard</h1><p class="muted">Ranked from settled matches on PrivateFrontier.</p></div></section><div class="tab-row"><a class="${valid==='earned'?'active':''}" href="/leaderboard?metric=earned">Most earned</a><a class="${valid==='profit'?'active':''}" href="/leaderboard?metric=profit">Most profit</a><a class="${valid==='wins'?'active':''}" href="/leaderboard?metric=wins">Most wins</a></div><section class="leaderboard panel">${leaderboardRows(db,valid)}</section></main>`}); }

function walletPage(db,user){
  const bal=userBalance(db,user.id), tx=db.ledger.filter(e=>e.userId===user.id).slice().reverse().slice(0,12);
  const hidden=user.streamerMode?.enabled&&user.streamerMode?.hideTokenBalance;
  return layout({title:'Tokens',user,active:'wallet',body:`<main class="app-shell">
    <section class="wallet-hero"><div><div class="eyebrow">TOKEN WALLET</div><h1>${hidden?'••• Tokens':money(bal)}</h1><p>Available test Token balance</p></div><div class="wallet-actions"><a class="button secondary" href="/transactions">Transaction history</a><button class="button secondary disabled" disabled>Buy Tokens · later</button><button class="button secondary disabled" disabled>Withdraw · later</button></div></section>
    <div class="notice-bar"><b>TEST MODE</b><span>Current Tokens are simulated test credits. Real deposits and withdrawals are disabled.</span></div>
    <section class="panel"><div class="panel-head"><h3>Recent transactions</h3><a href="/transactions">View all →</a></div><div class="ledger">${tx.map(t=>`<div><span><b>${esc(t.note||t.type.replaceAll('_',' '))}</b><small>${fmtDate(t.createdAt)} · ${esc(t.id)}</small></span><strong class="${t.amountCents>=0?'positive':'negative'}">${t.amountCents>=0?'+':''}${money(t.amountCents)}</strong></div>`).join('')||`<div class="empty">No transactions.</div>`}</div></section>
  </main>`});
}

function searchPage(db,user,query=''){
  const q=String(query||'').trim().toLowerCase();
  const players=q?db.users.filter(u=>!u.bannedAt&&!u.profileHiddenAt&&(u.username.toLowerCase().includes(q)||String(u.displayName||'').toLowerCase().includes(q)||String(u.discordUsername||'').toLowerCase().includes(q))).slice(0,12):[];
  const teams=q?(db.teams||[]).filter(t=>t.name.toLowerCase().includes(q)).slice(0,12):[];
  const matches=q?(db.matches||[]).filter(m=>{
    const visible=(m.visibility||'public')==='public'||[m.creatorId,m.joinerId].includes(user.id);
    if(!visible)return false;
    return String(m.id).toLowerCase().includes(q)||String(m.mode).toLowerCase().includes(q)||String(m.region).toLowerCase().includes(q);
  }).slice().reverse().slice(0,12):[];
  return layout({title:'Search',user,active:'',body:`<main class="app-shell"><section class="page-head"><div><div class="eyebrow">GLOBAL SEARCH</div><h1>Search PrivateFrontier</h1><p class="muted">Find players, teams and matches you are allowed to view.</p></div></section><form class="panel global-search-form" method="get" action="/search"><input name="q" maxlength="80" value="${esc(query)}" placeholder="Username, display name, team name or match ID" autofocus><button class="primary" type="submit">Search</button></form>${q?`<section class="search-results-grid"><article class="panel"><div class="panel-head"><h3>Players</h3><span>${players.length}</span></div>${players.length?players.map(p=>`<a class="search-result-row" href="/players/${encodeURIComponent(p.username)}">${userAvatar(p,'sm')}<span><b>@${esc(p.username)}</b><small>${esc(p.displayName||p.discordUsername||'Player')}</small></span></a>`).join(''):'<div class="empty">No players found.</div>'}</article><article class="panel"><div class="panel-head"><h3>Teams</h3><span>${teams.length}</span></div>${teams.length?teams.map(t=>`<a class="search-result-row" href="/teams"><span class="team-icon small-team-icon">${initials(t.name)}</span><span><b>${esc(t.name)}</b><small>${(t.memberIds||[]).length} members</small></span></a>`).join(''):'<div class="empty">No teams found.</div>'}</article><article class="panel"><div class="panel-head"><h3>Matches</h3><span>${matches.length}</span></div>${matches.length?matches.map(m=>`<a class="search-result-row" href="/matches/${esc(m.id)}"><span class="mini-search-icon">⚔</span><span><b>${esc(m.id)}</b><small>${esc(m.mode)} · ${esc(m.region)} · ${money(m.entryCents)}</small></span></a>`).join(''):'<div class="empty">No matches found.</div>'}</article></section>`:`<section class="panel empty-state"><b>Start typing to search.</b><span>Private matches only appear to their participants.</span></section>`}</main>`});
}

function onboardingPage(db,user,message=''){
  return layout({title:'Finish Setup',user:null,body:`<main class="access-shell"><section class="access-card wide onboarding-card"><div class="private-badge">ONE-TIME SETUP</div><h2>Finish your PrivateFrontier setup</h2><p class="muted">Two quick questions help us default matchmaking correctly. You can change them later.</p>${message?`<div class="error">${esc(message)}</div>`:''}<form method="post" action="/onboarding" class="stack"><label>What platform do you normally play on?</label><div class="radio-grid three">${db.settings.platforms.map(p=>`<label class="choice compact-choice"><input type="radio" name="preferredPlatform" value="${esc(p)}" ${p==='Both'?'checked':''}><span>${esc(p)}</span></label>`).join('')}</div><label>What is your main region?</label><div class="radio-grid three">${db.settings.regions.map((r,i)=>`<label class="choice compact-choice"><input type="radio" name="primaryRegion" value="${esc(r)}" ${i===0?'checked':''}><span>${esc(r)}</span></label>`).join('')}</div><button class="primary big" type="submit">Continue to PrivateFrontier</button></form><div class="legal-note">These are preferences. Match creators can still allow other platforms and regions where appropriate.</div></section></main>`});
}

function settingsPage(db,user,message=''){
  const sm=user.streamerMode||{};
  const sessions=(db.sessions||[]).filter(s=>s.userId===user.id&&new Date(s.expiresAt).getTime()>Date.now()).slice().reverse();
  return layout({title:'Settings',user,active:'settings',flash:message,body:`<main class="app-shell">
    <section class="page-head"><div><div class="eyebrow">MANAGE ACCOUNT</div><h1>Settings</h1><p class="muted">Profile defaults, Streamer Mode and session security.</p></div><a class="button secondary" href="/connections">Connections →</a></section>
    <section class="settings-grid">
      <article class="panel"><div class="panel-head"><div><small class="eyebrow">PROFILE</small><h3>Identity & matchmaking defaults</h3></div></div><form method="post" action="/settings/profile" class="panel-body stack"><label>PrivateFrontier username</label><input value="${esc(user.username)}" disabled><label>Discord username</label><input value="${esc(user.discordUsername||'Not available')}" disabled><label>Display name</label><input name="displayName" value="${esc(user.displayName||user.username)}" minlength="2" maxlength="32" required><label>Default platform</label><select name="preferredPlatform">${db.settings.platforms.map(p=>`<option ${user.preferredPlatform===p?'selected':''}>${esc(p)}</option>`).join('')}</select><label>Main region</label><select name="primaryRegion">${db.settings.regions.map(r=>`<option ${user.primaryRegion===r?'selected':''}>${esc(r)}</option>`).join('')}</select><button class="primary" type="submit">Save profile settings</button></form></article>
      <article class="panel"><div class="panel-head"><div><small class="eyebrow">PRIVACY</small><h3>Streamer Mode</h3></div></div><form method="post" action="/settings/streamer" class="panel-body stack"><label class="switch-line"><input type="checkbox" name="enabled" ${sm.enabled?'checked':''}><span><b>Enable Streamer Mode</b><small>Turns on the privacy choices below while you use the site.</small></span></label><label class="switch-line"><input type="checkbox" name="hideTokenBalance" ${sm.hideTokenBalance?'checked':''}><span><b>Hide Token balance</b><small>Replaces your balance with dots on your own screen.</small></span></label><label class="switch-line"><input type="checkbox" name="hideEarnings" ${sm.hideEarnings?'checked':''}><span><b>Hide earnings</b><small>Hides earned/profit figures on your own profile view.</small></span></label><label class="switch-line"><input type="checkbox" name="hideUsername" ${sm.hideUsername?'checked':''}><span><b>Hide username</b><small>Shows Anonymous in the top bar on your own screen.</small></span></label><button class="primary" type="submit">Save Streamer Mode</button></form></article>
    </section>
    <section class="panel"><div class="panel-head"><h3>Active sessions</h3><form method="post" action="/settings/sessions/signout-other" onsubmit="return confirm('Sign out every other PrivateFrontier session?')"><button class="danger-outline small" type="submit">Sign out other sessions</button></form></div><div class="ledger">${sessions.map(s=>`<div><span><b>${esc((s.userAgent||'Unknown device').slice(0,80))}</b><small>IP ${esc(s.ip||'Unknown')} · Last active ${fmtDate(s.lastSeenAt||s.createdAt)}</small></span><strong>${fmtDate(s.createdAt)}</strong></div>`).join('')||'<div class="empty">No active sessions.</div>'}</div></section>
  </main>`});
}

function connectionsPage(db,user,message=''){
  const connections=user.connections||{};
  const row=(name,key,description,tone='')=>{const x=connections[key]||{status:'disconnected'}, connected=x.status==='connected';return `<div class="connection-row"><div class="connection-icon ${tone}">${esc(name.slice(0,1))}</div><div class="connection-copy"><b>${esc(name)}</b><small>${connected?esc(x.username||x.displayName||'Connected'):esc(description)}</small></div><span class="connection-status ${connected?'connected':''}">● ${connected?'Connected':'Not connected'}</span>${connected&&key==='roblox'?`<form method="post" action="/connections/roblox/remove" onsubmit="return confirm('Remove this Roblox account? This costs ${money(db.settings.robloxUnlinkFeeCents||200)} and will be recorded in Transactions.')"><button class="danger-outline small" type="submit">Remove · ${money(db.settings.robloxUnlinkFeeCents||200)}</button></form>`:!connected?`<form method="post" action="/connections/${key}/connect"><button class="secondary small" type="submit">Connect</button></form>`:''}</div>`};
  return layout({title:'Connections',user,active:'connections',flash:message,body:`<main class="app-shell"><section class="page-head"><div><div class="eyebrow">CONNECTED ACCOUNTS</div><h1>Connections</h1><p class="muted">Discord is connected for login. Roblox, Twitch and X are prepared for later integrations.</p></div></section><section class="panel connections-panel">${row('Discord','discord','Required for access','discord')}${row('Roblox','roblox','Connection coming later','roblox')}${row('Twitch','twitch','Connection coming later','twitch')}${row('X (Twitter)','x','Connection coming later','x')}</section><div class="notice-bar"><b>ROBLOX REMOVAL</b><span>When Roblox connection is enabled later, removing it will cost ${money(db.settings.robloxUnlinkFeeCents||200)} and create a permanent transaction entry.</span></div></main>`});
}

function transactionsPage(db,user,type='all'){
  let tx=db.ledger.filter(e=>e.userId===user.id).slice().reverse();
  const groups={match:['match_lock','match_prize','match_refund'],referral:['referral_reward'],connections:['connection_unlink_fee'],credits:['test_credit']};
  if(type!=='all'&&groups[type]) tx=tx.filter(t=>groups[type].includes(t.type));
  return layout({title:'Transactions',user,active:'wallet',body:`<main class="app-shell"><section class="page-head"><div><div class="eyebrow">TOKEN LEDGER</div><h1>Transaction history</h1><p class="muted">Every Token movement has a permanent transaction ID and related match/referral information when available.</p></div><a class="button secondary" href="/wallet">← Token wallet</a></section><div class="filter-bar transaction-filters">${[['all','All'],['match','Matches'],['referral','Referrals'],['connections','Connections'],['credits','Credits']].map(([v,l])=>`<a class="button ${type===v?'primary':'secondary'} small" href="/transactions?type=${v}">${l}</a>`).join('')}</div><section class="panel"><div class="panel-head"><h3>Transactions</h3><span>${tx.length} entries</span></div><div class="ledger">${tx.map(t=>`<div class="transaction-row"><span><b>${esc(t.note||t.type.replaceAll('_',' '))}</b><small>${fmtDate(t.createdAt)} · ${esc(t.id)}${t.matchId?' · '+esc(t.matchId):''}${t.referralId?' · '+esc(t.referralId):''}</small></span><strong class="${t.amountCents>=0?'positive':'negative'}">${t.amountCents>=0?'+':''}${money(t.amountCents)}</strong></div>`).join('')||'<div class="empty">No transactions in this category.</div>'}</div></section></main>`});
}

function referralsPage(db,user){
  const rows=(db.referrals||[]).filter(r=>r.referrerUserId===user.id).slice().reverse();
  const qualified=rows.filter(r=>r.status==='qualified').length;
  const rewarded=rows.filter(r=>r.rewardedAt).length;
  const earned=rows.filter(r=>r.rewardedAt).length*Number(db.settings.referralRewardCents||100);
  return layout({title:'Referrals',user,active:'referrals',body:`<main class="app-shell"><section class="referral-hero panel"><div><div class="eyebrow">INVITE FRIENDS</div><h1>Bring friends.<br><span>Earn Tokens.</span></h1><p>A referral qualifies after the referred player verifies their account and completes their first settled match.</p></div><div class="referral-link-box"><small>YOUR REFERRAL LINK</small><div class="copy-field"><input id="refLink" value="/r/${esc(user.referralCode||'')}" readonly><button class="primary" type="button" onclick="navigator.clipboard.writeText(location.origin+document.getElementById('refLink').value)">Copy link</button></div></div></section><section class="stats-grid">${statCard('REFERRED',String(rows.length))}${statCard('QUALIFIED',String(qualified))}${statCard('REWARDED',String(rewarded))}${statCard('TOKENS EARNED',money(earned))}</section><section class="panel"><div class="panel-head"><h3>Referral progress</h3><span>${money(db.settings.referralRewardCents||100)} per qualified referral</span></div><div class="ledger">${rows.map(r=>{const u=player(db,r.referredUserId);return `<div><span><b>@${esc(u?.username||'Unknown')}</b><small>Joined ${fmtDate(r.createdAt)}${r.qualifiedAt?' · Qualified '+fmtDate(r.qualifiedAt):' · Waiting for first settled match'}</small></span><strong class="${r.status==='qualified'?'positive':''}">${esc(String(r.status||'pending').toUpperCase())}</strong></div>`}).join('')||'<div class="empty">No referrals yet. Share your private link.</div>'}</div></section></main>`});
}

function notificationsPage(db,user){
  const items=(db.notifications||[]).filter(n=>n.userId===user.id).slice().reverse().slice(0,100);
  return layout({title:'Notifications',user,active:'notifications',body:`<main class="app-shell"><section class="page-head"><div><div class="eyebrow">INBOX</div><h1>Notifications</h1><p class="muted">Match, team, support and referral updates.</p></div><form method="post" action="/notifications/read-all"><button class="secondary" type="submit">Mark all read</button></form></section><section class="panel notification-list">${items.map(n=>`<a class="notification-row ${n.readAt?'':'unread'}" href="${esc(n.href||'#')}"><span class="notification-dot"></span><span><b>${esc(n.title)}</b><small>${esc(n.message||'')} · ${fmtDate(n.createdAt)}</small></span></a>`).join('')||'<div class="empty">No notifications yet.</div>'}</section></main>`});
}

function createTeamPage(db,user,message=''){
  return layout({title:'Create Team',user,active:'teams',body:`<main class="app-shell narrow"><section class="page-head"><div><div class="eyebrow">TEAMS</div><h1>Create a team</h1><p class="muted">Create a persistent squad and invite other verified PrivateFrontier players.</p></div><a class="button secondary" href="/teams">← My teams</a></section>${message?`<div class="error">${esc(message)}</div>`:''}<form class="panel form-panel stack" method="post" action="/teams/create"><label>Team name</label><input name="name" minlength="2" maxlength="28" placeholder="Frontier Elite" required><div class="team-create-note"><b>Up to 5 members</b><span>You are the team owner. You can invite, remove, or delete the team later.</span></div><button class="primary big" type="submit">Create team</button></form></main>`});
}

function teamsPage(db,user,flash=''){
  const teams=(db.teams||[]).filter(t=>(t.memberIds||[]).includes(user.id));
  const invites=(db.teamInvites||[])
    .filter(x=>x.invitedUserId===user.id&&x.status==='pending'&&(!x.expiresAt||new Date(x.expiresAt).getTime()>Date.now()))
    .map(x=>({invite:x,team:db.teams.find(t=>t.id===x.teamId)})).filter(x=>x.team);

  const card=(team)=>{
    const owner=player(db,team.ownerId);
    const members=(team.memberIds||[]).map(id=>player(db,id)).filter(Boolean);
    const owned=team.ownerId===user.id;
    const captains=new Set(team.captainIds||[]);
    const canInvite=owned||captains.has(user.id);
    const activity=(team.activity||[]).slice().reverse().slice(0,8);
    return `<article class="panel team-card">
      <div class="team-card-head"><div class="team-icon">${initials(team.name)}</div><div><small>${owned?'YOUR TEAM':'TEAM'}</small><h3>${esc(team.name)}</h3><p>${team.wins||0}W · ${team.losses||0}L · ${members.length}/${team.maxMembers||5} members</p></div><span class="team-owner-pill">${owned?'OWNER':`@${esc(owner?.username||'Unknown')}`}</span></div>
      <div class="team-member-list">${members.map(m=>{const role=m.id===team.ownerId?'Owner':captains.has(m.id)?'Captain':'Member';return `<div class="team-member">${userAvatar(m,'sm')}<span><b>@${esc(m.username)}</b><small>${role}</small></span><div class="team-member-actions">${owned&&m.id!==team.ownerId?`<form method="post" action="/teams/${esc(team.id)}/captain"><input type="hidden" name="memberId" value="${esc(m.id)}"><button class="ghost small" type="submit">${captains.has(m.id)?'Remove Captain':'Make Captain'}</button></form><form method="post" action="/teams/${esc(team.id)}/remove" onsubmit="return confirm('Remove this member from the team?')"><input type="hidden" name="memberId" value="${esc(m.id)}"><button class="ghost small" type="submit">Remove</button></form>`:''}</div></div>`}).join('')}</div>
      ${canInvite?`<form class="team-invite-form" method="post" action="/teams/${esc(team.id)}/invite"><input name="username" placeholder="Invite @username" required><button class="secondary" type="submit">Send invite</button></form>`:''}${owned?`<form method="post" action="/teams/${esc(team.id)}/delete" onsubmit="return confirm('Delete this team permanently?')"><button class="danger-outline small" type="submit">Delete team</button></form>`:`<form method="post" action="/teams/${esc(team.id)}/leave" onsubmit="return confirm('Leave this team?')"><button class="danger-outline small" type="submit">Leave team</button></form>`}
      <div class="team-activity"><small class="eyebrow">RECENT ACTIVITY</small>${activity.length?activity.map(a=>`<div class="team-activity-row"><span>•</span><div><b>${esc(a.text||a.type)}</b><small>${fmtDate(a.createdAt)}</small></div></div>`).join(''):'<div class="empty">No team activity yet.</div>'}</div>
    </article>`;
  };

  return layout({title:'Teams',user,active:'teams',flash,body:`<main class="app-shell">
    <section class="page-head"><div><div class="eyebrow">SQUADS</div><h1>Your teams</h1><p class="muted">Create teams, assign Captains, invite verified players, and review team activity.</p></div><a class="button primary" href="/teams/create">+ New team</a></section>
    ${invites.length?`<section class="panel team-invites"><div class="panel-head"><h3>Team invites</h3><span>${invites.length} pending</span></div>${invites.map(({invite,team})=>`<div class="team-invite-row"><div><b>${esc(team.name)}</b><small>Invited ${fmtDate(invite.createdAt)} · Expires ${fmtDate(invite.expiresAt)}</small></div><div class="result-actions"><form method="post" action="/teams/invites/${esc(invite.id)}/accept"><button class="primary small" type="submit">Accept</button></form><form method="post" action="/teams/invites/${esc(invite.id)}/decline"><button class="secondary small" type="submit">Decline</button></form></div></div>`).join('')}</section>`:''}
    <section class="team-grid">${teams.length?teams.map(card).join(''):`<section class="panel empty-state"><b>You are not in a team yet.</b><span>Create one or wait for an invite.</span><a class="button primary small-btn" href="/teams/create">Create team</a></section>`}</section>
  </main>`});
}

function tournamentsPage(db,user){ const list=db.tournaments.slice().reverse(); return layout({title:'Tournaments',user,active:'tournaments',body:`<main class="app-shell"><section class="page-head"><div><div class="eyebrow">FREE EVENTS</div><h1>Tournaments</h1><p class="muted">Private events can run separately from paid-entry match challenges.</p></div></section>${list.length?`<section class="tournament-grid">${list.map(t=>tournamentCard(db,t,user)).join('')}</section>`:`<section class="panel empty-state"><b>No tournaments scheduled yet.</b><span>The owner can create a free-entry tournament from the admin panel.</span></section>`}</main>`}); }
function tournamentCard(db,t,user){ const joined=(t.playerIds||[]).includes(user.id); return `<article class="tournament-card"><div class="tournament-glow"></div><div class="tournament-top"><span class="mode-badge">${esc(t.mode)}</span><span class="status ${esc(t.status)}">${esc(t.status.toUpperCase())}</span></div><div class="eyebrow">PRIVATE EVENT</div><h2>${esc(t.title)}</h2><p>${esc(t.region)} · ${t.maxPlayers} players · Free entry</p><div class="tournament-numbers"><span><small>JOINED</small><b>${(t.playerIds||[]).length}/${t.maxPlayers}</b></span><span><small>TEST PRIZE</small><b>${money(t.prizeCents)}</b></span></div>${t.status==='open'&&!joined?`<form method="post" action="/tournaments/${esc(t.id)}/join"><button class="primary wide-button" type="submit">Join tournament</button></form>`:joined?`<div class="joined-badge">✓ You're registered</div>`:`<div class="joined-badge">Registration closed</div>`}</article>`; }

function supportPage(db,user,message='',selectedMatchId=''){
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
  const open=(db.supportRequests||[]).filter(r=>r.userId===user.id&&['open','escalated'].includes(String(r.status||'open'))).slice().reverse().slice(0,5);
  const ok=String(message||'').startsWith('Support request ');
  return layout({title:'Support',user,active:'support',body:`<main class="app-shell">
    <section class="page-head support-head"><div><div class="eyebrow">PLAYER SUPPORT</div><h1>How can we help?</h1><p class="muted">Choose the issue type and include the match link when the problem is tied to a match.</p></div></section>
    ${message?`<div class="${ok?'success':'error'}">${esc(message)}</div>`:''}
    <form method="post" action="/support" class="support-layout" onsubmit="return confirm('Are you sure you want to open this support ticket? Please review the category, match link, evidence, and details before submitting.')">
      <section class="panel support-form-panel">
        <div class="panel-head"><div><small class="eyebrow">STEP 1</small><h3>Select a category</h3></div></div>
        <div class="support-category-grid">
          ${categories.map(([value,label,description,requiresMatch],i)=>`<label class="support-category"><input type="radio" name="category" value="${value}" data-match-required="${requiresMatch?'1':'0'}" ${selected?(value==='match_issue'?'checked':''):(i===0?'checked':'')}><span><b>${esc(label)}</b><small>${esc(description)}</small>${requiresMatch?'<em>Match link required</em>':''}</span></label>`).join('')}
        </div>
        <div class="support-fields">
          <label>PrivateFrontier match link <span class="field-note" id="matchRequirement">Required for this category</span></label>
          <div class="support-link-row"><input id="supportMatchLink" name="matchLink" value="${selected?`/matches/${esc(selected)}`:''}" placeholder="https://privatefrontier.gg/matches/mat_..."><button type="button" class="secondary" id="useCurrentMatch" ${selected?'':'disabled'}>Use selected match</button></div>
          <label>Streamable evidence <span class="field-note">Optional</span></label>
          <input name="evidenceUrl" placeholder="https://streamable.com/your-video">
          <label>Explain the issue</label>
          <textarea name="details" minlength="8" maxlength="3500" rows="7" placeholder="Tell staff what happened, what you expected, and anything they should check." required></textarea>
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
  const emergencyAvailable=status==='resolved'&&request.resolvedAt&&Date.now()<=new Date(request.resolvedAt).getTime()+30000&&request.userId===user.id;
  const canClaim=user.isAdmin&&canReply&&!request.claimedByDiscordId;
  const canResolve=canReply&&(user.isAdmin||request.userId===user.id);
  const attachmentHtml=(requestId,a)=>{
    const src=a.externalUrl||('/support/'+requestId+'/attachments/'+a.id);
    const type=String(a.contentType||'');
    if(type.startsWith('image/')) return `<a class="support-attachment image" href="${esc(src)}" target="_blank" rel="noopener"><img src="${esc(src)}" alt="${esc(a.name||'image')}"><span>${esc(a.name||'Image')}</span></a>`;
    if(type.startsWith('video/')) return `<div class="support-attachment video"><video src="${esc(src)}" controls preload="metadata"></video><a href="${esc(src)}" target="_blank" rel="noopener">${esc(a.name||'Video')}</a></div>`;
    return `<a class="support-attachment file" href="${esc(src)}" target="_blank" rel="noopener"><span>📎</span><div><b>${esc(a.name||'Attachment')}</b><small>${a.size?Math.ceil(a.size/1024)+' KB':'Open file'}</small></div></a>`;
  };
  const messageHtml=(m)=>`<div class="support-message ${m.authorRole==='staff'?'staff':m.authorRole==='system'?'system':'user'}"><div class="support-message-meta"><b>${esc(m.authorName||'Unknown')}</b><span>${m.source==='discord'?'Discord':'Website'} · ${fmtDate(m.createdAt)}</span></div>${m.content?`<p>${esc(m.content)}</p>`:''}${(m.attachments||[]).length?`<div class="support-attachments">${m.attachments.map(a=>attachmentHtml(request.id,a)).join('')}</div>`:''}</div>`;
  const resolutionForm=()=>canResolve?`<form class="ticket-resolve-form" method="post" action="/support/${esc(request.id)}/resolve" onsubmit="return confirm('Mark this ticket as resolved? Only continue if the issue is genuinely solved. The reason you enter will be saved in the ticket history.')"><select name="resolutionCategory" required><option>Solved</option><option>Refunded</option><option>Rule explained</option><option>Player warned</option><option>No action required</option><option>Duplicate</option><option>Other</option></select><input name="resolutionReason" minlength="5" maxlength="1500" placeholder="Why is this ticket resolved?" required><button class="success-button small" type="submit">Resolve Ticket</button></form>`:'';
  const claimForm=canClaim?`<form method="post" action="/support/${esc(request.id)}/claim"><button class="secondary small" type="submit">Claim Ticket</button></form>`:request.claimedByDiscordId&&user.isAdmin?`<span class="claimed-pill">Claimed</span>`:'';
  return layout({title:`Support ${request.id}`,user,active:user.isAdmin?'admin':'support',flash,body:`<main class="app-shell support-chat-shell">
    <section class="page-head"><div><div class="eyebrow">LIVE SUPPORT</div><h1>${esc(request.categoryLabel||request.category)}</h1><p class="muted">${esc(request.id)} · Created ${fmtDate(request.createdAt)}</p></div><div class="support-thread-actions"><span class="status ${esc(request.status)}">${esc(request.status.toUpperCase())}</span><a class="button secondary" href="${user.isAdmin?'/admin/support':'/support'}">← Back</a></div></section>
    <section class="support-action-bar panel"><div><small class="eyebrow">TICKET ACTIONS</small><strong>${request.claimedByDiscordId?'Claimed by staff':'Unclaimed'}</strong></div><div class="ticket-action-controls">${claimForm}${resolutionForm()}${emergencyAvailable?`<form method="post" action="/support/${esc(request.id)}/emergency" onsubmit="return confirm('Emergency Escalation is only for a serious unresolved problem. Misuse may result in a warning. Continue?')"><button class="danger-outline small" type="submit">Emergency Escalation</button></form>`:''}</div></section>
    <section class="support-chat-layout">
      <article class="panel support-chat-panel">
        <div class="panel-head"><div><h3>Conversation</h3><span id="syncState">${(request.discordChannelId||request.discordThreadId)?'Synced with Discord':'Connecting to Discord ticket room…'}</span></div></div>
        <div class="support-messages" id="supportMessages">${messages.length?messages.map(messageHtml).join(''):`<div class="empty">No messages yet.</div>`}</div>
        ${canReply?`<div class="support-composer-wrap"><form class="support-reply-form" method="post" action="/support/${esc(request.id)}/reply"><textarea name="message" maxlength="2000" rows="3" placeholder="Reply to this ticket…" required></textarea><button class="primary" type="submit">Send reply</button></form><div class="support-file-row"><input id="supportFileInput" type="file" accept=".png,.jpg,.jpeg,.webp,.gif,.pdf,.txt,.mp4,.webm,image/png,image/jpeg,image/webp,image/gif,application/pdf,text/plain,video/mp4,video/webm"><button id="supportFileButton" class="secondary" type="button">Send picture / file</button><small id="supportFileStatus">Max 10 MB · no executables, scripts or archives</small></div><div class="inline-ticket-actions">${claimForm}${resolutionForm()}</div></div>`:`<div class="neutral-box support-closed-note">This support request is resolved.${request.resolutionReason?` <b>Reason:</b> ${esc(request.resolutionReason)}`:''}</div>`}
        ${reopenPending?`<div class="summary-card reopen-request-card"><small>REOPEN REQUEST</small><strong>Pending staff review</strong><p>Your request does not reopen the ticket automatically. Staff will review your explanation in Discord and either approve or deny it.</p><p><b>Reason:</b> ${esc(reopen.reason||'')}</p><p><b>What changed:</b> ${esc(reopen.whatChanged||'')}</p></div>`:canRequestReopen?`<section class="panel support-reopen-form"><div class="panel-head"><div><small class="eyebrow">REOPEN REQUEST</small><h3>Need this ticket reviewed again?</h3></div></div><div class="panel-body stack"><p class="muted">A reopen request never opens the ticket instantly. Staff must review and approve it first.</p><button class="secondary" type="button" onclick="if(confirm('Are you sure you want to request reopening this ticket? Only continue if the issue is still unresolved, came back after resolution, or you have important new information.')){this.hidden=true;document.getElementById('reopenForm-${esc(request.id)}').hidden=false}">Request Reopen</button><form id="reopenForm-${esc(request.id)}" method="post" action="/support/${esc(request.id)}/reopen-request" class="stack" hidden><div class="neutral-box">Explain exactly why staff should reopen the ticket. Your request will be reviewed in Discord before anything changes.</div><label>Why should this ticket be reopened?</label><textarea name="reason" minlength="10" maxlength="1500" rows="4" placeholder="Explain why the previous resolution no longer solves the issue." required></textarea><label>What changed since it was resolved?</label><textarea name="whatChanged" minlength="5" maxlength="1500" rows="3" placeholder="Describe new information, a recurring problem, or anything staff should review." required></textarea><label>New Streamable evidence <span class="field-note">Optional</span></label><input name="evidenceUrl" placeholder="https://streamable.com/your-video"><button class="secondary" type="submit">Submit Reopen Request</button></form></div></section>`:``}
      </article>
      <aside class="support-thread-sidebar">
        <div class="summary-card"><small>PLAYER</small><strong>@${esc(requester?.username||'Unknown')}</strong><p>${requester?.discordUsername?`Discord: @${esc(requester.discordUsername)}`:'Discord-linked account'}</p></div>
        ${request.matchId?`<div class="summary-card"><small>MATCH</small><strong>${esc(request.matchId)}</strong><a href="/matches/${esc(request.matchId)}">Open match →</a></div>`:''}
        ${request.evidenceUrl?`<div class="summary-card"><small>EVIDENCE</small><strong>Streamable</strong><a href="${esc(request.evidenceUrl)}" target="_blank" rel="noopener">Open evidence →</a></div>`:''}
        <div class="summary-card"><small>DISCORD SYNC</small><strong>${(request.discordChannelId||request.discordThreadId)?'Connected':'Pending'}</strong><p>Website messages, Discord messages and safe attachments share the same conversation.</p></div>
        ${request.resolutionReason?`<div class="summary-card"><small>LAST RESOLUTION</small><strong>${esc(request.resolutionCategory||'Resolved')}</strong><p>${esc(request.resolutionReason)}</p></div>`:''}
        <div class="summary-card"><small>ACTIONS</small><strong>Ticket controls</strong><div class="sidebar-ticket-actions">${claimForm}${resolutionForm()}<a class="button secondary small" href="/support/${esc(request.id)}/transcript.txt">Download transcript</a></div></div>
        ${request.userId===user.id&&['resolved','closed'].includes(status)&&!request.feedback?`<div class="summary-card"><small>SUPPORT FEEDBACK</small><strong>How did we do?</strong><form method="post" action="/support/${esc(request.id)}/feedback" class="stack compact-feedback"><label>Was the issue resolved?</label><select name="resolved"><option value="yes">Yes</option><option value="no">No</option></select><label>Rating</label><select name="rating"><option>5</option><option>4</option><option>3</option><option>2</option><option>1</option></select><textarea name="comment" maxlength="1000" rows="3" placeholder="Optional feedback"></textarea><button class="secondary small" type="submit">Submit feedback</button></form></div>`:request.feedback?`<div class="summary-card"><small>SUPPORT FEEDBACK</small><strong>${request.feedback.rating}/5</strong><p>${request.feedback.resolved?'Issue marked resolved by player':'Player said the issue was not fully resolved'}${request.feedback.comment?'<br>'+esc(request.feedback.comment):''}</p></div>`:''}
      </aside>
    </section>
    <script>
      (() => {
        const list=document.getElementById('supportMessages');
        const sync=document.getElementById('syncState');
        let signature='';
        const escapeHtml=(value)=>String(value).replace(/[&<>"']/g,ch=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#039;'}[ch]));
        const attachment=(a)=>{
          const src=a.url||'#', type=String(a.contentType||'');
          if(type.startsWith('image/'))return '<a class="support-attachment image" href="'+escapeHtml(src)+'" target="_blank"><img src="'+escapeHtml(src)+'"><span>'+escapeHtml(a.name||'Image')+'</span></a>';
          if(type.startsWith('video/'))return '<div class="support-attachment video"><video src="'+escapeHtml(src)+'" controls preload="metadata"></video><a href="'+escapeHtml(src)+'" target="_blank">'+escapeHtml(a.name||'Video')+'</a></div>';
          return '<a class="support-attachment file" href="'+escapeHtml(src)+'" target="_blank"><span>📎</span><div><b>'+escapeHtml(a.name||'Attachment')+'</b><small>'+(a.size?Math.ceil(a.size/1024)+' KB':'Open file')+'</small></div></a>';
        };
        const render=(data)=>{
          const next=JSON.stringify(data.messages);
          if(next===signature)return;
          signature=next;
          sync.textContent=data.discordConnected?'Synced with Discord':'Connecting to Discord ticket room…';
          list.innerHTML=data.messages.length?data.messages.map(m=>'<div class="support-message '+(m.authorRole==='staff'?'staff':m.authorRole==='system'?'system':'user')+'"><div class="support-message-meta"><b>'+escapeHtml(m.authorName||'Unknown')+'</b><span>'+escapeHtml(m.source==='discord'?'Discord':'Website')+' · '+new Date(m.createdAt).toLocaleString()+'</span></div>'+(m.content?'<p>'+escapeHtml(m.content)+'</p>':'')+((m.attachments||[]).length?'<div class="support-attachments">'+m.attachments.map(attachment).join('')+'</div>':'')+'</div>').join(''):'<div class="empty">No messages yet.</div>';
          list.scrollTop=list.scrollHeight;
        };
        const poll=()=>fetch('/support/${esc(request.id)}/messages',{headers:{accept:'application/json'}}).then(r=>r.ok?r.json():null).then(data=>{if(data)render(data)}).catch(()=>{});
        poll();setInterval(poll,3000);
        const input=document.getElementById('supportFileInput'), button=document.getElementById('supportFileButton'), statusEl=document.getElementById('supportFileStatus');
        button?.addEventListener('click',async()=>{
          const file=input?.files?.[0];
          if(!file){statusEl.textContent='Choose a file first.';return}
          if(file.size>10*1024*1024){statusEl.textContent='File is over the 10 MB limit.';return}
          button.disabled=true;statusEl.textContent='Uploading '+file.name+'…';
          try{
            const r=await fetch('/support/${esc(request.id)}/attachment',{method:'POST',headers:{'content-type':file.type||'application/octet-stream','x-file-name':encodeURIComponent(file.name)},body:file});
            const data=await r.json();
            if(!r.ok)throw new Error(data.message||'Upload failed');
            input.value='';statusEl.textContent='Sent '+file.name;poll();
          }catch(err){statusEl.textContent=err.message||'Upload failed'}
          finally{button.disabled=false}
        });
      })();
    </script>
  </main>`});
}

function supportAdminPage(db,user,flash=''){
  const requests=(db.supportRequests||[]).slice().reverse();
  const openCount=requests.filter(r=>['open','escalated'].includes(String(r.status||'open'))).length;
  const resolvedCount=requests.filter(r=>['resolved','closed'].includes(String(r.status||''))).length;
  return layout({title:'Support Queue',user,active:'admin',flash,body:`<main class="app-shell">
    <section class="page-head"><div><div class="eyebrow">OWNER CONTROL</div><h1>Support queue</h1><p class="muted">Claim tickets and resolve them from the live chat so every resolution has a recorded reason.</p></div><a class="button secondary" href="/admin">← Admin panel</a></section>
    <section class="stats-grid"><div class="stat"><div class="stat-label">OPEN</div><div class="stat-value">${openCount}</div></div><div class="stat"><div class="stat-label">RESOLVED</div><div class="stat-value">${resolvedCount}</div></div><div class="stat"><div class="stat-label">TOTAL</div><div class="stat-value">${requests.length}</div></div></section>
    <section class="support-admin-list">${requests.length?requests.map(r=>{const requester=player(db,r.userId);const active=['open','escalated'].includes(String(r.status||'open'));return `<article class="panel support-admin-card"><div class="panel-head"><div><small>${esc(r.id)}</small><h3>${esc(r.categoryLabel||r.category)}</h3></div><span class="status ${esc(r.status)}">${esc(r.status.toUpperCase())}</span></div><div class="support-admin-meta"><span><small>PLAYER</small><b>@${esc(requester?.username||'Unknown')}</b></span><span><small>CREATED</small><b>${esc(fmtDate(r.createdAt))}</b></span><span><small>CLAIM</small><b>${r.claimedByDiscordId?'Claimed':'Unclaimed'}</b></span>${r.matchId?`<span><small>MATCH</small><a href="/matches/${esc(r.matchId)}">${esc(r.matchId)}</a></span>`:''}</div><p class="support-details">${esc(r.details)}</p>${r.resolutionReason?`<div class="neutral-box"><b>${esc(r.resolutionCategory||'Resolved')}</b><br>${esc(r.resolutionReason)}</div>`:''}<div class="support-admin-actions"><a class="button primary small" href="/support/${esc(r.id)}">${active?'Open chat / actions':'Open transcript'}</a>${r.evidenceUrl?`<a class="button secondary small" href="${esc(r.evidenceUrl)}" target="_blank" rel="noopener">Open evidence</a>`:''}${r.matchId?`<a class="button secondary small" href="/matches/${esc(r.matchId)}">Open match</a>`:''}<span class="field-note">${active?'Resolve requires a reason inside the ticket':r.reopenRequest?.status==='pending'?'Reopen request pending review':'Resolved · reopen requires approval'}</span></div></article>`}).join(''):'<section class="panel empty-state"><b>No support requests yet.</b></section>'}</section>
  </main>`});
}

function rulesPage(db,user){ return layout({title:'Rules',user,active:'',body:`<main class="app-shell narrow"><section class="page-head"><div><div class="eyebrow">PLATFORM RULES</div><h1>Match rules</h1><p class="muted">A simple ruleset for PrivateFrontier testing. Replace with lawyer-reviewed production terms before real-money launch.</p></div></section><section class="rules-list"><article><b>01</b><div><h3>Match confirmation</h3><p>Both captains submit the winner. Matching reports settle automatically. Conflicting reports create a dispute.</p></div></article><article><b>02</b><div><h3>Locked entries</h3><p>Entry Tokens are locked when a challenge is created or joined. They cannot be used in another match until settlement or refund.</p></div></article><article><b>03</b><div><h3>Disputes</h3><p>During a dispute, entries remain locked. The owner can award either side or cancel and refund the match.</p></div></article><article><b>04</b><div><h3>Fair play</h3><p>Cheating, collusion, multi-account abuse, false result reporting and intentionally exploiting the platform can result in removal.</p></div></article><article><b>05</b><div><h3>Private access</h3><p>Sign-in requires Discord membership and the configured verified role. Platform access can also be restricted by the owner.</p></div></article><article><b>06</b><div><h3>Test environment</h3><p>Current Tokens are simulated test credits only. Real payment, withdrawal and KYC logic is intentionally disabled.</p></div></article></section></main>`}); }

function adminDisputeList(db){
  const disputes=db.matches.filter(m=>['disputed','staff_review'].includes(m.status));
  if(!disputes.length) return '<div class="empty">No disputes.</div>';
  return disputes.map(m=>{
    const a=player(db,m.creatorId),b=player(db,m.joinerId);
    const proof=(m.evidenceSubmissions||[]);
    const proofRows=proof.length?proof.map(p=>{const u=player(db,p.userId);return `<a class="button secondary small" href="${esc(p.evidenceUrl)}" target="_blank" rel="noopener">Proof · @${esc(u?.username||'Unknown')}</a>`}).join(''):'<span class="field-note">No proof submitted yet</span>';
    return `<div class="dispute-card"><div><strong>${esc(m.mode)} ${esc(m.region)} ${money(m.entryCents)}</strong><span>@${esc(a?.username)} vs @${esc(b?.username)} · ${esc(String(m.status).replaceAll('_',' '))}</span><div class="result-actions">${proofRows}</div></div><div class="result-actions"><form method="post" action="/admin/matches/${esc(m.id)}/settle" onsubmit="return confirm('Award this match to ${esc(a?.username||'Player A')}?')"><input type="hidden" name="winnerId" value="${esc(a?.id||'')}"><input name="reason" maxlength="500" placeholder="Decision reason" required><button class="secondary small" type="submit">${esc(a?.username||'A')} wins</button></form><form method="post" action="/admin/matches/${esc(m.id)}/settle" onsubmit="return confirm('Award this match to ${esc(b?.username||'Player B')}?')"><input type="hidden" name="winnerId" value="${esc(b?.id||'')}"><input name="reason" maxlength="500" placeholder="Decision reason" required><button class="secondary small" type="submit">${esc(b?.username||'B')} wins</button></form>${m.status==='disputed'?`<form method="post" action="/admin/matches/${esc(m.id)}/extend-evidence"><button class="ghost small" type="submit">+2 min proof time</button></form>`:''}<form method="post" action="/admin/matches/${esc(m.id)}/cancel" onsubmit="return confirm('Cancel this match and refund both players?')"><input name="reason" maxlength="500" placeholder="Refund reason" required><button class="ghost small" type="submit">Refund / No contest</button></form></div></div>`;
  }).join('');
}

function moderationControls(u){
  const notes=Array.isArray(u.staffNotes)?u.staffNotes.slice().reverse().slice(0,2):[];
  return `<div class="moderation-actions">
    <form method="post" action="/admin/users/${u.id}/${u.leaderboardHiddenAt?'show-leaderboard':'hide-leaderboard'}"><button class="ghost small" type="submit">${u.leaderboardHiddenAt?'Restore leaderboard':'Remove leaderboard'}</button></form>
    <form method="post" action="/admin/users/${u.id}/${u.profileHiddenAt?'show-profile':'hide-profile'}"><button class="ghost small" type="submit">${u.profileHiddenAt?'Show profile':'Hide profile'}</button></form>
    <form method="post" action="/admin/users/${u.id}/${u.bannedAt?'unban':'ban'}" onsubmit="return confirm('${u.bannedAt?'Unblock this account and its stored IP bans?':'Block this account and ban its known IP addresses?'}')"><button class="${u.bannedAt?'secondary':'danger-outline'} small" type="submit">${u.bannedAt?'Unblock':'Block account'}</button></form>
    <a class="button secondary small" href="/players/${encodeURIComponent(u.username)}">Inspect</a>
  </div>
  <div class="moderation-internal">
    <form method="post" action="/admin/users/${u.id}/standing" class="inline-form"><label>Internal standing</label><select name="standing"><option value="good" ${u.accountStanding==='good'?'selected':''}>Good standing</option><option value="warning" ${u.accountStanding==='warning'?'selected':''}>Warning</option><option value="restricted" ${u.accountStanding==='restricted'?'selected':''}>Restricted</option></select><button class="secondary small" type="submit">Save</button></form>
    <form method="post" action="/admin/users/${u.id}/note" class="inline-form"><input name="note" maxlength="1000" placeholder="Private staff note" required><button class="secondary small" type="submit">Add note</button></form>
    ${notes.length?`<div class="staff-notes">${notes.map(n=>`<div><b>${esc(n.text)}</b><small>${fmtDate(n.createdAt)}</small></div>`).join('')}</div>`:'<span class="field-note">No private staff notes.</span>'}
  </div>`;
}

function adminPage(db,user,flash=''){
  const disputes=db.matches.filter(m=>['disputed','staff_review'].includes(m.status));
  const blocked=db.users.filter(u=>u.bannedAt).length, hidden=db.users.filter(u=>u.profileHiddenAt||u.leaderboardHiddenAt).length;
  const linked=db.users.filter(u=>u.discordId).length;
  return layout({title:'Admin',user,active:'admin',flash,body:`<main class="app-shell">
    <section class="page-head"><div><div class="eyebrow">OWNER CONTROL</div><h1>Admin panel</h1></div><a class="button secondary" href="/admin/support">Support queue →</a></section>
    <section class="stats-grid admin-stats">
      ${statCard('USERS',String(db.users.length))}
      ${statCard('DISCORD LINKED',String(linked))}
      ${statCard('BLOCKED',String(blocked),blocked?'Restricted':'Clear',blocked?'bad':'good')}
      ${statCard('HIDDEN',String(hidden))}
    </section>
    <section class="admin-grid">
      <div class="panel"><div class="panel-head"><h3>Discord access</h3></div>
        <div class="panel-body"><div class="summary-list">
          <span><small>Login method</small><b>Discord OAuth</b></span>
          <span><small>Linked accounts</small><b>${linked}</b></span>
          <span><small>Gate</small><b>Verified Discord role</b></span>
          <span><small>Password login</small><b>Disabled</b></span>
        </div></div>
      </div>
      <div class="panel"><div class="panel-head"><h3>Disputes & staff review</h3><span>Evidence, extensions, winner decisions and refunds</span></div>${adminDisputeList(db)}
    </section>
    <section class="panel moderation-panel"><div class="panel-head"><h3>Player moderation</h3><span>Visibility, profile access and bans</span></div>
      <div class="moderation-list">${db.users.filter(u=>!u.isAdmin).map(u=>{const s=userStats(db,u.id);return `<article class="moderation-user">
        <div class="moderation-identity">${userAvatar(u,'sm')}<div><b>@${esc(u.username)}</b><small>${esc(u.email)}</small><small>IP: ${esc(u.lastIp||'not recorded')}</small></div></div>
        <div class="moderation-stats"><span>${s.wins}W ${s.losses}L</span><span>${money(userBalance(db,u.id))}</span></div>
        <div class="moderation-flags">${u.bannedAt?'<span class="flag banned">BLOCKED</span>':''}${u.profileHiddenAt?'<span class="flag hidden">PROFILE HIDDEN</span>':''}${u.leaderboardHiddenAt?'<span class="flag hidden">LEADERBOARD HIDDEN</span>':''}</div>
        ${moderationControls(u)}
      </article>`}).join('')||'<div class="empty">No players yet.</div>'}</div>
    </section>
    <section class="panel"><div class="panel-head"><h3>Create tournament</h3></div><form class="tournament-form" method="post" action="/admin/tournaments"><input name="title" placeholder="Friday Cup" required><select name="mode">${db.settings.modes.map(x=>`<option>${x}</option>`).join('')}</select><select name="region">${db.settings.regions.map(x=>`<option>${x}</option>`).join('')}</select><input type="number" min="2" max="128" name="maxPlayers" value="16"><input type="number" min="0" name="prizeCents" value="10000" title="Prize in cents"><button class="primary" type="submit">Create</button></form></section>
  </main>`});
}

module.exports={esc,layout,accessPage,registerPage,loginPage,discordLoginPage,discordAccessDeniedPage,bannedPage,dashboardPage,matchesPage,createMatchPage,matchPage,profilePage,playersPage,leaderboardPage,walletPage,onboardingPage,settingsPage,connectionsPage,transactionsPage,referralsPage,notificationsPage,searchPage,teamsPage,createTeamPage,tournamentsPage,supportPage,supportThreadPage,supportAdminPage,rulesPage,adminPage};
