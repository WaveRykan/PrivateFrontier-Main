// Admin → Finance (phase F3). Read by anyone with finance_view; every change is owner only and
// needs a two-step code confirmed in the last few minutes (lib/financeAdmin.js).
const base = require('./html');
const fa = require('./financeAdmin');
const mfa = require('./mfa');
const roles = require('./roles');
const { money } = require('./store');

const esc = base.esc;
const t = (iso, style = 'short') => base.localTime(iso, style);
const player = (db, id) => require('./store').userById(db, id) || undefined; // player index, not a scan (performance, October 2026)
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
  const salesList = fa.tokenSalesChecklist(db), salesReady = salesList.every((c) => c.ok), salesOn = fa.tokenSalesActive(db);
  // The Token sales switch as it works now (with real money on it is on until "Stop" is pressed).
  const salesSwitch = live ? (s.tokenSalesChangedAt ? Boolean(s.tokenSalesEnabled) : true) : Boolean(s.tokenSalesEnabled);
  const verified = require('./economy').position(db).verified, moneyLive = !require('./sandbox').on() && Boolean(s.realMoneyEnabled || s.tokenSalesEnabled);
  const lock = owner && mfaFresh ? '' : ' disabled';
  const stat = (label, value, sub, tone = '') => `<article class="stat ${tone}"><div class="stat-label">${esc(label)}</div><div class="stat-value">${esc(value)}</div><div class="stat-sub">${esc(sub)}</div></article>`;
  const sources = fa.fundingSources(db);
  const staff = (db.users || []).filter((u) => roles.isStaff(u) && !roles.isOwner(u));

  const mfaPanel = mfaPanelHtml(mfaOn, mfaFresh, s.mfaWindowMinutes, 'Every financial change');

  const checkRows = checklist.map((c) => `<li class="${c.ok ? 'ok' : 'todo'}"><span aria-hidden="true">${c.ok ? '✓' : '✕'}</span>${esc(c.label)}</li>`).join('');
  const groups = [
    ['Withdrawals', ['withdrawMinCents', 'withdrawFeeFixedCents', 'withdrawFeePercent', 'withdrawMaxCents', 'withdrawPerDayCount', 'withdrawPerDayCents', 'withdrawPerWeekCents', 'withdrawPerMonthCents', 'withdrawMaxPending', 'destinationCooldownMinutes']],
    ['Holds and reserves', ['clearingDays', 'winnerHoldDays', 'reserveMinPercent', 'chargebackReservePercent', 'cashFeePercent']],
    ['Owner safety', ['delayThresholdCents', 'delayHours', 'mfaWindowMinutes', 'staffGrantMaxCents']]
  ];
  const field = (key) => {
    const [, label, min, max, unit] = fa.NUMERIC.find(([k]) => k === key);
    const money = unit === 'usd' || unit === 'tokens';
    const value = money ? Number(s[key]) / 100 : s[key];
    return `<label class="field"><span>${esc(label)}${UNIT[unit] ? ' (' + esc(UNIT[unit]) + ')' : ''}</span><input type="number" name="${key}" value="${esc(value)}" min="${money ? min / 100 : min}" max="${money ? max / 100 : max}" step="${money ? '0.01' : '1'}" required${lock}></label>`;
  };
  const settingsForm = `<form method="post" action="/admin/finance/settings" class="fin-settings">
    <fieldset${lock}><legend>Token price</legend><p><b>1 Token = $1</b> of real backing (owner decision; fixed).</p></fieldset>
    <fieldset${lock}><legend>Legacy (unbacked) Tokens</legend><label class="field"><span>Tokens from before the backed economy</span><select name="legacyTokensUsable"${lock}><option value="1"${s.legacyTokensUsable ? ' selected' : ''}>Usable for cosmetics, VIP and legacy Token matches (never cash)</option><option value="0"${s.legacyTokensUsable ? '' : ' selected'}>Frozen (kept and shown, cannot be spent)</option></select></label><small>Legacy Tokens are never deleted, never become backed and never earn revenue. Their total can only shrink.</small></fieldset>
    <fieldset${lock}><legend>Purchase and payout fees</legend><div class="fin-grid" style="--cols:3">
      <label class="field"><span>Payment fee</span><select name="purchaseFeeMode"${lock}><option value="surcharge"${s.purchaseFeeMode === 'surcharge' ? ' selected' : ''}>Shown and added to the price</option><option value="absorb"${s.purchaseFeeMode === 'absorb' ? ' selected' : ''}>Paid by TokenBlox from business funds</option></select></label>
      <label class="field"><span>Countries where no surcharge is allowed</span><input name="surchargeBlockedCountries" value="${esc((s.surchargeBlockedCountries || []).join(' '))}" placeholder="e.g. DE FR"${lock}></label>
      <label class="field"><span>Provider (payments)</span><input name="providerFeeName" placeholder="provider name"${lock}></label>
      <label class="field"><span>Payment fee %</span><input type="number" name="providerFeePercent" min="0" max="20" step="0.01"${lock}></label>
      <label class="field"><span>Payment fee fixed ($)</span><input type="number" name="providerFeeFixed" min="0" max="20" step="0.01"${lock}></label>
      <label class="field"><span>Payment method fee %</span><input type="number" name="providerMethodPercent" min="0" max="20" step="0.01"${lock}></label>
      <label class="field"><span>Currency conversion %</span><input type="number" name="providerFxPercent" min="0" max="20" step="0.01"${lock}></label>
      <label class="field"><span>Settlement fee per order ($)</span><input type="number" name="providerSettlementFixed" min="0" max="20" step="0.01"${lock}></label>
      <label class="field"><span>Payout provider (or "default")</span><input name="payoutFeeName" placeholder="default"${lock}></label>
      <label class="field"><span>Payout fee %</span><input type="number" name="payoutFeePercent" min="0" max="20" step="0.01"${lock}></label>
      <label class="field"><span>Payout fee fixed ($)</span><input type="number" name="payoutFeeFixed" min="0" max="20" step="0.01"${lock}></label>
      <div class="field"><span>Saved fee estimates</span><small>${Object.entries({ ...s.providerFees }).map(([k, f]) => esc(k) + ': ' + (f.percentBps / 100) + '% + ' + usd(f.fixedCents) + (f.methodBps ? ', method ' + f.methodBps / 100 + '%' : '') + (f.fxBps ? ', conversion ' + f.fxBps / 100 + '%' : '') + (f.settlementCents ? ', settlement ' + usd(f.settlementCents) : '')).join(' · ') || 'Payments: none'}<br>${Object.entries({ ...s.payoutFees }).map(([k, f]) => esc(k) + ': ' + (f.percentBps / 100) + '% + ' + usd(f.fixedCents)).join(' · ') || 'Payouts: none'}</small></div>
      <label class="field"><span>Expected refunds and chargebacks (% of sales)</span><input type="number" name="refundLossPercent" min="0" max="50" step="0.01" value="${s.refundLossBps / 100}"${lock}></label>
      <label class="field"><span>Business tax (% of profit)</span><input type="number" name="businessTaxPercent" min="0" max="60" step="0.01" value="${s.businessTaxBps / 100}"${lock}></label>
    </div><small>Payment estimates feed the margin estimates below; the provider's real fee is what the books record. The payout fee estimate is TokenBlox's own cost: players pay only TokenBlox's withdrawal fee (${usd(s.withdrawFeeFixedCents)} + ${esc(s.withdrawFeePercent)}%).</small></fieldset>
    ${groups.map(([title, keys]) => `<fieldset${lock}><legend>${esc(title)}</legend><div class="fin-grid" style="--cols:${keys.length % 3 === 0 ? 3 : keys.length}">${keys.map(field).join('')}</div></fieldset>`).join('')}
    <button class="primary" type="submit"${lock}>Save financial settings</button></form>`;

  const grantRows = fin.grants.slice().reverse().slice(0, 50).map((g) => `<tr><td>${t(g.createdAt)}</td><td>@${esc(player(db, g.recipientId)?.username || '?')}</td><td>${esc(fa.KINDS[g.kind] || g.kind)}</td><td>${g.kind === 'cash' ? usd(g.amountCents) : esc(money(g.amountCents))}</td><td>${esc(g.reason)}${g.reference ? `<small>Ref ${esc(g.reference)}</small>` : ''}</td><td>@${esc(player(db, g.byUserId)?.username || '?')}</td><td><span class="fin-status fin-status-${esc(g.status)}">${esc(g.status)}</span>${g.failedReason ? `<small>${esc(g.failedReason)}</small>` : ''}</td></tr>`).join('') || '<tr><td colspan="7" class="sec-empty">No grants yet.</td></tr>';
  const pending = fin.pendingActions.filter((a) => a.status === 'waiting');
  const pendingRows = pending.map((a) => { const g = fin.grants.find((x) => x.id === a.grantId); return `<tr><td>${esc(fa.KINDS[g?.kind] || a.kind)} for @${esc(player(db, g?.recipientId)?.username || '?')}</td><td>${g ? (g.kind === 'cash' ? usd(g.amountCents) : esc(money(g.amountCents))) : ''}</td><td>${t(a.executeAfter, 'datetime')}${a.needsApproval ? `<small>${a.approvedBy ? 'Approved by @' + esc(player(db, a.approvedBy)?.username || '?') : 'Needs an independent approval'}</small>` : ''}</td><td>${owner ? `<form method="post" action="/admin/finance/pending/${esc(a.id)}/cancel" data-confirm="Cancel this waiting grant?"><input type="hidden" name="reason" value="Cancelled by the owner"><button class="danger small" type="submit"${lock}>Cancel</button></form>` : ''}${a.needsApproval && !a.approvedBy && s.secondApproverIds.includes(user.id) && a.byUserId !== user.id ? ['approve', 'reject'].map((d) => `<form class="fin-inline" method="post" action="/admin/finance/pending/${esc(a.id)}/${d}"><input name="reason" placeholder="Reason" minlength="5" required aria-label="Reason"${mfaFresh ? '' : ' disabled'}><button class="${d === 'approve' ? 'primary' : 'danger'} small" type="submit"${mfaFresh ? '' : ' disabled'}>${d === 'approve' ? 'Approve' : 'Reject'}</button></form>`).join('') : ''}</td></tr>`; }).join('') || '<tr><td colspan="4" class="sec-empty">Nothing is waiting.</td></tr>';
  const budgetRows = staff.map((u) => { const b = s.staffBudgets[u.id]; const left = require('./economy').reservedLeft(db, 'staff:' + u.id); return `<tr><td>@${esc(u.username)} <small>${esc(roles.ROLE_LABELS[roles.roleOf(u)] || '')}</small></td><td>${usd(left)}</td><td>${b ? esc(money(b.dailyCents)) : '—'}</td><td>${b && b.monthlyCents ? esc(money(b.monthlyCents)) : '—'}</td><td>${owner ? `<form class="fin-inline" method="post" action="/admin/finance/budgets"><input type="hidden" name="staffId" value="${esc(u.id)}"><input type="number" name="daily" min="0" step="0.01" value="${b ? b.dailyCents / 100 : 0}" aria-label="Daily Tokens" placeholder="Per day"${lock}><input type="number" name="monthly" min="0" step="0.01" value="${b ? b.monthlyCents / 100 : 0}" aria-label="30-day Tokens" placeholder="Per 30 days"${lock}><button class="secondary small" type="submit"${lock}>Save limits</button></form><form class="fin-inline" method="post" action="/admin/finance/budgets/fund" data-confirm="Set aside this business money for @${esc(u.username)}?"><input type="hidden" name="staffId" value="${esc(u.id)}"><input type="number" name="amount" min="1" step="0.01" placeholder="$" aria-label="Amount to fund" required${lock}><input name="reason" placeholder="Reason" minlength="5" required aria-label="Reason"${lock}><button class="primary small" type="submit"${lock}>Fund</button></form>${left > 0 ? `<form class="fin-inline" method="post" action="/admin/finance/budgets/return"><input type="hidden" name="staffId" value="${esc(u.id)}"><button class="secondary small" type="submit"${lock}>Return unused</button></form>` : ''}` : ''}</td></tr>`; }).join('') || '<tr><td colspan="5" class="sec-empty">No staff besides the owner.</td></tr>';

  return base.layout({ title: 'Finance · Staff', user, active: 'admin', body: `<main class="app-shell admin-shell finance-page">${notice(message)}
    <section class="page-head"><div><div class="eyebrow">${esc(base.staffEyebrow(user))}</div><h1>Finance</h1><p class="muted">Financial settings, the real-money switch, grants and staff budgets. Every change needs the owner and a two-step code.</p></div>${owner ? '<a class="button secondary small" href="/admin/finance/players">Players &amp; Bonus Tokens</a>' : ''}</section>
    ${base.adminNav('finance', db, user)}
    ${s.emergencyPause ? '<section class="sec-alert" role="alert"><b>Real-money activity is paused.</b><span>New Token sales, cash matches, funded promotions and payouts are stopped. Balances and records are untouched.</span></section>' : ''}
    ${s.windDown ? `<section class="sec-alert" role="alert"><b>Winding down since ${t(s.windDownSince, 'datetime')}.</b><span>Nothing new can be bought, staked or funded. Withdrawals, payouts, refunds and settlements continue.</span></section>` : ''}
    ${verified.state === 'short' ? `<section class="sec-alert" role="alert"><b>Real balances are SHORT by ${usd(verified.shortfall)}.</b><span>New grants, prizes, gift cards, staff budgets and cash entries are paused until they cover what is owed plus the reserve. Withdrawals continue. See <a href="#position">Business money</a>.</span></section>` : verified.state === 'unverified' && moneyLive ? `<section class="sec-alert" role="alert"><b>Real balances are not verified.</b><span>${esc(verified.reason)} Book figures are used; nothing unverified is counted. See <a href="#position">Business money</a>.</span></section>` : ''}
    <section class="admin-command-stats sec-stats">
      ${stat('REAL MONEY', live ? 'On' : 'Off', ready ? 'all launch conditions met' : checklist.filter((c) => !c.ok).length + ' launch conditions open', live ? 'warn' : 'good')}
      ${stat('TOKEN SALES', salesOn ? 'On' : 'Off', '1 Token = $1 · ' + (salesOn ? 'players can buy' : salesList.filter((c) => !c.ok).length + ' conditions open'), salesOn ? 'good' : '')}
      ${stat('TWO-STEP CODES', mfaOn ? (mfaFresh ? 'Confirmed' : 'On') : 'Not set up', mfaOn ? 'for financial changes' : 'needed for every change', mfaOn ? 'good' : 'warn')}
      ${stat('WAITING GRANTS', String(pending.length), 'cancellable until they run', pending.length ? 'warn' : '')}
    </section>
    <div class="sec-grid">
      <section class="panel" id="mfa"><div class="panel-head"><div><h3>Two-step codes</h3><span>A stolen session alone can never move money.</span></div></div><div class="panel-body">${mfaPanel}</div></section>
      <section class="panel" id="launch"><div class="panel-head"><div><h3>Real money: launch conditions</h3><span>Real money stays off until every line is ticked.</span></div></div><div class="panel-body"><ul class="fin-checklist">${checkRows}</ul>
        ${owner ? `<form method="post" action="/admin/finance/switch" data-confirm="Change the real-money switch?" class="fin-stack"><input type="hidden" name="realMoneyEnabled" value="${s.realMoneyEnabled ? '0' : '1'}"><button class="${s.realMoneyEnabled ? 'danger' : 'primary'}" type="submit"${lock}${!s.realMoneyEnabled && !ready ? ' disabled title="Every launch condition must be met first"' : ''}>${s.realMoneyEnabled ? 'Switch real money off' : 'Switch real money on'}</button></form>` : ''}</div></section>
    </div>
    <section class="panel" id="token-sales"><div class="panel-head"><div><h3>Token sales: conditions</h3><span>Buying Tokens and paid gift cards for real money. Separate from cash-prize matches and withdrawals, which stay off until the full launch conditions above are met.</span></div><span class="pill ${salesOn ? 'good' : ''}">${salesOn ? 'On' : 'Off'}</span></div><div class="panel-body">
      <ul class="fin-checklist">${salesList.map((c) => `<li class="${c.ok ? 'ok' : 'todo'}"><span aria-hidden="true">${c.ok ? '✓' : '✕'}</span>${esc(c.label)}</li>`).join('')}</ul>
      ${owner ? `
      <form method="post" action="/admin/finance/token-sales" data-confirm="${salesSwitch ? 'Stop Token sales?' : 'Start selling Tokens for real money?'}" class="fin-stack"><input type="hidden" name="tokenSalesEnabled" value="${salesSwitch ? '0' : '1'}"><button class="${salesSwitch ? 'danger' : 'primary'}" type="submit"${lock}${!salesSwitch && !salesReady && !live ? ' disabled title="Every condition must be met first"' : ''}>${salesSwitch ? 'Stop Token sales' : 'Start Token sales'}</button></form>` : ''}
    </div></section>
    ${owner ? `<section class="panel" id="pause"><div class="panel-head"><div><h3>Emergency pause</h3><span>Stops new Token sales, cash matches, withdrawal requests and payouts, and any new value staff or you fund (grants, staff budgets, gift cards, giveaways, tournament prizes) at once. Nothing is deleted: prizes and gift cards already funded are still paid, and refunds keep working. Tips and other Token moves have their own switches in Admin → Platform (maintenance).</span></div></div><div class="panel-body"><form method="post" action="/admin/finance/pause" class="fin-inline" data-confirm="${s.emergencyPause ? 'Resume real-money activity?' : 'Pause all new real-money activity now?'}" data-confirm-tone="danger"><input type="hidden" name="paused" value="${s.emergencyPause ? '0' : '1'}"><input name="reason" placeholder="Reason" minlength="5" maxlength="300" required${lock}><button class="${s.emergencyPause ? 'primary' : 'danger'}" type="submit"${lock}>${s.emergencyPause ? 'Resume' : 'Pause now'}</button></form></div></section>` : ''}
    ${owner ? `<section class="panel" id="wind-down"><div class="panel-head"><div><h3>Wind-down (shutdown mode)</h3><span>Stops everything new: Token purchases and crypto invoices, paid gift cards, every new match (create, join, Rematch/Double, offers), tournament registration and check-in, grants and staff budgets (balance adjustments still work), new gift cards and giveaways, referral rewards, Shop &amp; VIP, tips and Token requests. Keeps working: withdrawals and payouts (even with real money switched off, a country closed or the reserve short), every refund, matches and tournaments already running, appeals, gift card redemption and the gift card store. Only the emergency pause or a critical integrity issue stops withdrawals.</span></div><span class="pill ${s.windDown ? 'good' : ''}">${s.windDown ? 'On' : 'Off'}</span></div><div class="panel-body"><form method="post" action="/admin/finance/wind-down" class="fin-inline" data-confirm="${s.windDown ? 'End the wind-down and reopen new activity?' : 'Start the wind-down? Nothing new can be bought, staked or funded until it ends.'}" data-confirm-tone="danger"><input type="hidden" name="on" value="${s.windDown ? '0' : '1'}"><input name="reason" placeholder="Reason" minlength="5" maxlength="300" required${lock}><button class="${s.windDown ? 'primary' : 'danger'}" type="submit"${lock}>${s.windDown ? 'End wind-down' : 'Start wind-down'}</button></form></div></section>` : ''}
    <section class="panel" id="settings"><div class="panel-head"><div><h3>Financial settings</h3><span>Limits for withdrawals, holds, reserves and owner safety. Saved values apply to new actions.</span></div></div><div class="panel-body">${settingsForm}</div></section>
    ${positionPanel(db, owner, lock)}
    ${sandboxPanel(db, owner, lock)}
    ${providersPanel(db, owner, lock)}
    <section class="panel" id="grants"><div class="panel-head"><div><h3>Grants</h3><span>Every granted Token is backed by $1 of available business money, set aside the moment you grant. Without enough, the grant is refused. ${usd(require('./economy').position(db).available)} is available now.</span></div></div><div class="panel-body">
      ${owner ? `<form method="post" action="/admin/finance/grants" class="fin-grant" data-confirm="Make this grant? It is recorded permanently."><label class="field"><span>Player (@username)</span><input name="username" required maxlength="40"${lock}></label><label class="field"><span>What</span><select name="kind"${lock}><option value="funded_tokens">Backed Tokens</option><option value="cash">Real Money (USD)</option></select></label><label class="field"><span>Amount</span><input type="number" name="amount" min="0.01" step="0.01" required${lock}></label><label class="field fin-wide"><span>Reason</span><input name="reason" minlength="5" maxlength="500" required${lock}></label><label class="field"><span>Internal reference (optional)</span><input name="reference" maxlength="120"${lock}></label><button class="primary" type="submit"${lock}>Grant</button></form>` : ''}
      <div class="table-wrap"><table class="sec-table"><thead><tr><th>When</th><th>Player</th><th>What</th><th>Amount</th><th>Reason</th><th>By</th><th>Status</th></tr></thead><tbody>${grantRows}</tbody></table></div></div></section>
    ${cashPanels(db, user, owner, mfaFresh)}
    <section class="panel" id="payment-holds"><div class="panel-head"><div><h3>Payment holds</h3><span>A refund, chargeback or dispute puts the player on hold (no withdrawals, purchases, tips or cash matches). A refund or dispute hold ends on its own once nothing is owed for that order and no dispute is open; a chargeback hold stays until you lift it. Only the owner lifts a hold by hand, with a reason, recorded.</span></div></div>${paymentHoldsTable(db, user, { lock: mfaFresh ? '' : ' disabled' })}</section>
    ${paymentsPanels(db, user, owner, lock)}
    <div class="sec-grid">
      <section class="panel" id="pending"><div class="panel-head"><div><h3>Waiting grants</h3><span>Big paid or Real Money grants wait ${esc(s.delayHours)} hours${s.secondApproverIds.length ? ' and need an independent approval' : ''}.</span></div></div>
        ${owner ? `<form method="post" action="/admin/finance/approvers" class="fin-inline panel-body"><input name="usernames" value="${esc(s.secondApproverIds.map((uid) => '@' + (player(db, uid)?.username || uid)).join(' '))}" placeholder="Independent approvers (optional): @username" aria-label="Independent approvers"${lock}><button class="secondary small" type="submit"${lock}>Save approvers</button></form>` : ''}<div class="table-wrap"><table class="sec-table"><thead><tr><th>Grant</th><th>Amount</th><th>Runs at</th><th></th></tr></thead><tbody>${pendingRows}</tbody></table></div></section>
      <section class="panel" id="budgets"><div class="panel-head"><div><h3>Staff grant budgets</h3><span>Staff grant backed Tokens only from money you set aside for them, within their daily and 30-day limits.</span></div></div><div class="table-wrap"><table class="sec-table"><thead><tr><th>Staff</th><th>Funded, unused</th><th>Per day</th><th>Per 30 days</th><th></th></tr></thead><tbody>${budgetRows}</tbody></table></div></section>
    </div>
    ${marginsPanel(db)}
    ${taxPanel(db, owner, lock)}
    ${salesPanel(db, owner, lock)}
    ${historyPanel(db)}
  </main>` });
}

