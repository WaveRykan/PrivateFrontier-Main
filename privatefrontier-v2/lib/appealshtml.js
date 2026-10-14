// Appeals pages (lib/appeals.js has the rules): the appeal box on a finished match and Admin →
// Appeals → Match appeals. Ban appeals (Discord-server bans and blocked or suspended accounts) are
// lib/banAppeals.js and lib/banAppealshtml.js (/appeal, /admin/ban-appeals).
const base = require('./html');
const roles = require('./roles');
const appeals = require('./appeals');

const esc = base.esc;
const t = (iso, style = 'short') => base.localTime(iso, style);
const player = (db, id) => require('./store').userById(db, id) || null; // player index, not a scan (performance, October 2026)
const at = (db, id) => '@' + (player(db, id)?.username || 'player');
function notice(message = '') {
  if (!message) return '';
  const bad = /\b(not|cannot|must|only|choose|write|already|passed|expired|need)\b/i.test(message);
  return `<div class="${bad ? 'error' : 'success'}" role="${bad ? 'alert' : 'status'}">${esc(message)}</div>`;
}
const STATUS = { open: 'Waiting for review', upheld: 'Decision kept', overturned: 'Accepted', lifted: 'Block lifted', unreviewed: 'Closed: no independent reviewer', outdated: 'Closed: the block changed' };
const statusOf = (a) => a.status === 'lifted' && a.kind === 'suspension' ? 'Suspension lifted' : a.status === 'overturned' ? (a.appliedAt ? 'Accepted · result changed' : a.closedAt ? 'Accepted · closed without change' : 'Accepted · waiting for the owner') : STATUS[a.status] || a.status;

// On a finished match, for its players: the appeal form while it is allowed, or the appeal's state.
function matchAppealBox(db, user, m) {
  const d = appeals.staffDecision(db, m);
  if (!d) return '';
  const mine = appeals.matchAppeals(m).filter((a) => a.userId === user.id).pop();
  const any = appeals.openMatchAppeal(m);
  const shown = mine || any;
  if (shown) return `<div class="notice-info match-appeal" id="appeal"><b>Appeal: ${esc(statusOf(shown))}</b>${shown.reviewNote ? `<span>${esc(shown.reviewNote)}</span>` : '<span>A staff member who did not make the decision reviews it. You get a notification with the outcome.</span>'}</div>`;
  const problem = appeals.matchAppealProblem(db, user, m);
  if (problem) return /48 hours|cannot be appealed here|already changed after an appeal/.test(problem) ? `<p class="muted match-appeal" id="appeal">${esc(problem)}</p>` : '';
  const until = new Date(Date.parse(d.at) + appeals.MATCH_APPEAL_MS).toISOString();
  return `<details class="match-appeal" id="appeal"><summary class="button ghost small">Appeal the staff decision</summary>
    <form method="post" action="/matches/${esc(m.id)}/appeal" class="match-appeal-form">
      <p class="muted">One appeal per player, until ${t(until)} (48 hours after the decision). A different staff member reviews it. ${m.prizeCurrency === 'USD' ? 'Real Money winnings from this match stay on hold until it is decided.' : ''}</p>
      <label><span>What was wrong</span><textarea name="reason" minlength="20" maxlength="1500" rows="3" required placeholder="Explain what the decision missed. Add links to clips or screenshots."></textarea></label>
      <button class="primary small" type="submit">Send appeal</button>
    </form></details>`;
}

