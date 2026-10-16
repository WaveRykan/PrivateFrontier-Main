// Gift card store pages (lib/giftshop.js): the store, My gift cards and Admin → Gift card store.
// Styles are the gc-* classes at the end of public/styles.css. Places (Global, countries and
// regions) are edited with one searchable picker ([data-place-picker] in public/app.js).
const crypto = require('crypto');
const base = require('./html');
const gs = require('./giftshop');
const countries = require('./countries');
const { money } = require('./store');
const { jsonForScript } = require('./csp');

const esc = base.esc;
const ICONS = { gaming: '🎮', finance: '₿', entertainment: '🎬', shopping: '🛍️', food: '🍔', technology: '💻', travel: '✈️', social: '💬' };
const REVEAL_TEXT = 'Once revealed, this code cannot be hidden again. Change-of-mind refunds may no longer be available. Invalid-code disputes and legally required refunds remain protected.';
// Messages carry their tone (ok=1 after a success), so wording never decides the colour.
function notice(message = '', ok = false) {
  if (!message) return '';
  return `<div class="${ok ? 'success' : 'error'}" role="${ok ? 'status' : 'alert'}">${esc(message)}</div>`;
}
const tokens = (cents) => `${base.tokenIcon('tiny')}${esc(money(cents).replace(/ Tokens?$/, ''))}`;
const paused = (db) => Boolean(db.settings?.maintenance?.enabled || db.settings?.maintenance?.giftStore);

// The card picture: the owner's uploaded picture, or a card drawn in the brand colour. The
// chip shows where the card works.
function art(db, card, { isNew = false } = {}) {
  const label = gs.whereLabel(db, card), title = (card.where || []).map((p) => gs.placeLabel(db, p)).join(', ');
  const region = `<span class="gc-region" title="Works in: ${esc(title || label)}">${esc(label)}</span>`;
  const cover = card.kinguin?.product?.cover && db && require('./kinguin').settings(db).showImages ? card.kinguin.product.cover : '';
  if (cover) return `<span class="gc-art has-img"><img src="${esc(cover)}" alt="${esc(card.name)}" loading="lazy" decoding="async" referrerpolicy="no-referrer">${region}${isNew ? '<em class="gc-new">NEW</em>' : ''}</span>`;
  if (card.image && gs.IMAGE_FILE.test(card.image)) return `<span class="gc-art has-img"><img src="/gc-img/${esc(card.image)}" alt="${esc(card.name)}" loading="lazy" decoding="async">${region}${isNew ? '<em class="gc-new">NEW</em>' : ''}</span>`;
  const letter = (String(card.brand).match(/[A-Za-z0-9]/) || ['G'])[0].toUpperCase();
  return `<span class="gc-art" style="--gc:${esc(card.color)}"><span class="gc-art-top"><span><small>GIFT CARD</small><b>${esc(card.brand)}</b></span>${region}</span>${isNew ? '<em class="gc-new">NEW</em>' : ''}<i aria-hidden="true">${esc(letter)}</i></span>`;
}

