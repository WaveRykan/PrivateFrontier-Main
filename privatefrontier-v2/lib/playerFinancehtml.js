// Owner-only player finance dashboard (Admin → Finance → Players): search any player and see
// every balance type separately (never one mixed total), straight from the ledgers and the
// journal; Bonus Token rules and the player's switch; reason-based adjustments with reversal and
// appeal tickets; and the player's money history.
const base = require('./html');
const { esc } = base;
const promo = require('./promo');
const adj = require('./adjustments');

const tokens = (c) => (Number(c || 0) / 100).toLocaleString('en-US', { maximumFractionDigits: 2 });
const usd = (c) => '$' + (Number(c || 0) / 100).toFixed(2);
const when = (iso) => base.localTime(iso, 'short');
const tile = (labelText, value, sub = '', tone = '') => `<article class="pfd-tile ${tone}"><small>${esc(labelText)}</small><b>${esc(value)}</b>${sub ? `<span>${esc(sub)}</span>` : ''}</article>`;

function nav(active) {
  return `<nav class="pfd-tabs"><a href="/admin/finance"${active === 'finance' ? ' class="active"' : ''}>Finance overview</a><a href="/admin/finance/players"${active === 'players' ? ' class="active"' : ''}>Players</a></nav>`;
}
// The owner's ON/OFF switch for Bonus Tokens as a customer feature, with who holds Bonus Tokens and
// which Bonus prizes are still promised (both stay as they are when the switch is off).
function bonusFeaturePanel(db, locked) {
  const f = promo.featureState(db), list = promo.holders(db), dues = promo.openObligations(db);
  const by = f.changedBy ? (db.users || []).find((u) => u.id === f.changedBy) : null;
  const name = (uid) => '@' + ((db.users || []).find((u) => u.id === uid)?.username || uid);
  const holderRows = list.slice(0, 25).map((h) => `<tr><td><a href="/admin/finance/players/${esc(h.userId)}">${esc(name(h.userId))}</a></td><td>${esc(tokens(h.cents))}</td></tr>`).join('');
  const dueRows = dues.map((d) => `<tr><td>${esc(d.kind)}</td><td>${esc(d.title || d.id)}${d.userId ? ' · ' + esc(name(d.userId)) : ''}</td><td>${esc(tokens(d.cents))}</td></tr>`).join('');
  return `<section class="panel" id="bonus-feature"><div class="panel-head"><div><h3>Bonus Tokens · ${f.enabled ? 'ON' : 'OFF'}</h3><span>${f.enabled ? 'Customers see their Bonus Token balances, can spend them where the rules allow, and new Bonus Token prizes can be promised.' : 'Hidden from customer pages; no Bonus spending and no new Bonus Token prizes. Balances, history and restrictions stay as they are, nothing is converted, and prizes already promised are still paid.'} Last change: ${f.changedAt ? when(f.changedAt) + (by ? ' by @' + esc(by.username) : '') + (f.reason ? ' · ' + esc(f.reason) : '') : 'never (off by default)'}.</span></div></div>
    <div class="panel-body"><form method="post" action="/admin/finance/bonus-tokens" class="fin-inline" data-confirm="${f.enabled ? 'Switch Bonus Tokens OFF for customers? Balances stay; promised prizes are still paid.' : 'Switch Bonus Tokens ON for customers?'}"><input type="hidden" name="enabled" value="${f.enabled ? '0' : '1'}"><input name="reason" minlength="5" maxlength="300" placeholder="Reason (required)" required${locked}><button class="${f.enabled ? 'danger' : 'primary'}" type="submit"${locked}>${f.enabled ? 'Switch OFF' : 'Switch ON'}</button></form>
    <p class="muted">${esc(String(list.length))} player(s) hold ${esc(tokens(promo.total(db)))} Bonus Tokens · ${esc(String(dues.length))} Bonus prize(s) still promised (${esc(tokens(dues.reduce((s, d) => s + d.cents, 0)))}).</p>
    ${holderRows ? `<details><summary>Holders${list.length > 25 ? ' (largest 25)' : ''}</summary><div class="table-wrap"><table class="sec-table"><thead><tr><th>Player</th><th>Bonus Tokens</th></tr></thead><tbody>${holderRows}</tbody></table></div></details>` : ''}
    ${dueRows ? `<details><summary>Prizes still promised</summary><div class="table-wrap"><table class="sec-table"><thead><tr><th>What</th><th>Where</th><th>Bonus Tokens</th></tr></thead><tbody>${dueRows}</tbody></table></div></details>` : ''}</div></section>`;
}
function promoSettingsForm(db, locked) {
  const s = promo.settings(db);
  return `<form class="panel" method="post" action="/admin/finance/promo" id="bonus-rules">
    <div class="panel-head"><div><h3>Bonus Tokens · global rules</h3><span>Promotional Tokens: never withdrawn, cashed out, transferred or mixed with Tokens. Last change: ${s.changedAt ? when(s.changedAt) : 'never'}${s.reason ? ' · ' + esc(s.reason) : ''}</span></div></div><div class="panel-body pfd-appeal">
    <label class="toggle-row"><span><b>Bonus Token spending</b><small>Off stops every new Bonus purchase at once (purchases already made stay).</small></span><input type="checkbox" name="spendingEnabled" value="1" ${s.spendingEnabled ? 'checked' : ''}${locked}></label>
    <div class="pfd-cats">${promo.CATEGORIES.map(([k, l]) => `<label class="check-inline"><input type="checkbox" name="cat_${k}" value="1" ${s.categories[k] ? 'checked' : ''}${locked}> ${esc(l)}</label>`).join('')}<span class="muted">Never: VIP, gift cards, gifts, tips, match stakes, Real Money, withdrawals.</span></div>
    <label>Monthly cap on Bonus Tokens handed out (Tokens, 0 = no cap)</label><input type="number" name="monthlyCapTokens" min="0" step="1" value="${s.monthlyCapCents / 100}"${locked}>
    <small class="muted">Given in the last 30 days: ${esc(tokens(promo.issuedLast30(db)))} · held by players now: ${esc(tokens(promo.total(db)))}</small>
    <label>Reason (required)</label><input name="reason" minlength="5" maxlength="300" required${locked}>
    <button class="primary" type="submit"${locked}>Save Bonus Token rules</button></div>
  </form>`;
}

