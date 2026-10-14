// Admin → Analytics pages (phase F6). Charts are plain inline SVG: one series each (one hue, no
// legend needed), thin bars with a gap, a hover tooltip on every bar and a table view.
const base = require('./html');
const A = require('./analytics');
const roles = require('./roles');
const finance = require('./finance');
const { money } = require('./store');

const esc = base.esc;
const usd = (c) => '$' + (Number(c || 0) / 100).toFixed(2);
const tok = (c) => money(c);
const t = (iso, style = 'short') => base.localTime(iso, style);
const player = (db, id) => (db.users || []).find((u) => u.id === id);

function rangeBar(r, path, extra = '') {
  const q = (p) => path + '?range=' + p + extra;
  return `<nav class="an-range" aria-label="Date range">${A.PRESETS.filter(([k]) => k !== 'custom').map(([k, label]) => `<a class="${r.preset === k ? 'active' : ''}" href="${q(k)}"${r.preset === k ? ' aria-current="page"' : ''}>${esc(label)}</a>`).join('')}
    <form method="get" action="${path}" class="an-custom"><input type="hidden" name="range" value="custom"><input type="date" name="from" value="${r.fromIso.slice(0, 10)}" aria-label="From"><input type="date" name="to" value="${r.toIso.slice(0, 10)}" aria-label="To"><button class="secondary small" type="submit">Apply</button></form></nav>`;
}

// One-series bar chart. Bars are 2px apart, the top corners are rounded, and every bar has a
// tooltip (SVG <title>, shown on hover/focus) plus a table under the chart.
function barChart(id, title, keys, values, fmt) {
  const W = 560, H = 180, pad = 28, n = keys.length;
  const max = Math.max(1, ...keys.map((k) => values[k] || 0));
  // Thin bars: each sits centred in its slot and is never wider than 28px.
  const slot = (W - pad) / Math.max(1, n), bw = Math.max(2, Math.min(28, slot - 2));
  const bars = keys.map((k, i) => {
    const v = values[k] || 0, h = v > 0 ? Math.max(2, Math.round((v / max) * (H - 30))) : 0;
    const x = pad + i * slot + (slot - bw) / 2, y = H - 18 - h, r = Math.min(4, bw / 2, h);
    const d = h ? `M${x},${H - 18}V${y + r}Q${x},${y} ${x + r},${y}H${x + bw - r}Q${x + bw},${y} ${x + bw},${y + r}V${H - 18}Z` : '';
 return `<g class="an-bar" tabindex="0"><rect x="${pad + i * slot}" y="0" width="${slot}" height="${H - 18}" fill="transparent"/>${d ? `<path d="${d}"/>` : ''}<title>${esc(k)}: ${esc(fmt(v))}</title></g>`;
  }).join('');
  const first = keys[0] || '', last = keys[keys.length - 1] || '';
  const total = keys.reduce((s, k) => s + (values[k] || 0), 0);
  if (!total) return `<figure class="panel an-chart" id="${id}"><figcaption><b>${esc(title)}</b><span>${esc(fmt(0))} in this range</span></figcaption><p class="an-empty">Nothing in this range.</p></figure>`;
  return `<figure class="panel an-chart" id="${id}"><figcaption><b>${esc(title)}</b><span>${esc(fmt(total))} in this range</span></figcaption>
    <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(title)}: ${esc(fmt(total))} in total"><line class="an-axis" x1="${pad}" y1="${H - 18}" x2="${W}" y2="${H - 18}"/><text class="an-tick" x="0" y="12">${esc(fmt(max))}</text><text class="an-tick" x="${pad}" y="${H - 4}">${esc(first)}</text><text class="an-tick" x="${W}" y="${H - 4}" text-anchor="end">${esc(last)}</text>${bars}</svg>
    <details><summary>Show as a table</summary><div class="table-wrap"><table class="sec-table"><thead><tr><th>${keys.length && keys[0].length === 7 ? 'Month' : 'Day'}</th><th>Value</th></tr></thead><tbody>${keys.filter((k) => values[k]).map((k) => `<tr><td>${esc(k)}</td><td>${esc(fmt(values[k]))}</td></tr>`).join('') || '<tr><td colspan="2" class="sec-empty">Nothing in this range.</td></tr>'}</tbody></table></div></details></figure>`;
}

