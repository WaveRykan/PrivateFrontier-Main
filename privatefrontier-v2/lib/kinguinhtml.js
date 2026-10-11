// Admin → Gift card store → Kinguin (owner only; lib/kinguin.js). Built from the gift card store's
// own panels, tables and form fields (gc-* classes); the few kg-* rules are at the end of
// public/styles.css. Secrets are never shown: only whether each one is set.
const base = require('./html');
const gs = require('./giftshop');
const gsv = require('./giftshophtml');
const kinguin = require('./kinguin');
const fx = require('./fx');
const countries = require('./countries');
const { money } = require('./store');
const { jsonForScript } = require('./csp');

const esc = base.esc;
const usd = (c) => (c < 0 ? '−$' : '$') + (Math.abs(Number(c)) / 100).toFixed(2);
const eur = (c) => (c === null || c === undefined ? '—' : esc(kinguin.eurText(c)));
const STATUS_TEXT = { queued: 'Waiting to be placed', submitting: 'Being placed', processing: 'Placed · waiting for the key', unknown: 'Unclear · looking it up', needs_review: 'Needs you', delivered: 'Delivered', failed: 'Failed · Tokens returned' };
const STATUS_TONE = { delivered: 'ok', failed: 'muted', needs_review: 'bad', unknown: 'warn' };

function tile(label, value, note, tone = '') {
  return `<div class="kg-tile${tone ? ' ' + tone : ''}"><small>${esc(label)}</small><b>${value}</b><span>${note}</span></div>`;
}
function status(db, opts = {}) {
  const c = kinguin.config(), set = kinguin.settings(db), s = kinguin.state(db), rate = fx.current(db), usable = fx.usable(db);
  const bal = s.balance;
  const closed = kinguin.closedReason(db), live = kinguin.realOrders() && !kinguin.simulatedOnly();
  const modeText = c.mode === 'production' ? (live ? 'PRODUCTION · REAL ORDERS ON' : 'PRODUCTION · READ-ONLY') : 'SANDBOX';
  return `<div class="kg-tiles">
    ${tile('CONNECTION', kinguin.configured() ? 'Connected' : 'Not connected', 'API key ' + (kinguin.configured() ? 'set' : '<b>missing</b> (KINGUIN_API_KEY)') + ' · webhook secret ' + (kinguin.webhookConfigured() ? 'set' : 'not set (KINGUIN_WEBHOOK_SECRET)') + ' · <b>' + modeText + '</b>', kinguin.configured() ? 'ok' : 'warn')}
    ${tile('PLAYER PURCHASES', closed ? 'Closed' : live ? 'Open · real orders' : 'Open · simulated', esc(closed || (live ? 'Players buy with real Tokens; orders spend your Kinguin balance.' : c.mode === 'production' ? 'Sandbox site: orders are simulated, nothing is bought at Kinguin.' : 'Sandbox test purchases on this sandbox site.')), closed ? 'warn' : live ? 'bad' : 'ok')}
    ${tile('KINGUIN BALANCE', bal?.eurCents !== undefined && bal?.eurCents !== null ? eur(bal.eurCents) : '—', bal?.error ? esc(bal.error) : bal?.at ? 'Checked ' + base.localTime(bal.at, 'short') + '. Top it up at Kinguin.' : 'Shown once Kinguin is connected.', bal?.error ? 'warn' : '')}
    ${tile('EUR → USD (ECB)', rate ? '1 EUR = ' + esc(rate.rate) + ' USD' : '—', rate ? 'Reference rate of ' + esc(rate.date) + (usable.error ? ' · <b>too old: purchases paused</b>' : ' · used for new orders') : esc(s.fxError?.message || 'Loaded by the background job once Kinguin is connected.'), rate && !usable.error ? 'ok' : 'warn')}
  </div>
  ${livePanel(db, opts)}
  <form class="panel kg-settings" method="post" action="/admin/gift-store/kinguin/settings"><div class="panel-head"><div><h3>Settings</h3><span>Owner only. The fee allowance is added to Kinguin's cost (after the exchange rate) when checking that a sale covers its cost.</span></div></div><div class="gc-admin-grid">
    <label class="check-inline gc-wide"><input type="checkbox" name="enabled" value="1"${set.enabled ? ' checked' : ''}><span>Kinguin gift cards are on (they show in the store when the connection allows purchases)</span></label>
    <label class="field"><span>Fee allowance (% of Kinguin's cost)</span><input type="number" name="feePercent" min="0" max="50" step="0.01" value="${set.feeBps / 100}"></label>
    <label class="field"><span>Fee allowance per order ($)</span><input type="number" name="feeFixed" min="0" max="100" step="0.01" value="${(set.feeFixedCents / 100).toFixed(2)}"></label>
    <label class="field"><span>Oldest ECB rate allowed (days)</span><input type="number" name="maxRateAgeDays" min="1" max="10" step="1" value="${set.maxRateAgeDays}"></label>
    <label class="field"><span>Kinguin gift cards per player per 24 hours</span><input type="number" name="limitPerPlayer" min="1" max="50" step="1" value="${set.limitPerPlayer}"></label>
    <label class="check-inline gc-wide"><input type="checkbox" name="showImages" value="1"${set.showImages ? ' checked' : ''}><span>Show Kinguin's product pictures in the store (only if Kinguin allows it for your store; otherwise cards are drawn in their colour)</span></label>
  </div><div class="gc-admin-form-actions"><button class="primary" type="submit">Save settings</button></div></form>`;
}

