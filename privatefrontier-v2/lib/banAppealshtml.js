'use strict';
// Ban appeal pages: the public /appeal page (people banned from the Discord server or the
// website appeal here) and Admin → Appeals → Ban appeals. Rules live in lib/banAppeals.js.
const crypto = require('crypto');
const base = require('./html');
const appeals = require('./banAppeals');
const { esc } = base;

const STATUS_LABEL = { pending: 'Waiting for staff', approved: 'Approved', rejected: 'Rejected', closed: 'Closed' };
const statusTag = (s) => `<span class="apl-status apl-${esc(s)}">${esc(STATUS_LABEL[s] || s)}</span>`;
const when = (iso) => (iso ? base.localTime(iso, 'short') : '—');
const banLine = (b) => (!b ? '' : (b.type === 'blocked' ? 'Account blocked' : 'Account suspended' + (b.until ? ' until ' + when(b.until) : '')) + (b.reason ? ' · ' + b.reason : ''));
const discordBanLine = (d) => (!d ? 'Not checked yet' : d.error ? 'Could not check yet (' + d.error + ')' : d.banned ? 'Banned' + (d.reason ? ' · ' + d.reason : '') : 'Not banned');

// The public page. `identity` comes from the signed appeal cookie; `account` is the TokenBlox
// account with that Discord ID, if any.
function publicPage({ db, identity = null, message = '', configured = true }) {
  let inner;
  if (!configured) {
    inner = `<p class="muted">Appeals are not open yet: Discord sign-in is not configured on this site.</p>`;
  } else if (!identity) {
    inner = `<p>Banned from the TokenBlox Discord server, or is your TokenBlox account blocked or suspended? Sign in with Discord so staff know who is appealing.</p>
      <p class="muted">This only reads your Discord name and ID. It does not sign you in to TokenBlox and works even while you are banned.</p>
      <a class="button primary big" href="/auth/discord/appeal" rel="nofollow">${base.brandIcon('discord')}<span>Sign in with Discord to appeal</span></a>`;
  } else {
    const account = appeals.accountOf(db, identity.discordUserId);
    const mine = appeals.ofDiscordUser(db, identity.discordUserId);
    const open = Object.keys(appeals.KINDS).filter((k) => !appeals.createProblem(db, { discordUserId: identity.discordUserId, kind: k }));
    const history = mine.length ? `<h2>Your appeals</h2><div class="apl-list">${mine.slice(0, 10).map((a) => `<article class="apl-item"><div class="apl-head"><b>${esc(appeals.KINDS[a.kind] || a.kind)}</b>${statusTag(a.status)}</div><small class="muted">Sent ${when(a.createdAt)}${a.decision?.at ? ' · decided ' + when(a.decision.at) : ''}</small>${a.decision?.reason ? `<p><b>Staff reason:</b> ${esc(a.decision.reason)}</p>` : ''}${a.status === 'approved' && a.kind === 'discord' ? `<p class="muted">${a.unban?.state === 'done' ? 'You have been unbanned. You can join the Discord server again.' : a.unban?.state === 'failed' ? 'Staff will unban you by hand shortly.' : 'You are being unbanned now.'}</p>` : ''}</article>`).join('')}</div>` : '';
    const reasons = Object.keys(appeals.KINDS).filter((k) => !open.includes(k)).map((k) => appeals.createProblem(db, { discordUserId: identity.discordUserId, kind: k })).filter((r, i, all) => r && all.indexOf(r) === i);
    const form = open.length ? `<h2>New appeal</h2><form class="apl-form" method="post" action="/appeal">
        <input type="hidden" name="requestKey" value="${crypto.randomBytes(12).toString('hex')}">
        <label for="aplKind">What are you appealing?</label>
        <select id="aplKind" name="kind" required>${open.map((k) => `<option value="${k}">${esc(appeals.KINDS[k])}</option>`).join('')}</select>
        ${account && appeals.websiteBan(account) ? `<p class="muted tiny">Your TokenBlox account: ${esc(banLine(appeals.websiteBan(account)))}</p>` : ''}
        <label for="aplStatement">Why should the ban be lifted? <span class="field-note">${appeals.STATEMENT_MIN}–${appeals.STATEMENT_MAX} characters</span></label>
        <textarea id="aplStatement" name="statement" rows="7" minlength="${appeals.STATEMENT_MIN}" maxlength="${appeals.STATEMENT_MAX}" required data-required-msg="Explain your appeal."></textarea>
        <label for="aplExtra">Anything else staff should know? <span class="field-note">Optional</span></label>
        <textarea id="aplExtra" name="extra" rows="3" maxlength="${appeals.EXTRA_MAX}"></textarea>
        <button class="primary" type="submit">Send appeal</button>
      </form>` : '';
    inner = `<p>Signed in with Discord as <b>@${esc(identity.discordUsername || identity.discordUserId)}</b> <small class="muted">(${esc(identity.discordUserId)})</small>.</p>
      ${reasons.length ? `<p class="muted">${reasons.map(esc).join('<br>')}</p>` : ''}${form}${history}
      ${account && appeals.websiteBan(account) ? `<p class="tiny">A ${appeals.websiteBan(account).type === 'blocked' ? 'block' : 'suspension'} does not take away a legitimate balance: Real Money you won stays recorded.${appeals.websiteBan(account).type === 'blocked' ? ' The owner can pay it to your saved payout address. Ask in Discord support.' : ' You can withdraw it yourself once the suspension ends or is lifted.'}</p>` : ''}
      <p class="muted tiny">Staff review every appeal by hand and always give a reason; the staff member who banned or suspended you does not decide it. Discord bans are lifted by TokenBlox Bot once an appeal is approved.</p>`;
  }
  const body = `<main class="access-shell apl-shell"><section class="access-card wide apl-card">${message ? `<div class="status-strip ${/sent|received/i.test(message) ? '' : 'status-error'}">${esc(message)}</div>` : ''}<div class="private-badge">BAN APPEALS</div><h1>Appeal a ban</h1>${inner}</section></main>`;
  // A standalone page like the blocked and login pages: no guest menu, whose script turns every
  // POST form into "Login Required".
  return base.layout({ title: 'Ban Appeals', body });
}