function cardHtml(db, card, { newIds, stop, user, loc }) {
  const stock = gs.stockOf(card), blocked = gs.regionBlock(db, user, card, null, loc);
  const buy = stop ? '<span class="gc-out">Paused</span>'
    : !card.regionConfirmedAt ? '<button class="secondary small" type="button" disabled>Out of stock</button>'
    : blocked === gs.NOT_AVAILABLE ? `<span class="gc-out">${esc(gs.NOT_AVAILABLE)}</span>`
    : blocked ? '<span class="gc-out">Needs a confirmed country</span>'
    : !stock ? '<button class="secondary small" type="button" disabled>Out of stock</button>'
    : `<form method="post" action="/gift-cards/${esc(card.id)}/buy" data-confirm="${esc(money(card.priceCents))} comes from your unlocked balance. Works in: ${esc(gs.whereLabel(db, card))}. ${card.kinguin ? 'Our supplier sends the code, usually within a few minutes. If it cannot be delivered, your Tokens come back.' : 'Your code stays hidden in My gift cards until you reveal it.'}" data-confirm-title="Buy ${esc(card.name)}?" data-confirm-label="Buy for ${esc(money(card.priceCents))}"><input type="hidden" name="requestKey" value="${crypto.randomBytes(12).toString('hex')}"><button class="primary small" type="submit">Buy</button></form>`;
  return `<article class="gc-card${stock && !blocked ? '' : ' sold-out'}">${art(db, card, { isNew: newIds.has(card.id) })}<div class="gc-body"><small class="gc-cat">${esc(gs.CATEGORY_NAME[card.category] || '')}</small><b class="gc-name">${esc(card.name)}</b>${card.description ? `<p class="gc-desc">${esc(card.description)}</p>` : ''}<div class="gc-foot"><div class="gc-price"><small>PRICE</small><b>${tokens(card.priceCents)}</b></div>${buy}</div></div></article>`;
}
function section(title, icon, cards, ctx, { note = '', viewAll = '' } = {}) {
  return `<section class="gc-row"><div class="gc-row-head"><div><span class="gc-row-icon" aria-hidden="true">${icon}</span><h2>${esc(title)}</h2>${note ? `<small>${esc(note)}</small>` : ''}</div>${viewAll}</div>${cards.length ? `<div class="gc-grid">${cards.map((c) => cardHtml(ctx.db, c, ctx)).join('')}</div>` : '<p class="muted gc-empty">No gift cards here yet.</p>'}</section>`;
}

// The player's country, under the unlocked balance. Only an unverified location asks for
// anything: one country selector (the existing country of residence) and a support link.
function countryBox(user, loc) {
  const name = (c) => esc(countries.NAME.get(c) || c);
  if (loc.status === 'verified') return `<div class="gc-country ok"><small>YOUR COUNTRY</small><b>${name(loc.country)} · Verified</b><span>${loc.reason === 'override' ? 'Confirmed by staff.' : 'From where you connect.'} Wrong? <a href="/support">Contact support</a>.</span></div>`;
  const why = loc.reason === 'changed' ? 'We can’t confirm your country yet, so cards limited to certain countries are paused' + (loc.until ? ' until ' + base.localTime(loc.until, 'date') : '') + '.'
    : loc.reason === 'mismatch' ? 'We can’t confirm the country you chose (' + name(loc.declared) + ') yet.'
    : 'We can’t confirm your country right now.';
  return `<div class="gc-country"><small>YOUR COUNTRY</small><b>${loc.country ? name(loc.country) + ' · ' : ''}Unverified</b><span>${why} Gift cards for every country still work. <a href="/support">Contact support</a> if this stays wrong.</span>
    <form method="post" action="/settings/residency" class="gc-country-form"><input type="hidden" name="back" value="gift-cards"><select name="country" aria-label="Your country"><option value="">Choose your country</option>${countries.COUNTRIES.map((c) => `<option value="${c.code}"${user.residency?.code === c.code ? ' selected' : ''}>${esc(c.name)}</option>`).join('')}</select><button class="secondary small" type="submit">Confirm</button></form></div>`;
}