function playersPage(db, user, session, { q = '', message = '' } = {}) {
  const mfa = require('./mfa'), fa = require('./financeAdmin');
  const locked = mfa.enabled(user) && mfa.fresh(session, fa.settings(db).mfaWindowMinutes) ? '' : ' disabled';
  const term = String(q || '').trim().toLowerCase().slice(0, 60);
  const matches = term ? (db.users || []).filter((u) => [u.username, u.displayName, u.discordId, u.discordUsername, u.connections?.roblox?.username, u.id].some((v) => String(v || '').toLowerCase().includes(term))).slice(0, 30) : [];
  const rows = matches.map((u) => `<a class="pfd-row" href="/admin/finance/players/${esc(u.id)}"><b>@${esc(u.username)}</b><span>${esc(u.discordUsername || u.discordId || 'no Discord')}</span><span>${u.connections?.roblox?.connected ? 'Roblox: ' + esc(u.connections.roblox.username || 'linked') : 'Roblox not linked'}</span><span>Bonus ${esc(tokens(promo.balance(db, u.id)))}</span></a>`).join('');
  return base.layout({ title: 'Player finance', user, active: 'admin', body: `<main class="app-shell admin-shell pfd-page">${message ? `<div class="notice">${esc(message)}</div>` : ''}
    <section class="page-head"><div><div class="eyebrow">OWNER ONLY</div><h1>Player finance</h1><p class="muted">Every balance type is shown separately, straight from the records. ${locked ? 'Changes need a fresh two-step code (Admin → Finance → Two-step codes).' : 'Two-step code confirmed: changes are open.'}</p></div></section>
    ${nav('players')}
    <form class="panel pfd-search" method="get" action="/admin/finance/players"><input name="q" value="${esc(q)}" placeholder="Search by name, Discord, Roblox or id" autofocus><button class="primary" type="submit">Search</button></form>
    ${term ? `<section class="panel pfd-results">${rows || '<p class="muted">No player found.</p>'}</section>` : ''}
    ${bonusFeaturePanel(db, locked)}
    ${promoSettingsForm(db, locked)}
  </main>` });
}

