// Admin area views: live overview, Players (moderation), Tournaments and the Support queue.
// Every page shares base.adminNav so staff can move between areas without the back button.
const { CSP_MARK, jsonForScript } = require('./csp');
const base = require('./html');
const { money, balanceOf, userStats, matchPlayerIds } = require('./store');
const tournamentEngine = require('./tournaments');
const support = require('./support');
const moderation = require('./moderation');
const runtime = require('./runtime');
const roles = require('./roles');

const esc = base.esc;
const t = base.localTime;
// Plain-text "5 min ago" for text that is escaped later (the attention list).
const ago = (iso, nowMs = Date.now()) => { const m = Math.max(0, Math.round((nowMs - Date.parse(iso || 0)) / 60000)); return !Number.isFinite(m) ? '' : m < 1 ? 'just now' : m < 60 ? m + ' min ago' : m < 1440 ? Math.round(m / 60) + ' h ago' : Math.round(m / 1440) + ' days ago'; };
const player = (db, id) => require('./store').userById(db, id) || undefined; // player index, not a scan (performance, October 2026)
const ACTIVE_MATCH = ['waiting', 'ready', 'active', 'confirming', 'disputed', 'staff_review'];
const DAY_MS = 86400000;

function notice(message = '') {
  if (!message) return '';
  const bad = /\b(not|cannot|must|invalid|too many|already|unavailable|failed|required|choose|give)\b/i.test(message);
  return `<div class="${bad ? 'error' : 'success'}" role="${bad ? 'alert' : 'status'}">${esc(message)}</div>`;
}

function pageHead(eyebrow, title, text, actions = '') {
  return `<section class="page-head"><div><div class="eyebrow">${esc(eyebrow)}</div><h1>${esc(title)}</h1><p class="muted">${esc(text)}</p></div>${actions ? `<div class="page-head-actions">${actions}</div>` : ''}</section>`;
}

function stat(label, value, sub = '', tone = '', href = '') {
  const inner = `<div class="stat-label">${esc(label)}</div><div class="stat-value">${value}</div>${sub ? `<div class="stat-sub">${sub}</div>` : ''}`;
  return href ? `<a class="stat ${tone}" href="${href}">${inner}</a>` : `<article class="stat ${tone}">${inner}</article>`;
}

function emptyState(title, text = '') {
  return `<div class="empty-state compact"><b>${esc(title)}</b>${text ? `<span>${esc(text)}</span>` : ''}</div>`;
}

const AUDIT_LABELS = {
  tournament_created: 'created a tournament', tournament_started: 'started a tournament', tournament_cancelled: 'cancelled a tournament',
  tournament_rescheduled: 'changed a tournament start time', tournament_schedule_missed: 'Tournament missed its start time',
  gift_cards_created: 'created gift cards', gift_card_redeemed: 'redeemed a gift card', gift_card_disabled: 'disabled a gift card',
  support_created: 'opened a support ticket', support_resolved: 'resolved a ticket', support_claimed: 'claimed a ticket', support_unclaimed: 'released a ticket',
  support_discord_room_missing: 'Discord room for a ticket was missing and is being recreated',
  account_standing_changed: 'changed a player standing', account_standing_expired: 'A time-limited standing ended',
  token_admin_adjustment: 'adjusted Tokens', token_purchase_requested: 'requested Tokens', token_request_approve: 'approved a Token request', token_request_reject: 'rejected a Token request',
  maintenance_updated: 'changed maintenance switches', trailer_mode_updated: 'changed Trailer Mode', announcement_published: 'published an announcement',
  admin_user_ban: 'blocked a player', admin_user_unban: 'unblocked a player', staff_note_added: 'added a staff note',
  match_created: 'created a match', match_settled: 'settled a match'
};

function auditLine(db, row) {
  const actor = player(db, row.actorUserId);
  const who = actor ? '@' + actor.username : row.actorDiscordId ? 'Discord staff' : 'System';
  const label = AUDIT_LABELS[row.action] || String(row.action || '').replaceAll('_', ' ');
  const systemSentence = !actor && !row.actorDiscordId && /^[A-Z]/.test(label);
  const target = row.targetType === 'user' ? player(db, row.targetId) : null;
  const link = row.targetType === 'match' ? '/matches/' + row.targetId : row.targetType === 'support' ? '/support/' + row.targetId : row.targetType === 'tournament' ? '/tournaments/' + row.targetId : row.targetType === 'user' && target ? '/admin/players?q=' + encodeURIComponent(target.username) : '';
  return `<div class="activity-row"><span><b>${systemSentence ? esc(label) : esc(who) + ' ' + esc(label)}</b><small>${target ? '@' + esc(target.username) + ' · ' : ''}${t(row.createdAt, 'relative')}</small></span>${link ? `<a href="${link}">Open →</a>` : ''}</div>`;
}

// ---------------------------------------------------------------- Overview

