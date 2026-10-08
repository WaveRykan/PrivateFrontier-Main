// Admin → Finance (phase F3). Read by anyone with finance_view; every change is owner only and
// needs a two-step code confirmed in the last few minutes (lib/financeAdmin.js).
const base = require('./html');
const fa = require('./financeAdmin');
const mfa = require('./mfa');
const roles = require('./roles');
const { money } = require('./store');

const esc = base.esc;
const t = (iso, style = 'short') => base.localTime(iso, style);
const player = (db, id) => (db.users || []).find((u) => u.id === id);
const usd = (cents) => '$' + (Number(cents || 0) / 100).toFixed(2);
function notice(message = '') {
  if (!message) return '';
  const bad = /\b(not|cannot|must|invalid|failed|refused|only|first|wrong|no)\b/i.test(message);
  return `<div class="${bad ? 'error' : 'success'}" role="${bad ? 'alert' : 'status'}">${esc(message)}</div>`;
}
const UNIT = { usd: '$', tokens: 'Tokens', count: '', days: 'days', hours: 'hours', minutes: 'minutes', percent: '%' };

function financePage(db, user, session, message = '') {
  const s = fa.settings(db);
  const owner = roles.isOwner(user);
  const fin = fa.ensure(db);
  const mfaOn = mfa.enabled(user), mfaFresh = mfaOn && mfa.fresh(session, s.mfaWindowMinutes);
  const checklist = fa.launchChecklist(db);
  const ready = checklist.every((c) => c.ok);
  const live = fa.realMoneyActive(db);
  const lock = owner && mfaFresh ? '' : ' disabled';
  const stat = (label, value, sub, tone = '') => `<article class="stat ${tone}"><div class="stat-label">${esc(label)}</div><div class="stat-value">${esc(value)}</div><div class="stat-sub">${esc(sub)}</div></article>`;
  const sources = fa.fundingSources(db);
  const staff = (db.users || []).filter((u) => roles.isStaff(u) && !roles.isOwner(u));

  const mfaPanel = !mfaOn
    ? `<p>Every financial change needs a 6-digit code from an authenticator app (Google Authenticator, Authy, 1Password…). Set it up once:</p><form method="post" action="/admin/finance/mfa/start"><button class="primary" type="submit">Set up two-step codes</button></form>`
    : mfaFresh
      ? `<p class="fin-ok">Code confirmed. Financial changes are open for ${esc(s.mfaWindowMinutes)} minutes after your last code.</p>`
      : `<form class="fin-mfa-form" method="post" action="/admin/finance/mfa/verify" autocomplete="off"><label class="field"><span>6-digit code (or a recovery code)</span><input name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="20" required autofocus></label><button class="primary" type="submit">Confirm</button></form>`;

  const checkRows = checklist.map((c) => `<li class="${c.ok ? 'ok' : 'todo'}"><span aria-hidden="true">${c.ok ? '✓' : '✕'}</span>${esc(c.label)}</li>`).join('');
  const groups = [
    ['Withdrawals', ['withdrawMinCents', 'withdrawMaxCents', 'withdrawPerDayCount', 'withdrawPerDayCents', 'withdrawPerWeekCents', 'withdrawPerMonthCents', 'withdrawMaxPending', 'newAccountWaitDays', 'destinationCooldownHours']],
    ['Holds and reserves', ['clearingDays', 'winnerHoldDays', 'reserveMinPercent', 'chargebackReservePercent', 'cashFeePercent']],
    ['Owner safety', ['delayThresholdCents', 'delayHours', 'mfaWindowMinutes', 'promoGrantMaxCents']]
  ];
  const field = (key) => {
    const [, label, min, max, unit] = fa.NUMERIC.find(([k]) => k === key);
    const money = unit === 'usd' || unit === 'tokens';
    const value = money ? Number(s[key]) / 100 : s[key];
    return `<label class="field"><span>${esc(label)}${UNIT[unit] ? ' (' + esc(UNIT[unit]) + ')' : ''}</span><input type="number" name="${key}" value="${esc(value)}" min="${money ? min / 100 : min}" max="${money ? max / 100 : max}" step="${money ? '0.01' : '1'}" required${lock}></label>`;
  };
  const settingsForm = `<form method="post" action="/admin/finance/settings" class="fin-settings">
    <fieldset${lock}><legend>Token price</legend><label class="field"><span>Tokens per $1${s.rateLockedAt ? ' · locked' : ''}</span><input type="number" name="tokensPerUsd" min="1" max="1000" step="1" value="${esc(s.tokensPerUsd || '')}" placeholder="Not set (owner decision)"${s.rateLockedAt ? ' disabled' : ''}></label><small>Decides how many Tokens a purchase gives and what a paid Token is worth. It locks once the first paid Token exists.</small></fieldset>
    ${groups.map(([title, keys]) => `<fieldset${lock}><legend>${esc(title)}</legend><div class="fin-grid" style="--cols:${keys.length % 3 === 0 ? 3 : keys.length}">${keys.map(field).join('')}</div></fieldset>`).join('')}
    <button class="primary" type="submit"${lock}>Save financial settings</button></form>`;

  const grantRows = fin.grants.slice().reverse().slice(0, 50).map((g) => `<tr><td>${t(g.createdAt)}</td><td>@${esc(player(db, g.recipientId)?.username || '?')}</td><td>${esc(fa.KINDS[g.kind] || g.kind)}</td><td>${g.kind === 'cash' ? usd(g.amountCents) : esc(money(g.amountCents))}</td><td>${esc(g.reason)}${g.reference ? `<small>Ref ${esc(g.reference)}</small>` : ''}</td><td>@${esc(player(db, g.byUserId)?.username || '?')}</td><td><span class="fin-status fin-status-${esc(g.status)}">${esc(g.status)}</span>${g.failedReason ? `<small>${esc(g.failedReason)}</small>` : ''}</td></tr>`).join('') || '<tr><td colspan="7" class="sec-empty">No grants yet.</td></tr>';
  const pending = fin.pendingActions.filter((a) => a.status === 'waiting');
  const pendingRows = pending.map((a) => { const g = fin.grants.find((x) => x.id === a.grantId); return `<tr><td>${esc(fa.KINDS[g?.kind] || a.kind)} for @${esc(player(db, g?.recipientId)?.username || '?')}</td><td>${g ? (g.kind === 'cash' ? usd(g.amountCents) : esc(money(g.amountCents))) : ''}</td><td>${t(a.executeAfter, 'datetime')}${a.needsApproval ? `<small>${a.approvedBy ? 'Approved by @' + esc(player(db, a.approvedBy)?.username || '?') : 'Needs an independent approval'}</small>` : ''}</td><td>${owner ? `<form method="post" action="/admin/finance/pending/${esc(a.id)}/cancel" data-confirm="Cancel this waiting grant?"><input type="hidden" name="reason" value="Cancelled by the owner"><button class="danger small" type="submit"${lock}>Cancel</button></form>` : ''}${a.needsApproval && !a.approvedBy && s.secondApproverIds.includes(user.id) && a.byUserId !== user.id ? ['approve', 'reject'].map((d) => `<form class="fin-inline" method="post" action="/admin/finance/pending/${esc(a.id)}/${d}"><input name="reason" placeholder="Reason" minlength="5" required aria-label="Reason"${mfaFresh ? '' : ' disabled'}><button class="${d === 'approve' ? 'primary' : 'danger'} small" type="submit"${mfaFresh ? '' : ' disabled'}>${d === 'approve' ? 'Approve' : 'Reject'}</button></form>`).join('') : ''}</td></tr>`; }).join('') || '<tr><td colspan="4" class="sec-empty">Nothing is waiting.</td></tr>';
  const budgetRows = staff.map((u) => { const b = s.staffBudgets[u.id]; return `<tr><td>@${esc(u.username)} <small>${esc(roles.ROLE_LABELS[roles.roleOf(u)] || '')}</small></td><td>${b ? esc(money(b.dailyCents)) : 'Daily limit only'}</td><td>${b && b.monthlyCents ? esc(money(b.monthlyCents)) : '—'}</td><td>${owner ? `<form class="fin-inline" method="post" action="/admin/finance/budgets"><input type="hidden" name="staffId" value="${esc(u.id)}"><input type="number" name="daily" min="0" step="0.01" value="${b ? b.dailyCents / 100 : 0}" aria-label="Daily Tokens" placeholder="Per day"${lock}><input type="number" name="monthly" min="0" step="0.01" value="${b ? b.monthlyCents / 100 : 0}" aria-label="30-day Tokens" placeholder="Per 30 days"${lock}><button class="secondary small" type="submit"${lock}>Save</button></form>` : ''}</td></tr>`; }).join('') || '<tr><td colspan="4" class="sec-empty">No staff besides the owner.</td></tr>';

  return base.layout({ title: 'Finance · Staff', user, active: 'admin', body: `<main class="app-shell admin-shell finance-page">${notice(message)}
    <section class="page-head"><div><div class="eyebrow">${esc(base.staffEyebrow(user))}</div><h1>Finance</h1><p class="muted">Financial settings, the real-money switch, grants and staff budgets. Every change needs the owner and a two-step code.</p></div></section>
    ${base.adminNav('finance', db, user)}
    ${s.emergencyPause ? '<section class="sec-alert" role="alert"><b>Real-money activity is paused.</b><span>New cash matches, funded promotions and payouts are stopped. Balances and records are untouched.</span></section>' : ''}
    <section class="admin-command-stats sec-stats">
      ${stat('REAL MONEY', live ? 'On' : 'Off', ready ? 'all launch conditions met' : checklist.filter((c) => !c.ok).length + ' launch conditions open', live ? 'warn' : 'good')}
      ${stat('TOKEN PRICE', s.tokensPerUsd ? s.tokensPerUsd + ' per $1' : 'Not set', s.rateLockedAt ? 'locked' : 'owner decision', s.tokensPerUsd ? '' : 'warn')}
      ${stat('TWO-STEP CODES', mfaOn ? (mfaFresh ? 'Confirmed' : 'On') : 'Not set up', mfaOn ? 'for financial changes' : 'needed for every change', mfaOn ? 'good' : 'warn')}
      ${stat('WAITING GRANTS', String(pending.length), 'cancellable until they run', pending.length ? 'warn' : '')}
    </section>
    <div class="sec-grid">
      <section class="panel" id="mfa"><div class="panel-head"><div><h3>Two-step codes</h3><span>A stolen session alone can never move money.</span></div></div><div class="panel-body">${mfaPanel}</div></section>
      <section class="panel" id="launch"><div class="panel-head"><div><h3>Real money: launch conditions</h3><span>Real money stays off until every line is ticked.</span></div></div><div class="panel-body"><ul class="fin-checklist">${checkRows}</ul>
        ${owner ? `<form method="post" action="/admin/finance/legal" class="fin-stack"><label class="field"><span>Record the legal approval (who, which countries, date)</span><textarea name="note" rows="2" maxlength="500"${lock}>${esc(s.legalNote || '')}</textarea></label><button class="secondary small" type="submit"${lock}>Save legal approval</button></form>
        <form method="post" action="/admin/finance/switch" data-confirm="Change the real-money switch?" class="fin-stack"><input type="hidden" name="realMoneyEnabled" value="${s.realMoneyEnabled ? '0' : '1'}"><button class="${s.realMoneyEnabled ? 'danger' : 'primary'}" type="submit"${lock}${!s.realMoneyEnabled && !ready ? ' disabled title="Every launch condition must be met first"' : ''}>${s.realMoneyEnabled ? 'Switch real money off' : 'Switch real money on'}</button></form>` : ''}</div></section>
    </div>
    ${owner ? `<section class="panel" id="pause"><div class="panel-head"><div><h3>Emergency pause</h3><span>Stops new cash matches, funded promotions and payouts at once. Nothing is deleted; refunds keep working.</span></div></div><div class="panel-body"><form method="post" action="/admin/finance/pause" class="fin-inline" data-confirm="${s.emergencyPause ? 'Resume real-money activity?' : 'Pause all new real-money activity now?'}" data-confirm-tone="danger"><input type="hidden" name="paused" value="${s.emergencyPause ? '0' : '1'}"><input name="reason" placeholder="Reason" minlength="5" maxlength="300" required${lock}><button class="${s.emergencyPause ? 'primary' : 'danger'}" type="submit"${lock}>${s.emergencyPause ? 'Resume' : 'Pause now'}</button></form></div></section>` : ''}
    <section class="panel" id="settings"><div class="panel-head"><div><h3>Financial settings</h3><span>Limits for withdrawals, holds, reserves and owner safety. Saved values apply to new actions.</span></div></div><div class="panel-body">${settingsForm}</div></section>
    <section class="panel" id="grants"><div class="panel-head"><div><h3>Grants</h3><span>Tokens you grant are promotional: they can't be withdrawn or staked for cash. Paid Tokens and Real Money can only come from verified business money.</span></div></div><div class="panel-body">
      ${owner ? `<form method="post" action="/admin/finance/grants" class="fin-grant" data-confirm="Make this grant? It is recorded permanently."><label class="field"><span>Player (@username)</span><input name="username" required maxlength="40"${lock}></label><label class="field"><span>What</span><select name="kind"${lock}><option value="promo_tokens">Promotional Tokens</option><option value="funded_tokens">Paid (funded) Tokens</option><option value="cash">Real Money (USD)</option></select></label><label class="field"><span>Amount</span><input type="number" name="amount" min="0.01" step="0.01" required${lock}></label><label class="field"><span>Funding source</span><select name="fundingSourceId"${lock}>${sources.length ? sources.map((f) => `<option value="${esc(f.id)}">${esc(f.label || f.id)} · ${usd(fa.fundingLeft(db, f))} left</option>`).join('') : '<option value="">None verified yet</option>'}</select></label><label class="field fin-wide"><span>Reason</span><input name="reason" minlength="5" maxlength="500" required${lock}></label><label class="field"><span>Internal reference (optional)</span><input name="reference" maxlength="120"${lock}></label><button class="primary" type="submit"${lock}>Grant</button></form>` : ''}
      <div class="table-wrap"><table class="sec-table"><thead><tr><th>When</th><th>Player</th><th>What</th><th>Amount</th><th>Reason</th><th>By</th><th>Status</th></tr></thead><tbody>${grantRows}</tbody></table></div></div></section>
    ${cashPanels(db, user, owner, mfaFresh)}
    ${paymentsPanels(db, user, owner, lock)}
    <div class="sec-grid">
      <section class="panel" id="pending"><div class="panel-head"><div><h3>Waiting grants</h3><span>Big paid or Real Money grants wait ${esc(s.delayHours)} hours${s.secondApproverIds.length ? ' and need an independent approval' : ''}.</span></div></div>
        ${owner ? `<form method="post" action="/admin/finance/approvers" class="fin-inline panel-body"><input name="usernames" value="${esc(s.secondApproverIds.map((uid) => '@' + (player(db, uid)?.username || uid)).join(' '))}" placeholder="Independent approvers (optional): @username" aria-label="Independent approvers"${lock}><button class="secondary small" type="submit"${lock}>Save approvers</button></form>` : ''}<div class="table-wrap"><table class="sec-table"><thead><tr><th>Grant</th><th>Amount</th><th>Runs at</th><th></th></tr></thead><tbody>${pendingRows}</tbody></table></div></section>
      <section class="panel" id="budgets"><div class="panel-head"><div><h3>Staff promotional budgets</h3><span>On top of the daily staff limit (Admin → Security). Staff can only ever give promotional Tokens.</span></div></div><div class="table-wrap"><table class="sec-table"><thead><tr><th>Staff</th><th>Per day</th><th>Per 30 days</th><th></th></tr></thead><tbody>${budgetRows}</tbody></table></div></section>
    </div>
  </main>` });
}