// Real orders, the Kinguin balance in TokenBlox's books, the connection check and the webhook log.
// Real orders are switched only on Railway (KINGUIN_ENV=production + KINGUIN_LIVE_ORDERS=true).
function livePanel(db, { check = null, mfaFresh = false } = {}) {
  const c = kinguin.config(), live = kinguin.realOrders() && !kinguin.simulatedOnly(), s = kinguin.state(db);
  const head = c.mode !== 'production'
    ? `<h3>Sandbox Kinguin</h3><span>KINGUIN_ENV is not production: orders go to Kinguin's sandbox and run only on a site in sandbox money mode.</span>`
    : kinguin.realOrders() && !live
      ? `<h3>Simulated orders (sandbox site)</h3><span>KINGUIN_LIVE_ORDERS=true is set, but this site is in sandbox money mode: purchases with dummy Tokens are always simulated, nothing is bought at Kinguin.</span>`
    : live
      ? `<h3>Real Kinguin orders are ON</h3><span>KINGUIN_LIVE_ORDERS=true is set on the server. Player purchases place real orders and spend your Kinguin balance. To stop them, remove the variable on Railway (or switch Kinguin gift cards off below).</span>`
      : `<h3>Read-only: no real orders</h3><span>Products, prices, stock and your balance come from the real Kinguin store, but nothing that buys or returns anything is sent. To turn real purchases on, set <code>KINGUIN_LIVE_ORDERS=true</code> on Railway and redeploy.</span>`;
  const books = kinguin.booksBalance(db), bal = s.balance;
  const sources = kinguin.topUpSources(db);
  const steps = check ? `<ul class="kg-check">${check.steps.map((x) => `<li class="${x.ok ? 'kg-ok' : 'kg-bad'}"><b>${esc(x.name)}</b> ${x.ok ? '✓' : '✗'} ${esc(x.text)}</li>`).join('')}<li><b>Mode</b> ${esc(check.mode)} · real orders ${check.realOrders ? 'ON' : 'off'} · webhook secret ${check.webhookSecret ? 'set' : 'not set'}</li></ul>` : '';
  const hooks = s.webhookEvents.slice(-12).reverse().map((e) => `<tr><td>${base.localTime(e.at, 'short')}</td><td>${esc(e.name)}${e.known === false ? ' <small class="muted">(not used, logged)</small>' : ''}</td><td>${esc(e.ref || '')}${e.status ? ' · ' + esc(e.status) : ''}${e.matched === false ? ' <small class="muted">no match here</small>' : ''}</td></tr>`).join('');
  return `<section class="panel kg-live${live ? ' on' : ''}" id="live"><div class="panel-head"><div>${head}</div><div><a class="button secondary small" href="/admin/gift-store/kinguin?check=1#live">Check connection</a></div></div>
    ${steps ? `<p class="muted kg-note">Connection check ${base.localTime(check.at, 'short')} (read-only: balance, catalog and one of your products; nothing is bought):</p>${steps}` : ''}
    <div class="kg-tiles kg-books">
      ${tile('BALANCE IN YOUR BOOKS', esc(usd(books)), 'Recorded top-ups minus the cost of delivered orders (USD at each order\'s ECB rate).', books < 0 ? 'warn' : '')}
      ${tile('BALANCE AT KINGUIN', bal?.eurCents !== undefined && bal?.eurCents !== null ? eur(bal.eurCents) : '—', 'In EUR, from Kinguin. A big gap to your books means a top-up or a cost is not recorded.', '')}
    </div>
    <form class="kg-topup" method="post" action="/admin/gift-store/kinguin/topup" autocomplete="off"><div class="gc-admin-grid">
      <p class="muted gc-wide kg-note">Record each top-up of your Kinguin balance so the books follow it (owner and two-step code). Money from the business is allowed only above the player-money reserve.</p>
      <label class="field"><span>Amount paid (USD)</span><input type="number" name="amountUsd" min="0.01" max="100000" step="0.01" required></label>
      <label class="field"><span>Kinguin credited (EUR, optional)</span><input type="number" name="amountEur" min="0.01" max="100000" step="0.01"></label>
      <label class="field"><span>Paid from</span><select name="source"><option value="owner">My own money (owner capital)</option>${sources.map((x) => `<option value="${esc(x.account)}">${esc(x.account)} (${esc(usd(x.cents))})</option>`).join('')}</select></label>
      <label class="field"><span>Kinguin top-up reference</span><input name="reference" minlength="3" maxlength="80" required></label>
      <label class="field"><span>Two-step code${mfaFresh ? ' (confirmed, not needed)' : ''}</span><input name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="20"${mfaFresh ? '' : ' required'}></label>
    </div><div class="gc-admin-form-actions"><button class="primary" type="submit">Record top-up</button></div></form>
    <h4 class="kg-sub">Webhooks received</h4>${hooks ? `<div class="table-wrap"><table class="sec-table"><thead><tr><th>When</th><th>Event</th><th>Order / product</th></tr></thead><tbody>${hooks}</tbody></table></div>` : '<p class="muted kg-note">No webhooks yet. In Kinguin → your store → WEBHOOKS, send product.update, order.complete and order.status to https://&lt;your site&gt;/api/kinguin/webhook with the same secret as KINGUIN_WEBHOOK_SECRET.</p>'}
  </section>`;
}