function attentionItems(db, nowMs = Date.now(), user = null) {
  const items = [];
  const bot = runtime.botStatus(nowMs);
  // Players called staff into a match chat. These come first: someone is waiting right now.
  for (const m of (db.matches || []).filter((x) => x.staffCall && x.staffCall.open)) {
    const by = '@' + (player(db, m.staffCall.byUserId)?.username || 'player');
    const helper = m.staffCall.staffUserId ? ' · @' + (player(db, m.staffCall.staffUserId)?.username || 'staff') + ' helping' : ' · nobody has joined yet';
    items.push({ tone: m.staffCall.staffUserId ? 'warn' : 'bad', title: 'Staff called into a match', text: `${m.mode} · ${m.region} · ${by} ${ago(m.staffCall.at, nowMs)}${helper}`, href: '/matches/' + m.id, action: 'Join chat' });
  }
  // Every open match case (Admin → Match Disputes), IMPORTANT ones first; matches waiting for
  // staff without a case get one on the next tick.
  const disputes = require('./disputes');
  const cases = (db.matches || []).filter((x) => disputes.OPEN(x.case)).sort((a, b) => Number(Boolean(b.case.important)) - Number(Boolean(a.case.important)));
  for (const m of cases) {
    const names = matchPlayerIds(m).map((id) => '@' + (player(db, id)?.username || '?'));
    const c = m.case, who = c.ownerId ? ' · @' + (player(db, c.ownerId)?.username || 'staff') + ' handling' : ' · not claimed';
    items.push({ tone: c.important || !c.ownerId ? 'bad' : 'warn', title: (c.important ? 'IMPORTANT — MUST REVIEW: ' : '') + (disputes.KIND_LABELS[c.kind] || 'Match case'), text: `${disputes.STATUS_LABELS[c.status] || c.status} · ${m.mode} · ${m.free ? 'Free' : money(m.entryCents)} · ${names.join(' vs ')}${who}`, href: '/admin/disputes/' + m.id, action: c.ownerId ? 'Open' : 'Claim' });
  }
  for (const m of (db.matches || []).filter((x) => ['disputed', 'staff_review'].includes(x.status) && !disputes.OPEN(x.case))) {
    const names = matchPlayerIds(m).map((id) => '@' + (player(db, id)?.username || '?'));
    items.push({ tone: 'bad', title: m.status === 'disputed' ? 'Match dispute' : 'Match needs a staff decision', text: `${m.mode} · ${m.region} · ${m.free ? 'Free' : money(m.entryCents)} · ${names.join(' vs ')}`, href: '/matches/' + m.id, action: 'Review' });
  }
  // Claimed tickets only for those who may see them.
  for (const r of (db.supportRequests || []).filter(support.isOpenTicket).filter((x) => !user || support.websiteAccess(db, user, x))) {
    const stage = support.ticketStage(r);
    const who = support.requesterLabel(db, r);
    if (stage === 'escalated') items.push({ tone: 'bad', title: 'Escalated ticket', text: `${r.categoryLabel || 'Support'} · ${who}`, href: '/support/' + r.id, action: 'Open' });
    else if (support.isOverdue(r, nowMs)) items.push({ tone: 'warn', title: stage === 'new' ? 'Unclaimed ticket' : 'Player waiting on staff', text: `${r.categoryLabel || 'Support'} · ${who} · ${stage === 'new' ? 'opened' : 'last reply'} ${ago(support.waitingSince(r), nowMs)}`, href: '/support/' + r.id, action: stage === 'new' ? 'Claim' : 'Reply' });
  }
  const pendingTokens = (db.tokenPurchaseRequests || []).filter((r) => r.status === 'pending');
  if (pendingTokens.length) items.push({ tone: 'warn', title: pendingTokens.length + ' Token request' + (pendingTokens.length === 1 ? '' : 's') + ' waiting', text: 'Approve or reject them below.', href: '#token-requests', action: 'Review' });
  for (const tr of db.tournaments || []) {
    tournamentEngine.ensureTournament(tr);
    if (tr.scheduleMissedAt && ['open', 'full', 'checkin'].includes(tr.status)) items.push({ tone: 'bad', title: 'Tournament missed its start time', text: `${tr.title} · ${tr.scheduleIssue || ''}`, href: '/tournaments/' + tr.id, action: 'Decide' });
    else if (tr.needsAdmin && tr.status === 'running') items.push({ tone: 'warn', title: 'Tournament needs staff', text: tr.title + (tr.phaseIssue ? ' · ' + tr.phaseIssue : ''), href: '/tournaments/' + tr.id, action: 'Open' });
  }
  // The same two players settling many matches in a day is the classic pattern for passing
  // Tokens between accounts. Flag it for a human to look at; nothing is blocked automatically.
  const pairs = new Map();
  for (const m of (db.matches || []).filter((x) => x.status === 'settled' && nowMs - Date.parse(x.settledAt || 0) < DAY_MS && x.creatorId && x.joinerId)) {
    const key = [m.creatorId, m.joinerId].sort().join('|');
    pairs.set(key, (pairs.get(key) || 0) + 1);
  }
  for (const [key, count] of pairs) {
    if (count < 5) continue;
    const [a, b] = key.split('|').map((id) => player(db, id));
    items.push({ tone: 'warn', title: 'Same two players keep matching', text: `@${a?.username || '?'} and @${b?.username || '?'} settled ${count} matches in 24 hours. Check for win trading.`, href: '/admin/players?q=' + encodeURIComponent(a?.username || ''), action: 'Inspect' });
  }
  // Tips are another way to move Tokens between accounts: flag big totals between one pair.
  const tipPairs = new Map();
  for (const e of (db.ledger || []).filter((x) => x.type === 'tip_sent' && nowMs - Date.parse(x.createdAt || 0) < DAY_MS)) {
    const to = (db.ledger || []).find((x) => x.type === 'tip_received' && x.tipId && x.tipId === e.tipId);
    if (!to) continue;
    const key = e.userId + '|' + to.userId;
    tipPairs.set(key, (tipPairs.get(key) || 0) + Math.abs(Number(e.amountCents || 0)));
  }
  for (const [key, cents] of tipPairs) {
    if (cents < 2000) continue;
    const [a, b] = key.split('|').map((id) => player(db, id));
    items.push({ tone: 'warn', title: 'Large tips between two players', text: `@${a?.username || '?'} tipped @${b?.username || '?'} ${money(cents)} in 24 hours.`, href: '/admin/players?q=' + encodeURIComponent(a?.username || ''), action: 'Inspect' });
  }
  const stuck = (db.supportRequests || []).reduce((n, r) => n + support.pendingDiscordMessages(r, nowMs, support.DISCORD_STUCK_MS).length, 0);
  if (stuck) items.push({ tone: 'bad', title: stuck + ' support repl' + (stuck === 1 ? 'y has' : 'ies have') + ' not reached Discord', text: bot.online ? 'TokenBlox Bot is online but has not delivered them. Check its permissions in the ticket rooms.' : 'TokenBlox Bot is offline. Replies will be delivered when it reconnects.', href: '/admin/support', action: 'Open queue' });
  const m = db.settings.maintenance || {};
  const paused = maintenancePausedList(m);
  if (m.enabled) items.push({ tone: 'warn', title: 'Global maintenance is ON', text: m.message || 'Players see a maintenance banner.', href: '/admin/platform', action: 'Manage' });
  else if (paused.length) items.push({ tone: 'info', title: 'Paused features', text: paused.join(', '), href: '/admin/platform', action: 'Manage' });
  return items;
}

function maintenancePausedList(m = {}) {
  const names = { matchCreate: 'Match creation', matchJoin: 'Match joining', transactions: 'Token transactions', tokenRequests: 'Token requests', support: 'Support tickets', giftCards: 'Gift cards', tournaments: 'Tournaments', teams: 'Teams', profileEdits: 'Profile edits' };
  return Object.keys(names).filter((key) => m[key]).map((key) => names[key]);
}

function todayNumbers(db, nowMs = Date.now()) {
  const since = nowMs - DAY_MS;
  const recent = (iso) => Date.parse(iso || 0) >= since;
  const ledger = (db.ledger || []).filter((e) => recent(e.createdAt));
  const settled = (db.matches || []).filter((m) => m.status === 'settled' && recent(m.settledAt));
  return [
    ['New players', (db.users || []).filter((u) => !u.isAdmin && recent(u.createdAt)).length],
    ['Matches created', (db.matches || []).filter((m) => recent(m.createdAt)).length],
    ['Matches settled', settled.length],
    ['Prizes paid', money(ledger.filter((e) => ['match_prize', 'tournament_prize', 'decision_reversal'].includes(e.type)).reduce((s, e) => s + Number(e.amountCents || 0), 0))],
    ['Platform fees', money(settled.reduce((s, m) => s + Number(m.feeCents || 0), 0))],
    ['Gift cards redeemed', ledger.filter((e) => e.type === 'gift_card_redeem').length],
    ['Tickets opened', (db.supportRequests || []).filter((r) => recent(r.createdAt)).length],
    ['Tickets resolved', (db.supportRequests || []).filter((r) => recent(r.resolvedAt)).length]
  ];
}