function cashPanels(db, user, owner, mfaFresh) {
  const cash = require('./cash');
  const r = cash.reserves(db);
  const canReview = owner || roles.can(db, user, 'finance_withdrawal_review');
  const canRisk = owner || roles.can(db, user, 'finance_risk');
  const off = mfaFresh ? '' : ' disabled';
  const ws = (db.finance?.withdrawals || []).slice().reverse().slice(0, 50);
  const holds = (db.finance?.cashHolds || []).filter((h) => !h.releasedAt && h.review);
  const stat = (label, value, sub, tone = '') => `<article class="stat ${tone}"><div class="stat-label">${esc(label)}</div><div class="stat-value">${esc(value)}</div><div class="stat-sub">${esc(sub)}</div></article>`;
  const wRows = ws.map((w) => `<tr><td>${t(w.createdAt)}</td><td>@${esc(player(db, w.userId)?.username || '?')}</td><td>${usd(w.amountCents)}</td><td><span class="fin-status fin-status-${['completed'].includes(w.status) ? 'done' : ['rejected', 'failed', 'canceled'].includes(w.status) ? 'failed' : 'waiting'}">${esc(w.status.replace(/_/g, ' '))}</span>${w.payoutRef ? `<small>${esc(w.payoutRef)}</small>` : ''}</td><td>${canReview && ['requested', 'pending_review', 'on_hold'].includes(w.status) ? ['approve', 'hold', 'reject'].map((d) => `<form class="fin-inline" method="post" action="/admin/finance/withdrawals/${esc(w.id)}/${d}"><input name="reason" placeholder="Reason" minlength="5" maxlength="300" required aria-label="Reason"${off}><button class="${d === 'reject' ? 'danger' : d === 'approve' ? 'primary' : 'secondary'} small" type="submit"${off}>${d[0].toUpperCase() + d.slice(1)}</button></form>`).join('') : ''}</td></tr>`).join('') || '<tr><td colspan="5" class="sec-empty">No withdrawals yet.</td></tr>';
  const hRows = holds.map((h) => `<tr><td>@${esc(player(db, h.userId)?.username || '?')}</td><td>${usd(h.amountCents)}</td><td>${esc(h.reason)}</td><td>${canRisk ? `<form class="fin-inline" method="post" action="/admin/finance/holds/${esc(h.id)}/clear"><input name="reason" placeholder="What you checked" minlength="5" required aria-label="Reason"${off}><button class="secondary small" type="submit"${off}>Clear review</button></form>` : ''}</td></tr>`).join('') || '<tr><td colspan="4" class="sec-empty">No winnings under review.</td></tr>';
  return `<section class="admin-command-stats sec-stats" id="reserves">
      ${stat('VERIFIED MONEY', usd(r.assets), 'held at providers (from verified events)')}
      ${stat('OWED TO PLAYERS', usd(r.liabilities), 'Real Money, purchased Tokens, escrow, payouts', r.liabilities ? 'warn' : '')}
      ${stat('RESERVES NEEDED', usd(r.needed), 'owed + chargeback reserve + promo funding')}
      ${stat('COVERAGE', r.coverage === null ? '—' : Math.floor(r.coverage * 100) + '%', r.healthy ? 'healthy' : 'SHORT by ' + usd(r.shortfall), r.healthy ? 'good' : 'bad')}
    </section>
    <section class="panel" id="withdrawals"><div class="panel-head"><div><h3>Withdrawals</h3><span>Review can approve, hold or reject. Only the payout provider's confirmation marks a payout as paid.</span></div></div>
      <div class="table-wrap"><table class="sec-table"><thead><tr><th>Requested</th><th>Player</th><th>Amount</th><th>Status</th><th></th></tr></thead><tbody>${wRows}</tbody></table></div>
      <div class="panel-head"><div><h3>Winnings under review</h3><span>Cash prizes from unusual matches stay on hold until someone checks them.</span></div></div>
      <div class="table-wrap"><table class="sec-table"><thead><tr><th>Player</th><th>Amount</th><th>Why</th><th></th></tr></thead><tbody>${hRows}</tbody></table></div></section>`;
}