function playerPage(db, user, session, target, message = '') {
  const mfa = require('./mfa'), fa = require('./financeAdmin'), finance = require('./finance'), cash = require('./cash'), economy = require('./economy');
  const locked = mfa.enabled(user) && mfa.fresh(session, fa.settings(db).mfaWindowMinutes) ? '' : ' disabled';
  const pools = finance.poolBalances(db, target.id), c = cash.cashBalances(db, target.id);
  const lockedTokens = require('./store').userLockedBalance(db, target.id);
  const view = promo.walletView(db, target), ps = promo.settings(db);
  const pmode = promo.playerMode(target);
  const ledger = (db.ledger || []).filter((e) => e.userId === target.id);
  const sum = (types) => ledger.filter((e) => types.includes(e.type)).reduce((s, e) => s + Number(e.amountCents || 0), 0);
  const bonusHist = promo.history(db, target.id, 200);
  const giveawayBonus = bonusHist.filter((e) => e.type === 'giveaway_prize').reduce((s, e) => s + e.amountCents, 0);
  const tournamentBonus = bonusHist.filter((e) => e.type === 'tournament_prize').reduce((s, e) => s + e.amountCents, 0);
  const sales = economy.sales(db).filter((o) => o.userId === target.id).slice().reverse();
  const withdrawals = (db.finance?.withdrawals || []).filter((w) => w.userId === target.id).slice().reverse();
  const adjustments = adj.forUser(db, target.id);
  const owed = (db.finance?.receivables || []).filter((r) => r.userId === target.id && !r.settledAt);
  const giveawayCash = (db.finance?.cashHolds || []).filter((h) => h.userId === target.id && h.giveawayId).reduce((s, h) => s + h.amountCents, 0);
  const key = require('crypto').randomBytes(12).toString('hex');
  const table = (head, body) => `<div class="table-wrap"><table class="sec-table"><thead><tr>${head.map((h) => `<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>${body || `<tr><td colspan="${head.length}" class="muted">Nothing yet.</td></tr>`}</tbody></table></div>`;
  const adjRows = adjustments.map((a) => { const t = adj.appealTicket(db, a); return `<tr><td>${when(a.createdAt)}</td><td>${esc(adj.label(adj.TYPES, a.balanceType))}</td><td>${a.direction === 'credit' ? '+' : '−'}${esc(a.balanceType === 'cash' ? usd(a.amountCents) : tokens(a.amountCents))}${a.owedCents ? ' <small>(' + esc(tokens(a.owedCents)) + ' owed)</small>' : ''}</td><td>${esc(adj.label(adj.REASONS, a.reasonCode))}: ${esc(a.reasonText)}${a.evidence ? '<br><small>Evidence: ' + esc(a.evidence) + '</small>' : ''}${a.orderId ? '<br><small>Corrects purchase ' + esc(a.orderId) + '</small>' : ''}</td><td>${esc(a.balanceType === 'cash' ? usd(a.beforeCents) : tokens(a.beforeCents))} → ${esc(a.afterCents == null ? '…' : a.balanceType === 'cash' ? usd(a.afterCents) : tokens(a.afterCents))}</td><td>@${esc((db.users.find((u) => u.id === a.byUserId) || {}).username || 'owner')}</td><td>${esc(a.status)}${t ? `<br><a href="/support/${esc(t.id)}">Appeal ticket</a>` : ''}</td><td>${a.status === 'done' && !a.reversesId && !a.reversedById ? `<form method="post" action="/admin/finance/adjustments/${esc(a.id)}/reverse" class="pfd-inline"><input type="hidden" name="requestKey" value="${esc(require('crypto').randomBytes(10).toString('hex'))}"><input name="reason" minlength="10" maxlength="500" placeholder="Why reverse?" required${locked}><button class="danger-outline small" type="submit"${locked}>Reverse</button></form>` : ''}</td></tr>`; }).join('');
  return base.layout({ title: 'Player finance', user, active: 'admin', body: `<main class="app-shell admin-shell pfd-page">${message ? `<div class="notice">${esc(message)}</div>` : ''}
    <section class="page-head"><div><div class="eyebrow">OWNER ONLY · PLAYER FINANCE</div><h1>@${esc(target.username)}</h1><p class="muted">Discord: ${esc(target.discordUsername || '—')} (${esc(target.discordId || 'not linked')}) · Roblox: ${target.connections?.roblox?.connected ? esc(target.connections.roblox.username || 'linked') : 'not linked'} · id ${esc(target.id)}</p></div><a class="button secondary small" href="/admin/finance/players">← Players</a></section>
    ${nav('players')}
    <section class="panel"><div class="panel-head"><div><h3>Real Money (USD)</h3><span>From the finance journal. Never estimated from Tokens.</span></div></div><div class="pfd-grid">${tile('Available', usd(c.available))}${tile('On hold', usd(c.hold), 'winnings and grant holds')}${tile('Pending withdrawal', usd(c.withdrawal))}${tile('Locked in matches', usd(c.locked))}</div></section>
    ${(db.finance?.holds || []).some((h) => h.userId === target.id && !h.releasedAt) ? `<section class="panel" id="payment-holds"><div class="panel-head"><div><h3>Payment holds</h3><span>A refund or dispute hold ends on its own once nothing is owed for its order and no dispute is open; a chargeback hold stays until the owner lifts it. Lifting one by hand (owner only) needs a reason and is recorded.</span></div></div>${require('./financehtml').paymentHoldsTable(db, user, { userId: target.id, next: 'players', lock: locked })}</section>` : ''}
    <section class="panel"><div class="panel-head"><div><h3>Backed Tokens</h3><span>1 Token = $1 of real backing.</span></div></div><div class="pfd-grid">${tile('Backed (cleared)', tokens(pools.funded))}${tile('Clearing', tokens(pools.funded_pending), 'payment not settled yet')}${tile('Locked in matches', tokens(Math.abs(lockedTokens)))}${tile('Legacy (frozen)', tokens(pools.promo), 'old unbacked Tokens', 'muted')}</div></section>
    <section class="panel"><div class="panel-head"><div><h3>Bonus Tokens (promotional)</h3><span>Separate ledger. Global spending ${ps.spendingEnabled ? 'ON' : 'OFF'} · this player: ${esc(pmode === 'follow' ? 'follows the global switch' : pmode)}.</span></div></div><div class="pfd-grid">${tile('Bonus balance', tokens(view.balanceCents))}${tile('Spendable now', tokens(view.spendableCents), view.allowed.length ? 'for: ' + view.allowed.join(', ') : '')}${tile('Restricted', tokens(view.restrictedCents), view.restrictedCents ? view.line : '')}${tile('Won in giveaways / tournaments', tokens(giveawayBonus) + ' / ' + tokens(tournamentBonus))}</div>
      <form class="pfd-inline-form" method="post" action="/admin/finance/players/${esc(target.id)}/promo-mode"><label>Bonus spending for this player<select name="mode"${locked}><option value="follow"${pmode === 'follow' ? ' selected' : ''}>Follow the global switch</option><option value="enabled"${pmode === 'enabled' ? ' selected' : ''}>Enabled (when global is on)</option><option value="disabled"${pmode === 'disabled' ? ' selected' : ''}>Disabled</option></select></label><input name="reason" minlength="5" maxlength="300" placeholder="Reason (required)" required${locked}><button class="primary small" type="submit"${locked}>Save</button>${target.promoSpending?.changedAt ? `<small class="muted">Last change ${when(target.promoSpending.changedAt)} by @${esc((db.users.find((u) => u.id === target.promoSpending.changedBy) || {}).username || 'owner')}: ${esc(target.promoSpending.reason || '')}</small>` : ''}</form></section>
    <section class="panel" id="adjust"><div class="panel-head"><div><h3>Adjust a balance</h3><span>For a documented reason only. The player is told and can appeal for ${adj.APPEAL_DAYS} days. Real-Money deductions are not enabled.</span></div></div>
      <form class="pfd-adjust" method="post" action="/admin/finance/adjustments"><input type="hidden" name="userId" value="${esc(target.id)}"><input type="hidden" name="requestKey" value="${key}">
        <label>Balance<select name="balanceType"${locked}>${adj.TYPES.map(([k, l]) => `<option value="${k}">${esc(l)}</option>`).join('')}</select></label>
        <label>Credit or debit<select name="direction"${locked}><option value="credit">Credit (add)</option><option value="debit">Debit (remove)</option></select></label>
        <label>Amount<input type="number" name="amount" min="0.01" step="0.01" required${locked}></label>
        <label>Reason<select name="reasonCode"${locked}>${adj.REASONS.map(([k, l]) => `<option value="${k}">${esc(l)}</option>`).join('')}</select></label>
        <label class="wide">Explanation (shown to the player)<input name="reasonText" minlength="10" maxlength="500" required${locked}></label>
        <label class="wide">Evidence / reference<input name="evidence" maxlength="300" placeholder="Order id, ticket, payment reference …"${locked}></label>
        <label class="wide">Purchase this corrects (backed Token debits)<select name="orderId"${locked}><option value="">Not chosen (needed for refund, chargeback and payment reasons)</option><option value="none">Not a TokenBlox purchase</option>${adj.purchasesOf(db, target.id).slice().reverse().map((o) => { const left = adj.correctableLeft(db, o); const gone = ['refunded', 'charged_back'].includes(o.status); return `<option value="${esc(o.id)}"${gone || !left ? ' disabled' : ''}>${esc(o.id)} · ${esc(tokens(o.tokens))} Tokens · ${esc(o.status)}${gone ? '' : ' · ' + esc(tokens(left)) + ' left to correct'}</option>`; }).join('')}</select></label>
        <label class="wide">Type to confirm: <b>${esc(adj.CONFIRM)}</b><input name="confirm" maxlength="80" required autocomplete="off"${locked}></label>
        <button class="danger" type="submit"${locked}>Apply adjustment</button></form></section>
    <section class="panel"><div class="panel-head"><div><h3>Adjustments</h3><span>Before → after balance, who and why. Reversal writes the opposite adjustment.</span></div></div>${table(['When', 'Balance', 'Amount', 'Reason', 'Before → after', 'By', 'Status', ''], adjRows)}${owed.length ? `<p class="muted">Owed (not taken because already spent): ${esc(tokens(owed.reduce((s, r) => s + r.amountCents, 0)))} Tokens.</p>` : ''}</section>
    <section class="panel"><div class="panel-head"><div><h3>Winnings</h3></div></div><div class="pfd-grid">${tile('Giveaways (Tokens)', tokens(sum(['giveaway_prize'])))}${tile('Giveaways (Real Money)', usd(giveawayCash))}${tile('Tournaments (Tokens)', tokens(sum(['tournament_prize'])))}${tile('Matches (Tokens)', tokens(sum(['match_prize'])))}</div></section>
    <section class="panel"><div class="panel-head"><div><h3>Purchases and refunds</h3></div></div>${table(['When', 'Item', 'Price', 'Paid with', 'Status'], sales.slice(0, 40).map((o) => `<tr><td>${when(o.createdAt)}</td><td>${esc(o.name)}</td><td>${esc(tokens(o.priceCents))}</td><td>${o.paidBonusCents ? 'Bonus Tokens' : o.paidCashCents ? 'Real Money' : o.paidLegacyCents ? 'Tokens (incl. legacy)' : 'Tokens'}</td><td>${esc(o.status)}</td></tr>`).join(''))}</section>
    <section class="panel"><div class="panel-head"><div><h3>Withdrawals</h3></div></div>${table(['When', 'Amount', 'Status'], withdrawals.slice(0, 30).map((w) => `<tr><td>${when(w.createdAt)}</td><td>${esc(usd(w.amountCents))}</td><td>${esc(w.status)}</td></tr>`).join(''))}</section>
    <section class="panel"><div class="panel-head"><div><h3>Token transactions</h3><span>Newest 60 ledger entries (each pool separate).</span></div></div>${table(['When', 'Type', 'Pool', 'Amount', 'Note'], ledger.slice(-60).reverse().map((e) => `<tr><td>${when(e.createdAt)}</td><td>${esc(e.type)}</td><td>${esc(finance.POOL_LABELS ? (finance.POOL_LABELS[e.pool] || e.pool || 'legacy') : e.pool)}</td><td>${Number(e.amountCents) > 0 ? '+' : ''}${esc(tokens(e.amountCents))}</td><td>${esc(e.note || '')}</td></tr>`).join(''))}</section>
    <section class="panel"><div class="panel-head"><div><h3>Bonus Token transactions</h3></div></div>${table(['When', 'Type', 'Amount', 'Balance after', 'Note'], bonusHist.slice(0, 60).map((e) => `<tr><td>${when(e.createdAt)}</td><td>${esc(e.type)}</td><td>${e.amountCents > 0 ? '+' : ''}${esc(tokens(e.amountCents))}</td><td>${esc(tokens(e.balanceAfterCents))}</td><td>${esc(e.note || '')}</td></tr>`).join(''))}</section>
  </main>` });
}

// The player's own view of one adjustment, with the appeal (a normal support ticket).
function adjustmentPage(db, user, a, message = '') {
  const open = adj.appealOpen(a), ticket = adj.appealTicket(db, a);
  const amt = a.balanceType === 'cash' ? usd(a.amountCents) : tokens(a.amountCents) + (a.balanceType === 'bonus' ? ' Bonus Tokens' : ' Tokens');
  return base.layout({ title: 'Balance correction', user, active: 'wallet', body: `<main class="app-shell pfd-page">${message ? `<div class="notice">${esc(message)}</div>` : ''}
    <section class="page-head"><div><div class="eyebrow">WALLET</div><h1>Balance correction</h1><p class="muted">${when(a.createdAt)}</p></div><a class="button secondary small" href="/wallet">← Wallet</a></section>
    <section class="panel"><div class="panel-body"><dl class="cash-rows"><div><dt>What changed</dt><dd>${a.status === 'waiting' ? 'Pending: ' + esc(amt) + ' (not added yet; you will be told when it is)' : ['cancelled', 'failed'].includes(a.status) ? 'Not added: the pending credit of ' + esc(amt) + ' was ' + (a.status === 'failed' ? 'not completed' : 'cancelled') : (a.direction === 'credit' ? 'Added ' : 'Removed ') + esc(a.direction === 'debit' && a.owedCents ? (a.balanceType === 'cash' ? usd(a.appliedCents) : tokens(a.appliedCents) + ' Tokens') : amt)}${a.owedCents ? ' (' + esc(tokens(a.owedCents)) + ' Tokens recorded as owed)' : ''}</dd></div><div><dt>Reason</dt><dd>${esc(adj.label(adj.REASONS, a.reasonCode))}: ${esc(a.reasonText)}</dd></div><div><dt>Status</dt><dd>${esc(a.status)}</dd></div></dl></div></section>
    ${ticket ? `<section class="panel"><div class="panel-body"><p>Your appeal is <a href="/support/${esc(ticket.id)}">support ticket ${esc(ticket.id)}</a>.</p></div></section>` : open ? `<form class="panel" method="post" action="/support"><div class="panel-head"><div><h3>Appeal</h3><span>You can appeal within ${adj.APPEAL_DAYS} days. Staff and the owner review it in a support ticket.</span></div></div><div class="panel-body pfd-appeal"><input type="hidden" name="category" value="payment"><label for="appealText">Why do you disagree?</label><textarea id="appealText" name="details" rows="5" minlength="40" maxlength="3000" required>Appeal of balance correction ${esc(a.id)}: </textarea><button class="primary" type="submit">Send appeal</button></div></form>` : '<section class="panel"><div class="panel-body"><p class="muted">The appeal window has ended.</p></div></section>'}
  </main>` });
}

module.exports = { playersPage, playerPage, adjustmentPage };