function overviewLive(db, user, nowMs = Date.now()) {
  const bot = runtime.botStatus(nowMs);
  const players = (db.users || []).filter((u) => !u.isAdmin);
  const online = players.filter((u) => nowMs - Date.parse(u.lastSeenAt || 0) < 5 * 60000).length;
  const live = (db.matches || []).filter((m) => ACTIVE_MATCH.includes(m.status));
  const openTickets = (db.supportRequests || []).filter(support.isOpenTicket).filter((r) => support.websiteAccess(db, user, r));
  const unclaimed = openTickets.filter((r) => support.ticketStage(r) === 'new').length;
  const pendingTokens = (db.tokenPurchaseRequests || []).filter((r) => r.status === 'pending');
  const attention = attentionItems(db, nowMs, user);
  const upcoming = (db.tournaments || []).filter((tr) => ['open', 'full', 'checkin', 'running'].includes(tr.status)).slice().sort((a, b) => Date.parse(a.startsAt || a.createdAt || 0) - Date.parse(b.startsAt || b.createdAt || 0)).slice(0, 5);
  // Rows about a ticket this staff member cannot open on the website (claimed by someone else)
  // are left out, so the feed never points at it.
  const recentAudit = [];
  for (let i = (db.auditLog || []).length - 1; i >= 0 && recentAudit.length < 12; i--) {
    const row = db.auditLog[i];
    if (row.targetType === 'support' && !support.websiteAccess(db, user, (db.supportRequests || []).find((r) => r.id === row.targetId))) continue;
    recentAudit.push(row);
  }

  return `<section class="admin-command-stats admin-stats-6">
      ${stat('PLAYERS ONLINE', String(online), players.length + ' players total', '', '/admin/players?sort=recent')}
      ${stat('LIVE MATCHES', String(live.length), live.filter((m) => m.status === 'waiting').length + ' waiting for an opponent')}
      ${stat('NEEDS ATTENTION', String(attention.filter((i) => i.tone !== 'info').length), attention.length ? 'see list below' : 'all clear', attention.some((i) => i.tone === 'bad') ? 'bad' : attention.length ? 'warn' : 'good')}
      ${stat('OPEN TICKETS', String(openTickets.length), unclaimed + ' unclaimed', unclaimed ? 'warn' : '', '/admin/support')}
      ${stat('TOKEN REQUESTS', String(pendingTokens.length), 'pending review', pendingTokens.length ? 'warn' : '', '#token-requests')}
      ${stat('DISCORD BOT', `<span class="bot-dot ${bot.online ? 'on' : 'off'}"></span>${esc(bot.label)}`, bot.lastSeenAt ? 'last sync ' + t(bot.lastSeenAt, 'relative') : 'no sync since the website restarted', bot.online ? 'good' : 'bad')}
    </section>
    <section class="admin-two-col admin-wide-left">
      <article class="panel"><div class="panel-head"><div><small class="eyebrow">ACTION LIST</small><h3>Needs attention</h3></div><span>${attention.length || 'Nothing'} item${attention.length === 1 ? '' : 's'}</span></div>
        <div class="attention-list">${attention.length ? attention.map((i) => `<a class="attention-item ${esc(i.tone)}" href="${esc(i.href)}"><span class="attention-dot"></span><span><b>${esc(i.title)}</b><small>${esc(i.text)}</small></span><em>${esc(i.action)} →</em></a>`).join('') : emptyState('All clear', 'Nothing needs staff right now. This list refreshes on its own.')}</div>
      </article>
      <article class="panel"><div class="panel-head"><div><small class="eyebrow">LAST 24 HOURS</small><h3>Today</h3></div></div>
        <div class="today-grid">${todayNumbers(db, nowMs).map(([label, value]) => `<span><small>${esc(label)}</small><b>${typeof value === 'number' ? value : esc(value)}</b></span>`).join('')}</div>
      </article>
    </section>
    <section class="admin-two-col">
      <article class="panel"><div class="panel-head"><div><small class="eyebrow">LIVE</small><h3>Active matches</h3></div><span>${live.length} active</span></div>
        <div class="admin-live-matches">${live.length ? live.slice().reverse().slice(0, 8).map((m) => { const names = matchPlayerIds(m).map((id) => '@' + esc(player(db, id)?.username || '?')); return `<a href="/matches/${esc(m.id)}"><span class="status ${esc(m.status)}">${esc(String(m.status).replace('_', ' ').toUpperCase())}</span><div><b>${esc(m.mode)} · ${esc(m.region)} · ${money(m.entryCents)}</b><small>${names.length ? names.join(' vs ') : 'Waiting for players'}</small></div><em>Manage →</em></a>`; }).join('') : emptyState('No active matches', 'Matches show up here while they are open or in progress.')}</div>
      </article>
      ${!roles.can(db, user, 'token_requests') ? '' : `<article class="panel" id="token-requests"><div class="panel-head"><div><small class="eyebrow">REVIEW QUEUE</small><h3>Token requests</h3></div><span>${pendingTokens.length} pending</span></div>
        <div class="admin-token-requests">${pendingTokens.length ? pendingTokens.map((r) => { const target = player(db, r.userId); return `<div class="admin-token-request"><div>${base.userAvatar(target, 'sm')}<span><b>@${esc(target?.username || 'Unknown')}</b><small>${money(r.amountCents)} · ${t(r.createdAt, 'relative')}</small></span></div><div class="admin-token-request-actions"><form method="post" action="/admin/token-requests/${esc(r.id)}/approve" data-confirm="Add ${money(r.amountCents)} to @${esc(target?.username || 'this player')}'s wallet?"><button class="primary small" type="submit">Approve</button></form><form method="post" action="/admin/token-requests/${esc(r.id)}/reject"><input name="reason" minlength="5" maxlength="500" placeholder="Reason for rejecting" required><button class="danger-outline small" type="submit">Reject</button></form></div></div>`; }).join('') : emptyState('No Token requests waiting')}</div>
      </article>`}
    </section>
    <section class="admin-two-col">
      <article class="panel"><div class="panel-head"><div><small class="eyebrow">EVENTS</small><h3>Tournaments</h3></div><a class="button secondary small" href="/admin/tournaments">Manage</a></div>
        <div class="admin-tournament-mini">${upcoming.length ? upcoming.map((tr) => { tournamentEngine.ensureTournament(tr); return `<a href="/tournaments/${esc(tr.id)}"><span><b>${esc(tr.title)}</b><small>${esc(tournamentEngine.formatLabel(tr.format))} · ${tr.entrants.length}/${tr.maxEntrants} · ${esc(tr.status)}</small></span><em>${tr.status === 'running' ? 'Live' : tr.startsAt && !tr.scheduleMissedAt ? 'Starts ' + t(tr.startsAt, 'short') : tr.scheduleMissedAt ? 'Missed start' : 'Manual start'}</em></a>`; }).join('') : emptyState('No upcoming tournaments', 'Create one from the Tournaments tab.')}</div>
      </article>
      ${!roles.can(db, user, 'audit') ? '' : `<article class="panel"><div class="panel-head"><div><small class="eyebrow">AUDIT</small><h3>Recent activity</h3></div><a class="button secondary small" href="${roles.can(db, user, 'owner_activity') ? '/admin/activity' : '/admin/audit'}">Full log</a></div>
        <div class="activity-list">${recentAudit.length ? recentAudit.map((row) => auditLine(db, row)).join('') : emptyState('No activity yet')}</div>
      </article>`}
    </section>
    <p class="admin-live-stamp muted">Updated ${t(new Date(nowMs).toISOString(), 'time')} · refreshes every 15 seconds while this tab is open</p>`;
}

function overviewPage(db, user, message = '') {
  return base.layout({ title: 'Admin', user, active: 'admin', body: `<main class="app-shell admin-shell">${notice(message)}
    ${pageHead(base.staffEyebrow(user), 'Admin overview', 'What needs staff right now, live activity and today\'s numbers.')}
    ${base.adminNav('overview',db,user)}
    <div id="adminLive" data-live-url="/admin/live">${overviewLive(db, user)}</div>
    <script nonce="${CSP_MARK}" data-soft>(()=>{const box=document.getElementById('adminLive');if(!box)return;let busy=false;const busyUi=()=>box.contains(document.activeElement)&&/INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName)||box.querySelector('details[open]')||document.querySelector('dialog[open]');const tick=async()=>{if(busy||document.hidden||busyUi())return;busy=true;try{const r=await fetch(box.dataset.liveUrl,{headers:{accept:'text/html'}});if(r.redirected||[401,403,404].includes(r.status)){clearInterval(timer);document.removeEventListener('visibilitychange',seen);busy=false;return}if(r.ok&&r.headers.get('content-type')?.includes('text/html')){const html=await r.text();if(!busyUi()){box.innerHTML=html;if(window.pfLocalize)window.pfLocalize(box)}}}catch{}busy=false};const timer=setInterval(tick,15000),seen=()=>{if(!document.hidden)tick()};document.addEventListener('visibilitychange',seen);document.addEventListener('pf:leave',()=>{clearInterval(timer);document.removeEventListener('visibilitychange',seen)},{once:true})})()</script>
  </main>` });
}

// ---------------------------------------------------------------- Players

const PAGE_SIZE = 25;
const COSMETIC_OPTIONS = {
  avatar: ['gold', 'emerald'],
  title: ['challenger', 'veteran', 'champion', 'elite'],
  border: ['cyan', 'scarlet', 'gold', 'diamond'],
  sticker: require('./stickers').STICKERS.map((x) => x.id)
};

function playerFlags(u) {
  const standing = moderation.standingKey(u.accountStanding);
  return [
    u.bannedAt ? '<span class="flag banned">BLOCKED</span>' : '',
    standing !== 'good' ? `<span class="flag standing-${standing}">${esc(moderation.STANDING_LABELS[standing].toUpperCase())}${u.standingExpiresAt ? ' · ENDS ' + t(u.standingExpiresAt, 'short') : ''}</span>` : '',
    u.profileHiddenAt ? '<span class="flag hidden">PROFILE HIDDEN</span>' : '',
    u.leaderboardHiddenAt ? '<span class="flag hidden">OFF LEADERBOARD</span>' : '',
    u.tokenPurchaseBlocked ? '<span class="flag banned">NO TOKEN REQUESTS</span>' : '',
    u.allowSharedNetwork ? '<span class="flag hidden">SHARED CONNECTION OK</span>' : ''
  ].join('');
}

function playerHistory(db, u) {
  const rows = [
    ...(u.moderationHistory || []).map((h) => ({ at: h.createdAt, by: h.byUserId, text: h.action === 'standing' ? `Standing ${moderation.STANDING_LABELS[moderation.standingKey(h.from)]} → ${moderation.STANDING_LABELS[moderation.standingKey(h.to)]}${h.expiresAt ? ' until ' + t(h.expiresAt, 'short') : ''}` : h.action === 'tokens' ? `${h.amountCents > 0 ? '+' : ''}${money(h.amountCents)} Tokens` : String(h.action).replaceAll('_', ' '), reason: h.reason })),
    ...(u.staffNotes || []).map((n) => ({ at: n.createdAt, by: n.authorUserId, text: 'Staff note', reason: n.text }))
  ].sort((a, b) => Date.parse(b.at || 0) - Date.parse(a.at || 0)).slice(0, 12);
  if (!rows.length) return '<p class="muted">No staff actions recorded yet.</p>';
  return `<div class="mod-history">${rows.map((r) => `<span><b>${r.text}</b>${r.reason ? `<em>${esc(r.reason)}</em>` : ''}<small>${t(r.at, 'short')} · ${r.by ? '@' + esc(player(db, r.by)?.username || 'staff') : 'system'}</small></span>`).join('')}</div>`;
}