function searchPanel(db, { q, giftOnly, search }) {
  const rows = search?.ok ? search.list.map((p) => `<tr><td><b>${esc(p.name)}</b><small class="gc-sub">${esc(p.platform)} · ${esc(p.regionalLimitations || 'Region not given')}${p.countryLimitation.length ? ' · not sold to ' + p.countryLimitation.length + ' countr' + (p.countryLimitation.length === 1 ? 'y' : 'ies') : ''}${p.isPreorder ? ' · <b>pre-order (cannot be sold)</b>' : ''}</small></td><td>${eur(p.priceEurCents)}</td><td>${p.textQty} text · ${p.qty} total</td><td>${gs.state(db).cards.some((c) => c.kinguin?.productId === p.productId) ? '<span class="muted">In the store</span>' : p.isPreorder ? '' : `<a class="button secondary small" href="/admin/gift-store/kinguin?add=${encodeURIComponent(p.productId)}#add">Add</a>`}</td></tr>`).join('') : '';
  return `<section class="panel" id="search"><div class="panel-head"><div><h3>Find a Kinguin product</h3><span>Nothing is listed on its own: you choose each product, its Token price and its limits.</span></div></div>
    <form class="kg-search" method="get" action="/admin/gift-store/kinguin#search"><input type="search" name="q" value="${esc(q)}" minlength="3" maxlength="60" placeholder="Product name, at least 3 letters (for example Roblox)" aria-label="Search Kinguin products" required><label class="check-inline"><input type="checkbox" name="all" value="1"${giftOnly ? '' : ' checked'}><span>Include products not tagged as gift cards (prepaid)</span></label><button class="primary" type="submit"${kinguin.configured() ? '' : ' disabled'}>Search Kinguin</button></form>
    ${search?.error ? `<p class="error">${esc(search.error)}</p>` : ''}
    ${search?.ok ? (rows ? `<div class="table-wrap"><table class="sec-table"><thead><tr><th>Product</th><th>Price</th><th>Stock</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>` : '<p class="muted gc-empty">No products found.</p>') : ''}
  </section>`;
}