function paymentsPanels(db, user, owner, lock) {
  const payments = require('./payments');
  const giftcards = require('./giftcards');
  const s = fa.settings(db);
  const pk = (s.packages || []);
  const rows = Array.from({ length: 6 }, (_, i) => pk[i] || null);
  const orders = (db.finance?.orders || []).slice().reverse().slice(0, 50);
  const STATUS_TONE = { cleared: 'done', captured: 'waiting', settled: 'waiting', created: 'waiting', refunded: 'failed', charged_back: 'failed', disputed: 'failed', failed: 'failed', cancelled: 'cancelled', dispute_won: 'done' };
  const orderRows = orders.map((o) => {
    const card = o.giftCardId ? (db.giftCards || []).find((c) => c.id === o.giftCardId) : null;
    const override = owner && card && !(card.redemptions || []).length && !card.disabledAt ? `<form class="fin-inline" method="post" action="/admin/finance/giftcards/${esc(card.id)}/extra" data-confirm="Add value beyond what was paid? The extra is promotional and is recorded permanently." data-confirm-tone="danger"><input type="number" name="totalTokens" min="0.01" step="0.01" placeholder="Total Tokens" aria-label="Total Tokens on the card"${lock}><input name="reason" placeholder="Reason" minlength="10" maxlength="300" aria-label="Reason"${lock}><label class="check-inline"><input type="checkbox" name="acknowledge" value="1"${lock}> ${esc(giftcards.OVERRIDE_TEXT)}</label><button class="danger small" type="submit"${lock}>Add value</button></form>` : '';
    return `<tr><td>${t(o.createdAt)}</td><td>@${esc(player(db, o.userId)?.username || '?')}</td><td>${o.kind === 'giftcard' ? 'Gift card' + (card ? ' ••••' + esc(card.last4) : '') : 'Tokens'}</td><td>${esc(money(o.tokens))}${card && card.promoExtraCents ? `<small>+ ${esc(money(card.promoExtraCents))} promotional</small>` : ''}</td><td>${usd(o.priceCents)}</td><td>${esc(o.provider)}</td><td><span class="fin-status fin-status-${esc(STATUS_TONE[o.status] || 'waiting')}">${esc(o.status.replace(/_/g, ' '))}</span>${override}</td></tr>`;
  }).join('') || '<tr><td colspan="7" class="sec-empty">No orders yet. Purchases open only when real money is switched on.</td></tr>';
  const exposures = (db.finance?.exposures || []).filter((x) => !x.resolvedAt);
  return `<section class="panel" id="packages"><div class="panel-head"><div><h3>Token packages</h3><span>Purchased Tokens must equal the price × the Token price (${esc(s.tokensPerUsd || 'not set')} per $1). Anything extra is a promotional bonus.</span></div></div><div class="panel-body">
      ${owner ? `<form method="post" action="/admin/finance/packages" class="fin-packages"><div class="fin-pkg-head"><span>Price ($)</span><span>Tokens</span><span>Bonus Tokens</span><span>On sale</span></div>${rows.map((p, i) => `<div class="fin-pkg-row"><input type="hidden" name="id${i}" value="${esc(p?.id || '')}"><input type="number" name="price${i}" min="1" max="1000" step="0.01" value="${p ? p.priceCents / 100 : ''}" aria-label="Price"${lock}><input type="number" name="tokens${i}" min="0" step="0.01" value="${p ? p.tokens / 100 : ''}" aria-label="Tokens"${lock}><input type="number" name="bonus${i}" min="0" step="0.01" value="${p ? (p.bonusTokens || 0) / 100 : ''}" aria-label="Bonus"${lock}><label class="check-inline"><input type="checkbox" name="active${i}" value="1"${!p || p.active !== false ? ' checked' : ''}${lock}> On sale</label></div>`).join('')}<button class="primary" type="submit"${lock}>Save packages</button></form>` : ''}
    </div></section>
    <section class="panel" id="orders"><div class="panel-head"><div><h3>Orders</h3><span>Moved forward only by verified provider events. ${exposures.length ? esc(exposures.length) + ' open exposure(s) from refunds or chargebacks after spending.' : 'No open exposures.'}</span></div></div>
      <div class="table-wrap"><table class="sec-table"><thead><tr><th>When</th><th>Player</th><th>What</th><th>Tokens</th><th>Price</th><th>Provider</th><th>Status</th></tr></thead><tbody>${orderRows}</tbody></table></div></section>`;
}