// Every item staff can give, once per Admin → Players page (rows fill their select from it).
function itemOptionsTemplate() {
  const all = require('./shop').allCosmetics(), labels = { avatar: 'Avatars', title: 'Titles', border: 'Borders', background: 'Backgrounds', sticker: 'Stickers' };
  return `<template id="tplItemOptions">${Object.entries(all).map(([type, list]) => `<optgroup label="${labels[type]}">${list.map(([id, name]) => `<option value="${type}:${esc(id)}">${esc(name)}</option>`).join('')}</optgroup>`).join('')}</template>`;
}
function playerManage(db, u, returnTo, viewer) {
  const ret = `<input type="hidden" name="returnTo" value="${esc(returnTo)}">`;
  const standing = moderation.standingKey(u.accountStanding);
  const can = (perm) => roles.can(db, viewer, perm);
  const history = `<div class="mod-card"><h4>History</h4>${playerHistory(db, u)}</div>`;
  // Staff can only manage players ranked below them; the owner can also manage themselves.
  if (!roles.canActOn(viewer, u)) {
    return `<div class="player-manage"><div class="mod-card mod-locked"><h4>${u.id === viewer.id ? 'This is you' : 'Ranked staff account'}</h4><p class="muted">${u.id === viewer.id ? 'Staff cannot change their own account. Ask the owner.' : '@' + esc(u.username) + ' is ' + esc(roles.ROLE_LABELS[roles.roleOf(u)] || 'staff') + '. Only staff ranked above them can manage this account.'}</p></div>${history}</div>`;
  }
  const heavy = can('suspend_ban');
  const cards = [];
  if (can('chat_restrict') || heavy) cards.push(`<form class="mod-card" method="post" action="/admin/users/${u.id}/standing" data-confirm="Change @${esc(u.username)}'s account standing? They are notified with your reason." data-confirm-tone="danger">${ret}
      <h4>Account standing</h4>
      <label><span>Standing</span><select name="standing">${moderation.STANDINGS.filter((s) => heavy || ['good', 'warning'].includes(s)).map((s) => `<option value="${s}" ${standing === s ? 'selected' : ''}>${moderation.STANDING_LABELS[s]} — ${esc(moderation.STANDING_EFFECTS[s])}</option>`).join('')}</select></label>
      ${heavy ? `<label><span>For how long</span><select name="durationHours">${moderation.DURATIONS_HOURS.map((h) => `<option value="${h}">${moderation.durationLabel(h)}</option>`).join('')}</select><small>Only applies to Restricted and Suspended.</small></label>` : '<input type="hidden" name="durationHours" value="0">'}
      <label><span>Reason · the player sees this</span><input name="reason" maxlength="500" placeholder="e.g. Repeated false result reports" value="${esc(u.standingReason || '')}"></label>
      <button class="danger small" type="submit">Save standing</button>
    </form>`);
  const access = [];
  if (heavy) {
    access.push(`<form method="post" action="/admin/users/${u.id}/${u.leaderboardHiddenAt ? 'show-leaderboard' : 'hide-leaderboard'}">${ret}<button class="ghost small" type="submit">${u.leaderboardHiddenAt ? 'Show on leaderboard' : 'Remove from leaderboard'}</button></form>`);
    access.push(`<form method="post" action="/admin/users/${u.id}/${u.profileHiddenAt ? 'show-profile' : 'hide-profile'}">${ret}<button class="ghost small" type="submit">${u.profileHiddenAt ? 'Show profile' : 'Hide profile'}</button></form>`);
  }
  if (can('token_requests')) access.push(`<form method="post" action="/admin/users/${u.id}/token-requests/${u.tokenPurchaseBlocked ? 'unblock' : 'block'}">${ret}<button class="ghost small" type="submit">${u.tokenPurchaseBlocked ? 'Allow Token requests' : 'Block Token requests'}</button></form>`);
  if (can('shared_network')) access.push(`<form method="post" action="/admin/users/${u.id}/shared-network/${u.allowSharedNetwork ? 'block' : 'allow'}"${u.allowSharedNetwork ? '' : ` data-confirm="Let @${esc(u.username)} play against people on the same internet connection? Only do this for real cases like family members."`}>${ret}<button class="ghost small" type="submit">${u.allowSharedNetwork ? 'Protect shared connection' : 'Allow shared connection'}</button></form>`);
  if (access.length || heavy) cards.push(`<div class="mod-card">
      <h4>Visibility & access</h4>
      ${access.length ? `<div class="mod-actions">${access.join('')}</div>` : ''}
      ${!heavy ? '' : u.bannedAt
        ? `<form method="post" action="/admin/users/${u.id}/unban" data-confirm="Unblock @${esc(u.username)} and lift their IP bans?">${ret}<p class="muted">Blocked ${t(u.bannedAt, 'short')}${u.banReason ? ' · ' + esc(u.banReason) : ''}</p><button class="secondary small" type="submit">Unblock account</button></form>`
        : `<form class="mod-inline" method="post" action="/admin/users/${u.id}/ban" data-confirm="Block @${esc(u.username)}? They are signed out everywhere and their known IP addresses are banned." data-confirm-tone="danger" data-confirm-title="Block this account?">${ret}<input name="reason" minlength="5" maxlength="500" placeholder="Reason for blocking" required><button class="danger small" type="submit">Block account</button></form>`}${finalSettlementForm(db, viewer, u, ret)}
    </div>`);
  if (can('tokens')) {
    // 1 Token = $1: staff grant backed Tokens only from the budget the owner funded for them;
    // the owner can additionally remove legacy (unbacked) Tokens.
    const pools = require('./finance').poolBalances(db, u.id);
    const left = require('./economy').reservedLeft(db, 'staff:' + viewer.id);
    cards.push(`<form class="mod-card" method="post" action="/admin/users/${u.id}/grant" data-confirm="Grant these backed Tokens to @${esc(u.username)} from your funded budget? It is recorded permanently." data-confirm-title="Grant Tokens?">${ret}
      <h4>Grant Tokens</h4>
      <p class="muted">${roles.can(db, viewer, 'view_balances') ? `Backed ${money(pools.funded + pools.funded_pending)} · legacy ${money(Math.max(0, pools.promo))}. ` : ''}${roles.isOwner(viewer) ? 'You grant from business funds in Admin → Finance.' : 'Your funded budget: $' + (left / 100).toFixed(2) + '. Needs a fresh <a href="/admin/finance/two-step">two-step code</a>.'}</p>
      <label><span>Tokens</span><input type="number" name="amountTokens" min="0.01" step="0.01" required${roles.isOwner(viewer) ? ' disabled' : ''}></label>
      <label><span>Reason · the player sees this</span><input name="reason" minlength="5" maxlength="500" required${roles.isOwner(viewer) ? ' disabled' : ''}></label>
      <button class="primary small" type="submit"${roles.isOwner(viewer) ? ' disabled' : ''}>Grant from my budget</button>
    </form>`);
    if (roles.isOwner(viewer)) cards.push(`<form class="mod-card" method="post" action="/admin/users/${u.id}/tokens" data-confirm="Remove these legacy Tokens from @${esc(u.username)}? It appears in their history and can be changed back in the owner's activity log." data-confirm-tone="danger" data-confirm-title="Remove legacy Tokens?">${ret}
      <h4>Remove legacy Tokens</h4>
      <p class="muted">Only legacy (unbacked) Tokens can be removed here; backed Tokens leave only through a refund.</p>
      <label><span>Tokens to remove</span><input type="number" name="amountTokens" max="-0.01" step="0.01" placeholder="-2.5" required></label>
      <label><span>Reason · the player sees this</span><input name="reason" minlength="5" maxlength="500" required></label>
      <button class="danger small" type="submit">Remove</button>
    </form>`);
  }
  if (can('chat_restrict')) cards.push(`<form class="mod-card" method="post" action="/admin/users/${u.id}/chat-restrict">${ret}
      <h4>Match chat</h4>
      <p class="muted">${Date.parse(u.chatRestrictedUntil || 0) > Date.now() ? 'Chat restricted until ' + t(u.chatRestrictedUntil, 'short') + '.' : 'Can chat normally.'}</p>
      <label><span>Change</span><select name="hours"><option value="24">Restrict for 24 hours</option><option value="168">Restrict for 7 days</option><option value="720">Restrict for 30 days</option><option value="0">Lift restriction</option></select></label>
      <label><span>Reason · the player sees this</span><input name="reason" minlength="3" maxlength="300" placeholder="e.g. Insulting opponents in chat" required></label>
      <button class="secondary small" type="submit">Save chat setting</button>
    </form>`);
  if (can('vip')) cards.push(`<form class="mod-card" method="post" action="/admin/users/${u.id}/vip">${ret}
      <h4>VIP</h4>
      <p class="muted">${Date.parse(u.vipUntil || 0) > Date.now() ? 'VIP until ' + t(u.vipUntil, 'short') + '.' : 'Not VIP.'} Gives every VIP perk (see the VIP page).</p>
      <label><span>Change</span><select name="days"><option value="30">Give 30 days</option><option value="7">Give 7 days</option><option value="0">Remove VIP</option></select></label>
      <label><span>Reason</span><input name="reason" minlength="3" maxlength="300" placeholder="e.g. Giveaway winner" required></label>
      <button class="secondary small" type="submit">Save VIP</button>
    </form>`);
  if (can('usernames')) cards.push(`<form class="mod-card" method="post" action="/admin/users/${u.id}/username" data-confirm="Change @${esc(u.username)}'s username? Their old profile link will redirect to the new one." data-confirm-tone="danger">${ret}
      <h4>Username</h4>
      <p class="muted">Only staff can change usernames.${(u.previousUsernames || []).length ? ' Before: ' + u.previousUsernames.slice(-3).map((x) => '@' + esc(x.username)).join(', ') + '.' : ''}</p>
      <label><span>New username</span><input name="username" minlength="3" maxlength="20" pattern="[A-Za-z0-9_]{3,20}" placeholder="${esc(u.username)}" required></label>
      <label><span>Reason</span><input name="reason" minlength="3" maxlength="300" placeholder="e.g. Player asked in ticket sup_…" required></label>
      <button class="danger small" type="submit">Change username</button>
    </form>`);
  if (can('chat_restrict')) cards.push(`<form class="mod-card" method="post" action="/admin/users/${u.id}/note">${ret}
      <h4>Private staff note</h4>
      <p class="muted">Only staff can see notes.</p>
      <label><span>Note</span><textarea name="note" maxlength="1000" rows="3" required></textarea></label>
      <button class="secondary small" type="submit">Add note</button>
    </form>`);
  if (can('cosmetics')) {
    // Give or take any item that exists: avatars (starter, Shop), titles, borders, stickers.
    const all = require('./shop').allCosmetics(), labels = { avatar: 'Avatars', title: 'Titles', border: 'Borders', background: 'Backgrounds', sticker: 'Stickers' };
    const field = { avatar: 'ownedAvatars', title: 'ownedTitles', border: 'ownedBorders', background: 'ownedBackgrounds', sticker: 'ownedStickers' };
    // What the player owns, as chips with a remove (×) button each. The defaults everyone has
    // (Default avatar, Newbie title) cannot be removed.
    const nameOf = (type, id) => (all[type].find(([x]) => x === id) || [id, id])[1];
    const ownedChips = Object.keys(labels).map((type) => {
      const list = (u[field[type]] || []).filter((id) => id && id !== 'none');
      if (!list.length) return '';
      return `<div class="locker-group"><small>${labels[type]} (${list.length})</small><div class="locker-chips">${list.map((id) => { const fixed = (type === 'avatar' && id === 'default') || (type === 'title' && id === 'newbie'); return `<span class="locker-chip${u.profileCosmetics?.[type] === id ? ' worn' : ''}">${esc(nameOf(type, id))}${fixed ? '' : `<form method="post" action="/admin/users/${u.id}/cosmetics" data-confirm="Remove ${esc(nameOf(type, id))} from @${esc(u.username)}?" data-confirm-tone="danger">${ret}<input type="hidden" name="item" value="${type}:${esc(id)}"><input type="hidden" name="action" value="revoke"><button type="submit" class="locker-x" aria-label="Remove ${esc(nameOf(type, id))}" title="Remove">×</button></form>`}</span>`; }).join('')}</div></div>`;
    }).join('');
    // The full item list is sent once per page (itemOptionsTemplate); this row carries the first
    // item (the default choice) and what the player owns, and app.js fills the rest when opened.
    const ownedValues = Object.keys(labels).flatMap((type) => (u[field[type]] || []).map((id) => type + ':' + id));
    const [firstType, firstList] = Object.entries(all)[0], [firstId, firstName] = firstList[0];
    const options = `<option value="${firstType}:${esc(firstId)}">${esc(firstName)}${(u[field[firstType]] || []).includes(firstId) ? ' · owned' : ''}</option>`;
    cards.push(`<div class="mod-card locker-card">
      <h4>Give items</h4>
      <p class="muted">${(u.ownedAvatars || []).length} avatars · ${(u.ownedTitles || []).length} titles · ${(u.ownedBorders || []).length} borders · ${(u.ownedBackgrounds || []).length} backgrounds · ${(u.ownedStickers || []).length} stickers</p>
      <form class="mod-inline" method="post" action="/admin/users/${u.id}/cosmetics">${ret}<select name="item" aria-label="Item" data-fill="tplItemOptions" data-owned="${esc(ownedValues.join(' '))}">${options}</select><select name="action" aria-label="Give or take"><option value="grant">Give</option><option value="revoke">Take away</option></select><button class="primary small" type="submit">Apply</button></form>
      <details class="locker-owned"><summary>Owned items · remove</summary>${ownedChips || '<p class="muted">Nothing to remove.</p>'}</details>
      ${roles.isOwner(viewer) ? `<form method="post" action="/admin/users/${u.id}/cosmetics" data-confirm="Give @${esc(u.username)} every avatar, title, border, background and sticker?">${ret}<input type="hidden" name="item" value="all:all"><input type="hidden" name="action" value="grant"><button class="secondary small" type="submit">Give everything</button></form>` : ''}
    </div>`);
  }
  if (can('connections')) {
    // Linked accounts: disconnect any of them at any time (no fee for the player) and block
    // connecting for a while or until removed.
    const linked = require('./connections');
    const label = (k) => (k === 'all' ? 'All accounts' : linked.provider(k).label);
    const c = u.connections || {};
    const rows = linked.LINK_KEYS.map((k) => {
      const on = c[k]?.connected;
      const blk = linked.activeBlock({ connectionBlocks: { [k]: (u.connectionBlocks || {})[k] } }, k);
      return `<li class="conn-admin-row"><span class="conn-icon conn-${k}" aria-hidden="true">${base.brandIcon(k)}</span><span class="conn-admin-text"><b>${esc(label(k))}</b><small>${on ? (c[k].profileUrl ? `<a href="${esc(c[k].profileUrl)}" target="_blank" rel="noopener noreferrer">@${esc(c[k].username || 'account')}</a>` : '@' + esc(c[k].username || 'account')) + (c[k].verifiedVia === 'bloxlink' ? ' · Bloxlink' : '') : 'Not connected'}</small>${blk ? `<span class="conn-admin-block" title="${esc(blk.reason || '')}">Blocked ${blk.until ? 'until ' + t(blk.until, 'short') : 'until removed'}</span>` : ''}</span></li>`;
    }).join('');
    const allBlk = linked.activeBlock({ connectionBlocks: { all: (u.connectionBlocks || {}).all } }, 'all');
    const activeBlocks = ['all', ...linked.LINK_KEYS].filter((k) => linked.activeBlock({ connectionBlocks: { [k]: (u.connectionBlocks || {})[k] } }, k));
    const scopeOptions = (withAll) => (withAll ? '<option value="all">All accounts</option>' : '') + linked.LINK_KEYS.map((k) => `<option value="${k}">${esc(label(k))}</option>`).join('');
    const durations = (withNone) => (withNone ? '<option value="">Don\'t block</option>' : '') + Object.entries(linked.BLOCK_DURATIONS).map(([k, [l]]) => `<option value="${k}">${esc(l)}</option>`).join('');
    cards.push(`<div class="mod-card conn-admin-card">
      <h4>Linked accounts</h4>
      <ul class="conn-admin-list">${rows}</ul>
      ${allBlk ? `<p class="conn-admin-all">Blocked from connecting any account ${allBlk.until ? 'until ' + t(allBlk.until, 'short') : 'until removed'}${allBlk.reason ? ' · ' + esc(allBlk.reason) : ''}</p>` : ''}
      <form class="mod-inline-stack" method="post" action="/admin/users/${u.id}/connections/disconnect" data-confirm="Disconnect this account from @${esc(u.username)}? They are not charged, and they are told with your reason." data-confirm-tone="danger">${ret}
        <label class="field"><span>Disconnect</span><select name="provider" aria-label="Account to disconnect">${scopeOptions(true)}</select></label>
        <label class="field"><span>And block reconnecting</span><select name="blockFor" aria-label="Block reconnecting">${durations(true)}</select></label>
        <input name="reason" placeholder="Reason (the player sees it)" minlength="5" maxlength="300" required>
        <button class="danger small" type="submit">Disconnect</button>
      </form>
      <form class="mod-inline-stack" method="post" action="/admin/users/${u.id}/connections/block" data-confirm="Block @${esc(u.username)} from connecting this account?" data-confirm-tone="danger">${ret}
        <label class="field"><span>Block connecting</span><select name="provider" aria-label="Account to block">${scopeOptions(true)}</select></label>
        <label class="field"><span>For</span><select name="blockFor" aria-label="Block length">${durations(false)}</select></label>
        <input name="reason" placeholder="Reason (the player sees it)" minlength="5" maxlength="300" required>
        <button class="danger-outline small" type="submit">Block</button>
      </form>
      ${activeBlocks.length ? `<div class="conn-admin-unblock">${activeBlocks.map((k) => `<form method="post" action="/admin/users/${u.id}/connections/unblock">${ret}<input type="hidden" name="provider" value="${k}"><button class="secondary small" type="submit">Remove ${esc(label(k))} block</button></form>`).join('')}</div>` : ''}
    </div>`);
  }
  if (can('country_override')) cards.push(require('./giftshophtml').countryAdminCard(db, u, ret, { lazyOptions: true }));
  // Privacy requests (owner only, closed accounts): lib/moderation.js removePersonalDetails.
  if (roles.isOwner(viewer) && !u.isAdmin && (u.personalDataRemovedAt || u.bannedAt || (standing === 'suspended' && !u.standingExpiresAt))) cards.push(u.personalDataRemovedAt
    ? `<div class="mod-card"><h4>Personal details</h4><p class="muted">Removed ${t(u.personalDataRemovedAt, 'short')}. Financial, moderation and match records are kept.</p></div>`
    : `<form class="mod-card" method="post" action="/admin/users/${u.id}/remove-personal-details" data-confirm="Remove @${esc(u.username)}'s personal details? This cannot be undone." data-confirm-tone="danger" data-confirm-title="Remove personal details?">${ret}
      <h4>Remove personal details</h4>
      <p class="muted">For a privacy request on this closed account. Clears the name, Discord profile, linked accounts, IP and location history and preferences. Keeps the Discord ID, residence, balances and every financial, moderation and match record. Needs a fresh <a href="/admin/finance/two-step">two-step code</a>.</p>
      <label><span>Reason</span><input name="reason" minlength="5" maxlength="500" placeholder="e.g. Privacy request in ticket" required></label>
      <label><span>Type REMOVE @${esc(u.username)}</span><input name="confirm" autocomplete="off" required></label>
      <button class="danger small" type="submit">Remove personal details</button>
    </form>`);
  if (!cards.length) cards.push('<div class="mod-card mod-locked"><h4>View only</h4><p class="muted">Your staff role cannot change player accounts. The owner can add permissions on Admin → Roles.</p></div>');
  return `<div class="player-manage">${cards.join('')}${history}</div>`;
}

