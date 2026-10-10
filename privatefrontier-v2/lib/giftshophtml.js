// Gift card store pages (lib/giftshop.js): the store, My gift cards and Admin → Gift card store.
// Styles are the gc-* classes at the end of public/styles.css.
const crypto = require('crypto');
const base = require('./html');
const gs = require('./giftshop');
const { money } = require('./store');

const esc = base.esc;
const ICONS = { gaming: '🎮', finance: '₿', entertainment: '🎬', shopping: '🛍️', food: '🍔', technology: '💻', travel: '✈️', social: '💬' };
// Messages carry their tone (ok=1 after a success), so wording never decides the colour.
function notice(message = '', ok = false) {
  if (!message) return '';
  return `<div class="${ok ? 'success' : 'error'}" role="${ok ? 'status' : 'alert'}">${esc(message)}</div>`;
}
const tokens = (cents) => `${base.tokenIcon('tiny')}${esc(money(cents).replace(/ Tokens?$/, ''))}`;
const paused = (db) => Boolean(db.settings?.maintenance?.enabled || db.settings?.maintenance?.giftStore);

// The card picture: the owner's uploaded picture, or a card drawn in the brand colour.
function art(card, { isNew = false } = {}) {
  const region = `<span class="gc-region">${esc(card.region)}</span>`;
  if (card.image && gs.IMAGE_FILE.test(card.image)) return `<span class="gc-art has-img"><img src="/gc-img/${esc(card.image)}" alt="${esc(card.name)}" loading="lazy" decoding="async">${region}${isNew ? '<em class="gc-new">NEW</em>' : ''}</span>`;
  const letter = (String(card.brand).match(/[A-Za-z0-9]/) || ['G'])[0].toUpperCase();
  return `<span class="gc-art" style="--gc:${esc(card.color)}"><span class="gc-art-top"><span><small>GIFT CARD</small><b>${esc(card.brand)}</b></span>${region}</span>${isNew ? '<em class="gc-new">NEW</em>' : ''}<i aria-hidden="true">${esc(letter)}</i></span>`;
}

function cardHtml(db, card, { newIds, stop }) {
  const stock = gs.stockOf(card);
  const buy = stop ? '<span class="gc-out">Paused</span>'
    : !stock ? '<button class="secondary small" type="button" disabled>Out of stock</button>'
    : `<form method="post" action="/gift-cards/${esc(card.id)}/buy" data-confirm="${esc(money(card.priceCents))} comes from your unlocked balance. Your code appears right after and stays in My gift cards. Gift cards cannot be returned." data-confirm-title="Buy ${esc(card.name)}?" data-confirm-label="Buy for ${esc(money(card.priceCents))}"><input type="hidden" name="requestKey" value="${crypto.randomBytes(12).toString('hex')}"><button class="primary small" type="submit">Buy</button></form>`;
  return `<article class="gc-card${stock ? '' : ' sold-out'}">${art(card, { isNew: newIds.has(card.id) })}<div class="gc-body"><small class="gc-cat">${esc(gs.CATEGORY_NAME[card.category] || '')}</small><b class="gc-name">${esc(card.name)}</b>${card.description ? `<p class="gc-desc">${esc(card.description)}</p>` : ''}<div class="gc-foot"><div class="gc-price"><small>PRICE</small><b>${tokens(card.priceCents)}</b></div>${buy}</div></div></article>`;
}
function section(title, icon, cards, ctx, { note = '', viewAll = '' } = {}) {
  return `<section class="gc-row"><div class="gc-row-head"><div><span class="gc-row-icon" aria-hidden="true">${icon}</span><h2>${esc(title)}</h2>${note ? `<small>${esc(note)}</small>` : ''}</div>${viewAll}</div>${cards.length ? `<div class="gc-grid">${cards.map((c) => cardHtml(ctx.db, c, ctx)).join('')}</div>` : '<p class="muted gc-empty">No gift cards here yet.</p>'}</section>`;
}

