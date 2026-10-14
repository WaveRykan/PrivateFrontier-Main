// Admin → Match Disputes: the case list (by category, IMPORTANT first) and one case with every
// detail, the match chat, evidence, the activity log and the staff controls. The rules live in
// lib/disputes.js; this file only draws them.
const base = require('./html');
const roles = require('./roles');
const disputes = require('./disputes');
const { CSP_MARK } = require('./csp');

const esc = base.esc;
const t = (iso, style = 'short') => base.localTime(iso, style);
const player = (db, id) => require('./store').userById(db, id) || null; // player index, not a scan (performance, October 2026)
const at = (db, id) => '@' + (player(db, id)?.username || 'player');
function notice(message = '') {
  if (!message) return '';
  const bad = /\b(not|cannot|must|invalid|already claimed|only|choose|write|no open|need)\b/i.test(message);
  return `<div class="${bad ? 'error' : 'success'}" role="${bad ? 'alert' : 'status'}">${esc(message)}</div>`;
}
const head = (user, title, text, actions = '') => `<section class="page-head"><div><div class="eyebrow">${esc(base.staffEyebrow(user))}</div><h1>${esc(title)}</h1><p class="muted">${text}</p></div>${actions ? `<div class="page-head-actions">${actions}</div>` : ''}</section>`;
const TABS = [['pending', 'Pending'], ['active', 'Active'], ['mod_required', 'Moderator Required'], ['rematch', 'Rematch Required'], ['resolved', 'Resolved']];
const sideIds = (m, side) => { const list = side === 'creator' ? m.creatorPlayerIds : m.joinerPlayerIds; const cap = side === 'creator' ? m.creatorId : m.joinerId; return [...new Set((Array.isArray(list) && list.length ? list : cap ? [cap] : []).filter(Boolean))]; };
const kindText = (c) => [...new Set(c.kinds || [c.kind])].map((k) => disputes.KIND_LABELS[k] || k).join(' · ');
const matchType = (db, m) => (m.mode || '1v1') + (m.tournamentId ? ' · Tournament' : m.free ? ' · Free' : m.prizeCurrency === 'USD' ? ' · Real Money' : '');
function tournamentOf(db, m) { return m.tournamentId ? (db.tournaments || []).find((x) => x.id === m.tournamentId) || null : null; }
const statusChip = (c) => `<span class="dsp-status dsp-${esc(c.status)}">${esc(disputes.STATUS_LABELS[c.status] || c.status)}</span>${c.important && c.status !== 'resolved' ? '<span class="dsp-important">IMPORTANT — MUST REVIEW</span>' : ''}`;
function outcomeText(o) { return o === 'award_creator' ? 'Team A wins' : o === 'award_joiner' ? 'Team B wins' : o === 'no_contest' ? 'No contest (entries returned)' : '—'; }