// A closed row carries only a placeholder: its tools (forms, item and country lists) are loaded
// from /admin/players/:id/tools when it is opened (public/app.js, data-load-on-open). The link
// opens the page with that row's tools for anyone without JavaScript, or if loading fails.
function lazyManage(u, returnTo) {
  return `<div class="player-manage-lazy" data-load-on-open="/admin/players/${esc(u.id)}/tools?returnTo=${esc(encodeURIComponent(returnTo))}"><a class="button secondary small" href="${esc(returnTo)}#p-${esc(u.id)}">Show the tools</a></div>`;
}
function playersPage(db, user, message = '', filters = {}) {
  const filter = ['all', 'flagged', 'blocked', 'restricted', 'warning', 'notes', 'new', 'staff'].includes(filters.filter) ? filters.filter : 'all';
  const seesBalances = roles.can(db, user, 'view_balances');
  const sort = ['recent', 'newest', 'name', ...(seesBalances ? ['balance'] : [])].includes(filters.sort) ? filters.sort : 'recent';
  const q = String(filters.q || '').trim();
  const all = moderation.searchPlayers(db, { q, filter, sort, actor: user });
  const pages = Math.max(1, Math.ceil(all.length / PAGE_SIZE));
  const page = Math.min(pages, Math.max(1, Math.floor(Number(filters.page) || 1)));
  const list = all.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
  const qs = (extra = {}) => {
    const p = new URLSearchParams();
    const v = { q, filter, sort, page, ...extra };
    if (v.q) p.set('q', v.q);
    if (v.filter !== 'all') p.set('filter', v.filter);
    if (v.sort !== 'recent') p.set('sort', v.sort);
    if (Number(v.page) > 1) p.set('page', v.page);
    if (v.open) p.set('open', v.open);
    const s = p.toString();
    return '/admin/players' + (s ? '?' + s : '');
  };
  const counts = {};
  for (const key of ['all', 'flagged', 'blocked', 'restricted', 'warning', 'notes', 'new', 'staff']) counts[key] = moderation.searchPlayers(db, { q, filter: key, actor: user, sort: 'none' }).length; // same filters, no sort (performance, October 2026)
  const tab = (key, label) => `<a class="${filter === key ? 'active' : ''}" href="${qs({ filter: key, page: 1 })}">${label}<span class="tab-count">${counts[key]}</span></a>`;
  const idx = list.length ? require('./store').statsIndex(db) : null; // one index for the listed players (performance, October 2026)
  const row = (u) => {
    const s = userStats(db, u.id, idx);
    const open = filters.open === u.id || (all.length === 1 && q);
    return `<details class="player-row" ${open ? 'open' : ''} id="p-${esc(u.id)}"><summary>
      <span class="player-row-id">${base.userAvatar(u, 'sm')}<span><b>@${esc(u.username)}${base.roleTag(u, true)}</b><small>${u.discordUsername ? 'Discord @' + esc(u.discordUsername) : 'No Discord'} · joined ${t(u.createdAt, 'date')}</small></span></span>
      <span class="player-row-stats"><b>${s.wins}W ${s.losses}L</b><small>${seesBalances ? money(balanceOf(db, u.id)) : 'Balance hidden'}</small></span>
      <span class="player-row-seen"><b>${u.lastSeenAt ? t(u.lastSeenAt, 'relative') : '—'}</b><small>last seen</small></span>
      <span class="player-row-flags">${playerFlags(u) || '<span class="flag ok">GOOD STANDING</span>'}</span>
      <span class="player-row-actions"><a class="button ghost small" href="/players/${encodeURIComponent(u.username)}">Profile</a><span class="button secondary small player-manage-toggle">Manage</span></span>
    </summary>${open ? playerManage(db, u, qs({ open: u.id }), user) : lazyManage(u, qs({ open: u.id }))}<p class="muted player-ip">${roles.canActOn(user, u) && roles.can(db, user, 'view_ips') ? 'IP ' + esc(u.lastIp || 'not recorded') + ' · ' : ''}ID ${esc(u.id)}</p></details>`;
  };
  return base.layout({ title: 'Players · Admin', user, active: 'admin', body: `<main class="app-shell admin-shell">${notice(message)}
    ${pageHead(base.staffEyebrow(user), 'Players', 'Search any player, then open Manage for standing, blocks, Tokens, notes and history.')}
    ${base.adminNav('players',db,user)}
    <form class="admin-filter-bar" method="get" action="/admin/players">
      <input name="q" value="${esc(q)}" placeholder="Search username, Discord, ID or IP" aria-label="Search players" autofocus>
      ${filter !== 'all' ? `<input type="hidden" name="filter" value="${esc(filter)}">` : ''}
      <select name="sort" aria-label="Sort players"><option value="recent" ${sort === 'recent' ? 'selected' : ''}>Recently active</option><option value="newest" ${sort === 'newest' ? 'selected' : ''}>Newest accounts</option><option value="name" ${sort === 'name' ? 'selected' : ''}>Name A–Z</option>${seesBalances ? `<option value="balance" ${sort === 'balance' ? 'selected' : ''}>Highest balance</option>` : ''}</select>
      <button class="primary" type="submit">Search</button>${q || filter !== 'all' || sort !== 'recent' ? '<a class="button ghost" href="/admin/players">Clear</a>' : ''}
    </form>
    <nav class="tab-row" aria-label="Player filter">${tab('all', 'All')}${tab('flagged', 'Flagged')}${tab('blocked', 'Blocked')}${tab('restricted', 'Restricted / suspended')}${tab('warning', 'Warnings')}${tab('notes', 'Has notes')}${tab('new', 'New this week')}${tab('staff', 'Staff')}</nav>
    ${itemOptionsTemplate()}${require('./giftshophtml').countryOptionsTemplate()}
    <section class="panel player-list">${list.length ? list.map(row).join('') : emptyState(q ? 'No players match "' + q + '".' : 'No players in this group.', 'Try another filter or clear the search.')}</section>
    ${pages > 1 ? `<nav class="pager" aria-label="Pages">${page > 1 ? `<a class="button secondary small" href="${qs({ page: page - 1 })}">← Previous</a>` : '<span></span>'}<span class="muted">Page ${page} of ${pages} · ${all.length} players</span>${page < pages ? `<a class="button secondary small" href="${qs({ page: page + 1 })}">Next →</a>` : '<span></span>'}</nav>` : `<p class="muted pager-note">${all.length} player${all.length === 1 ? '' : 's'}</p>`}
    ${filters.open ? `<script nonce="${CSP_MARK}" data-soft>document.getElementById(${jsonForScript('p-' + filters.open)})?.scrollIntoView({block:'start'})</script>` : ''}
  </main>` });
}