// The gift card form for a Kinguin product (add) or a Kinguin card (edit).
function cardForm(db, { product, card }) {
  const c = card || null, k = c?.kinguin || {};
  const field = (label, html, wide = false) => `<label class="field${wide ? ' gc-wide' : ''}"><span>${label}</span>${html}</label>`;
  const maxCost = k.maxCostEurCents || product.priceEurCents || 0;
  const minPrice = kinguin.minimumPriceCents(db, maxCost);
  const action = c ? '/admin/gift-store/kinguin/cards/' + esc(c.id) : '/admin/gift-store/kinguin/products/' + esc(product.productId);
  const excluded = product.countryLimitation.map((cc) => countries.NAME.get(cc) || cc);
  return `<form class="panel gc-admin-form" method="post" action="${action}" id="${c ? 'edit' : 'add'}"><div class="panel-head"><div><h3>${c ? 'Edit ' + esc(c.name) : 'Add ' + esc(product.name)}</h3><span>Kinguin product ${esc(product.productId)} · ${esc(product.platform)} · Kinguin region: ${esc(product.regionalLimitations || 'not given')} · now ${eur(product.priceEurCents)}, ${product.textQty} text keys in stock</span></div></div>
    ${excluded.length ? `<p class="muted kg-note">Kinguin does not sell this product to: ${esc(excluded.slice(0, 40).join(', '))}${excluded.length > 40 ? ' and ' + (excluded.length - 40) + ' more' : ''}. Those countries are refused automatically, together with your own places below.</p>` : ''}
    <div class="gc-admin-grid">
      ${field('Brand', `<input name="brand" maxlength="30" required value="${esc(c?.brand || product.name.split(' ')[0] || '')}">`)}
      ${field('Name in the store', `<input name="name" maxlength="60" required value="${esc(c?.name || product.name.slice(0, 60))}">`)}
      ${field('Product type', `<select name="category">${gs.CATEGORIES.map((x) => `<option value="${x.key}"${(c?.category || 'gaming') === x.key ? ' selected' : ''}>${esc(x.name)}</option>`).join('')}</select>`)}
      ${field('Price (Tokens, 1 Token = $1)', `<input type="number" name="priceTokens" min="1" max="10000" step="0.01" required value="${c ? c.priceCents / 100 : minPrice ? Math.ceil(minPrice / 100) : ''}">`)}
      ${field('Maximum Kinguin cost (EUR)', `<input type="number" name="maxCostEur" min="0.01" max="1000" step="0.01" required value="${(maxCost / 100).toFixed(2)}">`)}
      ${field('Daily limit for this product (all players, per 24 hours)', `<input type="number" name="limitPerProduct" min="1" max="1000" step="1" required value="${k.limitPerProduct || 10}">`)}
      ${field('Keys', `<select name="keyType"><option value="text"${k.keyType !== 'any' ? ' selected' : ''}>Text codes only</option><option value="any"${k.keyType === 'any' ? ' selected' : ''}>Text or image keys</option></select>`)}
      ${field('Card colour', `<input type="color" name="color" value="${esc(c?.color || '#1e40af')}">`)}
      ${field('Description', `<input name="description" maxlength="200" value="${esc(c?.description || '')}" placeholder="What the code is for">`)}
      <div class="field gc-wide"><span>Where the code works, as Kinguin lists it (${esc(product.regionalLimitations || 'region not given')}). Choose Global only for codes that really redeem worldwide.</span>${gsv.picker('where', c ? c.where : [], { label: 'Where the code works', empty: 'Not set' })}</div>
      <label class="check-inline gc-wide"><input type="checkbox" name="confirmRegion" value="1" required><span>I checked Kinguin's region for this product: these codes work exactly where shown above.</span></label>
      <p class="muted gc-wide kg-note">${minPrice === null ? 'There is no current ECB rate, so the price cannot be checked yet.' : 'At today\'s ECB rate and your fee allowance, a maximum cost of ' + eur(maxCost) + ' needs a price of at least <b>' + esc(money(minPrice)) + '</b>. Orders are refused when Kinguin\'s live price is above the maximum cost.'}</p>
    </div><div class="gc-admin-form-actions"><button class="primary" type="submit">${c ? 'Save changes' : 'Add to the store'}</button><a class="button secondary" href="/admin/gift-store/kinguin">Cancel</a></div></form>`;
}