function listPage(db, user, { tab = '', message = '' } = {}) {
  const { all, counts } = disputes.list(db);
  const current = TABS.some(([k]) => k === tab) ? tab : counts.pending ? 'pending' : counts.mod_required ? 'mod_required' : counts.active ? 'active' : counts.rematch ? 'rematch' : 'pending';
  const rows = all.filter((x) => x.c.status === current)
    .sort((a, b) => (Number(b.c.important) - Number(a.c.important)) || (current === 'resolved' ? Date.parse(b.c.resolvedAt || 0) - Date.parse(a.c.resolvedAt || 0) : Date.parse(a.c.openedAt || 0) - Date.parse(b.c.openedAt || 0)))
    .slice(0, 200);
  const can = disputes.eligible(db, user);
  const card = ({ m, c }) => {
    const tour = tournamentOf(db, m);
    const proof = m.status === 'disputed' && m.disputeDeadlineAt ? (m.disputePausedAt ? '<span>Proof timer paused</span>' : `<span>Proof ${base.countdown(m.disputeDeadlineAt, 'over')}</span>`) : '';
    const vote = c.rematch && !c.rematch.closedAt ? `<span>Rematch vote ${base.countdown(c.rematch.deadlineAt, 'over')}</span>` : '';
    const claimBtn = can && c.status !== 'resolved' && !c.ownerId ? `<form method="post" action="/admin/disputes/${esc(m.id)}/claim"><button class="primary small" type="submit">Claim</button></form>` : '';
    return `<article class="dsp-card${c.important && c.status !== 'resolved' ? ' is-important' : ''}">
      <div class="dsp-card-main"><div class="dsp-card-top">${statusChip(c)}<small>${esc(m.id)}</small></div>
        <b>${esc(kindText(c))}</b>
        <span class="dsp-card-meta"><span>${esc(matchType(db, m))}${tour ? ' · ' + esc(tour.title) : ''}</span><span>Team A ${esc(at(db, m.creatorId))} vs Team B ${esc(at(db, m.joinerId))}</span><span>Opened ${t(c.openedAt, 'relative')}</span>${c.ownerId ? `<span>Handled by ${esc(at(db, c.ownerId))}</span>` : `<span>Not claimed${c.status !== 'resolved' && !c.important ? ' · IMPORTANT in ' + base.countdown(c.claimDeadlineAt, 'now') : ''}</span>`}${proof}${vote}${c.status === 'resolved' && c.decision ? `<span>${esc(outcomeText(c.decision.outcome))}</span>` : ''}</span></div>
      <div class="dsp-card-actions">${claimBtn}<a class="button secondary small" href="/admin/disputes/${esc(m.id)}">Open</a></div>
    </article>`;
  };
  const tabs = `<nav class="dsp-tabs" aria-label="Case categories">${TABS.map(([k, label]) => `<a class="${k === current ? 'active' : ''}" href="/admin/disputes?tab=${k}">${esc(label)} <span>${counts[k] || 0}</span></a>`).join('')}</nav>`;
  const alert = counts.important ? `<div class="dsp-alert" role="alert"><b>${counts.important} case${counts.important === 1 ? '' : 's'} IMPORTANT — MUST REVIEW</b><span>Nobody claimed ${counts.important === 1 ? 'it' : 'them'} within 5 minutes. Claim now.</span></div>` : '';
  // The list reloads every 30 s; a hidden tab reloads once when it is shown again (performance, October 2026).
  return base.layout({ title: 'Match Disputes · Staff', user, active: 'admin', body: `<main class="app-shell admin-shell dsp-page">${notice(message)}
    ${head(user, 'Match Disputes', 'Matches waiting for staff: no result after 25 minutes, both teams reporting Victory or Defeat, and staff decisions. Claim a case to handle it; unclaimed cases become <b>IMPORTANT</b> after 5 minutes.')}
    ${base.adminNav('disputes', db, user)}
    ${alert}${tabs}
    <section class="dsp-list">${rows.map(card).join('') || '<div class="empty">No cases here.</div>'}</section>
    <script nonce="${CSP_MARK}" data-soft>(()=>{let t=0;const arm=ms=>{clearTimeout(t);t=setTimeout(due,ms)};const go=()=>{if(!document.activeElement||!document.activeElement.closest('form'))location.reload();else arm(10000)},vis=()=>{if(!document.hidden){document.removeEventListener('visibilitychange',vis);go()}};const due=()=>{if(document.hidden)document.addEventListener('visibilitychange',vis);else go()};arm(30000);document.addEventListener('pf:leave',()=>{clearTimeout(t);document.removeEventListener('visibilitychange',vis)},{once:true})})()</script>
  </main>` });
}