// ---------------------------------------------------------------- Tournaments

function tournamentsAdminPage(db, user, message = '') {
  return base.layout({ title: 'Tournaments · Admin', user, active: 'admin', body: `<main class="app-shell admin-shell">${notice(message)}
    ${pageHead(base.staffEyebrow(user), 'Tournaments', 'Create events, reuse templates and jump into any tournament to run it.', '<a class="button secondary" href="/tournaments">Player view</a>')}
    ${base.adminNav('tournaments',db,user)}
    ${base.tournamentAdminSection(db)}
  </main>` });
}

// ---------------------------------------------------------------- Matches
// Every match in one list. Staff with the Disputes permission can cancel any match (every
// locked entry comes back) or give the win to either side; a reason is always required and
// the players see it. Finished matches can only be changed by the owner.
const MATCH_TABS = [['live', 'Live', ['ready', 'active', 'confirming', 'disputed', 'staff_review']], ['waiting', 'Waiting', ['waiting']], ['finished', 'Finished', ['settled', 'cancelled', 'no_contest']], ['all', 'All', null]];
const MATCH_STATE = { waiting: 'Waiting', ready: 'Ready check', active: 'Live', confirming: 'Confirming', disputed: 'Dispute', staff_review: 'Staff review', settled: 'Settled', cancelled: 'Cancelled', no_contest: 'No contest' };
function matchesAdminPage(db, user, message = '', filters = {}) {
  const tab = MATCH_TABS.some(([k]) => k === filters.tab) ? filters.tab : 'live';
  const q = String(filters.q || '').trim().toLowerCase();
  const sideIds = (m, side) => side === 'creator' ? (m.creatorPlayerIds?.length ? m.creatorPlayerIds : [m.creatorId].filter(Boolean)) : (m.joinerPlayerIds?.length ? m.joinerPlayerIds : [m.joinerId].filter(Boolean));
  const names = (m, side) => sideIds(m, side).map((uid) => '@' + (player(db, uid)?.username || 'player')).join(' + ');
  const matchesQ = (m) => !q || m.id.toLowerCase().includes(q) || matchPlayerIds(m).some((uid) => String(player(db, uid)?.username || '').toLowerCase().includes(q));
  const inTab = (key, m) => { const st = MATCH_TABS.find(([k]) => k === key)[2]; return !st || st.includes(String(m.status)); };
  const all = (db.matches || []).filter(matchesQ).slice().sort((a, b) => Date.parse(b.createdAt || 0) - Date.parse(a.createdAt || 0));
  const list = all.filter((m) => inTab(tab, m)).slice(0, 100);
  const owner = roles.isOwner(user);
  const qs = (k) => '/admin/matches?tab=' + k + (q ? '&q=' + encodeURIComponent(q) : '');
  const tabs = MATCH_TABS.map(([k, label]) => `<a class="${tab === k ? 'active' : ''}" href="${qs(k)}">${label}<span class="tab-count">${all.filter((m) => inTab(k, m)).length}</span></a>`).join('');
  const row = (m) => {
    const st = String(m.status), finished = ['settled', 'cancelled', 'no_contest'].includes(st), tournament = Boolean(m.tournamentId || m.source === 'tournament');
    const winner = st === 'settled' ? (m.winnerId === m.creatorId ? 'creator' : 'joiner') : '';
    const canDecide = !tournament && (!finished || owner);
    const opts = [['cancel', finished ? 'Change to no contest + refund all' : 'Cancel + refund everyone']];
    if (m.joinerId) { opts.push(['award_creator', 'Give the win to ' + names(m, 'creator')]); opts.push(['award_joiner', 'Give the win to ' + names(m, 'joiner')]); }
    const form = canDecide ? `<form class="am-decide" method="post" action="/admin/matches/${esc(m.id)}/decide" data-confirm="Apply this decision? The players see your reason." data-confirm-tone="danger"><select name="outcome" aria-label="Decision">${opts.map(([v, l]) => `<option value="${v}">${esc(l)}</option>`).join('')}</select><input name="reason" minlength="5" maxlength="500" required placeholder="Reason (players see it)" aria-label="Reason"><button class="danger" type="submit">Apply</button></form>`
      : `<small class="muted">${tournament ? 'Tournament match: decide it on the tournament page.' : 'Finished: only the owner can change it.'}</small>`;
    return `<article class="am-row"><div class="am-main"><a class="am-id" href="/matches/${esc(m.id)}">${esc(m.mode || '1v1')}${tournament ? ' Tournament' : ''} · ${esc(m.region || '')} <code>${esc(m.id)}</code></a><span class="am-players"><b class="${winner === 'creator' ? 'up' : ''}">${esc(names(m, 'creator') || 'creator')}</b> vs <b class="${winner === 'joiner' ? 'up' : ''}">${esc(names(m, 'joiner') || 'open seat')}</b></span><small class="muted">${money(m.entryCents || 0)} entry · created ${t(m.createdAt, 'short')}${m.cancelReason ? ' · ' + esc(m.cancelReason) : ''}</small></div><span class="am-state state-${esc(st)}">${esc(MATCH_STATE[st] || st)}</span><div class="am-actions"><a class="button secondary small" href="/matches/${esc(m.id)}">Open</a>${form}</div></article>`;
  };
  return base.layout({ title: 'Matches · Admin', user, active: 'admin', body: `<main class="app-shell admin-shell">${notice(message)}
    ${pageHead(base.staffEyebrow(user), 'Matches', 'Every match on TokenBlox. Open any match, cancel it, or give the win to a side. A reason is always required and the players see it.')}
    ${base.adminNav('matches', db, user)}
    <form class="admin-filter-bar" method="get" action="/admin/matches"><input type="hidden" name="tab" value="${esc(tab)}"><input name="q" value="${esc(filters.q || '')}" placeholder="Search match ID or player" aria-label="Search matches"><button class="primary" type="submit">Search</button>${q ? `<a class="button ghost" href="/admin/matches?tab=${esc(tab)}">Clear</a>` : ''}</form>
    <nav class="tab-row" aria-label="Match status">${tabs}</nav>
    <section class="panel am-list">${list.length ? list.map(row).join('') : emptyState('No matches here.', q ? 'Try another search.' : 'Matches show up here as soon as they are created.')}</section>
    ${all.filter((m) => inTab(tab, m)).length > 100 ? '<p class="muted pager-note">Showing the newest 100. Search to find older matches.</p>' : ''}
  </main>` });
}