function storePage(db, user, { q = '', category = '', message = '', ok = false, loc } = {}) {
  const query = String(q || '').trim().slice(0, 60);
  const cat = category === 'all' || gs.CATEGORY_NAME[category] ? category : '';
  const newest = gs.newest(db, 4);
  const ctx = { db, user, loc, newIds: new Set(newest.map((c) => c.id)), stop: paused(db) };
  const mine = gs.state(db).deliveries.filter((d) => d.userId === user.id).length;
  const viewAll = (key, n) => `<a class="button primary small gc-view-all" href="/gift-cards?category=${key}">View all${n ? ' (' + n + ')' : ''} ›</a>`;
  let rows;
  if (query) {
    const found = gs.search(db, query).filter((c) => !cat || cat === 'all' || c.category === cat);
    rows = section('Results for "' + query + '"', '🔍', found, ctx, { note: found.length + ' gift card' + (found.length === 1 ? '' : 's') });
  } else if (cat === 'all') {
    rows = gs.CATEGORIES.map((c) => section(c.name, ICONS[c.key], gs.inCategory(db, c.key), ctx)).join('');
  } else if (cat) {
    const list = gs.inCategory(db, cat);
    rows = section(gs.CATEGORY_NAME[cat], ICONS[cat], list, ctx, { note: list.length + ' gift card' + (list.length === 1 ? '' : 's') });
  } else {
    const top = gs.mostPurchased(db, 4);
    rows = section('Newly added', '✦', newest, ctx, { note: 'The 4 newest gift cards', viewAll: viewAll('all', gs.visible(db).length) })
      + (top.length ? section('Most purchased', '★', top, ctx, { note: 'The 4 bought most often' }) : '')
      + gs.CATEGORIES.map((c) => { const list = gs.inCategory(db, c.key); return list.length ? section(c.name, ICONS[c.key], list.slice(0, 4), ctx, { viewAll: viewAll(c.key, list.length) }) : ''; }).join('');
  }
  // Categories as a list in the right column (one click each), with how many cards each has.
  const catLink = (key, label, icon, n) => `<a class="gc-catlink${key === cat ? ' active' : ''}" href="/gift-cards${key ? '?category=' + key : ''}"${key === cat ? ' aria-current="page"' : ''}><span aria-hidden="true">${icon}</span><b>${esc(label)}</b>${n === null ? '' : `<small>${n}</small>`}</a>`;
  const cats = catLink('', 'All categories', '✦', null) + catLink('all', 'View all gift cards', '☰', gs.visible(db).length) + gs.CATEGORIES.map((c) => catLink(c.key, c.name, ICONS[c.key], gs.inCategory(db, c.key).length)).join('');
  return base.layout({ title: 'Gift Cards', user, active: 'giftstore', body: `<main class="app-shell gc-page gc-layout">${notice(message, ok)}
    <div class="gc-main">
    <header class="gc-head"><div><small class="eyebrow">BROWSE CATEGORIES</small><h1>Gift Cards</h1><p>Spend your unlocked balance on real gift cards for games, crypto, streaming, shopping and more. Every card shows where it works. Your code waits in My gift cards until you reveal it.</p></div></header>
    ${ctx.stop ? '<div class="notice-bar"><b>PAUSED</b><span>The gift card store is paused for maintenance. Codes you already bought stay in My gift cards.</span></div>' : ''}
    <form class="gc-search" method="get" action="/gift-cards" role="search"><label class="gc-search-box"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg><input type="search" name="q" value="${esc(query)}" maxlength="60" placeholder="Search by name, description or region" aria-label="Search gift cards" autocomplete="off"></label>${cat ? `<input type="hidden" name="category" value="${esc(cat)}">` : ''}<button class="primary" type="submit">Search</button>${query || cat ? '<a class="button ghost" href="/gift-cards">Clear</a>' : ''}</form>
    ${rows}
    <p class="shop-note">Each code works once, only in the region shown on the card. If a code does not work, <a href="/support">contact support</a>. Brand names belong to their owners.</p>
    </div>
    <aside class="gc-side"><div class="gc-balance"><small>AVAILABLE TOKENS</small><b>${tokens(gs.unlockedBalance(db, user.id))}</b><span>Backed Tokens that are ready to use. Pending and legacy Tokens can't buy gift cards.</span><a href="/gift-cards/mine">My gift cards (${mine}) ›</a></div>${countryBox(user, loc)}<nav class="gc-cats" aria-label="Gift card categories"><small>CATEGORIES</small>${cats}</nav></aside>
  </main>` });
}