function casePage(db, user, m, message = '') {
  // The unmasked text of a masked chat message is for staff who decide disputes, not view-only staff.
  const manage = require('./roles').can(db, user, 'disputes');
  const c = m.case, open = disputes.OPEN(c), tour = tournamentOf(db, m);
  const me = user.id, rank = roles.rankOf(user), can = disputes.eligible(db, user);
  const owner = c.ownerId ? player(db, c.ownerId) : null, isOwner = c.ownerId === me;
  const higher = owner && rank >= 2 && rank > roles.rankOf(owner);
  const team = (side) => sideIds(m, side).map((uid) => `<span class="dsp-player">${base.userAvatar(player(db, uid), 'sm')}<b>${esc(at(db, uid))}</b>${uid === (side === 'creator' ? m.creatorId : m.joinerId) ? '<em>Host</em>' : ''}</span>`).join('');
  const reports = (m.reports || []).map((r) => `<li><b>${r.reporterId === m.creatorId ? 'Team A' : 'Team B'}</b> host ${esc(at(db, r.reporterId))} reported <b>${r.result === 'defeat' ? 'Defeat' : r.result === 'victory' ? 'Victory' + (r.method === 'time' ? ' (By Time)' : ' (By Score)') : (r.winnerId === r.reporterId ? 'a win' : 'a loss')}</b> · ${t(r.createdAt)}</li>`).join('') || '<li class="muted">No result reported in this round.</li>';
  const r = c.rematch;
  const voteText = (side) => r?.votes?.[side] ? (r.votes[side] === 'continue' ? 'Continue' : 'Refuse') : (r?.closedAt ? 'No vote' : 'Waiting');
  const proof = m.status === 'disputed' && m.disputeDeadlineAt ? (m.disputePausedAt ? 'Paused' : base.countdown(m.disputeDeadlineAt, 'Over')) : c.proofHandledRound ? 'Over' : '—';
  const fact = (label, value) => `<div class="dsp-fact"><small>${label}</small><b>${value}</b></div>`;
  const facts = `<section class="panel dsp-facts">
    ${fact('Match', `<a href="/matches/${esc(m.id)}">${esc(m.id)}</a>`)}
    ${fact('Type', esc(matchType(db, m)))}
    ${fact('Tournament', tour ? `<a href="/tournaments/${esc(tour.id)}">${esc(tour.title)}</a>` : '—')}
    ${fact('Case', statusChip(c))}
    ${fact('Reason', esc(kindText(c)))}
    ${fact('Proof timer', proof)}
    ${fact('Handled by', owner ? esc(at(db, owner.id)) + ' ' + base.roleTag(owner, true) : 'Nobody yet' + (open && !c.important ? ' · IMPORTANT in ' + base.countdown(c.claimDeadlineAt, 'now') : ''))}
    ${fact('Helping', (c.participants || []).filter((uid) => uid !== c.ownerId).map((uid) => esc(at(db, uid))).join(', ') || '—')}
    ${fact('Rematch', r ? `Round ${r.round} · A ${voteText('creator')} · B ${voteText('joiner')}${!r.closedAt ? ' · ' + base.countdown(r.deadlineAt, 'over') : ''}` : '—')}
  </section>`;
  const teams = `<section class="panel dsp-teams"><div><h3>Team A</h3>${team('creator')}</div><div><h3>Team B</h3>${team('joiner')}</div><div class="dsp-reports"><h3>Submitted results</h3><ul>${reports}</ul></div></section>`;
  const decision = c.decision ? `<section class="panel dsp-decision"><h3>Final decision</h3><p><b>${esc(outcomeText(c.decision.outcome))}</b>${c.decision.byUserId ? ' · by ' + esc(at(db, c.decision.byUserId)) : ''} · ${t(c.decision.at)}</p><p class="muted">Reason: ${esc(c.decision.reason || '')}</p></section>` : '';

  // Controls (the server checks every one of them again).
  let controls = '';
  if (open && can) {
    const btn = (action, label, cls = 'secondary', confirm = '') => `<form method="post" action="/admin/disputes/${esc(m.id)}/${action}"${confirm ? ` data-confirm="${esc(confirm)}"` : ''}><button class="${cls} small" type="submit">${label}</button></form>`;
    const own = [
      !c.ownerId ? btn('claim', 'Claim', 'primary') : '',
      c.ownerId && (isOwner || higher) ? btn('release', 'Release', 'secondary', 'Release this case? It goes back to the queue and staff are told.') : '',
      c.ownerId && !isOwner && rank >= 2 && !(c.participants || []).includes(me) ? btn('join', 'Join investigation') : '',
      c.ownerId && !isOwner && higher ? btn('takeover', 'Take over', 'danger', 'Take over the decision? ' + at(db, c.ownerId) + ' stays in the case as a helper.') : '',
      c.status !== 'mod_required' ? btn('request-mod', 'Request Moderator', 'secondary', 'Ask the Moderators to join this case?') : ''
    ].join('');
    const quick = Object.entries(disputes.QUICK).map(([k, [label]]) => `<button class="secondary small" type="submit" name="key" value="${esc(k)}">${esc(label)}</button>`).join('');
    const players = [...sideIds(m, 'creator'), ...sideIds(m, 'joiner')];
    const penaltyKinds = Object.entries({ warning: 'Warning', restricted: '24-hour restriction' }).filter(([k]) => roles.can(db, user, disputes.PENALTIES[k][2]));
    const decided = ['settled', 'cancelled', 'no_contest'].includes(m.status);
    controls = `<section class="panel dsp-controls"><div class="panel-head"><div><h3>Staff controls</h3><span>${isOwner ? 'You decide this case.' : c.ownerId ? 'Only ' + esc(at(db, c.ownerId)) + ' decides, unless a higher-ranked Moderator or Admin takes over.' : 'Claim the case to decide it.'}</span></div></div>
      <div class="dsp-control-row">${own}</div>
      <form class="dsp-quick" method="post" action="/admin/disputes/${esc(m.id)}/quick"><small>Quick messages (posted in the match chat)</small><div>${quick}</div></form>
      ${decided ? '' : `<div class="dsp-control-grid">
        <form method="post" action="/admin/matches/${esc(m.id)}/v9-action" class="dsp-form"><input type="hidden" name="back" value="case"><h4>Proof timer</h4><select name="action" data-pf-select aria-label="Proof timer action"><option value="request_evidence">Ask for more proof · 5 min</option><option value="extend">Extend proof time</option><option value="pause">Pause proof timer</option><option value="resume">Resume proof timer</option></select><select name="extendMinutes" data-pf-select aria-label="Extension"><option value="1">+1 min</option><option value="2">+2 min</option><option value="3" selected>+3 min</option></select><input name="reason" minlength="5" maxlength="500" placeholder="Reason (players see it)" required><button class="secondary" type="submit">Apply</button></form>
        <form method="post" action="/admin/disputes/${esc(m.id)}/rematch" class="dsp-form" data-confirm="Require a rematch? Both team hosts vote Continue or Refuse within 5 minutes. No new entry is charged."><h4>Require rematch</h4><input name="reason" minlength="5" maxlength="500" placeholder="Why the proof is not enough" required><button class="secondary" type="submit"${r && !r.closedAt ? ' disabled' : ''}>Require rematch</button></form>
        <form method="post" action="/admin/disputes/${esc(m.id)}/resolve" class="dsp-form" data-confirm="Decide this match? The prize or refunds are paid now and the players see your reason." data-confirm-tone="danger" data-confirm-title="Resolve the dispute?"><h4>Resolve</h4><select name="outcome" data-pf-select aria-label="Decision"><option value="award_creator">Team A wins (${esc(at(db, m.creatorId))})</option><option value="award_joiner">Team B wins (${esc(at(db, m.joinerId))})</option><option value="no_contest">No contest · refund everyone</option></select><input name="reason" minlength="5" maxlength="500" placeholder="Reason for the decision (players see it)" required><button class="danger" type="submit">Resolve</button></form>
      </div>`}
      ${penaltyKinds.length ? `<form method="post" action="/admin/disputes/${esc(m.id)}/penalty" class="dsp-form dsp-penalty" data-confirm="Issue this penalty? It is recorded on the case and the player's account." data-confirm-tone="danger"><h4>False claim penalty</h4><select name="userId" data-pf-select aria-label="Player">${players.map((uid) => `<option value="${esc(uid)}">${esc(at(db, uid))}</option>`).join('')}</select><select name="kind" data-pf-select aria-label="Penalty">${penaltyKinds.map(([k, l]) => `<option value="${k}">${esc(l)}</option>`).join('')}</select><input name="reason" minlength="5" maxlength="500" placeholder="Reason and evidence" required><button class="danger" type="submit">Issue penalty</button></form>` : ''}
    </section>`;
  }

  const evidence = (c.evidence || []).slice().reverse().map((e) => `<li><span><b>${esc(at(db, e.userId))}</b> · ${e.side === 'creator' ? 'Team A' : 'Team B'} · round ${Number(e.round || 1)}${e.late ? ' · <em>after the deadline</em>' : ''}</span><a href="${esc(e.url)}" target="_blank" rel="noopener noreferrer">${esc(e.kind === 'image' ? 'Picture' : e.kind === 'video' ? 'Video' : e.kind === 'streamable' ? 'Streamable link' : 'Link')}${e.name ? ' · ' + esc(e.name) : ''}</a><small>${t(e.at)}</small></li>`).join('')
    + (m.evidence || []).map((e) => `<li><span><b>${esc(at(db, e.userId))}</b> · round ${Number(e.round || 1)} · older proof form</span><a href="${esc(e.url)}" target="_blank" rel="noopener noreferrer">Streamable link</a><small>${t(e.createdAt)}</small></li>`).join('');
  const feed = [...(m.events || []).map((x) => ({ ...x, f: 'e' })), ...(m.chat || []).map((x) => ({ ...x, f: 'c' }))].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)).slice(-300);
  const files = (list) => (Array.isArray(list) ? list : []).map((a) => a.kind === 'video' ? `<video class="chat-video" src="${esc(a.url)}" controls preload="metadata"></video>` : `<a class="chat-image" href="${esc(a.url)}" target="_blank" rel="noopener"><img src="${esc(a.url)}" alt="${esc(a.name || 'Picture')}" loading="lazy"></a>`).join('');
  const chat = feed.map((x) => x.f === 'e' ? `<div class="match-system-event"><span aria-hidden="true">●</span><p>${esc(x.text || x.type)}</p><small>${t(x.createdAt, 'time')}</small></div>`
    : `<div class="match-chat-message${x.staff ? ' staff' : ''}"><b>${esc(at(db, x.userId))}${x.staff ? base.roleTag(player(db, x.userId), true, true) : ''}</b>${x.content ? `<p>${esc((manage && x.maskedFrom) || x.content)}</p>` : ''}${x.attachments ? `<div class="chat-files">${files(x.attachments)}</div>` : ''}<small>${t(x.createdAt, 'time')}</small></div>`).join('') || '<div class="empty">No messages.</div>';
  const log = (c.log || []).slice().reverse().map((l) => `<li class="dsp-log-${esc(l.type)}"><small>${t(l.at)}</small><span>${esc(l.text)}</span></li>`).join('');
  const history = [...(c.history || []).map((h) => `<li>Earlier case: ${esc(disputes.KIND_LABELS[h.kind] || h.kind)} · ${esc(outcomeText(h.decision?.outcome))}${h.resolvedAt ? ' · ' + t(h.resolvedAt) : ''}</li>`), ...(c.rematchHistory || []).map((x) => `<li>Rematch round ${x.round}: ${esc(x.outcome || 'open')} · ${esc(x.reason || '')}</li>`), ...(c.penalties || []).map((x) => `<li>Penalty: ${esc(x.action)} for ${esc(at(db, x.userId))} by ${esc(at(db, x.byUserId))} · ${esc(x.reason)} · ${t(x.at)}</li>`), ...(c.overrides || []).map((x) => `<li>Override by ${esc(at(db, x.byUserId))}: ${esc(outcomeText(x.outcome))} · ${esc(x.reason)} · ${t(x.at)}</li>`)].join('');
  return base.layout({ title: 'Case ' + m.id + ' · Match Disputes', user, active: 'admin', body: `<main class="app-shell admin-shell dsp-page dsp-case">${notice(message)}
    ${head(user, 'Case · ' + m.id, esc(kindText(c)) + '. Opened ' + t(c.openedAt) + '.', `<a class="button secondary" href="/admin/disputes">All cases</a><a class="button primary" href="/matches/${esc(m.id)}">Open match room</a>`)}
    ${base.adminNav('disputes', db, user)}
    ${c.important && open ? '<div class="dsp-alert" role="alert"><b>IMPORTANT — MUST REVIEW</b><span>Nobody claimed this case within 5 minutes.</span></div>' : ''}
    ${facts}${teams}${decision}${controls}
    <div class="dsp-columns">
      <section class="panel dsp-chat"><div class="panel-head"><div><h3>Match chat</h3><span>Write in the <a href="/matches/${esc(m.id)}">match room</a>. Masked words show the original here.</span></div></div><div class="match-feed">${chat}</div></section>
      <div class="dsp-side">
        <section class="panel dsp-evidence"><div class="panel-head"><div><h3>Evidence</h3><span>Pictures, videos and links the players sent. Evidence never decides a match by itself.</span></div></div><ul>${evidence || '<li class="muted">No evidence yet.</li>'}</ul></section>
        <section class="panel dsp-log"><div class="panel-head"><div><h3>Activity log</h3><span>Every step, with the time and who did it.</span></div></div><ul>${log}</ul>${history ? `<h4>History</h4><ul>${history}</ul>` : ''}</section>
      </div>
    </div>
  </main>` });
}

module.exports = { listPage, casePage };