// ---------------------------------------------------------------- Support queue

function supportQueuePage(db, user, message = '', filters = {}) {
  const nowMs = Date.now();
  const stages = ['active', 'new', 'on_hold', 'waiting_staff', 'waiting_player', 'escalated', 'resolved'];
  const stage = stages.includes(filters.stage) ? filters.stage : 'active';
  const q = String(filters.q || '').trim().toLowerCase();
  const mine = Boolean(filters.mine);
  const myClaim = (r) => r.claimedByDiscordId && (r.claimedByDiscordId === user.discordId || r.claimedByDiscordId === 'web:' + user.id);
  const all = (db.supportRequests || []).filter((r) => support.websiteAccess(db, user, r));
  const matchesQuery = (r) => !q || [r.id, r.categoryLabel, r.details, r.matchId, player(db, r.userId)?.username, r.discordUsername].some((v) => String(v || '').toLowerCase().includes(q));
  const inStage = (r, key) => key === 'active' ? support.isOpenTicket(r) : support.ticketStage(r) === key;
  const counts = {};
  for (const key of stages) counts[key] = all.filter((r) => inStage(r, key) && matchesQuery(r) && (!mine || myClaim(r))).length;
  let list = all.filter((r) => inStage(r, stage) && matchesQuery(r) && (!mine || myClaim(r)));
  // VIP perk: open tickets from VIP players come first, then the oldest wait.
  const vipTicket = (r) => (require('./shop').isVip(player(db, r.userId)) ? 0 : 1);
  list.sort(stage === 'resolved'
    ? (a, b) => Date.parse(b.resolvedAt || b.updatedAt || 0) - Date.parse(a.resolvedAt || a.updatedAt || 0)
    : (a, b) => vipTicket(a) - vipTicket(b) || Date.parse(support.waitingSince(a) || 0) - Date.parse(support.waitingSince(b) || 0));
  list = list.slice(0, 150);
  const bot = runtime.botStatus(nowMs);
  const stuck = all.reduce((n, r) => n + support.pendingDiscordMessages(r, nowMs, support.DISCORD_STUCK_MS).length, 0);
  const qs = (extra = {}) => {
    const p = new URLSearchParams();
    const v = { stage, q: filters.q || '', mine, ...extra };
    if (v.stage !== 'active') p.set('stage', v.stage);
    if (v.q) p.set('q', v.q);
    if (v.mine) p.set('mine', '1');
    const s = p.toString();
    return '/admin/support' + (s ? '?' + s : '');
  };
  const tab = (key, label) => `<a class="${stage === key ? 'active' : ''}" href="${qs({ stage: key })}">${label}<span class="tab-count">${counts[key]}</span></a>`;
  const row = (r) => {
    const s = support.ticketStage(r), requester = player(db, r.userId), overdue = support.isOverdue(r, nowMs);
    const claimer = support.staffNameForDiscordId(db, r.claimedByDiscordId);
    const pending = support.pendingDiscordMessages(r, nowMs).length;
    const vipRow = require('./shop').isVip(requester);
    return `<article class="ticket-row ${overdue ? 'overdue' : ''}${vipRow ? ' vip-ticket' : ''}">
      <span class="ticket-stage ${s}">${esc(support.STAGE_LABELS[s])}</span>
      <div class="ticket-row-main"><b>${vipRow ? '<em class="vip-badge" title="VIP · priority support">VIP</em> ' : ''}${esc(r.categoryLabel || r.category || 'Support')} · ${esc(support.requesterLabel(db, r))}</b><small>${esc(String(r.details || '').slice(0, 140))}</small></div>
      <div class="ticket-row-meta"><b>${{ new: 'Opened', on_hold: 'On hold', waiting_staff: 'Player wrote', waiting_player: 'Staff replied', escalated: 'Escalated', resolved: 'Resolved' }[s]} ${t(support.waitingSince(r), 'relative')}</b><small>${claimer ? 'Handled by ' + esc(claimer) : 'Unclaimed'}${support.unclaimedClosesAt(r) ? ' · closes in ' + base.countdown(new Date(support.unclaimedClosesAt(r)).toISOString(), 'a moment') : ''}${r.matchId ? ` · <a href="/matches/${esc(r.matchId)}">match</a>` : ''}${overdue ? ' · <em class="danger-text">overdue</em>' : ''}${pending ? ` · ${pending} not in Discord yet` : ''}${!(r.discordChannelId || r.discordThreadId) && support.isOpenTicket(r) ? ' · no Discord room yet' : ''}</small></div>
      <div class="ticket-row-actions">${s === 'new' || s === 'on_hold' ? `<form method="post" action="/support/${esc(r.id)}/claim"><button class="secondary small" type="submit">Claim</button></form>${roles.can(db, user, 'ticket_tools') ? `<form method="post" action="/support/${esc(r.id)}/${s === 'on_hold' ? 'unhold' : 'hold'}"><input type="hidden" name="returnTo" value="queue"><button class="ghost small" type="submit">${s === 'on_hold' ? 'Remove hold' : 'On hold'}</button></form>` : ''}` : ''}<a class="button primary small" href="/support/${esc(r.id)}">Open</a></div>
    </article>`;
  };
  return base.layout({ title: 'Support queue · Admin', user, active: 'admin', body: `<main class="app-shell admin-shell">${notice(message)}
    ${pageHead(base.staffEyebrow(user), 'Support queue', 'VIP tickets come first, then the oldest wait. Claim one, reply, then resolve it with a reason.')}
    ${base.adminNav('support',db,user)}
    <div class="sync-health ${bot.online ? 'ok' : 'bad'}"><span class="bot-dot ${bot.online ? 'on' : 'off'}"></span><b>TokenBlox Bot ${esc(bot.label.toLowerCase())}</b><span>${bot.lastSeenAt ? 'Last Discord sync ' + t(bot.lastSeenAt, 'relative') + '.' : 'No Discord sync since the website restarted.'} ${stuck ? stuck + ' website repl' + (stuck === 1 ? 'y is' : 'ies are') + ' waiting to reach Discord.' : 'Every website reply has reached Discord.'}</span></div>
    <form class="admin-filter-bar" method="get" action="/admin/support">
      ${stage !== 'active' ? `<input type="hidden" name="stage" value="${esc(stage)}">` : ''}
      <input name="q" value="${esc(filters.q || '')}" placeholder="Search ticket ID, player, category or text" aria-label="Search tickets">
      <label class="check-inline"><input type="checkbox" name="mine" value="1" ${mine ? 'checked' : ''} data-autosubmit> Only my tickets</label>
      <button class="primary" type="submit">Search</button>${filters.q || mine ? `<a class="button ghost" href="${qs({ q: '', mine: false })}">Clear</a>` : ''}
    </form>
    <nav class="tab-row" aria-label="Ticket stage">${tab('active', 'All open')}${tab('new', 'New')}${tab('on_hold', 'On hold')}${tab('waiting_staff', 'Waiting on staff')}${tab('waiting_player', 'Waiting on player')}${tab('escalated', 'Escalated')}${tab('resolved', 'Resolved')}</nav>
    <section class="panel ticket-list">${list.length ? list.map(row).join('') : emptyState(stage === 'resolved' ? 'No resolved tickets match.' : 'No tickets here.', stage === 'active' ? 'The queue is empty. New tickets from the website and Discord appear here.' : 'Try another tab.')}</section>
  </main>` });
}