// Where the money is: settled money, what is owed to whom, the reserve, and what TokenBlox has
// earned. Player money is never shown as available.
function positionPanel(db, owner, lock) {
  const p = require('./economy').position(db);
  const label = Object.fromEntries(require('./economy').OBLIGATIONS.map(([k, , l]) => [k, l]));
  const ob = Object.entries(p.obligations).filter(([, v]) => v).map(([k, v]) => `<tr><td>${esc(label[k])}</td><td>${usd(v)}</td></tr>`).join('') || '<tr><td colspan="2" class="sec-empty">Nothing is owed.</td></tr>';
  const rev = Object.entries(p.revenue).filter(([, v]) => v).map(([k, v]) => `<tr><td>${esc(k.replace(/_/g, ' '))}</td><td>${usd(v)}</td></tr>`).join('') || '<tr><td colspan="2" class="sec-empty">No revenue yet.</td></tr>';
  const exp = Object.entries(p.expenses).filter(([, v]) => v).map(([k, v]) => `<tr><td>${esc(k.replace(/_/g, ' '))}</td><td>${usd(v)}</td></tr>`).join('') || '<tr><td colspan="2" class="sec-empty">No costs yet.</td></tr>';
  return `<section class="panel" id="position"><div class="panel-head"><div><h3>Business money and player money</h3><span>Settled money must cover everything owed × ${p.reservePercent}% plus the chargeback reserve. Only what is left is available to the business.</span></div></div><div class="panel-body">
    <div class="fin-grid" style="--cols:4"><div><b>${usd(p.settled)}</b><small>Settled money</small></div><div><b>${usd(p.clearing)}</b><small>Still clearing (not counted)</small></div><div><b>${usd(p.required)}</b><small>Required (owed × ${p.reservePercent}% + ${usd(p.chargebackReserve)} chargeback reserve)</small></div><div><b class="${p.healthy ? 'fin-ok' : 'fin-bad'}">${usd(p.available)}</b><small>${p.healthy ? 'Available business funds' : 'SHORT by ' + usd(p.shortfall) + ' — new cash commitments are paused'}${['verified', 'short'].includes(p.verified.state) ? ' (capped by verified balances)' : ' (unverified)'}</small></div></div>
    ${verifiedBlock(db, p)}
    ${reconciliationBlock(db)}
    <div class="sec-grid"><div class="table-wrap"><table class="sec-table"><thead><tr><th>Owed (player money and obligations)</th><th>USD</th></tr></thead><tbody>${ob}</tbody></table></div><div class="table-wrap"><table class="sec-table"><thead><tr><th>Earned revenue</th><th>USD</th></tr></thead><tbody>${rev}</tbody></table><table class="sec-table"><thead><tr><th>Costs</th><th>USD</th></tr></thead><tbody>${exp}</tbody></table><p><b>Estimated profit after recorded costs: ${usd(p.netEarned)}</b> · owner capital paid in: ${usd(p.ownerCapital)}</p></div></div>
    ${owner ? capitalForm(db, lock) : ''}
  </div></section>`;
}
// Checked against real balances (lib/holdings.js, finance review October 2026): each source, the
// verified total against the books, and the state.
function verifiedBlock(db, p) {
  const h = require('./holdings'), v = p.verified, want = v.configured || [];
  const rows = Object.entries(h.LABELS).map(([key, label]) => {
    const r = (v.sources || []).find((x) => x.key === key);
    const state = !want.includes(key) ? 'Not set up' : !r ? 'Not read yet' : r.ok ? 'Verified ' + t(r.at, 'datetime') : 'Unverified: ' + (r.error || 'not read');
    return `<tr><td>${esc(label)}</td><td>${esc(state)}</td><td>${r && r.ok ? usd(r.cents) : '—'}</td><td><small>${esc(r?.detail || '')}</small></td></tr>`;
  }).join('');
  const pill = v.state === 'verified' ? '<span class="pill good">Verified</span>' : v.state === 'short' ? `<span class="pill">SHORT by ${usd(v.shortfall)} — new obligations paused</span>` : '<span class="pill">UNVERIFIED — using book figures only; nothing unverified is counted</span>';
  return `<h4>Checked against real balances ${pill}</h4>${v.state === 'unverified' ? `<p class="muted">${esc(v.reason || '')}</p>` : ''}
    <div class="table-wrap"><table class="sec-table"><thead><tr><th>Source</th><th>State</th><th>USD</th><th>Detail</th></tr></thead><tbody>${rows}</tbody></table></div>
    <p>${v.cents !== null ? `Verified holdings ${usd(v.cents)}${v.clearing ? ' (after ' + usd(v.clearing) + ' credited from NOWPayments, not settled yet)' : ''}${v.partial ? ' (partial, not used)' : ''} · ` : ''}book settled money ${usd(p.settled)} · required ${usd(p.required)}${v.notWatched ? ' · <b>Not found in watched balances: ' + usd(v.notWatched) + '</b>' : ''}</p>
    <small class="muted">A reading counts only when every source that is set up was read in the last 30 minutes, and it can only lower available business funds. A shortfall pauses new obligations, never withdrawals. Extra watch-only addresses: RESERVE_USDT_ADDRESSES, RESERVE_BTC_ADDRESSES (server environment).</small>`;
}
// Who is owed what: players' claims, business earmarks and anything unattributed, against the
// obligations in the journal (lib/economy.js playerClaims; claims CSV in Analytics).
function reconciliationBlock(db) {
  const c = require('./economy').playerClaims(db);
  const ear = Object.entries(c.earmarks).filter(([, v]) => v).map(([k, v]) => `<tr><td>Earmark: ${esc(k.replace(/^reserved:/, '').replace(/_/g, ' '))}</td><td>${usd(v)}</td></tr>`).join('');
  const loose = Object.entries(c.unattributed).filter(([, v]) => v).map(([k, v]) => `<tr><td>Unattributed: ${esc(k)}</td><td class="fin-bad">${usd(v)}</td></tr>`).join('');
  return `<h4>Reconciliation</h4><div class="table-wrap"><table class="sec-table"><thead><tr><th>Owed to</th><th>USD</th></tr></thead><tbody>
    <tr><td>Players' claims (${c.rows.filter((r) => r.total).length} players)</td><td>${usd(c.playersTotal)}</td></tr>${ear}${loose}
    <tr><td><b>Obligations in the books</b></td><td><b>${usd(c.obligationsTotal)}</b></td></tr>
    <tr><td><b>Difference</b></td><td><b class="${c.difference ? 'fin-bad' : 'fin-ok'}">${usd(c.difference)}</b></td></tr></tbody></table></div>
    <a class="button secondary small" href="/admin/analytics/export.csv?type=claims&amp;range=all">Claims CSV</a>`;
}
const COLLECTION = { provider_included: 'Provider, included in price', provider_added: 'Provider, added at checkout', tokenblox_added: 'TokenBlox, added at checkout' };
// Estimated margin per package and country, real margins from settled orders, and withdrawal fees
// after the payout provider's costs. Prices are never changed here: losses are only reported.
function marginsPanel(db) {
  const econ = require('./economy'), est = econ.marginEstimates(db), act = econ.actualMargins(db);
  const pct = (part, whole) => whole ? ' (' + (Math.round(part * 1000 / whole) / 10) + '%)' : '';
  const estRows = est.rows.map((r) => `<tr class="${r.loses ? 'fin-loss' : ''}"><td>${esc(money(r.tokens))} for ${usd(r.priceCents)}</td><td>${esc(r.group)}</td><td>${usd(r.taxCents)}<small>${esc(r.taxNote)}</small></td><td>${usd(r.providerFeeCents + r.methodFeeCents + r.fxFeeCents + r.settlementFeeCents)}</td><td>${usd(r.settlementCents)}</td><td>${usd(r.backingCents)}</td><td>${usd(r.refundsCents + r.businessTaxCents)}</td><td><b>${usd(r.marginCents)}</b>${pct(r.marginCents, r.priceCents)}${r.loses ? '<small>Loses money: decide the price</small>' : ''}</td></tr>`).join('') || '<tr><td colspan="8" class="sec-empty">No packages.</td></tr>';
  const actRows = act.countries.map((c) => `<tr><td>${esc(c.country === '??' ? 'Unknown' : c.country)}</td><td>${esc(c.orders)}</td><td>${usd(c.settlementCents)}</td><td>${usd(c.backingCents)}</td><td><b>${usd(c.marginCents)}</b>${c.losses ? '<small>' + esc(c.losses) + ' order(s) lost money</small>' : ''}</td></tr>`).join('') || '<tr><td colspan="5" class="sec-empty">No settled Token sales yet.</td></tr>';
  const w = act.withdrawals;
  return `<section class="panel" id="margins"><div class="panel-head"><div><h3>Margins</h3><span>Margin = what the provider actually settles − the $1 per Token owed to players − other costs. The backing is never profit. Estimates use your entered fees and tax rules; real figures come from settled orders.</span></div><span class="pill ${est.losing.length ? 'warn' : 'good'}">${est.losing.length ? esc(est.losing.length) + ' losing' : 'No losses estimated'}</span></div>
    ${est.missing.length ? `<p class="panel-body muted"><b>Estimates are incomplete.</b> Not entered yet: ${esc(est.missing.join('; '))}.</p>` : ''}
    <div class="table-wrap"><table class="sec-table"><thead><tr><th>Package</th><th>Where</th><th>VAT / sales tax</th><th>Provider fees</th><th>Settled to TokenBlox</th><th>Backing owed</th><th>Refunds and business tax</th><th>Margin</th></tr></thead><tbody>${estRows}</tbody></table></div>
    <div class="table-wrap"><table class="sec-table"><thead><tr><th>Country (real sales)</th><th>Orders</th><th>Settled</th><th>Backing owed</th><th>Margin</th></tr></thead><tbody>${actRows}</tbody></table></div>
    <p class="panel-body muted">Withdrawals completed: ${esc(w.count)} · fees ${usd(w.feesCents)} · payout provider costs ${usd(w.providerCostsCents)} · net ${usd(w.netCents)}</p></section>`;
}
function taxPanel(db, owner, lock) {
  const rules = fa.settings(db).taxRules;
  const rows = rules.map((r) => `<tr><td>${esc(r.country)}</td><td>${esc(r.kind)}</td><td>${(r.basisPoints / 100).toFixed(2)}%</td><td>${esc(COLLECTION[r.collection] || (r.kind === 'withholding' ? 'TokenBlox (withheld)' : COLLECTION.tokenblox_added))}</td><td>${esc((r.appliesTo || []).join(', ') || 'withdrawals')}</td><td>${esc(r.source || '')}</td><td>${owner ? `<form method="post" action="/admin/finance/taxes/remove"><input type="hidden" name="country" value="${esc(r.country)}"><input type="hidden" name="kind" value="${esc(r.kind)}"><button class="danger small" type="submit"${lock}>Remove</button></form>` : ''}</td></tr>`).join('') || '<tr><td colspan="7" class="sec-empty">No tax rules. No tax is added anywhere until you enter rules your adviser confirmed. [LAWYER]</td></tr>';
  return `<section class="panel" id="taxes"><div class="panel-head"><div><h3>Taxes</h3><span>VAT, sales tax and prize withholding are kept apart from revenue and owed to the authority. TokenBlox never invents a rate. When the provider is the merchant of record, it charges and pays VAT itself: TokenBlox never adds it again and only uses the rate to estimate margins.</span></div></div>
    <div class="table-wrap"><table class="sec-table"><thead><tr><th>Country</th><th>Type</th><th>Rate</th><th>Handled by</th><th>Applies to</th><th>Source</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>
    ${owner ? `<form method="post" action="/admin/finance/taxes" class="fin-inline panel-body"><input name="country" maxlength="2" placeholder="CC" aria-label="Country code" required${lock}><select name="kind" aria-label="Type"${lock}><option value="vat">VAT</option><option value="sales">Sales tax</option><option value="withholding">Prize withholding</option></select><input type="number" name="percent" min="0.01" max="50" step="0.01" placeholder="%" aria-label="Rate" required${lock}><select name="collection" aria-label="Who handles this tax"${lock}><option value="provider_included">Included in the price, paid by the provider (merchant of record)</option><option value="provider_added">Added at checkout by the provider</option><option value="tokenblox_added">Added at checkout by TokenBlox</option></select><label class="check-inline"><input type="checkbox" name="applies_tokens" value="1"${lock}> Tokens</label><label class="check-inline"><input type="checkbox" name="applies_giftcards" value="1"${lock}> Gift cards</label><label class="check-inline"><input type="checkbox" name="applies_products" value="1"${lock}> Products</label><input name="source" placeholder="Source (adviser, date)" maxlength="200" aria-label="Source"${lock}><button class="secondary small" type="submit"${lock}>Save rule</button></form>` : ''}</section>`;
}
function salesPanel(db, owner, lock) {
  const list = require('./economy').sales(db).slice().reverse().slice(0, 40);
  const rows = list.map((o) => `<tr><td>${t(o.createdAt)}</td><td>@${esc(player(db, o.userId)?.username || '?')}${o.recipientId && o.recipientId !== o.userId ? ' → @' + esc(player(db, o.recipientId)?.username || '?') : ''}</td><td>${esc(o.name)}</td><td>${esc(money(o.priceCents))}</td><td>${o.paidBackedCents ? usd(o.paidBackedCents) + ' backed' : ''}${o.paidLegacyCents ? ' ' + esc(money(o.paidLegacyCents)) + ' legacy' : ''}${o.paidCashCents ? ' ' + usd(o.paidCashCents) + ' Real Money' : ''}${o.paidProviderCents ? ' ' + usd(o.paidProviderCents) + ' paid directly' : ''}</td><td>${usd(o.recognizedCents)}</td><td><span class="fin-status fin-status-${o.status === 'delivered' ? 'done' : o.status === 'refunded' || o.status === 'failed' ? 'failed' : 'waiting'}">${esc(o.status.replace(/_/g, ' '))}</span></td><td>${owner && o.status === 'delivered' && o.payWith !== 'provider' ? `<form class="fin-inline" method="post" action="/admin/finance/sales/${esc(o.id)}/refund" data-confirm="Refund this sale and take the item back?"><input name="reason" placeholder="Reason" minlength="5" required aria-label="Reason"${lock}><button class="danger small" type="submit"${lock}>Refund</button></form>` : ''}</td></tr>`).join('') || '<tr><td colspan="8" class="sec-empty">No sales yet.</td></tr>';
  return `<section class="panel" id="sales"><div class="panel-head"><div><h3>Sales (shop, VIP, services)</h3><span>Each sale is one order: paid once, delivered once, earned when delivered (VIP: day by day). A refund gives the payment back in the same form and reverses the revenue.</span></div></div><div class="table-wrap"><table class="sec-table"><thead><tr><th>When</th><th>Buyer</th><th>Item</th><th>Price</th><th>Paid with</th><th>Earned</th><th>Status</th><th></th></tr></thead><tbody>${rows}</tbody></table></div></section>`;
}
function historyPanel(db) {
  const ev = (db.auditLog || []).filter((e) => /^finance_(settings_updated|tax_rule|packages_updated|staff_budget|emergency|legal|second_approvers)/.test(e.action)).slice().reverse().slice(0, 40);
  const changed = (e) => { if (!e.before || !e.after || typeof e.after !== 'object') return ''; return Object.keys(e.after).filter((k) => JSON.stringify(e.before[k]) !== JSON.stringify(e.after[k])).slice(0, 8).join(', '); };
  const rows = ev.map((e) => `<tr><td>${t(e.createdAt, 'datetime')}</td><td>@${esc(player(db, e.actorUserId)?.username || '?')}</td><td>${esc(e.action.replace(/^finance_/, '').replace(/_/g, ' '))}</td><td>${esc(changed(e) || e.reason || '')}</td></tr>`).join('') || '<tr><td colspan="4" class="sec-empty">No changes yet.</td></tr>';
  return `<details class="panel" id="history"><summary class="panel-body"><b>Change history</b> (${ev.length})</summary><div class="table-wrap"><table class="sec-table"><thead><tr><th>When</th><th>Who</th><th>Change</th><th>What changed</th></tr></thead><tbody>${rows}</tbody></table></div></details>`;
}