function appealCard(db, viewer, a, canDecide) {
  const account = a.userId ? (db.users || []).find((u) => u.id === a.userId) : null;
  const decideBlock = a.status === 'pending' && canDecide ? (() => {
    const problem = appeals.decideProblem(db, a, viewer, 'rejected');
    if (problem) return `<p class="muted">${esc(problem)}</p>`;
    const approveProblem = appeals.decideProblem(db, a, viewer, 'approved');
    return `<form class="apl-decide" method="post" action="/admin/ban-appeals/${esc(a.id)}/decide">
      <label for="r-${esc(a.id)}">Reason <span class="field-note">Shown to the player · at least ${appeals.REASON_MIN} characters</span></label>
      <textarea id="r-${esc(a.id)}" name="reason" rows="2" minlength="${appeals.REASON_MIN}" maxlength="1000" required data-required-msg="Give a reason."></textarea>
      <div class="apl-actions"><button class="primary" type="submit" name="decision" value="approved"${approveProblem ? ` disabled title="${esc(approveProblem)}"` : ''}>Approve</button><button class="danger" type="submit" name="decision" value="rejected">Reject</button></div>
      ${approveProblem ? `<p class="muted tiny">${esc(approveProblem)}</p>` : ''}
    </form>`;
  })() : '';
  return `<article class="panel apl-admin" id="${esc(a.id)}">
    <div class="apl-head"><b>${esc(appeals.KINDS[a.kind] || a.kind)}</b>${statusTag(a.status)}<code>${esc(a.id)}</code></div>
    <dl class="apl-facts">
      <div><dt>Discord</dt><dd>@${esc(a.discordUsername || '?')} <small>${esc(a.discordUserId)}</small></dd></div>
      <div><dt>TokenBlox account</dt><dd>${account ? `<a href="/admin/players?q=${encodeURIComponent(account.username)}">@${esc(account.username)}</a>` : 'None'}</dd></div>
      <div><dt>Sent</dt><dd>${when(a.createdAt)} · ${esc(a.source)}</dd></div>
      ${a.kind === 'website' ? `<div><dt>Account ban when sent</dt><dd>${esc(banLine(a.websiteBan) || '—')}${a.websiteBan?.by ? ' · by @' + esc(require('./store').userById(db, a.websiteBan.by)?.username || 'staff') : ''}</dd></div>` : `<div><dt>Discord ban</dt><dd>${esc(discordBanLine(a.discordBan))}</dd></div>`}
      ${a.unban ? `<div><dt>Unban</dt><dd>${esc(a.unban.state)}${a.unban.error ? ' · ' + esc(a.unban.error) : ''}</dd></div>` : ''}
    </dl>
    <h3>Appeal</h3><p class="apl-text">${esc(a.statement)}</p>
    ${a.extra ? `<h3>Extra</h3><p class="apl-text">${esc(a.extra)}</p>` : ''}
    ${a.decision ? `<p><b>${esc(STATUS_LABEL[a.status] || a.status)}</b> by ${esc(a.decision.byName || 'staff')} (${esc(a.decision.via)}) · ${when(a.decision.at)}<br>${esc(a.decision.reason || '')}</p>` : ''}
    ${decideBlock}
    <details class="apl-log"><summary>History (${(a.log || []).length})</summary><ol>${(a.log || []).map((l) => `<li><small>${when(l.at)}</small> <b>${esc(String(l.action).replaceAll('_', ' '))}</b>${l.by ? ' · ' + esc(l.by) : ''}${l.note ? ' · ' + esc(l.note) : ''}</li>`).join('')}</ol></details>
  </article>`;
}