function shell(db, user, title, active, body) {
  const tabs = [['overview', '/admin/analytics', 'Overview'], ['players', '/admin/analytics/players', 'Players'], ['issued', '/admin/analytics/issued', 'Tokens given'], ['giftcards', '/admin/analytics/giftcards', 'Gift cards'], ['audit', '/admin/analytics/audit', 'Staff and owner audit']];
  return base.layout({ title: title + ' · Analytics', user, active: 'admin', body: `<main class="app-shell admin-shell finance-page analytics-page">
    <section class="page-head"><div><div class="eyebrow">${esc(base.staffEyebrow(user))}</div><h1>Analytics</h1><p class="muted">From the sealed ledger, the finance journal and provider-verified records. Times are stored in UTC and shown in your local time.</p></div></section>
    ${base.adminNav('analytics', db, user)}
    <nav class="an-tabs" aria-label="Analytics sections">${tabs.map(([k, href, label]) => `<a class="${active === k ? 'active' : ''}" href="${href}"${active === k ? ' aria-current="page"' : ''}>${esc(label)}</a>`).join('')}</nav>${body}</main>` });
}

function overviewPage(db, user, r) {
  // One integrity check for both the figures and the alerts (performance, October 2026).
  const integrity = require('./security').integrityCheck(db);
  const o = A.overview(db, r, integrity), s = A.series(db, r), al = A.alerts(db, undefined, integrity);
  const owner = roles.isOwner(user);
  const stat = (label, value, sub = '', tone = '') => `<article class="stat ${tone}"><div class="stat-label">${esc(label)}</div><div class="stat-value">${esc(value)}</div><div class="stat-sub">${esc(sub)}</div></article>`;
  const group = (title, note, stats) => `<section class="panel an-group"><div class="panel-head"><div><h3>${esc(title)}</h3><span>${esc(note)}</span></div></div><div class="an-stats">${stats.join('')}</div></section>`;
  const exp = (type) => owner ? `<a class="button secondary small" href="/admin/analytics/export.csv?type=${type}&range=${esc(r.preset)}&from=${r.fromIso.slice(0, 10)}&to=${r.toIso.slice(0, 10)}">${esc(type)} CSV</a>` : '';
  return shell(db, user, 'Overview', 'overview', `
    ${rangeBar(r, '/admin/analytics')}
    ${al.length ? `<section class="an-alerts">${al.map((a) => `<div class="an-alert an-${a.tone}" role="alert"><span aria-hidden="true">${a.tone === 'critical' ? '⛔' : '⚠'}</span><div><b>${esc(a.title)}</b><small>${esc(a.text)}</small></div></div>`).join('')}</section>` : '<div class="success" role="status">No financial alerts.</div>'}
    ${group('Business revenue (earned)', 'Money TokenBlox has earned: sales once delivered (VIP as it is provided) and platform fees. Never the money held for players.', [stat('GROSS SHOP SALES', usd(o.grossShopSalesCents), tok(o.legacyShopSalesTokens) + ' paid in legacy Tokens (no money)'), stat('SHOP REVENUE', usd(o.shopRevenueCents), 'cosmetics and gifts'), stat('VIP REVENUE', usd(o.vipRevenueCents), usd(o.deferredRevenueCents) + ' paid, not yet earned'), stat('SERVICES REVENUE', usd(o.servicesRevenueCents), 'tools, unlink fee'), stat('MATCH FEES', usd(o.cashMatchFeesCents), 'cash-prize matches'), stat('OTHER REVENUE', usd(o.purchaseFeeRevenueCents + o.otherRevenueCents), 'payment surcharges and other'), stat('COSTS', usd(o.expensesTotalCents), 'fees, grants, prizes, losses (all time)'), stat('EST. PROFIT AFTER COSTS', usd(o.netEarnedCents), 'earned revenue − recorded costs (all time)', o.netEarnedCents < 0 ? 'bad' : '')])}
    ${group('Held for players and others', 'Obligations right now: this money is not the business’s', [stat('TOKEN BACKING', usd(o.outstandingBackingCents), 'backed Tokens players hold'), stat('BACKING RELEASED', usd(o.backingReleasedCents), tok(o.tokensSpentShopTokens) + ' spent on TokenBlox products in range'), stat('GIFT CARDS', usd(o.giftcardLiabilityCents), 'paid, not redeemed'), stat('REAL MONEY', usd(o.realMoneyLiabilityCents), 'owed to players'), stat('SET ASIDE', usd(o.reservedCents), 'prizes, budgets, staff gift cards'), stat('TAXES PAYABLE', usd(o.taxesPayableCents), usd(o.taxesCollectedCents) + ' collected in range'), stat('TOURNAMENTS', usd(o.tournamentFundingCents), tok(o.tournamentAwardsTokens) + ' awarded in range'), stat('GRANTS', usd(o.ownerGrantsCents) + ' owner', tok(o.staffGrantsTokens) + ' staff grants in range')])}
    ${group('Reserves and business funds', 'Settled money must cover obligations × the reserve % plus the chargeback reserve', [stat('SETTLED MONEY', usd(o.settledMoneyCents), usd(o.clearingMoneyCents) + ' still clearing (not counted)'), stat('REQUIRED', usd(o.requiredReserveCents)), stat('AVAILABLE BUSINESS FUNDS', usd(o.availableBusinessCents), o.healthy ? 'may be used by the business' : 'reserves are short', o.healthy ? 'good' : 'bad'), stat('CHARGEBACK LOSSES', usd(o.chargebackLossesCents), 'spent before a chargeback')])}
    ${group('Money in', 'Verified payments only', [stat('GROSS PAYMENTS', usd(o.grossPaymentsCents), o.paymentsCount + ' payments'), stat('SETTLED PROCEEDS', usd(o.settledProceedsCents), 'after provider fees'), stat('PROVIDER FEES', usd(o.providerFeesCents)), stat('REFUNDS · CHARGEBACKS', usd(o.refundsCents) + ' · ' + usd(o.chargebacksCents), tok(o.chargebackExposureTokens) + ' exposure', o.chargebacksCents ? 'warn' : '')])}
    ${group('Tokens', 'Tokens are never withdrawable', [stat('PURCHASED', tok(o.tokensPurchased), 'in this range'), stat('GIFT CARDS REDEEMED', tok(o.giftcardTokensRedeemed)), stat('LEGACY ISSUED', tok(o.promoIssued), 'old records only; nothing new can be issued'), stat('OUTSTANDING', tok(o.fundedOutstanding) + ' backed', tok(o.unfundedOutstanding) + ' legacy · ' + tok(o.restrictedTokens) + ' on hold')])}
    ${group('Real Money', 'Winnings, withdrawals and fees', [stat('WINNINGS AWARDED', usd(o.cashWinningsCents)), stat('PAYOUTS COMPLETED', usd(o.completedPayoutsCents)), stat('PENDING WITHDRAWALS', usd(o.pendingWithdrawalsCents), 'reserved now', o.pendingWithdrawalsCents ? 'warn' : ''), stat('PLATFORM FEES', usd(o.cashMatchFeesCents), tok(o.tokenMatchFees) + ' from Token matches')])}
    ${group('Position now', 'Customer money is never profit', [stat('VERIFIED MONEY', usd(o.assetsCents), 'held at providers'), stat('OWED TO PLAYERS', usd(o.liabilitiesCents), usd(o.reservedPrizeCents) + ' in match escrow'), stat('RESERVES NEEDED', usd(o.payoutReserveCents), o.coverage === null ? 'nothing owed' : Math.floor(o.coverage * 100) + '% covered', o.healthy ? 'good' : 'bad'), stat('AVAILABLE TO THE BUSINESS', usd(o.availableBusinessCents), 'settled − owed × reserve − chargeback reserve', o.healthy ? '' : 'bad')])}
    ${group('Checks', 'Integrity, risk and failures', [stat('RECONCILIATION', o.reconciliationIssues ? o.reconciliationIssues + ' to check' : 'Clean', o.criticalIssues + ' critical', o.criticalIssues ? 'bad' : 'good'), stat('SUSPICIOUS', String(o.suspicious), 'risk flags in range', o.suspicious ? 'warn' : ''), stat('FAILED PAYMENTS', String(o.failedPayments)), stat('FAILED PAYOUTS', String(o.failedPayouts))])}
    <section class="an-charts">
      ${barChart('ch-purchases', 'Purchases', s.keys, s.purchases, usd)}
      ${barChart('ch-payouts', 'Payouts completed', s.keys, s.payouts, usd)}
      ${barChart('ch-promo', 'Legacy Tokens issued (old records)', s.keys, s.promo, tok)}
      ${barChart('ch-fees', 'Token-match platform fees', s.keys, s.fees, tok)}
      ${barChart('ch-players', 'Active players per day (player-days)', s.keys, s.players, (v) => String(v))}
      ${barChart('ch-cash', 'Real Money prizes awarded', s.keys, s.cashPrizes, usd)}
    </section>
    ${owner ? `<section class="panel"><div class="panel-body fin-inline"><b>Export this range:</b>${['ledger', 'journal', 'audit', 'players', 'claims'].map(exp).join('')}</div></section>` : ''}`);
}