function storePage(db, user, { q = '', category = '', message = '', ok = false } = {}) {
  const query = String(q || '').trim().slice(0, 60);
  const cat = category === 'all' || gs.CATEGORY_NAME[category] ? category : '';
  const newest = gs.newest(db, 4);
  const ctx = { db, newIds: new Set(newest.map((c) => c.id)), stop: paused(db) };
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
  const options = [['', 'All categories'], ['all', 'View all gift cards'], ...gs.CATEGORIES.map((c) => [c.key, c.name])];
  return base.layout({ title: 'Gift Cards', user, active: 'giftstore', body: `<main class="app-shell gc-page">${notice(message, ok)}
    <header class="gc-head"><div><small class="eyebrow">BROWSE CATEGORIES</small><h1>Gift Cards</h1><p>Spend your unlocked balance on real gift cards for games, crypto, streaming, shopping and more. Your code appears the moment you buy and stays in My gift cards.</p></div>
      <aside class="gc-balance"><small>UNLOCKED BALANCE</small><b>${tokens(gs.unlockedBalance(db, user.id))}</b><span>Backed Tokens that have cleared. Tokens still clearing and legacy Tokens can't buy gift cards.</span><a href="/gift-cards/mine">My gift cards (${mine}) ›</a></aside></header>
    ${ctx.stop ? '<div class="notice-bar"><b>PAUSED</b><span>The gift card store is paused for maintenance. Codes you already bought stay in My gift cards.</span></div>' : ''}
    <form class="gc-search" method="get" action="/gift-cards" role="search"><label class="gc-search-box"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg><input type="search" name="q" value="${esc(query)}" maxlength="60" placeholder="Search by name, description or platform" aria-label="Search gift cards" autocomplete="off"></label><select name="category" aria-label="Category" data-autosubmit>${options.map(([k, l]) => `<option value="${k}"${k === cat ? ' selected' : ''}>${esc(l)}</option>`).join('')}</select><button class="primary" type="submit">Search</button>${query || cat ? '<a class="button ghost" href="/gift-cards">Clear</a>' : ''}</form>
    ${rows}
    <p class="shop-note">Each code works once. Check the region before you buy. Gift cards cannot be returned; if a code does not work, <a href="/support">contact support</a>. Brand names belong to their owners.</p>
  </main>` });
}

function myCardsPage(db, user, { message = '', ok = false } = {}) {
  const list = gs.deliveriesFor(db, user.id);
  return base.layout({ title: 'My gift cards', user, active: 'giftstore', body: `<main class="app-shell gc-page">${notice(message, ok)}
    <section class="page-head"><div><div class="eyebrow">GIFT CARDS</div><h1>My gift cards</h1><p class="muted">Every gift card you bought. Keep your codes private: anyone with a code can use it.</p></div><a class="button secondary small" href="/gift-cards">← Gift card store</a></section>
    ${list.length ? `<section class="gc-mine">${list.map((d) => { const card = gs.cardById(db, d.cardId) || { brand: d.brand, name: d.name, region: '', color: d.color, image: d.image }; return `<article class="gc-mine-row">${art(card)}<div class="gc-mine-main"><b>${esc(d.name)}</b><small>Bought ${base.localTime(d.createdAt, 'short')} · ${tokens(d.priceCents)}</small>${d.refunded ? '<span class="gc-refunded">Refunded · this code is no longer yours</span>' : d.code ? `<details class="gc-code"><summary class="button secondary small">Show code</summary><div><code>${esc(d.code)}</code><button type="button" class="ghost small" data-copy="${esc(d.code)}">Copy</button></div></details>` : '<span class="muted">The code could not be read. Contact support.</span>'}</div></article>`; }).join('')}</section>` : '<section class="panel empty-state"><b>No gift cards yet</b><span>Gift cards you buy appear here with their code.</span><a class="button primary" href="/gift-cards">Browse gift cards</a></section>'}
  </main>` });
}