function adminPage(db, user, { view = 'pending', msg = '' } = {}) {
  const roles = require('./roles');
  const canDecide = roles.can(db, user, 'suspend_ban');
  const all = appeals.list(db).slice().sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  const pending = all.filter((a) => a.status === 'pending').reverse(); // oldest first
  const rows = view === 'decided' ? all.filter((a) => a.status !== 'pending').slice(0, 100) : pending;
  const tab = (key, label, n) => `<a class="button ${view === key ? 'primary' : 'secondary'} small" href="/admin/ban-appeals${key === 'pending' ? '' : '?view=' + key}"${view === key ? ' aria-current="page"' : ''}>${label}${n !== undefined ? ' (' + n + ')' : ''}</a>`;
  return base.layout({ title: 'Ban Appeals', user, active: 'admin', flash: msg, body: `<main class="app-shell admin-shell"><section class="page-head"><div><div class="eyebrow">MODERATION</div><h1>Ban appeals</h1><p class="muted">Appeals against Discord server bans and blocked or suspended TokenBlox accounts. Every decision needs a reason the player sees; the staff member who placed a ban or suspension never decides its appeal. Approving a Discord ban appeal makes TokenBlox Bot unban the person.</p></div></section>${base.adminNav('appeals', db, user)}
    ${require('./appealshtml').appealTabs('ban', roles.canView(db, user, 'disputes'), true)}
    <div class="apl-tabs">${tab('pending', 'Waiting', pending.length)}${tab('decided', 'Decided')}</div>
    ${rows.map((a) => appealCard(db, user, a, canDecide)).join('') || `<div class="empty-state"><b>${view === 'decided' ? 'No decided appeals yet.' : 'No appeals are waiting.'}</b></div>`}
  </main>` });
}

module.exports = { publicPage, adminPage };