function myCardsPage(db, user, { message = '', ok = false, loc } = {}) {
  const list = gs.deliveriesFor(db, user.id);
  const row = (d) => {
    const card = gs.cardById(db, d.cardId) || { brand: d.brand, name: d.name, where: [], color: d.color, image: d.image, category: '' };
    const wrong = !d.revealed && !d.refunded && gs.cardById(db, d.cardId) && gs.restricted(db, card) && loc.status === 'verified' && !gs.availableIn(db, card, loc.country);
    const action = d.manualAt ? `<span class="muted">Sent to you by the TokenBlox team: ${esc(d.manualNote || '')}</span>`
      : d.refunded ? '<span class="gc-refunded">Refunded · this code is no longer yours</span>'
      : d.imageKey ? `<div class="gc-code gc-code-img"><img src="/gift-cards/mine/${esc(d.id)}/key" alt="Your gift card code (picture)"></div><small>Revealed ${base.localTime(d.revealedAt, 'short')}</small>`
      : d.code ? `<div class="gc-code"><code>${esc(d.code)}</code><button type="button" class="ghost small" data-copy="${esc(d.code)}">Copy</button></div><small>Revealed ${base.localTime(d.revealedAt, 'short')}</small>`
      : d.revealed ? '<span class="muted">The code could not be read. Contact support.</span>'
      : wrong ? `<span class="gc-out">${esc(gs.NOT_AVAILABLE)}</span>`
      : `<form method="post" action="/gift-cards/mine/${esc(d.id)}/reveal" data-confirm="${esc(REVEAL_TEXT)}" data-confirm-title="Reveal Gift Card?" data-confirm-label="Reveal Code"><button class="primary small" type="submit">Reveal code</button></form>`;
    return `<article class="gc-mine-row">${art(db, card)}<div class="gc-mine-main"><b>${esc(d.name)}</b><small>${d.source === 'giveaway' ? esc(d.note || 'Won in a giveaway') + ' ' + base.localTime(d.createdAt, 'short') + ' · value ' + tokens(d.priceCents) : 'Bought ' + base.localTime(d.createdAt, 'short') + ' · ' + tokens(d.priceCents)} · Works in: ${esc(gs.whereLabel(db, card))}</small>${action}<a class="gc-help" href="/support">Problem with this card? Contact support</a></div></article>`;
  };
  // Gift cards our supplier (Kinguin) is still delivering, or could not deliver.
  const supplier = require('./kinguin').openOrdersFor(db, user.id).map((o) => {
    const card = gs.cardById(db, o.cardId) || { brand: o.brand, name: o.name, where: [], color: '#1e1e24', category: '' };
    const failed = o.status === 'Failed';
    // Past 30 minutes the player is told it is taking longer (never how it is being checked).
    const late = !failed && Date.now() - Date.parse(o.createdAt || 0) > 30 * 60000;
    return `<article class="gc-mine-row">${art(db, card)}<div class="gc-mine-main"><b>${esc(o.name)}</b><small>Bought ${base.localTime(o.createdAt, 'short')} · ${tokens(o.priceCents)}</small><span class="gc-supplier ${failed ? 'failed' : 'pending'}">${failed ? 'Failed · your ' + esc(money(o.priceCents)) + ' were returned' : (late ? 'Pending · this is taking longer than usual; we\'re checking it' : 'Pending · our supplier is sending your code, usually within a few minutes')}</span><a class="gc-help" href="/support">Problem with this card? Contact support</a></div></article>`;
  }).join('');
  return base.layout({ title: 'My gift cards', user, active: 'giftstore', body: `<main class="app-shell gc-page">${notice(message, ok)}
    <section class="page-head"><div><div class="eyebrow">GIFT CARDS</div><h1>My gift cards</h1><p class="muted">Every gift card you bought or won. Codes stay hidden until you reveal them. Keep them private: anyone with a code can use it.</p></div><a class="button secondary small" href="/gift-cards">← Gift card store</a></section>
    ${supplier || list.length ? `<section class="gc-mine">${supplier}${list.map(row).join('')}</section>` : '<section class="panel empty-state"><b>No gift cards yet</b><span>Gift cards you buy appear here.</span><a class="button primary" href="/gift-cards">Browse gift cards</a></section>'}
  </main>` });
}