// Owner decision (October 2026): a blocked, suspended or restricted account, or a player whose country
// does not allow withdrawals, keeps its Real Money; the owner can pay it to the player's saved payout
// address (lib/cash.js ownerFinalSettlement, fresh two-step code, legal confirmation). The account's
// status does not change.
function finalSettlementForm(db, viewer, u, ret) {
  const cash = require('./cash'), ground = cash.settlementGround(db, u);
  if (!roles.isOwner(viewer) || u.id === viewer.id || !ground) return '';
  const available = cash.cashBalances(db, u.id).available;
  if (!(available > 0)) return '';
  const c = require('./countries'), home = c.residence(u), place = home ? esc(c.NAME.get(home) || home) : 'their country of residence';
  const why = { ban: 'Blocked account', suspended: 'Suspended account', restricted: 'Restricted account', country: 'Withdrawals are not allowed in the player\'s country' }[ground];
  return `<form class="mod-inline" method="post" action="/admin/users/${u.id}/final-settlement" data-confirm="Pay @${esc(u.username)}'s Real Money to their saved payout address? Their account status does not change." data-confirm-title="Final settlement?">${ret}<p class="muted">${why}. Country of residence: ${home ? esc(c.NAME.get(home) || home) : 'not recorded'}. Real Money available: $${(available / 100).toFixed(2)}. Pay it to their saved payout address (same limits and fee as any withdrawal; needs a fresh two-step code).</p><input type="number" name="amount" min="1" step="0.01" max="${(available / 100).toFixed(2)}" value="${(available / 100).toFixed(2)}" aria-label="Amount in USD" required><input name="reason" minlength="10" maxlength="300" placeholder="Reason (kept in the audit log)" required><label class="check-inline"><input type="checkbox" name="legalConfirm" value="1" required> I confirm paying this player is legally permitted in ${place}</label><button class="secondary small" type="submit">Create final settlement</button></form>`;
}

module.exports = { matchesAdminPage, overviewPage, overviewLive, playersPage, playerManage, tournamentsAdminPage, supportQueuePage, attentionItems, maintenancePausedList };