// The owner pays business money in through a verified provider: NOWPayments (a coin with a payout wallet)
// when it is switched on, else the first other connected provider that takes any amount.
function capitalForm(db, lock) {
  const payments = require('./payments'), np = require('./nowpayments');
  const crypto = np.allowedFor(db, (db.users || []).find((u) => roles.isOwner(u)), 'capital') && np.availableCoins().length > 0;
  const other = Object.keys(payments.PROVIDERS).some((k) => k !== 'nowpayments' && payments.provider(k));
  const pick = crypto ? `<select name="provider" aria-label="Pay with" data-native>${np.availableCoins().map((c) => `<option value="nowpayments:${esc(c.id)}">${esc(c.label)} · ${esc(c.network)}</option>`).join('')}</select>` : '';
  const none = !crypto && !other;
  return `<form method="post" action="/admin/finance/capital" class="fin-inline" data-confirm="Pay this business money in through the payment provider?"><input type="number" name="amount" min="1" step="0.01" placeholder="$ amount" aria-label="Business deposit" required${lock}>${pick}<button class="secondary small" type="submit"${lock}${none ? ' disabled title="No payment provider is connected"' : ''}>Pay business money in</button><small>Business money only counts once the payment provider confirms it${crypto ? ', and a NOWPayments deposit only once it settles (NOWPayments below)' : ''}.</small></form>`;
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
  const wRows = ws.map((w) => `<tr><td>${t(w.createdAt)}</td><td>@${esc(player(db, w.userId)?.username || '?')}</td><td>${usd(w.amountCents)}${w.finalSettlement ? '<small>Final settlement by the owner (' + ({ suspended: 'suspended account', restricted: 'restricted account', country: 'withdrawals not allowed in the player\'s country' }[w.finalSettlement.ground] || 'blocked account') + ')</small>' : ''}</td><td><span class="fin-status fin-status-${['completed'].includes(w.status) ? 'done' : ['rejected', 'failed', 'canceled'].includes(w.status) ? 'failed' : 'waiting'}">${esc(w.status.replace(/_/g, ' '))}</span>${w.payoutRef ? `<small>${esc(w.payoutRef)}</small>` : ''}${w.status === 'approved' && cash.payoutBlocker(db, w) ? `<small>Payout blocked: ${esc(cash.payoutBlocker(db, w))}</small>` : ''}</td><td>${canReview ? (['requested', 'pending_review', 'on_hold'].includes(w.status) ? ['approve', 'hold', 'reject'] : w.status === 'approved' ? ['hold', 'reject'] : []).map((d) => `<form class="fin-inline" method="post" action="/admin/finance/withdrawals/${esc(w.id)}/${d}"><input name="reason" placeholder="Reason" minlength="5" maxlength="300" required aria-label="Reason"${off}><button class="${d === 'reject' ? 'danger' : d === 'approve' ? 'primary' : 'secondary'} small" type="submit"${off}>${d[0].toUpperCase() + d.slice(1)}</button></form>`).join('') : ''}</td></tr>`).join('') || '<tr><td colspan="5" class="sec-empty">No withdrawals yet.</td></tr>';
  const hRows = holds.map((h) => `<tr><td>@${esc(player(db, h.userId)?.username || '?')}</td><td>${usd(h.amountCents)}</td><td>${esc(h.reason)}</td><td>${canRisk ? `<form class="fin-inline" method="post" action="/admin/finance/holds/${esc(h.id)}/clear"><input name="reason" placeholder="What you checked" minlength="5" required aria-label="Reason"${off}><button class="secondary small" type="submit"${off}>Clear review</button></form>` : ''}</td></tr>`).join('') || '<tr><td colspan="4" class="sec-empty">No winnings under review.</td></tr>';
  return `<section class="admin-command-stats sec-stats" id="reserves">
      ${stat('SETTLED MONEY', usd(r.assets), usd(r.clearing) + ' more still clearing (not counted)')}
      ${stat('OWED TO PLAYERS', usd(r.liabilities), 'Real Money, purchased Tokens, escrow, payouts', r.liabilities ? 'warn' : '')}
      ${stat('RESERVES NEEDED', usd(r.needed), 'owed × reserve % + chargeback reserve')}
      ${stat('COVERAGE', r.coverage === null ? '—' : Math.floor(r.coverage * 100) + '%', r.healthy ? 'healthy' : 'SHORT by ' + usd(r.shortfall), r.healthy ? 'good' : 'bad')}
    </section>
    ${nowpaymentsPanel(db, owner, off)}
    ${plisioHistoryPanel(db, owner, off)}
    ${payoutsPanel(db, owner, off)}
    ${btcPayoutsPanel(db, owner, off)}
    ${autoPayoutsPanel(db, user, owner, off)}
    <section class="panel" id="withdrawals"><div class="panel-head"><div><h3>Withdrawals</h3><span>Review can approve, hold or reject. Only the payout provider's confirmation marks a payout as paid.</span></div></div>
      <div class="table-wrap"><table class="sec-table"><thead><tr><th>Requested</th><th>Player</th><th>Amount</th><th>Status</th><th></th></tr></thead><tbody>${wRows}</tbody></table></div>
      <div class="panel-head"><div><h3>Winnings under review</h3><span>Cash prizes from unusual matches stay on hold until someone checks them.</span></div></div>
      <div class="table-wrap"><table class="sec-table"><thead><tr><th>Player</th><th>Amount</th><th>Why</th><th></th></tr></thead><tbody>${hRows}</tbody></table></div></section>`;
}