// One searchable place picker. Without JavaScript it is a plain text field of codes or names
// separated by commas (the server reads both). kinds: g = Global, r = regions, c = countries.
function picker(name, places, { kinds = 'g,r,c', label, empty = 'None' } = {}) {
  return `<div class="place-picker" data-place-picker data-kinds="${kinds}" data-empty="${esc(empty)}"><input class="pp-value" name="${name}" value="${esc((places || []).join(', '))}" aria-label="${esc(label)}" placeholder="Type countries or regions, separated by commas" autocomplete="off"></div>`;
}
function placeOptions(db) {
  const s = gs.state(db);
  return [{ v: 'GLOBAL', l: 'Global (every country)', k: 'g' }, ...s.regions.map((r) => ({ v: 'R:' + r.key, l: r.name + ' · region', k: 'r' })), ...countries.COUNTRIES.map((c) => ({ v: c.code, l: c.name + ' (' + c.code + ')', k: 'c' }))];
}

// Admin → Gift card store. `edit` is the card being edited (with its codes), or null.
function adminPage(db, user, { message = '', ok = false, edit = null, placesFirst = false, detection = null } = {}) {
  const s = gs.state(db), owner = require('./roles').isOwner(user);
  const field = (label, html, wide = false) => `<label class="field${wide ? ' gc-wide' : ''}"><span>${label}</span>${html}</label>`;
  const form = (c, action, submit) => `<form class="panel gc-admin-form" method="post" action="${action}" enctype="multipart/form-data"><div class="panel-head"><div><h3>${c ? 'Edit ' + esc(c.name) : 'Add a gift card'}</h3><span>${c ? 'Changes show in the store at once.' : 'New cards show first in Newly added. Stock them with codes below once added.'}</span></div></div><div class="gc-admin-grid">
      ${field('Brand', `<input name="brand" maxlength="30" required value="${esc(c?.brand || '')}" placeholder="Steam">`)}
      ${field('Name', `<input name="name" maxlength="60" required value="${esc(c?.name || '')}" placeholder="Steam Wallet ($20)">`)}
      ${field('Product type', `<select name="category">${gs.CATEGORIES.map((x) => `<option value="${x.key}"${c?.category === x.key ? ' selected' : ''}>${esc(x.name)}</option>`).join('')}</select>`)}
      ${field('Price (Tokens)', `<input type="number" name="priceTokens" min="1" max="10000" step="0.01" required value="${c ? c.priceCents / 100 : ''}">`)}
      ${field('Card colour', `<input type="color" name="color" value="${esc(c?.color || '#1e40af')}">`)}
      ${field('Description', `<input name="description" maxlength="200" value="${esc(c?.description || '')}" placeholder="What the code is for">`)}
      <div class="field gc-wide"><span>Where the code works: Global, a country, a region or several countries, exactly as the supplier lists the codes. Choose Global only for codes that really redeem worldwide.</span>${picker('where', c ? c.where : [], { label: 'Where the code works', empty: 'Not set' })}</div>
      <label class="check-inline gc-wide"><input type="checkbox" name="confirmRegion" value="1" required><span>I checked with the supplier: these codes work exactly where shown above.</span></label>
      ${field('Picture (PNG, JPG or WebP, up to 2 MB, 600 × 360 looks best)', '<input type="file" name="image" accept="image/png,image/jpeg,image/webp">', true)}
      ${c?.image ? '<label class="check-inline gc-wide"><input type="checkbox" name="removeImage" value="1"><span>Remove the picture (the card is drawn in its colour)</span></label>' : ''}
    </div><div class="gc-admin-form-actions"><button class="primary" type="submit">${submit}</button>${c ? '<a class="button secondary" href="/admin/gift-store">Done</a>' : ''}</div></form>`;
  const buyerOf = (codeId) => s.deliveries.find((d) => d.codeId === codeId);
  const editPanel = edit ? `${form(edit, '/admin/gift-store/cards/' + esc(edit.id), 'Save changes')}
    <section class="panel"><div class="panel-head"><div><h3>Codes · ${gs.stockOf(edit)} in stock · ${edit.soldCount || 0} sold</h3><span>Paste the codes you bought, one per line (up to ${gs.MAX_CODES_PER_BATCH} at a time). Codes are stored encrypted; a code already submitted on any card is refused. Buyers get the oldest code first.</span></div></div>
      <form method="post" action="/admin/gift-store/cards/${esc(edit.id)}/codes" class="gc-codes-form" autocomplete="off"><textarea name="codes" rows="5" maxlength="101000" spellcheck="false" placeholder="XXXX-XXXX-XXXX&#10;YYYY-YYYY-YYYY" required></textarea><button class="primary" type="submit">Add codes</button></form>
      ${edit.codes.length ? `<div class="table-wrap"><table class="sec-table"><thead><tr><th>Code</th><th>Added</th><th>Status</th><th></th></tr></thead><tbody>${edit.codes.slice().reverse().slice(0, 200).map((x) => { const d = x.soldAt ? buyerOf(x.id) : null; return `<tr><td><code>••••${esc(x.last4)}</code></td><td>${base.localTime(x.addedAt, 'short')}</td><td>${x.soldAt ? (x.givenAt ? 'Given away ' : 'Sold ') + base.localTime(x.soldAt, 'short') + ' to @' + esc(db.users.find((u) => u.id === x.userId)?.username || 'player') + (d?.revealedAt ? ' · revealed ' + base.localTime(d.revealedAt, 'short') : ' · not revealed') : x.reservedFor ? 'Reserved for a giveaway' : 'In stock'}</td><td>${x.soldAt || x.reservedFor ? '' : `<form method="post" action="/admin/gift-store/cards/${esc(edit.id)}/codes/${esc(x.id)}/remove" data-confirm="Remove the code ending ${esc(x.last4)} from stock?" data-confirm-tone="danger"><button class="danger-outline small" type="submit">Remove</button></form>`}</td></tr>`; }).join('')}</tbody></table></div>` : ''}
    </section>` : '';
  const ruleRow = (key, label) => { const r = gs.ruleOf(db, key); return `<div class="gc-rule-row"><b>${esc(label)}</b><div class="field"><span>Allowed (empty = every country)</span>${picker(key + '_allow', r.allow, { kinds: 'r,c', label: label + ': allowed countries and regions', empty: 'Every country' })}</div><div class="field"><span>Blocked</span>${picker(key + '_block', r.block, { kinds: 'r,c', label: label + ': blocked countries and regions', empty: 'None' })}</div></div>`; };
  const places = `<section class="panel gc-places" id="places"><div class="panel-head"><div><h3>Where players can buy</h3><span>Checked on the server for every purchase, together with where each card works. A player needs a verified country for any card or rule that is not open to every country. Product types are the store categories.</span></div></div>
      <form method="post" action="/admin/gift-store/rules" class="gc-rules">${ruleRow('all', 'All gift cards')}${gs.CATEGORIES.map((c) => ruleRow(c.key, c.name)).join('')}<div class="gc-admin-form-actions"><button class="primary" type="submit">Save</button></div></form></section>
    <section class="panel gc-places"><div class="panel-head"><div><h3>Regions</h3><span>The countries each region means, for cards and for the rules above. A region still in use cannot be removed.</span></div></div>
      <form method="post" action="/admin/gift-store/regions" class="gc-rules">${[...s.regions, { key: '', name: '', countries: [] }].map((r, i) => `<div class="gc-rule-row gc-region-row"><div class="field"><span>${r.key ? 'Region' : 'New region'}</span><input type="hidden" name="r${i}_key" value="${esc(r.key)}"><input name="r${i}_name" maxlength="40" value="${esc(r.name)}" placeholder="Region name" aria-label="Region name"></div><div class="field"><span>Countries</span>${picker('r' + i + '_countries', r.countries, { kinds: 'c', label: (r.name || 'New region') + ': countries', empty: 'No countries' })}</div>${r.key ? `<label class="check-inline"><input type="checkbox" name="r${i}_remove" value="1"><span>Remove</span></label>` : '<span></span>'}</div>`).join('')}<div class="gc-admin-form-actions"><button class="primary" type="submit">Save</button></div></form></section>`;
  const rows = s.cards.slice().sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)).map((c) => `<tr${c.hidden ? ' class="muted"' : ''}><td><span class="gc-thumb">${art(db, c)}</span></td><td><b>${esc(c.name)}</b><small class="gc-sub">${esc(gs.CATEGORY_NAME[c.category] || '')} · ${esc(gs.whereLabel(db, c))}${c.regionConfirmedAt ? '' : ' · <b class="gc-unconfirmed">region not confirmed</b>'}${c.hidden ? ' · hidden' : ''}</small></td><td>${tokens(c.priceCents)}</td><td>${gs.stockOf(c)}</td><td>${c.soldCount || 0}</td><td class="gc-actions">${c.kinguin ? (owner ? `<a class="button secondary small" href="/admin/gift-store/kinguin?edit=${esc(c.id)}#edit">Edit (Kinguin)</a>` : '<span class="muted">Kinguin · owner only</span>') : `<a class="button secondary small" href="/admin/gift-store?edit=${esc(c.id)}#edit">Edit &amp; codes</a>`}<form method="post" action="/admin/gift-store/cards/${esc(c.id)}/${c.hidden ? 'show' : 'hide'}"><button class="secondary small" type="submit">${c.hidden ? 'Show' : 'Hide'}</button></form>${c.soldCount || (c.kinguin && !owner) ? '' : `<form method="post" action="/admin/gift-store/cards/${esc(c.id)}/delete" data-confirm="Delete ${esc(c.name)}${gs.stockOf(c) ? ' and its ' + gs.stockOf(c) + ' unsold code' + (gs.stockOf(c) === 1 ? '' : 's') : ''}?" data-confirm-tone="danger"><button class="danger-outline small" type="submit">Delete</button></form>`}</td></tr>`).join('');
  const list = `<section class="panel"><div class="panel-head"><div><h3>All gift cards (${s.cards.length})</h3><span>Hidden cards are not in the store; buyers keep their codes. A card that sold can only be hidden.</span></div></div><div class="table-wrap"><table class="sec-table gc-admin-table"><thead><tr><th></th><th>Gift card</th><th>Price</th><th>In stock</th><th>Sold</th><th></th></tr></thead><tbody>${rows}</tbody></table></div></section>`;
  return base.layout({ title: 'Gift card store', user, active: 'admin', body: `<main class="app-shell admin-shell gc-admin">${base.adminNav('giftstore', db, user)}${notice(message, ok)}
    <section class="page-head"><div><div class="eyebrow">STAFF</div><h1>Gift card store</h1><p class="muted">Real gift cards players buy with unlocked (backed, cleared) Tokens. Add cards, set where they work and who can buy them, upload pictures and paste the codes you bought. Refunds are in Admin → Finance → Sales.</p></div><div class="gc-admin-head-actions">${owner ? '<a class="button secondary small" href="/admin/gift-store/kinguin">Kinguin</a>' : ''}<a class="button secondary small" href="#places">Regions &amp; countries</a><a class="button secondary small" href="/gift-cards">Open the store</a></div></section>
    ${detection && require('./roles').can(db, user, 'gift_store') ? `<div class="notice-bar gc-detect${detection.country ? ' ok' : ''}"><b>COUNTRY DETECTION</b><span>${detection.country ? 'Working: Cloudflare says this request comes from ' + esc(countries.NAME.get(detection.country) || detection.country) + '.' : detection.secretSet ? 'Not working for this request: the Cloudflare edge header or country is missing. Players stay Unverified.' : 'Off: CF_EDGE_SECRET is not set on the server. Every player is Unverified, so only cards open to every country can be sold.'}</span></div>` : ''}
    ${placesFirst ? places : ''}
    <div id="edit">${editPanel}</div>
    ${edit ? '' : form(null, '/admin/gift-store/cards', 'Add gift card')}
    ${list}
    ${placesFirst ? '' : places}
    <script type="application/json" id="placeOptions">${jsonForScript(placeOptions(db))}</script>
  </main>` });
}