function playersPage(db, user, q = '', pageNo = 1) {
  const query = String(q || '').trim().toLowerCase();
  // Every player, 100 per page.
  const all = (db.users || []).filter((u) => !query || String(u.username || '').toLowerCase().includes(query) || u.id === query || String(u.discordUsername || '').toLowerCase().includes(query));
  const pages = Math.max(1, Math.ceil(all.length / 100)), pg = Math.min(pages, Math.max(1, Math.floor(Number(pageNo)) || 1));
  const list = all.slice((pg - 1) * 100, pg * 100);
  const showBal = roles.isOwner(user) || roles.can(db, user, 'view_balances');
  const rows = list.map((u) => { const p = A.playerFinance(db, u); return `<tr><td><a href="/admin/analytics/players/${esc(u.id)}">@${esc(u.username)}</a><small>${esc(u.id)}</small></td><td>${showBal ? esc(tok(p.pools.promo)) : '••••'}</td><td>${showBal ? esc(tok(p.pools.funded + p.pools.funded_pending)) : '••••'}</td><td>${showBal ? usd(p.cash.available) : '••••'}</td><td>${usd(p.purchasesCents)}</td><td>${usd(p.winningsCents)}</td><td>${usd(p.withdrawnCents)}</td><td>${p.holds.length ? '<span class="fin-status fin-status-failed">hold</span>' : ''}${p.flags.length ? ` <span class="fin-status fin-status-waiting">${p.flags.length} flag${p.flags.length === 1 ? '' : 's'}</span>` : ''}</td></tr>`; }).join('') || '<tr><td colspan="8" class="sec-empty">No player matches.</td></tr>';
  return shell(db, user, 'Players', 'players', `<form method="get" action="/admin/analytics/players" class="fin-inline an-search" role="search"><input name="q" value="${esc(q)}" placeholder="Username, Discord name or account ID" aria-label="Search players"><button class="secondary small" type="submit">Search</button></form>
    <section class="panel"><div class="table-wrap"><table class="sec-table"><thead><tr><th>Player</th><th>Legacy</th><th>Backed</th><th>Real Money</th><th>Purchases</th><th>Winnings</th><th>Withdrawn</th><th>Flags</th></tr></thead><tbody>${rows}</tbody></table></div>${pages > 1 ? `<div class="panel-body fin-inline">${pg > 1 ? `<a class="button secondary small" href="/admin/analytics/players?q=${encodeURIComponent(q)}&page=${pg - 1}">Previous</a>` : ''}<span>Page ${pg} of ${pages} · ${all.length} players</span>${pg < pages ? `<a class="button secondary small" href="/admin/analytics/players?q=${encodeURIComponent(q)}&page=${pg + 1}">Next</a>` : ''}</div>` : `<div class="panel-body muted">${all.length} players</div>`}</section>`);
}