function adminAppealsPage(db, user, session, message = '') {
  const list = appeals.queue(db, user);
  const owner = roles.isOwner(user);
  const fresh = require('./mfa').fresh(session, require('./financeAdmin').settings(db).mfaWindowMinutes);
  const seeMatches = roles.canView(db, user, 'disputes'), seeBans = roles.canView(db, user, 'suspend_ban');
  const matchCard = ({ m, a, can }) => {
    const review = can ? `<form method="post" action="/admin/appeals/match/${esc(m.id)}/${esc(a.id)}/decide" class="appeal-form">
        <label><span>Outcome</span><select name="verdict" required><option value="uphold">Keep the decision</option><option value="overturn">Change the result</option></select></label>
        <label><span>New result (when changing)</span><select name="newOutcome"><option value="">—</option>${appeals.OUTCOMES.map((o) => `<option value="${o}">${esc(appeals.outcomeText(o))}</option>`).join('')}</select></label>
        <label class="appeal-note"><span>Reason (the players see it)</span><textarea name="note" minlength="10" maxlength="1000" rows="2" required></textarea></label>
        <button class="primary small" type="submit">Save outcome</button></form>`
      : a.status === 'open' && owner && !appeals.reviewerExists(db, m, a.deciderId) ? `<div class="appeal-apply"><p class="muted">No staff member can review this appeal independently. Close it with a reason to release the held winnings; the result stays.</p><form method="post" action="/admin/appeals/match/${esc(m.id)}/${esc(a.id)}/close" class="fin-inline"><input name="note" minlength="10" maxlength="500" placeholder="Why it is closed without review" aria-label="Reason" required${fresh ? '' : ' disabled'}><button class="secondary small" type="submit"${fresh ? '' : ' disabled'}>Close without review</button></form>${fresh ? '' : '<small>Enter a fresh <a href="/admin/finance/two-step">two-step code</a> first.</small>'}</div>`
      : a.status === 'open' ? `<p class="muted">${esc(appeals.matchReviewProblem(db, user, m, a) || 'Another staff member reviews this appeal.')}</p>` : '';
    const apply = a.status === 'overturned' && !a.appliedAt && !a.closedAt ? (owner ? `<div class="appeal-apply"><form method="post" action="/admin/appeals/match/${esc(m.id)}/${esc(a.id)}/apply" data-confirm="Change match ${esc(m.id)} to &quot;${esc(appeals.outcomeText(a.newOutcome))}&quot;? Winnings move through the ledger."><button class="danger small" type="submit"${fresh ? '' : ' disabled'}>Apply: ${esc(appeals.outcomeText(a.newOutcome))}</button></form><form method="post" action="/admin/appeals/match/${esc(m.id)}/${esc(a.id)}/close" class="fin-inline"><input name="note" minlength="10" maxlength="500" placeholder="Why it cannot be applied here" aria-label="Reason" required${fresh ? '' : ' disabled'}><button class="secondary small" type="submit"${fresh ? '' : ' disabled'}>Close without change</button></form>${fresh ? '' : '<small>Enter a fresh <a href="/admin/finance/two-step">two-step code</a> first.</small>'}</div>` : '<p class="muted">Waiting for the owner to apply the new result.</p>') : '';
    return `<article class="panel appeal-card" id="${esc(a.id)}"><div class="appeal-head"><b>Match <a href="/matches/${esc(m.id)}">${esc(m.id)}</a>${m.prizeCurrency === 'USD' ? ' · Real Money' : ''}</b><span class="pill">${esc(statusOf(a))}</span></div>
      <p class="muted">${esc(at(db, a.userId))} appealed ${t(a.createdAt)} · decision by ${esc(at(db, a.deciderId))} on ${t(a.decisionAt)} · current result: ${esc(appeals.outcomeText(a.decisionOutcome))}${a.heldCashHolds ? ' · winnings on hold' : ''}</p>
      <blockquote>${esc(a.reason)}</blockquote>
      ${a.reviewerId ? `<p><b>Reviewed by ${esc(at(db, a.reviewerId))}</b> ${t(a.reviewedAt)}${a.newOutcome ? ' · new result: ' + esc(appeals.outcomeText(a.newOutcome)) : ''}<br>${esc(a.reviewNote || '')}</p>` : ''}
      ${a.closeNote ? `<p class="muted">Closed by ${esc(at(db, a.closedBy))}: ${esc(a.closeNote)}</p>` : ''}
      ${review}${apply}</article>`;
  };
  const matches = seeMatches ? list.filter((x) => x.kind === 'match') : [];
  const waiting = (xs) => xs.filter((x) => x.a.status === 'open' || (x.a.status === 'overturned' && !x.a.appliedAt && !x.a.closedAt));
  return base.layout({ title: 'Appeals · Staff', user, active: 'admin', body: `<main class="app-shell admin-shell appeals-page">${notice(message)}
    <section class="page-head"><div><div class="eyebrow">${esc(base.staffEyebrow(user))}</div><h1>Appeals</h1><p class="muted">Match appeals (48 hours after a staff decision): a staff member who did not make the decision reviews each one; every outcome is recorded and sent to the players. An accepted match appeal is applied by the owner with a two-step code. Ban appeals (Discord-server bans and blocked or suspended accounts) are on the Ban appeals tab.</p></div></section>
    ${base.adminNav('appeals', db, user)}
    ${appealTabs('match', seeMatches, seeBans)}
    ${seeMatches ? `<section class="appeals-section"><h3>Match appeals · ${waiting(matches).length} waiting</h3>${matches.slice(0, 100).map(matchCard).join('') || '<div class="empty">No match appeals.</div>'}</section>` : ''}
  </main>` });
}

// Admin → Appeals tabs: match appeals here, ban appeals on /admin/ban-appeals (lib/banAppealshtml.js).
function appealTabs(active, seeMatches, seeBans) {
  if (!(seeMatches && seeBans)) return '';
  const tab = (key, href, label) => `<a class="button ${active === key ? 'primary' : 'secondary'} small" href="${href}"${active === key ? ' aria-current="page"' : ''}>${label}</a>`;
  return `<nav class="apl-tabs" aria-label="Appeals">${tab('match', '/admin/appeals', 'Match appeals')}${tab('ban', '/admin/ban-appeals', 'Ban appeals')}</nav>`;
}

module.exports = { matchAppealBox, adminAppealsPage, appealTabs };