// Admin → Players: the player's country (staff with country_override). Shows what TokenBlox
// recorded and lets staff confirm or correct the country after checking evidence.
// All countries, once per page, for the lazy country selects below (Admin → Players).
function countryOptionsTemplate() {
  return `<template id="tplCountryOptions"><option value="">Choose a country</option>${countries.COUNTRIES.map((c) => `<option value="${c.code}">${esc(c.name)}</option>`).join('')}</template>`;
}
function countryAdminCard(db, u, ret, { lazyOptions = false } = {}) {
  const location = require('./location'), name = (c) => esc(countries.NAME.get(c) || c);
  const loc = u.location || null, ov = location.activeOverride(u), changes = (loc?.changes || []).slice(-3).reverse();
  const by = ov ? db.users.find((x) => x.id === ov.byUserId) : null;
  return `<div class="mod-card country-admin-card">
      <h4>Country</h4>
      <p class="muted">${ov ? `<b>${name(ov.country)}</b> · confirmed by staff (@${esc(by?.username || 'staff')}, ${base.localTime(ov.at, 'short')}): ${esc(ov.reason)}<br>` : ''}Detected: ${loc?.country ? name(loc.country) + ' · last seen ' + base.localTime(loc.lastSeenAt, 'short') : 'never (no trusted country yet)'}${changes.length ? '<br>Recent changes: ' + changes.map((c) => name(c.from) + ' → ' + name(c.to) + ' (' + base.localTime(c.at, 'short') + ')').join(', ') : ''}<br>Declared: ${u.residency?.code ? name(u.residency.code) : 'none'}</p>
      <form class="mod-inline-stack" method="post" action="/admin/users/${u.id}/country" data-confirm="Confirm this country for @${esc(u.username)}? It unlocks gift cards limited to that country, and it is recorded in the audit log.">${ret}
        <label class="field"><span>Confirm country</span>${lazyOptions ? `<select name="country" aria-label="Country" required data-fill="tplCountryOptions"><option value="">Choose a country</option>${ov?.country ? `<option value="${esc(ov.country)}" selected>${name(ov.country)}</option>` : ''}</select>` : `<select name="country" aria-label="Country" required><option value="">Choose a country</option>${countries.COUNTRIES.map((c) => `<option value="${c.code}"${ov?.country === c.code ? ' selected' : ''}>${esc(c.name)}</option>`).join('')}</select>`}</label>
        <input name="reason" placeholder="Reason and evidence checked" minlength="5" maxlength="300" required>
        <button class="primary small" type="submit">Save</button>
      </form>
      ${ov ? `<form class="mod-inline-stack" method="post" action="/admin/users/${u.id}/country" data-confirm="Remove the staff-confirmed country for @${esc(u.username)}?" data-confirm-tone="danger">${ret}<input type="hidden" name="action" value="remove"><input name="reason" placeholder="Reason" minlength="5" maxlength="300" required><button class="danger-outline small" type="submit">Remove override</button></form>` : ''}
    </div>`;
}

module.exports = { storePage, myCardsPage, adminPage, art, REVEAL_TEXT, countryAdminCard, countryOptionsTemplate, picker, placeOptions, notice };