function playerPage(db, user, u, { session = null, message = '' } = {}) {
  const p = A.playerFinance(db, u);
  const showBal = roles.isOwner(user) || roles.can(db, user, 'view_balances');
  const mask = (v) => showBal ? v : '••••';
  const stat = (label, value) => `<article class="stat"><div class="stat-label">${esc(label)}</div><div class="stat-value">${esc(value)}</div></article>`;
  const ledger = (db.ledger || []).filter((e) => e.userId === u.id).slice().reverse().slice(0, 300);
  const jrows = (db.finance?.journal || []).filter((e) => e.lines.some((l) => l.account.startsWith('player:' + u.id + ':'))).slice().reverse().slice(0, 200);
  return shell(db, user, '@' + u.username, 'players', `${message ? `<div class="notice">${esc(message)}</div>` : ''}<section class="panel"><div class="panel-head"><div><h3>@${esc(u.username)}</h3><span>${esc(u.id)} · Discord ${esc(p.discord || '—')} · Roblox ${esc(p.roblox || '—')} · joined ${t(u.createdAt, 'date')}</span></div></div>
    <div class="an-stats">${[stat('LEGACY (UNBACKED)', mask(tok(p.pools.promo))), stat('BACKED (CLEARING)', mask(tok(p.pools.funded_pending))), stat('BACKED', mask(tok(p.pools.funded))), stat('LOCKED', mask(tok(p.locked))), stat('REAL MONEY AVAILABLE', mask(usd(p.cash.available))), stat('ON HOLD', mask(usd(p.cash.hold))), stat('PENDING WITHDRAWAL', mask(usd(p.cash.withdrawal))), stat('WITHDRAWN', usd(p.withdrawnCents)), stat('PURCHASES', usd(p.purchasesCents)), stat('GIFT CARDS BOUGHT · REDEEMED', p.giftcardsBought + ' · ' + p.giftcardsRedeemed), stat('RECEIVED · SPENT (SHOP, VIP, TIPS)', tok(p.tokensReceived) + ' · ' + tok(p.tokensSpent)), stat('FROM STAFF', tok(p.fromStaff)), stat('SHOP · VIP SPENDING', tok(p.shopSpendingTokens) + ' · ' + tok(p.vipPurchasesTokens)), stat('TOURNAMENT AWARDS', tok(p.tournamentAwardsTokens)), stat('OWNER · STAFF GRANTS', tok(p.ownerGrantsTokens) + ' · ' + tok(p.staffGrantsTokens)), stat('MATCH ENTRIES · WINNINGS', tok(p.matchEntrySpendingTokens) + ' · ' + tok(p.matchWinningsTokens)), stat('SHOP REFUNDS', tok(p.shopRefundsTokens)), stat('CASH WINNINGS', usd(p.winningsCents)), stat('MATCHES WON · LOST', p.wins + ' · ' + p.losses), stat('REFUNDS', usd(p.refundsCents)), stat('CHARGEBACKS', String(p.chargebacks))].join('')}</div>
    ${p.flags.length || u.accountStanding !== 'good' ? `<div class="panel-body"><b>Restrictions and flags:</b><ul>${[u.accountStanding && u.accountStanding !== 'good' ? `<li>Account: ${esc(u.accountStanding)}</li>` : '', ...p.flags.map((f) => `<li>${esc(f.type)}: ${esc(f.detail)} (${t(f.createdAt)})</li>`)].join('')}</ul></div>` : ''}
    ${p.holds.length ? `<div class="panel-head" id="payment-holds"><div><h3>Payment holds</h3><span>A refund or dispute hold ends on its own once nothing is owed for its order and no dispute is open; a chargeback hold stays until the owner lifts it. Lifting one by hand (owner only) needs a reason and is recorded.</span></div></div>${require('./financehtml').paymentHoldsTable(db, user, { userId: u.id, next: 'analytics', lock: require('./mfa').enabled(user) && require('./mfa').fresh(session, require('./financeAdmin').settings(db).mfaWindowMinutes) ? '' : ' disabled' })}` : ''}</section>
    <section class="panel"><div class="panel-head"><div><h3>Token transactions</h3><span>Every credit shows where it came from.</span></div></div><div class="table-wrap"><table class="sec-table"><thead><tr><th>When</th><th>Type</th><th>Pool</th><th>Amount</th><th>After</th><th>Origin</th><th>ID</th></tr></thead><tbody>${ledger.map((e) => `<tr><td>${t(e.createdAt)}</td><td>${esc(e.type)}</td><td>${esc(finance.POOL_LABELS[finance.poolOf(e)])}</td><td>${showBal || e.amountCents < 0 ? esc(tok(e.amountCents)) : '••••'}</td><td>${showBal && e.balanceAfterCents !== undefined ? esc(tok(e.balanceAfterCents)) : '••••'}</td><td>${e.amountCents > 0 ? esc(A.originOf(db, e)) : ''}</td><td><code>${esc(e.id)}</code></td></tr>`).join('') || '<tr><td colspan="7" class="sec-empty">No transactions.</td></tr>'}</tbody></table></div></section>
    <section class="panel"><div class="panel-head"><div><h3>Real Money movements</h3><span>From the finance journal.</span></div></div><div class="table-wrap"><table class="sec-table"><thead><tr><th>When</th><th>What</th><th>Lines</th><th>ID</th></tr></thead><tbody>${jrows.map((e) => `<tr><td>${t(e.createdAt)}</td><td>${esc(e.kind)}</td><td>${e.lines.filter((l) => l.account.startsWith('player:' + u.id + ':')).map((l) => esc(l.account.split(':').slice(2).join(':')) + ' ' + esc((l.amount > 0 ? '−' : '+') + usd(Math.abs(l.amount)))).join('<br>')}</td><td><code>${esc(e.id)}</code></td></tr>`).join('') || '<tr><td colspan="4" class="sec-empty">No Real Money yet.</td></tr>'}</tbody></table></div></section>`);
}