// Shown once while setting up two-step codes. The secret is never stored in plain text.
function mfaSetupPage(user, setup, message = '') {
  return base.layout({ title: 'Two-step codes · Staff', user, active: 'admin', body: `<main class="app-shell admin-shell finance-page">${notice(message)}
    <section class="page-head"><div><div class="eyebrow">FINANCE</div><h1>Set up two-step codes</h1><p class="muted">Add TokenBlox to your authenticator app, then type the 6-digit code it shows.</p></div></section>
    <section class="panel"><div class="panel-body fin-stack">
      <p>In your authenticator app choose <b>Add account → Enter a setup key</b>, and use this key (time based, 6 digits):</p>
      <p class="fin-secret"><code>${esc(setup.secret.replace(/(.{4})/g, '$1 ').trim())}</code></p>
      <p class="muted">Or open this link on the phone with the app: <a href="${esc(setup.uri)}">add to authenticator</a>. Don't share the key with anyone, including staff.</p>
      <form method="post" action="/admin/finance/mfa/confirm" class="fin-mfa-form" autocomplete="off"><label class="field"><span>6-digit code</span><input name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" required autofocus></label><button class="primary" type="submit">Turn on</button></form>
    </div></section></main>` });
}

function mfaRecoveryPage(user, codes) {
  return base.layout({ title: 'Recovery codes · Staff', user, active: 'admin', body: `<main class="app-shell admin-shell finance-page">
    <section class="page-head"><div><div class="eyebrow">FINANCE</div><h1>Two-step codes are on</h1><p class="muted">Save these recovery codes somewhere safe and offline. Each works once if you lose your phone. They are shown only now.</p></div></section>
    <section class="panel"><div class="panel-body"><ul class="fin-recovery">${codes.map((c) => `<li><code>${esc(c)}</code></li>`).join('')}</ul><a class="button primary" href="/admin/finance">Done</a></div></section></main>` });
}

module.exports = { financePage, mfaSetupPage, mfaRecoveryPage };