// Admin → Gift card store. `edit` is the card being edited (with its codes), or null.
function adminPage(db, user, { message = '', ok = false, edit = null } = {}) {
  const s = gs.state(db);
  const field = (label, html, wide = false) => `<label class="field${wide ? ' gc-wide' : ''}"><span>${label}</span>${html}</label>`;
  const form = (c, action, submit) => `<form class="panel gc-admin-form" method="post" action="${action}" enctype="multipart/form-data"><div class="panel-head"><div><h3>${c ? 'Edit ' + esc(c.name) : 'Add a gift card'}</h3><span>${c ? 'Changes show in the store at once.' : 'New cards show first in Newly added. Stock them with codes below once added.'}</span></div></div><div class="gc-admin-grid">
      ${field('Brand', `<input name="brand" maxlength="30" required value="${esc(c?.brand || '')}" placeholder="Steam">`)}
      ${field('Name', `<input name="name" maxlength="60" required value="${esc(c?.name || '')}" placeholder="Steam Wallet ($20)">`)}
      ${field('Category', `<select name="category">${gs.CATEGORIES.map((x) => `<option value="${x.key}"${c?.category === x.key ? ' selected' : ''}>${esc(x.name)}</option>`).join('')}</select>`)}
      ${field('Works in (region)', `<input name="region" maxlength="30" required value="${esc(c?.region || 'Global')}">`)}
      ${field('Price (Tokens)', `<input type="number" name="priceTokens" min="1" max="10000" step="0.01" required value="${c ? c.priceCents / 100 : ''}">`)}
      ${field('Card colour', `<input type="color" name="color" value="${esc(c?.color || '#1e40af')}">`)}
      ${field('Description', `<input name="description" maxlength="200" value="${esc(c?.description || '')}" placeholder="What the code is for">`, true)}
      ${field('Picture (PNG, JPG or WebP, up to 2 MB, 600 × 360 looks best)', '<input type="file" name="image" accept="image/png,image/jpeg,image/webp">', true)}
      ${c?.image ? '<label class="check-inline gc-wide"><input type="checkbox" name="removeImage" value="1"><span>Remove the picture (the card is drawn in its colour)</span></label>' : ''}
    </div><div class="gc-admin-form-actions"><button class="primary" type="submit">${submit}</button>${c ? '<a class="button secondary" href="/admin/gift-store">Done</a>' : ''}</div></form>`;
  const editPanel = edit ? `${form(edit, '/admin/gift-store/cards/' + esc(edit.id), 'Save changes')}
    <section class="panel"><div class="panel-head"><div><h3>Codes · ${gs.stockOf(edit)} in stock · ${edit.soldCount || 0} sold</h3><span>Paste the codes you bought, one per line (up to ${gs.MAX_CODES_PER_BATCH} at a time). Codes are stored encrypted; a code already stocked is never added twice. Buyers get the oldest code first.</span></div></div>
      <form method="post" action="/admin/gift-store/cards/${esc(edit.id)}/codes" class="gc-codes-form" autocomplete="off"><textarea name="codes" rows="5" maxlength="101000" spellcheck="false" placeholder="XXXX-XXXX-XXXX&#10;YYYY-YYYY-YYYY" required></textarea><button class="primary" type="submit">Add codes</button></form>
      ${edit.codes.length ? `<div class="table-wrap"><table class="sec-table"><thead><tr><th>Code</th><th>Added</th><th>Status</th><th></th></tr></thead><tbody>${edit.codes.slice().reverse().slice(0, 200).map((x) => `<tr><td><code>••••${esc(x.last4)}</code></td><td>${base.localTime(x.addedAt, 'short')}</td><td>${x.soldAt ? 'Sold ' + base.localTime(x.soldAt, 'short') + ' to @' + esc(db.users.find((u) => u.id === x.userId)?.username || 'player') : 'In stock'}</td><td>${x.soldAt ? '' : `<form method="post" action="/admin/gift-store/cards/${esc(edit.id)}/codes/${esc(x.id)}/remove" data-confirm="Remove the code ending ${esc(x.last4)} from stock?" data-confirm-tone="danger"><button class="danger-outline small" type="submit">Remove</button></form>`}</td></tr>`).join('')}</tbody></table></div>` : ''}
    </section>` : '';
  const rows = s.cards.slice().sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)).map((c) => `<tr${c.hidden ? ' class="muted"' : ''}><td><span class="gc-thumb">${art(c)}</span></td><td><b>${esc(c.name)}</b><small class="gc-sub">${esc(gs.CATEGORY_NAME[c.category] || '')} · ${esc(c.region)}${c.hidden ? ' · hidden' : ''}</small></td><td>${tokens(c.priceCents)}</td><td>${gs.stockOf(c)}</td><td>${c.soldCount || 0}</td><td class="gc-actions"><a class="button secondary small" href="/admin/gift-store?edit=${esc(c.id)}#edit">Edit &amp; codes</a><form method="post" action="/admin/gift-store/cards/${esc(c.id)}/${c.hidden ? 'show' : 'hide'}"><button class="secondary small" type="submit">${c.hidden ? 'Show' : 'Hide'}</button></form>${c.soldCount ? '' : `<form method="post" action="/admin/gift-store/cards/${esc(c.id)}/delete" data-confirm="Delete ${esc(c.name)}${gs.stockOf(c) ? ' and its ' + gs.stockOf(c) + ' unsold code' + (gs.stockOf(c) === 1 ? '' : 's') : ''}?" data-confirm-tone="danger"><button class="danger-outline small" type="submit">Delete</button></form>`}</td></tr>`).join('');
  return base.layout({ title: 'Gift card store', user, active: 'admin', body: `<main class="app-shell admin-shell gc-admin">${base.adminNav('giftstore', db, user)}${notice(message, ok)}
    <section class="page-head"><div><div class="eyebrow">STAFF</div><h1>Gift card store</h1><p class="muted">Real gift cards players buy with unlocked (backed, cleared) Tokens. Add cards, upload pictures and paste the codes you bought. Refunds are in Admin → Finance → Sales.</p></div><a class="button secondary small" href="/gift-cards">Open the store</a></section>
    <div id="edit">${editPanel}</div>
    ${edit ? '' : form(null, '/admin/gift-store/cards', 'Add gift card')}
    <section class="panel"><div class="panel-head"><div><h3>All gift cards (${s.cards.length})</h3><span>Hidden cards are not in the store; buyers keep their codes. A card that sold can only be hidden.</span></div></div><div class="table-wrap"><table class="sec-table gc-admin-table"><thead><tr><th></th><th>Gift card</th><th>Price</th><th>In stock</th><th>Sold</th><th></th></tr></thead><tbody>${rows}</tbody></table></div></section>
  </main>` });
}

module.exports = { storePage, myCardsPage, adminPage, art };