// Every Token created by a person (owner, staff, Token requests, gift cards they made, giveaways):
// who gave it, to whom, how much, which funding class, why and exactly when.
function issuedPage(db, user, r) {
  const ISSUE = new Set(['admin_adjustment', 'admin_credit', 'promo_grant', 'funded_grant', 'staff_grant', 'purchase_bonus', 'test_purchase_credit', 'giveaway_prize', 'tournament_prize', 'referral_reward', 'test_credit']);
  const rows = (db.ledger || []).filter((e) => ISSUE.has(e.type) && Number(e.amountCents) > 0 && A.inRange(e.createdAt, r)).slice().reverse();
  const total = rows.reduce((s2, e) => s2 + Number(e.amountCents), 0);
  const byActor = new Map();
  for (const e of rows) { const k = e.actorUserId || 'system'; byActor.set(k, (byActor.get(k) || 0) + Number(e.amountCents)); }
  return shell(db, user, 'Tokens given', 'issued', `${rangeBar(r, '/admin/analytics/issued')}
    <section class="panel"><div class="panel-head"><div><h3>${esc(tok(total))} given in this range</h3><span>${[...byActor.entries()].map(([k, v]) => (k === 'system' ? 'System (prizes, old starting credits)' : '@' + esc(player(db, k)?.username || k)) + ': ' + tok(v)).join(' · ') || 'Nothing given.'}</span></div></div>
    <div class="table-wrap"><table class="sec-table"><thead><tr><th>When</th><th>Given by</th><th>To</th><th>Amount</th><th>Funding class</th><th>Type</th><th>Why</th><th>Transaction</th></tr></thead><tbody>${rows.slice(0, 1000).map((e) => `<tr><td>${t(e.createdAt, 'datetime')}</td><td>${e.actorUserId ? '@' + esc(player(db, e.actorUserId)?.username || e.actorUserId) : 'System'}</td><td>@${esc(player(db, e.userId)?.username || e.userId)}</td><td>${esc(tok(e.amountCents))}</td><td>${esc(finance.POOL_LABELS[finance.poolOf(e)])}</td><td>${esc(e.type)}</td><td>${esc(e.note || '')}</td><td><code>${esc(e.id)}</code></td></tr>`).join('') || '<tr><td colspan="8" class="sec-empty">No Tokens were given in this range.</td></tr>'}</tbody></table></div></section>`);
}