function cardsPanel(db) {
  const cards = gs.state(db).cards.filter(kinguin.isKinguinCard);
  const rows = cards.map((c) => {
    const k = c.kinguin, p = k.product || {}, min = kinguin.minimumPriceCents(db, k.maxCostEurCents);
    const priceOk = min === null ? '<span class="muted">no rate</span>' : c.priceCents >= min ? '<span class="kg-ok">covers cost</span>' : '<b class="kg-bad">below cost: not sold</b>';
    return `<tr${c.hidden ? ' class="muted"' : ''}><td><b>${esc(c.name)}</b><small class="gc-sub">${esc(gs.whereLabel(db, c))}${c.hidden ? ' · hidden' : ''}${k.productError ? ' · <b class="kg-bad">' + esc(k.productError) + '</b>' : ''}</small></td><td>${eur(p.priceEurCents)}<small class="gc-sub">max ${eur(k.maxCostEurCents)}</small></td><td>${gs.stockOf(c)}<small class="gc-sub">${k.fetchedAt ? 'checked ' + base.localTime(k.fetchedAt, 'short') : 'not checked yet'}</small></td><td>${esc(money(c.priceCents))}<small class="gc-sub">${priceOk}</small></td><td>${k.limitPerProduct}/24 h<small class="gc-sub">${k.keyType === 'text' ? 'text only' : 'text or image'}</small></td><td>${c.soldCount || 0}</td><td class="gc-actions"><form method="post" action="/admin/gift-store/kinguin/cards/${esc(c.id)}/simulate"><button class="secondary small" type="submit" title="Runs the whole purchase with live Kinguin data and a simulated order. No Tokens move, nothing is bought.">Simulated test purchase</button></form><a class="button secondary small" href="/admin/gift-store/kinguin?edit=${esc(c.id)}#edit">Edit</a><form method="post" action="/admin/gift-store/cards/${esc(c.id)}/${c.hidden ? 'show' : 'hide'}"><button class="secondary small" type="submit">${c.hidden ? 'Show' : 'Hide'}</button></form></td></tr>`;
  }).join('');
  return `<section class="panel" id="cards"><div class="panel-head"><div><h3>Kinguin gift cards (${cards.length})</h3><span>Prices and stock are refreshed from Kinguin every 30 minutes and when Kinguin sends a product update.</span></div></div>${rows ? `<div class="table-wrap"><table class="sec-table"><thead><tr><th>Gift card</th><th>Kinguin price</th><th>Stock</th><th>Price</th><th>Limit</th><th>Sold</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>` : '<p class="muted gc-empty">No Kinguin products in the store yet. Search above and add one.</p>'}</section>`;
}