// Automatic payouts (PROTOTYPE: test networks and sandbox money only; lib/autoPayout.js). Shown once
// AUTO_PAYOUTS is set or a withdrawal went through it. STOP needs no code (stopping is always safe);
// everything else is the owner's, with a fresh two-step code (the routes) and, for approving or
// cancelling a payout, the payout signer's own approval code.
function autoPayoutsPanel(db, user, owner, off) {
  const ap = require('./autoPayout'), btc = require('./btc');
  const c = ap.config(), problem = ap.setupProblem(c);
  const all = (db.finance?.withdrawals || []).filter((w) => w.autoPayout);
  if (!c.requested && !all.length) return '';
  const st = ap.settings(db), stat = db.finance?.autoPayoutStatus || {}, h = stat.health || {};
  const canStop = owner || roles.can(db, user, 'finance_withdrawal_review');
  const net = ap.NETWORKS[c.network];
  const tx = (chain, id) => { const ex = net?.[chain]?.explorer; const short = esc(String(id).slice(0, 10) + '…' + String(id).slice(-6)); return ex ? `<a href="${esc(ex + id)}" target="_blank" rel="noopener noreferrer"><code>${short}</code></a>` : `<code>${short}</code>`; };
  const bal = stat.balances || {};
  const wallet = (k) => {
    const b = bal[k]; if (!b) return '<span class="muted">not read yet</span>';
    if (b.error) return '<span class="muted">could not be read: ' + esc(b.error) + '</span>';
    return k === 'eth' ? `<code>${esc(shortAddress(b.address))}</code> · ${esc((Number(BigInt(b.usdtUnits) / 10000n) / 100).toFixed(2))} test USDT · ${esc((Number(BigInt(b.wei) / 10n ** 12n) / 1e6).toFixed(4))} test ETH for fees` : `<code>${esc(shortAddress(b.address))}</code> · ${esc(btc.btcText(b.sats))} test BTC${b.unconfirmedSats ? ' (+' + esc(btc.btcText(b.unconfirmedSats)) + ' unconfirmed)' : ''}`;
  };
  const today = ap.autoTotals(db, null, Date.now()).site;
  const L = ap.LIMITS;
  const switchText = problem ? 'Not set up: ' + problem : st.tripped ? 'STOPPED BY ITSELF ' + t(st.tripped.at) + ': ' + st.tripped.reason : st.enabled ? 'ON since ' + t(st.enabledAt) : 'OFF' + (st.stopReason ? ' (' + st.stopReason + ', ' + t(st.stoppedAt) + ')' : '');
  const rows = [
    ['Mode', esc(net ? net.label + ' · sandbox money only. Mainnet is refused by this build.' : 'not set up')],
    ['Automatic payouts', esc(switchText)],
    ['Payout signer', esc(h.ok ? (h.stopped ? 'running, STOPPED (' + (h.stopped.reason || '') + ')' : 'running') + (h.anomalies ? ', ' + h.anomalies + ' anomaly report(s)' : '') + (h.sanctions ? ', sanctions list: ' + h.sanctions : '') : 'not reachable' + (h.error ? ' (' + h.error + ')' : '')) + (stat.healthAt ? ' · checked ' + t(stat.healthAt) : '')],
    ...(c.eth ? [['USDT payout wallet', wallet('eth')]] : []),
    ...(c.btc ? [['Bitcoin payout wallet', wallet('btc')]] : []),
    ['Automatic payouts in 24 h', esc(usd(today) + ' of ' + usd(L.siteDayCents))],
    ['Limits (testing phase)', esc('automatic up to ' + usd(L.autoTxCents) + '; never automatic above ' + usd(L.maxTxCents) + '; ' + usd(L.playerDayCents) + ' per player and ' + usd(L.siteDayCents) + ' across TokenBlox in 24 hours; address unchanged for 24 hours and paid before; wallets up to ' + usd(L.walletMaxCents) + '.')],
    ['Sanctions list', esc(require('./sanctions').status() ? 'downloaded ' + require('./sanctions').status().fetchedAt + ' (' + require('./sanctions').status().count + ' addresses)' : 'not downloaded yet')]
  ];
  const stopForm = canStop ? `<form class="fin-inline" method="post" action="/admin/finance/auto-payouts/stop" data-confirm="Stop automatic payouts now? Nothing new is signed; payouts already sent are still checked." data-confirm-tone="danger"><input name="reason" placeholder="Why (optional)" maxlength="200" aria-label="Why"><button class="danger small" type="submit">STOP automatic payouts</button></form>` : '';
  const onForm = owner && !problem ? `<form class="fin-inline" method="post" action="/admin/finance/auto-payouts/start" data-confirm="Turn automatic payouts on? Withdrawals that pass every check are then sent without anyone looking."><input name="reason" placeholder="Why" minlength="10" maxlength="300" required aria-label="Reason"${off}><input name="signerCode" placeholder="Signer code (if the signer is stopped)" inputmode="numeric" pattern="[0-9]{6}" autocomplete="one-time-code" aria-label="Payout signer approval code"${off}><button class="primary small" type="submit"${off}>Turn on</button></form>` : '';
  const owed = (w) => '@' + esc(player(db, w.userId)?.username || '?');
  const queued = all.filter((w) => w.status === 'approved' && ['review', 'waiting', 'blocked', 'approved'].includes(w.autoPayout.state));
  const qRows = queued.map((w) => {
    const a = w.autoPayout;
    const why = [...(a.reasons || []), a.why].filter(Boolean).map((x) => '<li>' + esc(x) + '</li>').join('');
    const approveForm = owner && a.state !== 'blocked' && a.state !== 'approved' ? `<form class="fin-inline" method="post" action="/admin/finance/auto-payouts/${esc(w.id)}/approve" data-confirm="Send ${esc(usd(w.payoutCents))} to ${owed(w)} automatically? The signer checks it again; it stays within the daily limits."><input name="signerCode" placeholder="Signer approval code" inputmode="numeric" pattern="[0-9]{6}" required autocomplete="one-time-code" aria-label="Payout signer approval code"${off}><input name="reason" placeholder="What you checked" minlength="10" maxlength="300" required aria-label="What you checked"${off}><button class="primary small" type="submit"${off}>Approve and send</button></form>` : '';
    return `<tr><td>${t(w.createdAt)}</td><td>${owed(w)}</td><td>${esc(usd(w.amountCents))}<small>pays ${esc(usd(w.payoutCents))} · ${esc(ap.CHAINS[a.chain]?.label || '')}</small></td><td>${esc({ review: 'waits for your decision', waiting: 'waiting', blocked: 'not automatic', approved: 'approved, waiting' }[a.state])}${why ? '<ul class="fin-reasons">' + why + '</ul>' : ''}</td><td>${approveForm}<small>Or pay it by hand in the payouts panel above, or reject it in Withdrawals.</small></td></tr>`;
  }).join('');
  const flying = all.filter((w) => ['approved', 'processing'].includes(w.status) && ['signing', 'sent', 'voided', 'reverted'].includes(w.autoPayout.state));
  const fRows = flying.map((w) => {
    const a = w.autoPayout, v = a.verification || {};
    const txs = (a.attempts || []).map((x) => esc(x.kind) + ' ' + tx(a.chain, x.txid)).join('<br>');
    const cancelForm = owner && a.state === 'sent' && !(a.attempts || []).some((x) => x.kind === 'cancel') ? `<form class="fin-inline" method="post" action="/admin/finance/auto-payouts/${esc(w.id)}/cancel" data-confirm="Cancel this payout on the chain? A transaction using the same ${a.chain === 'eth' ? 'nonce' : 'coins'} is sent back to the payout wallet. If the payout is confirmed first, it stays paid." data-confirm-tone="danger"><input name="signerCode" placeholder="Signer approval code" inputmode="numeric" pattern="[0-9]{6}" required autocomplete="one-time-code" aria-label="Payout signer approval code"${off}><input name="reason" placeholder="Why" minlength="10" maxlength="300" required aria-label="Why"${off}><button class="danger small" type="submit"${off}>Cancel on chain</button></form>` : '';
    const returnForm = owner && ['voided', 'reverted'].includes(a.state) ? `<form class="fin-inline" method="post" action="/admin/finance/auto-payouts/${esc(w.id)}/return" data-confirm="Return ${esc(usd(w.amountCents))} to ${owed(w)}? The chain shows this payout can no longer pay." data-confirm-tone="danger"><input name="reason" placeholder="What you checked" minlength="10" maxlength="300" required aria-label="What you checked"${off}><button class="danger small" type="submit"${off}${a.signerState === a.state ? '' : ' disabled title="Waiting for the signer to confirm the outcome"'}>Return money to player</button></form>` : '';
    const stateText = { signing: 'being signed', sent: a.everBroadcast ? 'sent: ' + (v.reason || 'waiting for confirmations') : 'signed, not broadcast yet' + (a.broadcastError ? ' (' + a.broadcastError + ')' : ''), voided: 'cancelled on chain: nothing paid', reverted: 'failed on chain: nothing paid' }[a.state];
    return `<tr><td>${t(a.startedAt || w.createdAt)}</td><td>${owed(w)}</td><td>${esc(usd(w.payoutCents))}${a.chain === 'btc' && a.sats ? '<small>' + esc(btc.btcText(a.sats)) + ' BTC</small>' : ''}<small>to <code>${esc(shortAddress(a.address || ''))}</code></small></td><td>${esc(stateText || a.state)}${txs ? '<br><small>' + txs + '</small>' : ''}</td><td>${cancelForm}${returnForm}</td></tr>`;
  }).join('');
  const done = all.filter((w) => w.autoPayout.state === 'paid' || w.autoPayout.state === 'returned').slice(-8).reverse();
  const dRows = done.map((w) => `<tr><td>${t(w.autoPayout.paidAt || w.autoPayout.returnedAt || w.createdAt)}</td><td>${owed(w)}</td><td>${esc(usd(w.payoutCents))}</td><td>${w.autoPayout.state === 'paid' ? 'paid ' + tx(w.autoPayout.chain, w.autoPayout.txid) + '<small>network fee ' + esc(usd(w.autoPayout.networkFeeCents)) + ' (TokenBlox)</small>' : 'returned to the player'}</td></tr>`).join('');
  return `<section class="panel" id="auto-payouts"><div class="panel-head"><div><h3>Automatic payouts <small class="muted">(test networks)</small></h3><span>Approved USDT and Bitcoin withdrawals that pass every check are sent by the payout signer, a separate service that holds the payout wallets' keys. This page never sees a key. A payout counts as paid only after the website's own nodes see it confirmed (12 for USDT, 3 for Bitcoin). Everything else waits for you; manual payouts stay available.</span></div><div>${stopForm}${onForm}</div></div>
      <div class="table-wrap"><table class="sec-table"><tbody>${rows.map(([a, b]) => `<tr><th>${esc(a)}</th><td>${b}</td></tr>`).join('')}</tbody></table></div>
      ${qRows ? `<div class="panel-head"><div><h3>Waiting</h3><span>Approving needs your website code and the approval code from the payout signer's own authenticator entry. The signer checks everything again.</span></div></div><div class="table-wrap"><table class="sec-table"><thead><tr><th>Requested</th><th>Player</th><th>Amount</th><th>Why</th><th></th></tr></thead><tbody>${qRows}</tbody></table></div>` : ''}
      ${fRows ? `<div class="panel-head"><div><h3>Under way</h3><span>Fee bumps happen on their own (same nonce or coins, so only one can be confirmed). A cancellation uses the same nonce or coins to send nothing to the player.</span></div></div><div class="table-wrap"><table class="sec-table"><thead><tr><th>Started</th><th>Player</th><th>Payout</th><th>State</th><th></th></tr></thead><tbody>${fRows}</tbody></table></div>` : ''}
      ${dRows ? `<div class="panel-head"><div><h3>Recent</h3></div></div><div class="table-wrap"><table class="sec-table"><thead><tr><th>When</th><th>Player</th><th>Payout</th><th>Result</th></tr></thead><tbody>${dRows}</tbody></table></div>` : ''}
    </section>`;
}

// Manual USDT payouts (owner decision, October 2026; lib/cash.js startManualPayout and
// confirmManualPayout). Approved withdrawals wait here for the owner; a started one can no longer
// be cancelled by the player and is completed only once its transaction checks out on Ethereum
// (ETH_RPC_URL + PAYOUT_FROM_ADDRESS); "not sent" refunds only with a proven cancellation. Shown while manual
// payouts are on or any manual payout is still open.
// The full payout address (with Copy) is for the owner, who sends the payouts; other finance staff
// see its start and end only (privacy review, October 2026).
const shortAddress = (to) => to.slice(0, 6) + '…' + to.slice(-4);
function payoutAddress(to, owner) {
  return owner ? `<code class="fin-address">${esc(to)}</code> <button type="button" class="secondary small" data-copy="${esc(to)}">Copy</button>` : `<code class="fin-address" title="Only the owner sees the full address">${esc(shortAddress(to))}</code>`;
}
function payoutsPanel(db, owner, off) {
  const cash = require('./cash'), usdtCheck = require('./usdtCheck');
  const wanted = /^(1|true|yes)$/i.test(String(process.env.PAYOUTS_MANUAL_USDT || '').trim()), ready = usdtCheck.ready(), on = cash.PAYOUTS.manual_usdt.enabled();
  // Bitcoin withdrawals have their own panel (btcPayoutsPanel).
  const list = (db.finance?.withdrawals || []).filter((w) => !w.btc && w.manualPayout?.asset !== 'BTC' && ((w.status === 'approved' && on) || (w.status === 'processing' && w.manualPayout)));
  if (!wanted && !list.length) return '';
  const act = owner && ready ? off : ' disabled';
  const address = (w) => w.manualPayout?.address || (player(db, w.userId)?.payoutDestinations || []).find((d) => d.id === w.destinationId && !d.removedAt)?.account || '';
  const txLink = (h) => `<a href="https://etherscan.io/tx/${esc(h)}" target="_blank" rel="noopener noreferrer"><code>${esc(h.slice(0, 10) + '…' + h.slice(-6))}</code></a>`;
  const rows = list.map((w) => {
    const to = address(w), send = (w.payoutCents / 100).toFixed(2), mp = w.manualPayout || {}, claim = mp.claim, v = mp.verification, ns = mp.notSent && !mp.notSent.refundedAt ? mp.notSent : null;
    const where = to ? payoutAddress(to, owner) : '<span class="muted">No address on file</span>';
    // Nothing may be sent until the payout check has stored the payout wallet's nonce.
    const preparing = w.status === 'processing' && !(Number.isInteger(mp.startNonce) && mp.phase !== 'preparing');
    const sendWith = preparing || w.status === 'approved' ? '' : `<small class="fin-ok">Send exactly ${esc(send)} USDT from the payout wallet with nonce <b>${esc(String(mp.startNonce))}</b>, one payout at a time.</small>`;
    const recordForm = sendWith + `<form class="fin-inline" method="post" action="/admin/finance/payouts/${esc(w.id)}/confirm" data-confirm="Record that ${esc(send)} USDT was sent on Ethereum from the payout wallet to ${esc(owner ? to : shortAddress(to))}?"><input name="txHash" placeholder="Transaction hash 0x…" pattern="0x[0-9a-fA-F]{64}" required aria-label="Transaction hash"${act}><input name="amountUsdt" value="${esc(send)}" inputmode="decimal" required aria-label="USDT sent"${act}><input name="networkFee" placeholder="Network fee $" inputmode="decimal" required aria-label="Network fee in dollars"${act}><input name="nonce" placeholder="Nonce (optional)" inputmode="numeric" pattern="[0-9]{1,9}" aria-label="Transaction nonce"${act}><button class="primary small" type="submit"${act}>${claim ? 'Record a different transaction' : 'Record transaction'}</button></form>`;
    // "Not sent" needs a cancellation: 0 ETH from the payout wallet to itself with a nonce that
    // covers every payout attempt. Without it the money stays held (owner review after 24 hours).
    const need = cash.requiredCancelNonce(w);
    const needText = need === null ? 'the nonce is shown here after the next payout check' : 'nonce ' + need + ' or higher';
    const notSent = claim ? '' : `<form class="fin-inline" method="post" action="/admin/finance/payouts/${esc(w.id)}/fail" data-confirm="Record that nothing was sent? The money stays held until a cancellation transaction (0 ETH from the payout wallet to itself, ${esc(needText)}) is final on Ethereum and nothing reached the player. There is no other way to return it." data-confirm-tone="danger"><input name="reason" placeholder="Why nothing was sent" minlength="10" required aria-label="Reason" value="${esc(ns?.why || '')}"${act}><input name="cancelTxHash" placeholder="Cancellation hash 0x… (${esc(needText)})" pattern="0x[0-9a-fA-F]{64}" aria-label="Cancellation transaction hash" value="${esc(ns?.cancelTxHash || '')}"${act}><button class="danger small" type="submit"${act}>${ns ? 'Update "Not sent"' : 'Not sent'}</button></form>`;
    const blockedWhy = w.status === 'approved' ? cash.payoutBlocker(db, w) : '';
    const actions = w.status === 'approved'
      ? (blockedWhy ? `<small>Blocked: ${esc(blockedWhy)}</small>` : `<form class="fin-inline" method="post" action="/admin/finance/payouts/${esc(w.id)}/start" data-confirm="Start this payout? The player can no longer cancel it. Then send exactly ${esc(send)} USDT on Ethereum (ERC-20) from the payout wallet."><button class="primary small" type="submit"${act}>Start payout</button></form>`)
      : (preparing ? '' : recordForm) + notSent;
    const NS = { checking: 'not sent: checking', waiting: 'not sent: confirming the cancellation', needs_proof: 'not sent: held (no proven cancellation)', blocked: 'not sent: stopped (USDT went out)', error: 'not sent: Ethereum check failed' };
    const state = w.status === 'approved' ? 'to send' : preparing ? 'preparing: do not send yet' : claim ? 'checking on Ethereum' : ns ? NS[ns.state] || 'not sent' : v?.state === 'rejected' ? 'transaction rejected' : 'sending';
    const attempts = (mp.attempts || []).length ? `<small>Attempts: ${(mp.attempts || []).map((a) => txLink(a.txHash) + ' ' + esc((a.nonce ?? a.declaredNonce) === null || (a.nonce ?? a.declaredNonce) === undefined ? 'nonce ?' : 'nonce ' + (a.nonce ?? a.declaredNonce)) + ' · ' + esc(a.status)).join('; ')}</small>` : '';
    const note = (preparing ? `<small>${esc(mp.prepareProblem || 'Reading the payout wallet\'s nonce from Ethereum (every minute). Do not send anything yet.')}</small>` : '') + (claim ? `<small>${txLink(claim.txHash)} · ${esc(v?.reason || 'Waiting for the payout check.')}</small>` : ns ? `<small>${esc(ns.reason || '')}${ns.cancelTxHash ? '' : ' Required cancellation: ' + esc(needText) + '.'}</small>` : v?.state === 'rejected' ? `<small>${esc(v.reason)}</small>` : '') + attempts;
    const bad = (v?.state === 'rejected' && !claim && !ns) || ['blocked', 'needs_proof', 'error'].includes(ns?.state);
    return `<tr><td>${t(w.createdAt)}</td><td>@${esc(player(db, w.userId)?.username || '?')}</td><td>${usd(w.amountCents)}<small>fee ${usd(Number(w.tokenbloxFeeCents || 0) + Number(w.withholdingCents || 0))}</small></td><td><b>${esc(send)} USDT</b><small>Ethereum (ERC-20)</small></td><td>${where}</td><td><span class="fin-status ${bad ? 'fin-status-failed' : 'fin-status-waiting'}">${esc(state)}</span>${note}</td><td>${actions}</td></tr>`;
  }).join('') || '<tr><td colspan="7" class="sec-empty">No payouts waiting.</td></tr>';
  const how = !ready ? 'Manual payouts are blocked until on-chain verification is set up: ' + usdtCheck.setupProblem() + ' Nothing can be started, recorded as paid or refunded as "not sent" until then.'
    : !on ? 'Manual payouts are switched off (PAYOUTS_MANUAL_USDT). Finish the ones still open.'
      : 'Paid by you by hand, from the payout wallet (PAYOUT_FROM_ADDRESS). Start a payout, send exactly the USDT amount shown on Ethereum (ERC-20) to the address shown, then record the transaction. Only the owner can do this, with a two-step code. A transaction hash alone is not proof: the payout counts as paid only once the payout check reads it from Ethereum (successful, the USDT contract, from the payout wallet to the player\'s address, the exact amount, sent after the request, ' + usdtCheck.minConfirmations() + ' confirmations). "Not sent" never refunds on "not found" alone: send a cancellation (0 ETH from the payout wallet to itself, with the nonce shown) and record its hash; the player is refunded once it is final (' + usdtCheck.minConfirmations() + ' confirmations), every Ethereum node agrees, nothing reached the player and ' + Math.round(cash.notSentWaitMs() / 60000) + ' minutes have passed. Without a proven cancellation the money stays held. Only one manual payout can be open at a time; after Start payout, wait until the payout shows the nonce to send with.';
  return `<section class="panel" id="payouts"><div class="panel-head"><div><h3>Payouts to send (USDT, ERC-20)</h3><span>${esc(how)}</span></div></div>
      <div class="table-wrap"><table class="sec-table"><thead><tr><th>Requested</th><th>Player</th><th>Withdrawal</th><th>Send</th><th>To</th><th>Status</th><th></th></tr></thead><tbody>${rows}</tbody></table></div></section>`;
}

// Manual BTC payouts (owner decision, October 2026; lib/btcPayout.js). Approved Bitcoin withdrawals
// wait here; a started one is paid only once both Bitcoin APIs confirm the transaction. "Not sent"
// is never refunded automatically: with fresh evidence that nothing can still be paid, only the
// owner can return the money (lib/btcPayout.js refundNotSent). Shown while Bitcoin payouts are on
// or any Bitcoin payout is open.
function btcPayoutsPanel(db, owner, off) {
  const btc = require('./btc'), btcCheck = require('./btcCheck');
  const wanted = /^(1|true|yes)$/i.test(String(process.env.PAYOUTS_MANUAL_BTC || '').trim()), ready = btcCheck.configured(), on = btcCheck.enabled();
  const list = (db.finance?.withdrawals || []).filter((w) => (w.status === 'approved' && w.btc && on) || (w.status === 'processing' && w.manualPayout?.asset === 'BTC'));
  if (!wanted && !list.length) return '';
  const act = owner && ready ? off : ' disabled';
  const address = (w) => w.manualPayout?.address || (player(db, w.userId)?.payoutDestinations || []).find((d) => d.id === w.destinationId && !d.removedAt)?.account || '';
  const txLink = (h) => `<a href="https://mempool.space/tx/${esc(h)}" target="_blank" rel="noopener noreferrer"><code>${esc(h.slice(0, 10) + '…' + h.slice(-6))}</code></a>`;
  const price = (c) => '$' + (Number(c) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const rows = list.map((w) => {
    const to = address(w), mp = w.manualPayout || {}, claim = mp.claim, v = mp.verification, ns = mp.notSent && !mp.notSent.refundedAt ? mp.notSent : null;
    const preparing = w.status === 'processing' && mp.phase !== 'send';
    const lockOk = w.btc && Date.parse(w.btc.lockedUntil) > Date.now();
    const amount = w.status === 'approved' ? (lockOk ? `<b>${esc(btc.btcText(w.btc.sats))} BTC</b><small>at ${esc(price(w.btc.usdPerBtcCents))}, held until ${t(w.btc.lockedUntil)}</small>` : !Number.isSafeInteger(w.btc.sats) ? '<b>Priced when started</b><small>final settlement: no price was held</small>' : `<b>≈ ${esc(btc.btcText(w.btc.sats))} BTC</b><small>price hold ended: priced again when started</small>`) : preparing ? '<b>Being priced</b><small>do not send yet</small>' : `<b>${esc(btc.btcText(mp.sats))} BTC</b><small>${esc(String(mp.sats))} sats at ${esc(price(mp.usdPerBtcCents))}${mp.rateFrom === 'repriced' ? ' (priced again)' : ''}</small>`;
    const where = to ? payoutAddress(to, owner) : '<span class="muted">No address on file</span>';
    const sendWith = preparing || w.status === 'approved' ? '' : `<small class="fin-ok">Send exactly ${esc(btc.btcText(mp.sats))} BTC (${esc(String(mp.sats))} sats) on the Bitcoin network from the payout wallet, as one transaction with no other recipients. TokenBlox pays the network fee.</small><button type="button" class="secondary small" data-copy="${esc(btc.btcText(mp.sats))}">Copy amount</button>`;
    const recordForm = sendWith + `<form class="fin-inline" method="post" action="/admin/finance/btc-payouts/${esc(w.id)}/confirm" data-confirm="Record that ${esc(btc.btcText(mp.sats || 0))} BTC was sent on Bitcoin from the payout wallet to ${esc(owner ? to : shortAddress(to))}?"><input name="txid" placeholder="Transaction id (64 characters)" pattern="[0-9a-fA-F]{64}" required aria-label="Bitcoin transaction id"${act}><button class="primary small" type="submit"${act}>${claim ? 'Record a different transaction' : 'Record transaction'}</button></form>`;
    const notSent = claim ? '' : `<form class="fin-inline" method="post" action="/admin/finance/btc-payouts/${esc(w.id)}/fail" data-confirm="Record that nothing was sent? The money stays held. Nothing is returned automatically: once every coin the payout wallet holds has been spent with ${btcCheck.minConfirmations()} confirmations (send everything in the payout wallet to its own address) and nothing reached the player, the payout waits for your decision." data-confirm-tone="danger"><input name="reason" placeholder="Why nothing was sent" minlength="10" required aria-label="Reason" value="${esc(ns?.why || '')}"${act}><button class="danger small" type="submit"${act}>${ns ? 'Update "Not sent"' : 'Not sent'}</button></form>`;
    // The owner's decision on a "not sent" payout (never automatic): only with fresh evidence, after
    // the waiting time, for the evidence shown here, with the exact sentence and a reason.
    const btcPayout = require('./btcPayout');
    const earliest = ns ? Date.parse(ns.at) + btcPayout.REVIEW_MIN_MS : 0;
    const fresh = ns?.lastProvenAt && Date.now() - Date.parse(ns.lastProvenAt) <= btcPayout.REVIEW_FRESH_MS;
    const decide = ns?.state !== 'review' ? '' : `<div class="fin-inline"><small>Nothing is returned automatically. Before returning the money, check the payout wallet's full history in Phantom (every address and account) and the player's address on a block explorer. If the payout did go out, record its transaction instead. ${ns.checkError ? 'The last Bitcoin check failed (' + esc(ns.checkError) + '). Waiting for a fresh Bitcoin check (every minute) to succeed.' : Date.now() < earliest ? 'Possible from ' + t(new Date(earliest).toISOString()) + '.' : fresh ? 'Last check ' + t(ns.lastProvenAt) + '.' : 'Waiting for a fresh Bitcoin check (every minute).'}</small>
      <form class="fin-inline" method="post" action="/admin/finance/btc-payouts/${esc(w.id)}/refund" data-confirm="Return ${esc(usd(w.amountCents))} to @${esc(player(db, w.userId)?.username || '?')}? If any Bitcoin was sent for this payout, the player is paid twice." data-confirm-tone="danger"><input type="hidden" name="evidence" value="${esc(ns.provenKey || '')}"><input name="sentence" placeholder="Type: ${esc(btcPayout.refundSentence(w))}" required aria-label="Type the sentence: ${esc(btcPayout.refundSentence(w))}" autocomplete="off"${act}><input name="reason" placeholder="What you checked" minlength="20" maxlength="500" required aria-label="What you checked"${act}><button class="danger small" type="submit"${act}${Date.now() < earliest || !fresh || ns.checkError ? ' disabled' : ''}>Return money to player</button></form></div>`;
    const blockedWhy = w.status === 'approved' ? require('./cash').payoutBlocker(db, w) : '';
    const actions = w.status === 'approved'
      ? (blockedWhy ? `<small>Blocked: ${esc(blockedWhy)}</small>` : `<form class="fin-inline" method="post" action="/admin/finance/btc-payouts/${esc(w.id)}/start" data-confirm="Start this payout? The player can no longer cancel it. Then send exactly the BTC amount shown from the payout wallet."><button class="primary small" type="submit"${act}>Start payout</button></form>`)
      : (preparing ? '' : recordForm) + notSent + decide;
    const NS = { checking: 'not sent: checking', waiting: 'not sent: confirming', review: 'not sent: held, waiting for your decision', needs_proof: 'not sent: held (wallet coins not yet spent)', unprovable: 'not sent: held (cannot be proven)', blocked: 'not sent: stopped (Bitcoin went out, or it cannot be ruled out)', error: 'not sent: Bitcoin check failed' };
    const state = w.status === 'approved' ? 'to send' : preparing ? 'pricing: do not send yet' : claim ? 'checking on Bitcoin' : ns ? NS[ns.state] || 'not sent' : v?.state === 'rejected' ? 'transaction rejected' : 'sending';
    const attempts = (mp.attempts || []).length ? `<small>Attempts: ${(mp.attempts || []).map((a) => txLink(a.txHash) + ' · ' + esc(a.status)).join('; ')}</small>` : '';
    const note = (preparing ? `<small>${esc(mp.prepareProblem || 'Reading the Bitcoin price from every source (every minute).')}</small>` : '') + (claim ? `<small>${txLink(claim.txHash)} · ${esc(v?.reason || 'Waiting for the payout check.')}</small>` : ns ? `<small>${esc(ns.reason || '')}</small>` : v?.state === 'rejected' ? `<small>${esc(v.reason)}</small>` : '') + attempts;
    const bad = (v?.state === 'rejected' && !claim && !ns) || ['blocked', 'needs_proof', 'unprovable', 'error', 'review'].includes(ns?.state);
    return `<tr><td>${t(w.createdAt)}</td><td>@${esc(player(db, w.userId)?.username || '?')}</td><td>${usd(w.amountCents)}<small>fee ${usd(Number(w.tokenbloxFeeCents || 0) + Number(w.withholdingCents || 0))} · pays ${usd(w.payoutCents)}</small></td><td>${amount}<small>Bitcoin network</small></td><td>${where}</td><td><span class="fin-status ${bad ? 'fin-status-failed' : 'fin-status-waiting'}">${esc(state)}</span>${note}</td><td>${actions}</td></tr>`;
  }).join('') || '<tr><td colspan="7" class="sec-empty">No Bitcoin payouts waiting.</td></tr>';
  const p = btcCheck.price();
  const how = !ready ? 'Bitcoin payouts are blocked until on-chain verification is set up: ' + btcCheck.setupProblem() + ' Nothing can be started, recorded as paid or refunded as "not sent" until then.'
    : !on ? 'Bitcoin payouts are switched off (PAYOUTS_MANUAL_BTC). Finish the ones still open.'
      : 'Paid by you by hand from the payout wallet (PAYOUT_BTC_FROM_ADDRESSES). Start a payout, send exactly the BTC shown to the address shown, then record the transaction id. It counts as paid only once both Bitcoin APIs show it with ' + btcCheck.minConfirmations() + ' confirmations, from the payout wallet, paying exactly that amount to the player and nothing else except your change. A slow or missing transaction is never refunded, and "Not sent" is never refunded automatically: once every coin the payout wallet held is spent with ' + btcCheck.minConfirmations() + ' confirmations (send everything to the wallet\'s own address) and nothing reached the player, checked twice, the money stays held until you decide; you can return it at the earliest ' + Math.round(require('./btcPayout').REVIEW_MIN_MS / 3600000) + ' hours after "Not sent". One Bitcoin payout at a time.' + (p ? ' Current price: ' + price(p.usdPerBtcCents) + ' (' + p.sources.map((x) => x.name).join(', ') + ').' : ' Price: not available right now.');
  return `<section class="panel" id="btc-payouts"><div class="panel-head"><div><h3>Payouts to send (Bitcoin)</h3><span>${esc(how)}</span></div></div>
      <div class="table-wrap"><table class="sec-table"><thead><tr><th>Requested</th><th>Player</th><th>Withdrawal</th><th>Send</th><th>To</th><th>Status</th><th></th></tr></thead><tbody>${rows}</tbody></table></div></section>`;
}

// A transaction id in the coin's own format: Bitcoin 64 hex, Ethereum 0x + 64 hex, Solana a base58
// signature (the server checks it exactly); any other coin (a wrong-asset deposit) letters and digits.
const SOLANA_COINS = ['SOL', 'USDC_SOL', 'USDT_SOL'];
const txPattern = (c) => c === 'BTC' ? '[0-9a-fA-F]{64}' : c === 'USDT' ? '0x[0-9a-fA-F]{64}' : SOLANA_COINS.includes(c) ? '[1-9A-HJ-NP-Za-km-z]{64,90}' : '[0-9A-Za-z]{32,128}';
// NOWPayments: payments waiting to settle (proof of the payout to TokenBlox's wallet), refunds the
// owner made by hand, money owed back to payers, and lost notifications. Shown once NOWPayments is
// set up or has orders. Every action is the owner's, with a fresh two-step code (the routes).
function nowpaymentsPanel(db, owner, off) {
  const np = require('./nowpayments');
  if (!np.configured() && !(db.finance?.orders || []).some((o) => o.provider === 'nowpayments')) return '';
  const v = np.view(db);
  const proof = (id) => v.proofReady[id] ? 'checked on the blockchain' : 'not set up: you confirm by hand';
  // Per coin: the server variable it reads and the public address (never a key). A coin without a
  // valid wallet is not offered to buyers.
  const wallet = (r) => `<b>${esc(r.label)}</b> · ${esc(r.network)}: ${r.address ? `<code>${esc(r.address)}</code> <small class="muted">(${esc(r.variable)})</small>` : `<span class="muted">${esc(r.problem)}, not offered</span>`}`;
  const rows = [
    ['Payout wallets', np.walletReport().map(wallet).join('<br>')],
    ['Settlement proof', esc(np.COINS.map((k) => k.label + ': ' + proof(k.id)).join(' · '))],
    ['Held for your decision', esc(v.held.length ? String(v.held.length) : 'None')],
    ['Credited, waiting to settle', esc(v.waiting.length ? v.waiting.length + ' (' + usd(v.waiting.reduce((s2, r) => s2 + Number(r.order.totalCents || r.order.priceCents), 0)) + ')' : 'None')],
    ['Owed back to payers (open)', esc(v.owedTotals.length ? v.owedTotals.join(' · ') : 'None')],
    ['In the books', esc('settled ' + usd(v.settledBookedCents) + ' · clearing ' + usd(v.clearingBookedCents))]
  ];
  const form = (o, action, label, tone, extra = '', confirm = '') => owner ? `<form class="fin-inline" method="post" action="/admin/finance/nowpayments/orders/${esc(o.id)}/${action}"${confirm ? ` data-confirm="${esc(confirm)}"` : ''}>${extra}<input name="reason" placeholder="Why" minlength="10" maxlength="300" required aria-label="Reason"${off}><button class="${tone} small" type="submit"${off}>${esc(label)}</button></form>` : '';
  const STOP = { fee: 'Unclear whether the full price arrived: record it', blocked: 'Set aside', payout: 'Waiting for NOWPayments\' payout transaction', manual: 'Confirm by hand that it reached the wallet' };
  const state = (o) => {
    if (o.status !== 'captured') return o.status === 'refunded' ? 'Refunded' : 'Settled (' + o.status + ')';
    const w = v.waiting.find((r) => r.order === o)?.why;
    if (w) return STOP[w] + (w === 'blocked' ? ': ' + o.nowpayments.settleBlocked.reason : '');
    return 'Settling' + (o.nowpayments.proof ? ': ' + o.nowpayments.proof.reason : '');
  };
  const actions = (o) => {
    const w = v.waiting.find((r) => r.order === o)?.why;
    const out = [];
    if (w === 'fee') out.push(form(o, 'fee', 'Record shortfall', 'secondary', `<input type="number" name="fee" min="0" step="0.01" placeholder="Not received ($)" required aria-label="How much of the price did not arrive, in dollars"${off}>`));
    if (w === 'blocked') out.push(form(o, 'allow', 'Check again', 'secondary'));
    if (o.status === 'captured' && (w === 'manual' || w === 'blocked' || w === 'payout')) out.push(form(o, 'received', 'It reached the wallet: settle', 'secondary', `<input name="txid" placeholder="Payout transaction" pattern="${txPattern(o.cryptoCoin)}" required aria-label="Payout transaction"${off}>`, 'Confirm that this payment reached TokenBlox\'s wallet?'));
    out.push(form(o, 'refund', 'Record refund made by hand', 'danger', '', 'Record that you refunded order ' + o.id + ' in full? Its Tokens are taken back.'));
    return out.join('');
  };
  const orderRows = v.refundable.map((o) => `<tr><td>${esc(o.id)}</td><td>${esc(usd(Number(o.totalCents || o.priceCents)))} · ${esc(o.cryptoCoin || '')}</td><td>${t(o.createdAt)}</td><td>${esc(state(o))}</td><td>${actions(o)}</td></tr>`).join('');
  const lastStatus = (o) => { const p = np.paymentsOf(o); return p.length ? p.map((x) => x.id + ' ' + (x.status || 'seen')).join(', ') : 'no payment seen yet'; };
  const addForm = (o) => form(o, 'payment', 'Check this payment id', 'secondary', `<input name="paymentId" placeholder="Payment id" pattern="[0-9]{1,20}" required aria-label="NOWPayments payment id"${off}>`);
  const openRows = v.open.map((o) => `<tr><td>${esc(o.id)}</td><td>${esc(usd(Number(o.totalCents || o.priceCents)))} · ${esc(o.cryptoCoin || '')}</td><td>${t(o.createdAt)}</td><td>${esc(lastStatus(o))}</td><td>${addForm(o)}</td></tr>`).join('');
  const returnedForm = (r) => owner ? `<form class="fin-inline" method="post" action="/admin/finance/nowpayments/orders/${esc(r.order.id)}/returned" data-confirm="Record that you returned ${esc(r.owed.amount + ' ' + r.owed.coin)} to the payer of order ${esc(r.order.id)}?"><input type="hidden" name="owed" value="${esc(r.owed.id)}"><input name="txid" placeholder="Return transaction" pattern="${txPattern(r.owed.coin)}" required aria-label="Return transaction id"${off}><input name="reason" placeholder="What you returned, to which address" minlength="10" maxlength="300" required aria-label="Reason"${off}><button class="secondary small" type="submit"${off}>Record returned</button></form>` : '';
  const HELD = { shortfall: 'Less than the price arrived', unverified: 'Figures could not be verified', fees: 'Fees not paid on top' };
  const heldRows = v.held.map(({ order: o, hold: h }) => {
    const f = h.fee || {}, why = h.why || 'shortfall';
    // Each held payment is decided on its own (an order can have several). Refusing needs the
    // amount that arrived: NOWPayments' figure when it reported a valid one, else the owner's.
    const pidField = `<input type="hidden" name="paymentId" value="${esc(h.paymentId)}">`;
    const reported = np.units(h.api?.actually_paid);
    const amountField = reported !== null && reported > 0n ? '' : `<input name="amount" placeholder="Amount that arrived (${esc(o.cryptoCoin || 'coin')})" pattern="[0-9]+(\\.[0-9]{1,18})?" required aria-label="Amount that arrived, in the coin"${off}>`;
    const amounts = why === 'unverified' ? (f.reason || 'NOWPayments\' figures are missing or do not add up') : 'Paid ' + f.asked + ', forwarded ' + f.forwarded + ', price ' + f.price + (f.shortfallCents ? ' (short ' + f.shortfall + ', about ' + usd(f.shortfallCents) + ')' : '');
    const a = h.approval;
    const state = a?.status === 'requested' ? 'Credit requested ' + t(a.at) + ': NOWPayments is asked again before anything is added' : a?.status === 'refused' ? 'Credit not applied after the recheck: ' + esc(a.result || '') : '';
    const unknown = amountField ? '<br><small class="muted">NOWPayments did not report a valid amount that arrived: refusing needs the amount you found in NOWPayments or the wallet. Until then the payment stays held.</small>' : '';
    return `<tr><td>${esc(o.id)}</td><td>${esc(h.paymentId)}</td><td>@${esc(player(db, o.userId)?.username || '?')}</td><td>${esc(usd(Number(o.totalCents || o.priceCents)) + ' · ' + (o.cryptoCoin || ''))}</td><td>${esc(HELD[why] || why)}</td><td>${esc(amounts)}${state ? `<br><small class="muted">${state}</small>` : ''}${unknown}</td><td>${t(h.at)}</td><td>${a?.status === 'requested' ? '' : form(o, 'hold-credit', 'Credit (rechecked with NOWPayments first)', 'secondary', pidField, 'Request the credit for payment ' + h.paymentId + '? NOWPayments is asked again; the Tokens are added only if the payment is still finished and unchanged. Any difference is booked as a provider fee.')}${form(o, 'hold-refuse', 'Refuse (owe it back)', 'danger', pidField + amountField, 'Refuse payment ' + h.paymentId + '? No Tokens are added for it and what arrived is owed back to the payer.')}</td></tr>`;
  }).join('');
  const owedState = (x) => x.status === 'returned' ? 'Returned · ' + x.returned.txid.slice(0, 12) + '…' : x.status === 'applied' ? 'Not owed: the payment completed and was credited' : x.status === 'replaced' ? 'Replaced by a later amount for the same payment' : 'Open';
  const owedRows = [...v.owedOpen, ...v.owedDone].map((r) => `<tr><td>${esc(r.order.id)}</td><td>@${esc(player(db, r.order.userId)?.username || '?')}</td><td>${esc(r.owed.amount + ' ' + r.owed.coin)}</td><td>${esc((np.OWED_KINDS[r.owed.kind] || r.owed.kind) + ' · payment ' + r.owed.paymentId)}</td><td>${t(r.owed.recordedAt)}</td><td>${esc(owedState(r.owed))}</td><td>${r.owed.status === 'open' ? returnedForm(r) : ''}</td></tr>`).join('');
  return `<section class="panel" id="nowpayments"><div class="panel-head"><div><h3>NOWPayments</h3><span>Buyers pay every fee (NOWPayments' service fee and the network fees, on top of the price). A payment is credited once NOWPayments' API confirms it finished with the full amount, and it settles once its payout to TokenBlox's wallet is checked on the blockchain (or you confirm it by hand). If less than the price arrives, the figures cannot be verified or the fees were not paid on top, nothing is credited: the payment is held for your decision (strict policy, no tolerance). NOWPayments never holds money here (custody is off). If you refund a payment by hand from the wallet, record it here: its Tokens are taken back (spent Tokens become a debt with a payment hold).</span></div></div>
      <div class="table-wrap"><table class="sec-table"><tbody>${rows.map(([a, b]) => `<tr><th>${esc(a)}</th><td>${b}</td></tr>`).join('')}</tbody></table></div>
      ${orderRows ? `<div class="table-wrap"><table class="sec-table"><thead><tr><th>Order</th><th>Amount</th><th>Created</th><th>State</th><th></th></tr></thead><tbody>${orderRows}</tbody></table></div>` : ''}
      ${heldRows ? `<div class="panel-head" id="nowpayments-held"><div><h3>Held for your decision</h3><span>Strict policy: nothing is credited when less than the price arrived, when NOWPayments' figures cannot be verified, or when the fees were not paid on top. The buyer only sees that the payment is being reviewed. Credit asks NOWPayments again and adds the Tokens only if the payment is still finished with the same figures (any difference is booked as a provider fee); refuse records what arrived as owed back.</span></div></div>
      <div class="table-wrap"><table class="sec-table"><thead><tr><th>Order</th><th>Payment</th><th>Player</th><th>Order total</th><th>Why</th><th>Amounts</th><th>Held</th><th></th></tr></thead><tbody>${heldRows}</tbody></table></div>` : ''}
      ${openRows ? `<div class="panel-head" id="nowpayments-open"><div><h3>Waiting for payment</h3><span>If a buyer says they paid but no payment shows here, find the payment id in the NOWPayments dashboard (or resend its notification there) and enter it: NOWPayments' answer must still name this order, price and coin.</span></div></div>
      <div class="table-wrap"><table class="sec-table"><thead><tr><th>Order</th><th>Amount</th><th>Created</th><th>Payments</th><th></th></tr></thead><tbody>${openRows}</tbody></table></div>` : ''}
      ${owedRows ? `<div class="panel-head" id="nowpayments-owed"><div><h3>Owed back to payers</h3><span>Crypto that reached the wallet but was not added as Tokens (more than the price, short, late, paid twice or a repeated deposit). It is never credited. Return it by hand to an address the payer gives Support, then record the return here.</span></div></div>
      <div class="table-wrap"><table class="sec-table"><thead><tr><th>Order</th><th>Player</th><th>Amount</th><th>Why</th><th>Recorded</th><th>State</th><th></th></tr></thead><tbody>${owedRows}</tbody></table></div>` : ''}</section>`;
}

// Plisio history (Plisio was removed, October 2026): what was still open from Plisio, and the
// owner's bookkeeping for it. Nothing here talks to Plisio. Shown only while something is open.
function plisioHistoryPanel(db, owner, off) {
  const ph = require('./plisioHistory');
  const v = ph.view(db);
  if (!v.count) return '';
  const open = v.unsettled.length || v.owedOpen.length;
  const form = (o, action, label, tone, extra = '', confirm = '') => owner ? `<form class="fin-inline" method="post" action="/admin/finance/plisio/orders/${esc(o.id)}/${action}"${confirm ? ` data-confirm="${esc(confirm)}"` : ''}>${extra}<input name="reason" placeholder="Why" minlength="10" maxlength="300" required aria-label="Reason"${off}><button class="${tone} small" type="submit"${off}>${esc(label)}</button></form>` : '';
  const actions = (o) => {
    const out = [];
    if (o.status === 'captured' && !o.settledAt) {
      if (o.plisio.fee?.status !== 'ok') out.push(form(o, 'fee', 'Record fee', 'secondary', `<input type="number" name="fee" min="0" step="0.01" placeholder="TokenBlox's fee ($)" required aria-label="TokenBlox's part of Plisio's fee in dollars"${off}>`));
      else out.push(form(o, 'settle', 'I withdrew it to the wallet: settle', 'secondary', '', 'Settle order ' + o.id + '? Only once its money left Plisio for TokenBlox\'s wallet.'));
    }
    out.push(form(o, 'refund', 'Record refund made by hand', 'danger', '', 'Record that you refunded order ' + o.id + ' in full? Its Tokens are taken back.'));
    return out.join('');
  };
  const state = (o) => o.status === 'captured' ? (o.plisio.fee?.status === 'ok' ? 'Confirmed, not settled' : 'Confirmed, fee unknown') : o.status === 'refunded' ? 'Refunded' : 'Settled (' + o.status + ')';
  const orderRows = v.refundable.map((o) => `<tr><td>${esc(o.id)}</td><td>${esc(usd(Number(o.totalCents || o.priceCents)))} · ${esc(o.cryptoCoin || '')}</td><td>${t(o.createdAt)}</td><td>${esc(state(o))}</td><td>${actions(o)}</td></tr>`).join('');
  const returnedForm = (r) => owner ? `<form class="fin-inline" method="post" action="/admin/finance/plisio/orders/${esc(r.order.id)}/returned" data-confirm="Record that you returned ${esc(r.owed.amount + ' ' + r.owed.coin)} to the payer of order ${esc(r.order.id)}?"><input type="hidden" name="owed" value="${esc(r.owed.id)}"><input name="txid" placeholder="Return transaction" pattern="${txPattern(r.owed.coin)}" required aria-label="Return transaction id"${off}><input name="reason" placeholder="What you returned, to which address" minlength="10" maxlength="300" required aria-label="Reason"${off}><button class="secondary small" type="submit"${off}>Record returned</button></form>` : '';
  const owedRows = [...v.owedOpen, ...v.owedDone].map((r) => `<tr><td>${esc(r.order.id)}</td><td>@${esc(player(db, r.order.userId)?.username || '?')}</td><td>${esc(r.owed.amount + ' ' + r.owed.coin)}</td><td>${esc(ph.OWED_KINDS[r.owed.kind] || r.owed.kind)}</td><td>${t(r.owed.recordedAt)}</td><td>${esc(r.owed.status === 'returned' ? 'Returned · ' + r.owed.returned.txid.slice(0, 12) + '…' : r.owed.status === 'applied' ? 'Used for the order' : 'Open')}</td><td>${r.owed.status === 'open' ? returnedForm(r) : ''}</td></tr>`).join('');
  return `<details class="panel" id="plisio-history"${open ? ' open' : ''}><summary class="panel-body"><b>Plisio history</b> (Plisio was removed: ${v.count} earlier order(s); ${v.unsettled.length} confirmed but not settled, ${v.owedOpen.length} amount(s) owed back, ${v.unpaid.length} unpaid)</summary>
      <div class="panel-body"><p class="muted">Nothing here talks to Plisio. Withdraw what is left in your Plisio account to a TokenBlox wallet, then settle each confirmed payment here; record refunds and returned money as you make them. In the books: ${esc(usd(v.clearingCents))} clearing, ${esc(usd(v.settledCents))} settled at Plisio or withdrawn.</p></div>
      ${orderRows ? `<div class="table-wrap"><table class="sec-table"><thead><tr><th>Order</th><th>Amount</th><th>Created</th><th>State</th><th></th></tr></thead><tbody>${orderRows}</tbody></table></div>` : ''}
      ${owedRows ? `<div class="table-wrap" id="plisio-owed"><table class="sec-table"><thead><tr><th>Order</th><th>Player</th><th>Amount</th><th>Why</th><th>Recorded</th><th>State</th><th></th></tr></thead><tbody>${owedRows}</tbody></table></div>` : ''}</details>`;
}

// Open payment holds (all, or one player's) with what each still protects. The owner lifts one
// with a reason (owner only); the owner can take back Tokens the player holds now
// for an open exposure. next: 'analytics' brings the form back to that player's analytics page.
function paymentHoldsTable(db, user, { userId = null, lock = '', next = '' } = {}) {
  const payments = require('./payments');
  const owner = roles.isOwner(user);
  const canLift = owner;
  const holds = (db.finance?.holds || []).filter((h) => !h.releasedAt && (!userId || h.userId === userId)).slice().reverse();
  const nextField = next ? `<input type="hidden" name="next" value="${esc(next)}">` : '';
  const rows = holds.map((h) => {
    const st = payments.holdStatus(db, h);
    const funded = require('./finance').poolBalances(db, h.userId).funded;
    const owes = st.disputeOpen ? 'Dispute still open' + (st.owedTokens ? ' · ' + esc(money(st.owedTokens)) + ' owed' : '') : st.owedTokens ? esc(money(st.owedTokens)) + ' spent before the reversal, not paid back' : st.autoLift ? 'Nothing owed: ends on its own shortly' : 'Needs a person to check it';
    const recover = owner ? st.exposures.map((x) => `<form class="fin-inline" method="post" action="/admin/finance/exposures/${esc(x.id)}/recover" data-confirm="Take back up to ${esc(money(payments.exposureOpenTokens(x)))} of this player's cleared Tokens (they hold ${esc(money(funded))})?">${nextField}<input name="reason" placeholder="Why" minlength="10" maxlength="300" required aria-label="Reason"${lock}><button class="secondary small" type="submit"${lock}${funded > 0 ? '' : ' disabled title="The player holds no cleared Tokens"'}>Recover from Tokens</button></form>`).join('') : '';
    const lift = canLift ? `<form class="fin-inline" method="post" action="/admin/finance/payment-holds/${esc(h.id)}/lift" data-confirm="${st.owedTokens || st.disputeOpen ? 'This hold still protects money owed or an open dispute. Lift it anyway?' : 'Lift this payment hold?'}" data-confirm-tone="danger">${nextField}<input name="reason" placeholder="Why you are lifting it" minlength="10" maxlength="300" required aria-label="Reason"${lock}><button class="danger small" type="submit"${lock}>Lift hold</button></form>` : '';
    return `<tr><td>${userId ? '' : `<a href="/admin/analytics/players/${esc(h.userId)}">@${esc(player(db, h.userId)?.username || '?')}</a>`}</td><td>${esc(h.reason)}</td><td>${t(h.createdAt)}</td><td>${owes}</td><td>${recover}${lift}</td></tr>`;
  }).join('') || `<tr><td colspan="5" class="sec-empty">No payment holds.</td></tr>`;
  return `<div class="table-wrap"><table class="sec-table"><thead><tr><th>${userId ? '' : 'Player'}</th><th>Why</th><th>Since</th><th>Still owed</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>`;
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
    const override = owner && card && !(card.redemptions || []).length && !card.disabledAt ? `<form class="fin-inline" method="post" action="/admin/finance/giftcards/${esc(card.id)}/extra" data-confirm="Add value beyond what was paid? The extra is paid from available business funds and recorded permanently." data-confirm-tone="danger"><input type="number" name="totalTokens" min="0.01" step="0.01" placeholder="Total Tokens" aria-label="Total Tokens on the card"${lock}><input name="reason" placeholder="Reason" minlength="10" maxlength="300" aria-label="Reason"${lock}><label class="check-inline"><input type="checkbox" name="acknowledge" value="1"${lock}> ${esc(giftcards.OVERRIDE_TEXT)}</label><button class="danger small" type="submit"${lock}>Add value</button></form>` : '';
    return `<tr><td>${t(o.createdAt)}</td><td>@${esc(player(db, o.userId)?.username || '?')}</td><td>${o.kind === 'giftcard' ? 'Gift card' + (card ? ' ••••' + esc(card.last4) : '') : o.kind === 'capital' ? 'Business deposit' : o.kind === 'product' ? esc(o.productName || 'Product') : 'Tokens'}</td><td>${esc(money(o.tokens))}${card && Number(card.extraCents || card.promoExtraCents) > 0 ? `<small>+ ${esc(money(card.extraCents || card.promoExtraCents))} extra (business-funded)</small>` : ''}</td><td>${usd(o.priceCents)}</td><td>${esc(o.provider)}</td><td><span class="fin-status fin-status-${esc(STATUS_TONE[o.status] || 'waiting')}">${esc(o.status.replace(/_/g, ' '))}</span>${o.refundRequest ? `<small>Refund ${esc(o.refundRequest.status)}${o.refundRequest.error ? ': ' + esc(o.refundRequest.error) : ''}</small>` : ''}${override}</td></tr>`;
  }).join('') || '<tr><td colspan="7" class="sec-empty">No orders yet. Purchases open only when real money is switched on.</td></tr>';
  const exposures = (db.finance?.exposures || []).filter((x) => !x.resolvedAt);
  return `<section class="panel" id="packages"><div class="panel-head"><div><h3>Token packages</h3><span>1 Token = $1 of value. The smallest package is 5 Tokens. A price may be above the Tokens' value: $1 per Token is set aside as backing (owed to the player, never profit); only the rest is TokenBlox's margin, before provider fees and taxes. Other package prices are only changed by you.</span></div></div><div class="panel-body">
      ${owner ? `<form method="post" action="/admin/finance/packages" class="fin-packages"><div class="fin-pkg-head"><span>Price ($)</span><span>Tokens</span><span>Bonus Tokens</span><span>On sale</span></div>${rows.map((p, i) => `<div class="fin-pkg-row"><input type="hidden" name="id${i}" value="${esc(p?.id || '')}"><input type="number" name="price${i}" min="1" max="1000" step="0.01" value="${p ? p.priceCents / 100 : ''}" aria-label="Price"${lock}><input type="number" name="tokens${i}" min="0" step="0.01" value="${p ? p.tokens / 100 : ''}" aria-label="Tokens"${lock}><input type="number" name="bonus${i}" min="0" step="0.01" value="${p ? (p.bonusTokens || 0) / 100 : ''}" aria-label="Bonus"${lock}><label class="check-inline"><input type="checkbox" name="active${i}" value="1"${!p || p.active !== false ? ' checked' : ''}${lock}> On sale</label></div>`).join('')}<button class="primary" type="submit"${lock}>Save packages</button></form>` : ''}
    </div></section>
    <section class="panel" id="orders"><div class="panel-head"><div><h3>Orders</h3><span>Moved forward only by verified provider events. ${exposures.length ? esc(exposures.length) + ' open exposure(s) from refunds or chargebacks after spending.' : 'No open exposures.'}</span></div></div>
      <div class="table-wrap"><table class="sec-table"><thead><tr><th>When</th><th>Player</th><th>What</th><th>Tokens</th><th>Price</th><th>Provider</th><th>Status</th></tr></thead><tbody>${orderRows}</tbody></table></div></section>`;
}

// Sandbox money mode (development and preview only): the owner plays the payment provider's
// part. Each button sends a correctly signed provider event through the real webhook handler.
function sandboxPanel(db, owner, lock) {
  if (!require('./sandbox').on()) return '';
  const f = fa.ensure(db);
  const orders = (f.orders || []).filter((o) => o.provider === 'testpay' && ['captured', 'settled', 'disputed', 'cleared', 'dispute_won'].includes(o.status)).slice().reverse().slice(0, 15);
  const btn = (o, action, label, tone = 'secondary') => `<button class="${tone} small" type="submit" name="action" value="${action}"${lock}>${label}</button>`;
  const orderRows = orders.map((o) => {
    const who = player(db, o.userId);
    const acts = [o.status === 'captured' ? btn(o, 'settle', 'Settle') : '', ['captured', 'settled', 'cleared', 'dispute_won'].includes(o.status) ? btn(o, 'refund', 'Refund') + btn(o, 'dispute', 'Open dispute') : '', o.status === 'disputed' ? btn(o, 'dispute_won', 'Dispute won') + btn(o, 'chargeback', 'Chargeback', 'danger') : '', ['captured', 'settled', 'cleared'].includes(o.status) ? btn(o, 'chargeback', 'Chargeback', 'danger') : ''].join('');
    return `<tr><td>${t(o.createdAt)}</td><td>${who ? '@' + esc(who.username) : esc(o.userId)}</td><td>${esc(o.kind)}</td><td>${usd(o.totalCents || o.priceCents)}</td><td>${esc(o.status)}${o.instant ? ' · instant' : ''}</td><td><form method="post" action="/admin/finance/sandbox/order" class="fin-inline"><input type="hidden" name="orderId" value="${esc(o.id)}">${o.status === 'captured' ? `<input type="number" name="feeDollars" min="0" step="0.01" placeholder="Fee $" aria-label="Provider fee in dollars" class="fin-fee"${lock}>` : ''}${acts}</form></td></tr>`;
  }).join('') || '<tr><td colspan="6" class="sec-empty">No test payments yet. Players pay test orders from the order page.</td></tr>';
  const payouts = (f.withdrawals || []).filter((w) => ['processing', 'unknown'].includes(w.status)).slice(0, 15);
  const payoutRows = payouts.map((w) => {
    const who = player(db, w.userId);
    return `<tr><td>${t(w.createdAt)}</td><td>${who ? '@' + esc(who.username) : esc(w.userId)}</td><td>${usd(w.payoutCents ?? w.amountCents)}</td><td>${esc(w.status)}${w.payoutRef ? '' : ' · waiting to be sent'}</td><td><form method="post" action="/admin/finance/sandbox/payout" class="fin-inline"><input type="hidden" name="withdrawalId" value="${esc(w.id)}"><button class="secondary small" type="submit" name="action" value="paid"${lock}${w.payoutRef ? '' : ' disabled'}>Confirm paid</button><button class="danger small" type="submit" name="action" value="failed"${lock}${w.payoutRef ? '' : ' disabled'}>Fail payout</button></form></td></tr>`;
  }).join('') || '<tr><td colspan="5" class="sec-empty">No payouts are waiting for the test provider.</td></tr>';
  return `<section class="panel sandbox-panel" id="sandbox"><div class="panel-head"><div><h3>Sandbox (test money)</h3><span>Sandbox mode is on: the test provider stands in for a real one. Settling, refunds, disputes, chargebacks and payout answers below are signed provider events, handled by the same code a live provider would use. ${owner ? '' : 'Only the owner can use these.'}</span></div></div>
    <div class="panel-body"><p class="muted">Start by paying business money in (Business money panel above) and settling it: cash features stay closed until settled money covers everything owed plus the reserve.</p>
    <div class="table-wrap"><table class="sec-table"><thead><tr><th>When</th><th>Player</th><th>Kind</th><th>Total</th><th>Status</th><th>Provider event</th></tr></thead><tbody>${orderRows}</tbody></table></div>
    <div class="table-wrap"><table class="sec-table"><thead><tr><th>Requested</th><th>Player</th><th>Payout</th><th>Status</th><th>Provider answer</th></tr></thead><tbody>${payoutRows}</tbody></table></div></div></section>`;
}

// Payment providers: what is configured (never the credentials themselves) and the notification
// address to give NOWPayments, the only payment provider. Xsolla, PayDo and Plisio were removed
// (October 2026); orders they made before are listed here read-only, for the books.
function providersPanel(db, owner, lock) {
  const np = require('./nowpayments');
  const site = String(process.env.PUBLIC_URL || '').trim().replace(/\/+$/, '') || '<PUBLIC_URL>';
  const NAME = { xsolla: 'Xsolla', paydo: 'PayDo', plisio: 'Plisio' };
  const retired = Object.keys(NAME).map((p) => {
    const old = (db.finance?.orders || []).filter((o) => o.provider === p);
    if (!old.length) return '';
    const byStatus = old.reduce((m, o) => { m[o.status] = (m[o.status] || 0) + 1; return m; }, {});
    const unsettled = old.filter((o) => o.status === 'captured');
    const still = p === 'plisio' ? ' (settle or refund them in Plisio history above)' : ' and stay as clearing money';
    return `<p class="muted">${NAME[p]} is no longer a payment provider: nothing can be bought or confirmed through it. ${old.length} earlier ${NAME[p]} order(s) are kept as they were for the books (${Object.entries(byStatus).map(([k, n]) => esc(k) + ' ' + n).join(', ')})${unsettled.length ? '; ' + unsettled.length + ' captured payment(s), ' + usd(unsettled.reduce((sum, o) => sum + Number(o.totalCents || o.priceCents), 0)) + ', were never settled' + still : ''}.</p>`;
  }).join('');
  const wallets = np.walletProblem();
  return `<section class="panel" id="providers"><div class="panel-head"><div><h3>Payment providers</h3><span>Credentials live only in the server's environment variables. Nothing here shows them.</span></div></div><div class="panel-body">
    <div class="table-wrap"><table class="sec-table"><thead><tr><th>Provider</th><th>Status</th></tr></thead><tbody>
      <tr><td>NOWPayments (crypto: ${esc(np.availableCoins().map((k) => k.label).join(', ') || 'no coin has a payout wallet')})</td><td>${np.live() ? 'live for players' : np.enabled() ? 'owner live test only' : np.configured() ? 'configured, not switched on (NOWPAYMENTS_PUBLIC)' : 'not configured (NOWPAYMENTS_API_KEY, NOWPAYMENTS_IPN_SECRET, PUBLIC_URL)'} · notifications (IPN callback URL) <code>${esc(site)}/api/payments/webhook/nowpayments</code>${wallets ? ' · ' + esc(wallets) : ''}</td></tr>
      <tr><td>Card and other methods</td><td>Soon (no card provider is connected)</td></tr>
    </tbody></table></div>
    ${retired}
  </div></section>`;
}


// Shown once while setting up two-step codes. The secret is never stored in plain text.
// The two-step code box: set up, confirm a code, or "confirmed". Also used by the staff page
// /admin/finance/two-step (staff grants, owner decision changes).
function mfaPanelHtml(mfaOn, mfaFresh, windowMinutes, what, next = '') {
  const hidden = next ? `<input type="hidden" name="next" value="${esc(next)}">` : '';
  return !mfaOn
    ? `<p>${esc(what)} needs a 6-digit code from an authenticator app (Google Authenticator, Authy, 1Password…). Set it up once:</p><p class="muted">For your safety, set-up works only within 15 minutes of signing in with Discord. <a href="/auth/discord?next=/admin/finance/two-step">Sign in again</a></p><form method="post" action="/admin/finance/mfa/start">${hidden}<button class="primary" type="submit">Set up two-step codes</button></form>`
    : mfaFresh
      ? `<p class="fin-ok">Code confirmed. Changes are open for ${esc(windowMinutes)} minutes after your last code.</p>`
      : `<form class="fin-mfa-form" method="post" action="/admin/finance/mfa/verify" autocomplete="off">${hidden}<label class="field"><span>6-digit code (or a recovery code)</span><input name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="20" required autofocus></label><button class="primary" type="submit">Confirm</button></form>`;
}

// Two-step codes for every staff member (staff grants from a funded budget and the owner's
// decision changes need a fresh code too), without the Finance page.
function twoStepPage(db, user, session, message = '') {
  const s = fa.settings(db), on = mfa.enabled(user), fresh = on && mfa.fresh(session, s.mfaWindowMinutes);
  return base.layout({ title: 'Two-step codes · Staff', user, active: 'admin', body: `<main class="app-shell admin-shell finance-page">${notice(message)}
    <section class="page-head"><div><div class="eyebrow">${esc(base.staffEyebrow(user))}</div><h1>Two-step codes</h1><p class="muted">Granting Tokens from your budget, removing legacy Tokens and changing a money decision need a fresh code.</p></div></section>
    <section class="panel" id="mfa"><div class="panel-body">${mfaPanelHtml(on, fresh, s.mfaWindowMinutes, 'Moving Tokens', 'two-step')}</div></section></main>` });
}

function mfaSetupPage(user, setup, message = '') {
  return base.layout({ title: 'Two-step codes · Staff', user, active: 'admin', body: `<main class="app-shell admin-shell finance-page">${notice(message)}
    <section class="page-head"><div><div class="eyebrow">FINANCE</div><h1>Set up two-step codes</h1><p class="muted">Add TokenBlox to your authenticator app, then type the 6-digit code it shows.</p></div></section>
    <section class="panel"><div class="panel-body fin-stack">
      <p>In your authenticator app choose <b>Add account → Enter a setup key</b>, and use this key (time based, 6 digits):</p>
      <p class="fin-secret"><code>${esc(setup.secret.replace(/(.{4})/g, '$1 ').trim())}</code></p>
      <p class="muted">Or open this link on the phone with the app: <a href="${esc(setup.uri)}">add to authenticator</a>. Don't share the key with anyone, including staff.</p>
      <form method="post" action="/admin/finance/mfa/confirm" class="fin-mfa-form" autocomplete="off">${setup.next ? `<input type="hidden" name="next" value="${esc(setup.next)}">` : ''}<label class="field"><span>6-digit code</span><input name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" required autofocus></label><button class="primary" type="submit">Turn on</button></form>
    </div></section></main>` });
}

function mfaRecoveryPage(user, codes, doneHref = '/admin/finance') {
  return base.layout({ title: 'Recovery codes · Staff', user, active: 'admin', body: `<main class="app-shell admin-shell finance-page">
    <section class="page-head"><div><div class="eyebrow">FINANCE</div><h1>Two-step codes are on</h1><p class="muted">Save these recovery codes somewhere safe and offline. Each works once if you lose your phone. They are shown only now.</p></div></section>
    <section class="panel"><div class="panel-body"><ul class="fin-recovery">${codes.map((c) => `<li><code>${esc(c)}</code></li>`).join('')}</ul><a class="button primary" href="${esc(doneHref)}">Done</a></div></section></main>` });
}

module.exports = { paymentHoldsTable, nowpaymentsPanel, financePage, mfaSetupPage, mfaRecoveryPage, twoStepPage };