// Gift cards: who made or bought each card, its value and backing, and every redemption.
function giftcardsPage(db, user, r) {
  const cards = (db.giftCards || []).filter((c) => A.inRange(c.createdAt, r)).slice().reverse();
  const redemptions = (db.giftCards || []).flatMap((c) => (c.redemptions || []).map((x) => ({ card: c, ...x }))).filter((x) => A.inRange(x.redeemedAt, r)).sort((a, b) => Date.parse(b.redeemedAt) - Date.parse(a.redeemedAt));
  const label = (c) => c.code ? '••••' + esc(String(c.code).slice(-4)) : '••••' + esc(c.last4 || '');
  return shell(db, user, 'Gift cards', 'giftcards', `${rangeBar(r, '/admin/analytics/giftcards')}
    <section class="panel"><div class="panel-head"><div><h3>Issued or bought (${cards.length})</h3><span>Staff-made cards are paid for in advance from business funds; paid cards carry the money their buyer paid.</span></div></div>
    <div class="table-wrap"><table class="sec-table"><thead><tr><th>When</th><th>Card</th><th>Value</th><th>Backing</th><th>Made or bought by</th><th>Uses</th><th>Status</th></tr></thead><tbody>${cards.map((c) => `<tr><td>${t(c.createdAt, 'datetime')}</td><td>${label(c)}</td><td>${esc(tok(c.amountCents))}${Number(c.extraCents || c.promoExtraCents) > 0 ? `<small>+ ${esc(tok(c.extraCents || c.promoExtraCents))} extra (owner override)</small>` : ''}</td><td>${c.paid ? 'Paid order ' + esc(c.orderId) : 'Promotional'}</td><td>${c.createdByUserId ? '@' + esc(player(db, c.createdByUserId)?.username || c.createdByUserId) : c.buyerUserId ? 'Bought by @' + esc(player(db, c.buyerUserId)?.username || '?') : '—'}</td><td>${(c.redemptions || []).length} / ${esc(c.maxRedemptions || 1)}</td><td>${c.disabledAt ? 'Disabled' : 'Active'}</td></tr>`).join('') || '<tr><td colspan="7" class="sec-empty">No gift cards in this range.</td></tr>'}</tbody></table></div></section>
    <section class="panel"><div class="panel-head"><div><h3>Redemptions (${redemptions.length})</h3></div></div>
    <div class="table-wrap"><table class="sec-table"><thead><tr><th>When</th><th>Card</th><th>Redeemed by</th><th>Value</th><th>Transaction</th></tr></thead><tbody>${redemptions.map((x) => `<tr><td>${t(x.redeemedAt, 'datetime')}</td><td>${label(x.card)}</td><td>@${esc(player(db, x.userId)?.username || x.userId)}</td><td>${esc(tok(x.card.amountCents))}</td><td><code>${esc(x.transactionId || '')}</code></td></tr>`).join('') || '<tr><td colspan="5" class="sec-empty">No redemptions in this range.</td></tr>'}</tbody></table></div></section>`);
}