function ordersPanel(db) {
  const list = kinguin.state(db).orders.slice().reverse().slice(0, 100);
  const user = (id) => db.users.find((u) => u.id === id);
  const act = (o, what, label, tone = 'secondary', needsReason = true, confirm = '', extra = '') => `<form method="post" action="/admin/gift-store/kinguin/orders/${esc(o.id)}/${what}" class="kg-act"${confirm ? ` data-confirm="${esc(confirm)}" data-confirm-tone="danger"` : ''}>${needsReason ? '<input name="reason" minlength="5" maxlength="300" placeholder="Reason" aria-label="Reason" required>' : ''}${extra}<button class="${tone} small" type="submit">${label}</button></form>`;
  // What the owner must confirm before giving Tokens back (lib/kinguin.js releaseProblem).
  const releaseTick = (o) => !kinguin.wasSent(o) ? ''
    : !o.kinguinOrderId ? `<label class="check-inline kg-tick"><input type="checkbox" name="dashboardChecked" value="1" required><span>I searched the Kinguin dashboard for ${esc(o.id)}: no order (${o.notFoundChecks || 0} look-ups so far)</span></label>`
      : o.kinguinRefundedAt || ['canceled', 'refunded'].includes(o.kinguinStatus) ? ''
        : `<label class="check-inline kg-tick"><input type="checkbox" name="absorbCost" value="1" required><span>Kinguin has this order: TokenBlox pays its cost</span></label>`;
  const rows = list.map((o) => {
    const actions = [
      ['processing', 'unknown', 'needs_review'].includes(o.status) ? act(o, 'check', 'Check again', 'secondary', false) : '',
      ['unknown', 'needs_review'].includes(o.status) && !o.deliveryId ? act(o, 'release', 'Give Tokens back', 'danger-outline', true, 'Give the player\'s ' + money(o.priceCents) + ' back? Only do this after checking the Kinguin dashboard: if Kinguin still delivers, TokenBlox pays for the key.', releaseTick(o)) : '',
      o.status === 'needs_review' && Array.isArray(o.rawKeys) && o.rawKeys.length === 1 ? act(o, 'deliver', 'Deliver the key anyway') : '',
      o.kinguinOrderId && !o.simulated && !o.returnRequest && ['delivered', 'needs_review'].includes(o.status) ? act(o, 'return', 'Ask Kinguin for a return', 'secondary', true, 'Kinguin accepts one return request per order, within 24 hours of delivery, and refuses claimed keys, wholesale items and pre-orders.') : ''
    ].join('');
    const last = (o.history || []).slice(-1)[0];
    const margin = o.costUsdCents ? o.priceCents - o.costUsdCents : null;
    return `<tr><td>${base.localTime(o.createdAt, 'short')}<small class="gc-sub">${esc(o.id)}${o.kinguinOrderId ? ' · Kinguin ' + esc(o.kinguinOrderId) : ''}</small></td><td>${o.testOnly ? 'Owner test' : '@' + esc(user(o.userId)?.username || 'player')}<small class="gc-sub">${esc(o.name)}</small></td><td>${o.simulated ? `<span class="kg-status warn">${o.testOnly ? 'SIMULATED TEST' : 'SIMULATED'}</span> ` : ''}<span class="kg-status ${STATUS_TONE[o.status] || ''}">${esc(STATUS_TEXT[o.status] || o.status)}</span><small class="gc-sub">${esc(last?.note || '')}</small>${o.returnRequest ? `<small class="gc-sub">Return: ${esc(o.returnRequest.status)}${o.returnRequest.keys ? ' · ' + esc(o.returnRequest.keys.map((k) => k.status).join(', ')) : ''}${o.returnRequest.error ? ' · ' + esc(o.returnRequest.error) : ''}</small>` : ''}</td><td>${o.testOnly ? 'No Tokens' : esc(money(o.priceCents))}<small class="gc-sub">${o.eurPaidCents !== undefined ? 'cost ' + eur(o.eurPaidCents) + ' = ' + esc(usd(o.costUsdCents)) + ' at ' + esc(fx.microsText(o.rateMicros)) : 'max ' + eur(o.maxCostEurCents) + ' at ' + esc(fx.microsText(o.rateMicros))}${margin !== null ? ' · margin ' + esc(usd(margin)) : ''}${o.costBookedAt ? ' · cost booked' + (o.costReversedAt ? ', then refunded by Kinguin' : '') : ''}${o.costError ? ' · <b class="kg-bad">cost not booked</b>' : ''}</small></td><td class="gc-actions kg-actions">${actions}</td></tr>`;
  }).join('');
  return `<section class="panel" id="orders"><div class="panel-head"><div><h3>Orders and deliveries</h3><span>Newest first. "Needs you" means TokenBlox could not tell what happened (or the key failed its checks) and waits for you: nothing is refunded or delivered automatically then.</span></div></div>${rows ? `<div class="table-wrap"><table class="sec-table"><thead><tr><th>Ordered</th><th>Player</th><th>Status</th><th>Tokens and cost</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>` : '<p class="muted gc-empty">No Kinguin orders yet.</p>'}</section>`;
}

function adminPage(db, user, { q = '', giftOnly = true, search = null, add = '', edit = '', message = '', ok = false, check = null, mfaFresh = false } = {}) {
  const s = kinguin.state(db);
  const addProduct = add ? s.searchCache[add]?.product : null;
  const editCard = edit ? gs.cardById(db, edit) : null;
  const form = editCard && kinguin.isKinguinCard(editCard) ? cardForm(db, { product: editCard.kinguin.product || { productId: editCard.kinguin.productId, countryLimitation: [], platform: '', priceEurCents: null, textQty: 0 }, card: editCard })
    : addProduct ? cardForm(db, { product: addProduct }) : add ? '<p class="error">Search for the product again, then add it.</p>' : '';
  return base.layout({ title: 'Kinguin', user, active: 'admin', body: `<main class="app-shell admin-shell gc-admin kg-admin">${base.adminNav('giftstore', db, user)}${gsv.notice(message, ok)}
    <section class="page-head"><div><div class="eyebrow">OWNER · GIFT CARD STORE</div><h1>Kinguin</h1><p class="muted">Gift cards bought from Kinguin only when a player buys one. The player's Tokens are reserved at once and kept only when Kinguin delivers a valid key; otherwise they go back. Every order is recorded below.</p></div><div class="gc-admin-head-actions"><a class="button secondary small" href="/admin/gift-store">← Gift card store</a></div></section>
    ${status(db, { check, mfaFresh })}
    ${form}
    ${searchPanel(db, { q, giftOnly, search })}
    ${cardsPanel(db)}
    ${ordersPanel(db)}
    <script type="application/json" id="placeOptions">${jsonForScript(gsv.placeOptions(db))}</script>
  </main>` });
}

module.exports = { adminPage, STATUS_TEXT };