function auditPage(db, user, r, filters) {
  const rows = A.auditRows(db, r, filters).slice(0, 500);
  const name = (id) => player(db, id)?.username || '';
  return shell(db, user, 'Audit', 'audit', `${rangeBar(r, '/admin/analytics/audit', (filters.actor ? '&actor=' + encodeURIComponent(filters.actor) : '') + (filters.action ? '&action=' + encodeURIComponent(filters.action) : ''))}
    <form method="get" action="/admin/analytics/audit" class="fin-inline an-search"><input type="hidden" name="range" value="${esc(r.preset)}"><input name="actor" value="${esc(filters.actor || '')}" placeholder="Staff @username" aria-label="Staff member"><input name="action" value="${esc(filters.action || '')}" placeholder="Action contains (grant, withdrawal, gift_card…)" aria-label="Action"><button class="secondary small" type="submit">Filter</button></form>
    <section class="panel"><div class="table-wrap"><table class="sec-table"><thead><tr><th>When</th><th>Who</th><th>Role</th><th>Action</th><th>Target</th><th>Amount / details</th><th>Reason</th></tr></thead><tbody>${rows.map((e) => { const a = e.after || {}; const amt = a.amountCents !== undefined ? (a.kind === 'cash' ? usd(a.amountCents) : tok(a.amountCents)) : ''; return `<tr><td>${t(e.createdAt, 'datetime')}</td><td>${e.actorUserId ? '@' + esc(name(e.actorUserId)) : 'System'}</td><td>${esc(e.actorRole || '')}</td><td>${esc(e.action)}</td><td>${esc(e.targetType || '')}${e.targetType === 'user' ? ' @' + esc(name(e.targetId)) : e.targetId ? ' ' + esc(e.targetId) : ''}</td><td>${esc(amt)}${a.fundingSourceId ? `<small>funding ${esc(a.fundingSourceId)}</small>` : ''}${a.transactionId ? `<small>${esc(a.transactionId)}</small>` : ''}</td><td>${esc(e.reason || '')}</td></tr>`; }).join('') || '<tr><td colspan="7" class="sec-empty">No financial actions in this range.</td></tr>'}</tbody></table></div></section>`);
}

module.exports = { issuedPage, giftcardsPage, overviewPage, playersPage, playerPage, auditPage, barChart };
