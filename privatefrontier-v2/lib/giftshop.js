// Gift card store: real third-party gift cards (Steam, Xbox, Binance, Netflix, Amazon, ...)
// bought with Tokens. The owner adds the cards and stocks them with codes bought elsewhere
// (Admin → Gift card store); a purchase hands the buyer the next unsold code in the same step.
//
// Money rules:
// - Only backed, cleared Tokens pay (economy.sell with order ['funded']): Tokens whose payment
//   is still clearing and legacy (unbacked) Tokens can never become a real-world gift card.
// - economy.sell does the rest: one order per request key, payment holds, deferred → revenue,
//   and a full refund if the code cannot be handed out. Revenue is booked as revenue:other.
// - Codes are stored encrypted (AES-256-GCM, key derived from the ledger key) with an HMAC
//   fingerprint for duplicate checks, and are shown only to the player who bought them.
//
// - Where a card works (`card.where`) and where it may be bought (`rules`, per product type)
//   are places: 'GLOBAL', a country code ('US') or a region ('R:sea', countries set by staff).
//   A product that is not available everywhere needs a verified player country
//   (lib/location.js); the check is made on the server for every purchase and reveal.
// - A bought code stays hidden until the buyer reveals it (one confirmation); the reveal is
//   recorded and never undone. Refunds and disputes stay available after a reveal.
//
// - Kinguin cards (card.kinguin, lib/kinguin.js) are bought from Kinguin when a player buys
//   them: no stocked codes, stock is Kinguin's, and Kinguin's excluded countries are checked
//   together with the places above. Only the owner can add or change them.
//
// Data: db.giftShop = { cards: [...], deliveries: [...], regions: [...], rules, seededAt }.
const crypto = require('crypto');
const { now, money, notify, featurePaused } = require('./store');
const countries = require('./countries');
const location = require('./location');

const CATEGORIES = [
  { key: 'gaming', name: 'Gaming' },
  { key: 'finance', name: 'Finance' },
  { key: 'entertainment', name: 'Entertainment' },
  { key: 'shopping', name: 'Shopping' },
  { key: 'food', name: 'Food & drink' },
  { key: 'technology', name: 'Technology' },
  { key: 'travel', name: 'Travel' },
  { key: 'social', name: 'Social media' }
];
const CATEGORY_NAME = Object.fromEntries(CATEGORIES.map((c) => [c.key, c.name]));
const IMAGE_FILE = /^gci_[a-f0-9]{16}\.(png|jpg|webp)$/;
const MAX_CODES_PER_BATCH = 500;
const MAX_PRICE_CENTS = 1000000; // 10 000 Tokens

// The starter catalog, added once. Every card starts with no codes ("Out of stock") until the
// owner stocks it, and every field can be changed or the card hidden in Admin.
// [brand, name, category, where it works, price in Tokens, colour, description]
// Where a code works depends on the supplier the codes come from, so the starter regions are
// only a cautious guess from the currency ($ United States, € EU/Germany, £ United Kingdom) or
// empty when unsure. No code can be stocked until staff confirm the region (see confirmRegion).
const STARTER = [
  ['Steam', 'Steam Wallet ($20)', 'gaming', 'US', 20, '#1b2838', 'Steam Wallet credit for games, DLC and in-game items.'],
  ['Steam', 'Steam Wallet ($50)', 'gaming', 'US', 50, '#1b2838', 'Steam Wallet credit for games, DLC and in-game items.'],
  ['Xbox', 'Xbox Gift Card ($25)', 'gaming', 'US', 25, '#107c10', 'Credit for games, add-ons and Game Pass on Xbox and Windows.'],
  ['Xbox', 'Xbox Game Pass Ultimate (1 month)', 'gaming', 'US', 20, '#107c10', 'One month of Xbox Game Pass Ultimate.'],
  ['PlayStation', 'PlayStation Store ($20)', 'gaming', 'US', 20, '#0b3c91', 'PlayStation Store credit for games and add-ons.'],
  ['Nintendo', 'Nintendo eShop ($20)', 'gaming', 'US', 20, '#c81e1e', 'Nintendo eShop credit for Switch games.'],
  ['Battle.net', 'Battle.net Balance ($20)', 'gaming', 'US', 20, '#0e86d4', 'Balance for Blizzard games: World of Warcraft, Overwatch, Diablo and more.'],
  ['Roblox', 'Roblox Gift Card ($25)', 'gaming', 'US', 25, '#2b2d31', 'Robux or Roblox Premium.'],
  ['Minecraft', 'Minecraft: Java & Bedrock Edition', 'gaming', '', 30, '#5b8c32', 'The full game for PC (Java and Bedrock).'],
  ['ARC Raiders', 'ARC Raiders (game key)', 'gaming', '', 40, '#c2410c', 'A game key for ARC Raiders.'],
  ['Valorant', 'Valorant Points ($25)', 'gaming', 'US', 25, '#be123c', 'Valorant Points for skins and the battle pass.'],
  ['Fortnite', 'Fortnite V-Bucks (2,800)', 'gaming', '', 23, '#6d28d9', 'V-Bucks for Fortnite.'],
  ['Binance', 'Binance USDT ($25)', 'finance', '', 25, '#b7791f', 'A Binance gift card paid out in USDT.'],
  ['Binance', 'Binance BTC ($50)', 'finance', '', 50, '#b7791f', 'A Binance gift card paid out in Bitcoin.'],
  ['Crypto Voucher', 'Crypto Voucher (BTC €25)', 'finance', 'R:eu', 28, '#0891b2', 'Redeem for Bitcoin.'],
  ['Crypto Voucher', 'Crypto Voucher (BTC €50)', 'finance', 'R:eu', 55, '#be123c', 'Redeem for Bitcoin.'],
  ['Bitrefill', 'Bitrefill Gift Card ($25)', 'finance', '', 25, '#1d4ed8', 'Credit at Bitrefill.'],
  ['Netflix', 'Netflix ($25)', 'entertainment', 'US', 25, '#b91c1c', 'Netflix subscription credit.'],
  ['Spotify', 'Spotify Premium (3 months)', 'entertainment', '', 30, '#15803d', 'Three months of Spotify Premium.'],
  ['Disney+', 'Disney+ ($25)', 'entertainment', 'US', 25, '#1e3a8a', 'Disney+ subscription credit.'],
  ['YouTube', 'YouTube Premium (1 month)', 'entertainment', '', 14, '#dc2626', 'One month of YouTube Premium.'],
  ['Twitch', 'Twitch Gift Card ($25)', 'entertainment', 'US', 25, '#7c3aed', 'Credit for subs, Bits and Turbo.'],
  ['Amazon', 'Amazon.com ($25)', 'shopping', 'US', 25, '#1f2937', 'Amazon.com balance.'],
  ['Amazon', 'Amazon.de (€25)', 'shopping', 'DE', 28, '#1f2937', 'Amazon.de balance.'],
  ['Zalando', 'Zalando (€25)', 'shopping', '', 28, '#ea580c', 'Zalando fashion credit.'],
  ['eBay', 'eBay ($25)', 'shopping', 'US', 25, '#0369a1', 'eBay credit.'],
  ['Uber Eats', 'Uber Eats ($25)', 'food', 'US', 25, '#065f46', 'Uber Eats balance for food delivery.'],
  ['DoorDash', 'DoorDash ($25)', 'food', 'US', 25, '#c2410c', 'DoorDash credit.'],
  ['Starbucks', 'Starbucks ($15)', 'food', 'US', 15, '#166534', 'Starbucks card credit.'],
  ['Deliveroo', 'Deliveroo (£20)', 'food', 'GB', 26, '#0d9488', 'Deliveroo credit.'],
  ['Apple', 'Apple Gift Card ($25)', 'technology', 'US', 25, '#374151', 'For apps, games, iCloud and Apple devices.'],
  ['Google Play', 'Google Play ($25)', 'technology', 'US', 25, '#0f766e', 'For apps, games and subscriptions on Android.'],
  ['Razer Gold', 'Razer Gold ($20)', 'technology', '', 20, '#15803d', 'Razer Gold for games and in-game items.'],
  ['Airbnb', 'Airbnb ($50)', 'travel', 'US', 50, '#e11d48', 'Airbnb credit for stays and experiences.'],
  ['Uber', 'Uber ($25)', 'travel', 'US', 25, '#111827', 'Uber ride credit.'],
  ['Booking.com', 'Booking.com (€50)', 'travel', '', 55, '#1e40af', 'Booking.com credit for hotels.'],
  ['Discord', 'Discord Nitro (1 month)', 'social', '', 10, '#5865f2', 'One month of Discord Nitro.'],
  ['Discord', 'Discord Nitro (1 year)', 'social', '', 100, '#5865f2', 'One year of Discord Nitro.'],
  ['X', 'X Premium (1 month)', 'social', '', 8, '#0f172a', 'One month of X Premium.']
];

// Regions staff can edit (Admin → Gift card store → Regions).
const DEFAULT_REGIONS = [
  { key: 'sea', name: 'SEA (Southeast Asia)', countries: ['BN', 'KH', 'ID', 'LA', 'MY', 'MM', 'PH', 'SG', 'TH', 'TL', 'VN'] },
  { key: 'eu', name: 'EU (European Union)', countries: ['AT', 'BE', 'BG', 'HR', 'CY', 'CZ', 'DK', 'EE', 'FI', 'FR', 'DE', 'GR', 'HU', 'IE', 'IT', 'LV', 'LT', 'LU', 'MT', 'NL', 'PL', 'PT', 'RO', 'SK', 'SI', 'ES', 'SE'] },
  { key: 'na', name: 'North America', countries: ['US', 'CA'] },
  { key: 'latam', name: 'Latin America', countries: ['AR', 'BO', 'BR', 'CL', 'CO', 'CR', 'DO', 'EC', 'SV', 'GT', 'HN', 'MX', 'NI', 'PA', 'PY', 'PE', 'UY', 'VE'] },
  { key: 'mena', name: 'Middle East & North Africa', countries: ['AE', 'BH', 'DZ', 'EG', 'IL', 'IQ', 'JO', 'KW', 'LB', 'LY', 'MA', 'OM', 'PS', 'QA', 'SA', 'TN', 'YE'] },
  { key: 'oceania', name: 'Oceania', countries: ['AU', 'NZ'] }
];
// Cards stocked before regions existed had a free-text region.
const OLD_REGION_TEXT = { 'global': 'GLOBAL', 'united states': 'US', 'germany': 'DE', 'united kingdom': 'GB', 'eu (all eu countries)': 'R:eu' };
const NOT_AVAILABLE = 'This gift card is not available in your region.';
const NOT_CONFIRMED = 'This gift card is not on sale until staff confirm where its codes work.';
const KINGUIN_OWNER_ONLY = 'Only the owner can change Kinguin gift cards (Admin → Gift card store → Kinguin).';
const NEEDS_COUNTRY = 'We could not confirm your country, so this gift card is not available to you yet. Confirm your country on the Gift Cards page, or contact support.';

// ---------------- state ----------------
function state(db) {
  if (!db.giftShop || typeof db.giftShop !== 'object') db.giftShop = {};
  const s = db.giftShop;
  if (!Array.isArray(s.cards)) s.cards = [];
  if (!Array.isArray(s.deliveries)) s.deliveries = [];
  if (!Array.isArray(s.regions)) s.regions = DEFAULT_REGIONS.map((r) => ({ ...r, countries: r.countries.slice() }));
  if (!s.rules || typeof s.rules !== 'object') s.rules = {};
  s.rules.all = cleanRule(s.rules.all);
  s.rules.byType = s.rules.byType && typeof s.rules.byType === 'object' ? s.rules.byType : {};
  if (!s.seededAt) {
    const t = Date.parse(now());
    STARTER.forEach((c, i) => s.cards.push(newCard({ brand: c[0], name: c[1], category: c[2], where: c[3] ? [c[3]] : [], priceCents: c[4] * 100, color: c[5], description: c[6] }, new Date(t - (STARTER.length - i) * 1000).toISOString())));
    s.seededAt = now();
  }
  for (const c of s.cards) if (!Array.isArray(c.where)) {
    // An old free-text region we cannot read works nowhere until staff choose its places.
    const p = OLD_REGION_TEXT[String(c.region || '').trim().toLowerCase()] || countryCode(c.region);
    c.where = p ? [p] : [];
    delete c.region;
  }
  return s;
}
function newCard(f, at = now()) {
  return { id: 'gcd_' + crypto.randomBytes(8).toString('hex'), brand: f.brand, name: f.name, category: f.category, where: f.where, description: f.description || '', priceCents: f.priceCents, color: f.color, image: null, hidden: false, codes: [], soldCount: 0, createdAt: at, updatedAt: at };
}
const cardById = (db, cardId) => state(db).cards.find((c) => c.id === cardId) || null;
// A code is free (for sale or for a giveaway) until it is sold, given away or reserved.
const isFree = (c) => !c.soldAt && !c.reservedFor;
const stockOf = (card) => (card.kinguin ? require('./kinguin').stockOf(card) : (card.codes || []).filter(isFree).length);
// Countries Kinguin does not sell a Kinguin card's product to (empty for other cards).
const supplierExcluded = (card) => (card.kinguin?.product?.countryLimitation || []);

// ---------------- places, regions and buying rules ----------------
const cleanRule = (r) => ({ allow: Array.isArray(r?.allow) ? r.allow : [], block: Array.isArray(r?.block) ? r.block : [] });
function countryCode(text) {
  const t = String(text || '').trim();
  if (countries.NAME.has(t.toUpperCase())) return t.toUpperCase();
  const hit = countries.COUNTRIES.find((c) => c.name.toLowerCase() === t.toLowerCase());
  return hit ? hit.code : null;
}
const regionByKey = (db, key) => state(db).regions.find((r) => r.key === key) || null;
function placeLabel(db, p) {
  if (p === 'GLOBAL') return 'Global';
  if (String(p).startsWith('R:')) return regionByKey(db, p.slice(2))?.name || 'Unknown region';
  return countries.NAME.get(p) || p;
}
// The countries a list of places covers. A region that no longer exists covers nothing.
function expand(db, places) {
  const out = new Set();
  for (const p of places || []) {
    if (String(p).startsWith('R:')) for (const c of regionByKey(db, p.slice(2))?.countries || []) out.add(c);
    else if (countries.NAME.has(p)) out.add(p);
  }
  return out;
}
const isGlobal = (card) => Array.isArray(card.where) && card.where.length === 1 && card.where[0] === 'GLOBAL';
// What players see on the card: Global, a country, a region, or the countries listed.
function whereLabel(db, card) {
  const w = Array.isArray(card.where) ? card.where : [];
  if (!w.length) return 'Not set';
  if (isGlobal(card)) return 'Global';
  if (w.length === 1) return placeLabel(db, w[0]);
  return w.length <= 3 ? w.map((p) => (String(p).startsWith('R:') ? placeLabel(db, p) : p)).join(', ') : w.length + ' places';
}
// Reads a list of places typed or picked by staff: codes ('US', 'R:sea', 'GLOBAL') or names.
function parsePlaces(db, text, { global = false } = {}) {
  const out = [];
  for (const raw of String(text || '').split(',').map((x) => x.trim()).filter(Boolean).slice(0, 300)) {
    let p = null;
    if (raw.toUpperCase() === 'GLOBAL') p = global ? 'GLOBAL' : null;
    else if (/^R:/i.test(raw)) p = regionByKey(db, raw.slice(2).toLowerCase()) ? 'R:' + raw.slice(2).toLowerCase() : null;
    else p = countryCode(raw) || (state(db).regions.find((r) => r.name.toLowerCase() === raw.toLowerCase()) ? 'R:' + state(db).regions.find((r) => r.name.toLowerCase() === raw.toLowerCase()).key : null);
    if (!p) return { error: 'Unknown country or region: ' + raw.slice(0, 40) + '.' };
    if (!out.includes(p)) out.push(p);
  }
  if (out.includes('GLOBAL') && out.length > 1) return { error: 'Global already means every country: remove the other places.' };
  return { places: out };
}
const ruleOf = (db, key) => (key === 'all' ? state(db).rules.all : cleanRule(state(db).rules.byType[key]));
function ruleAllows(db, rule, cc) {
  if (rule.allow.length && !expand(db, rule.allow).has(cc)) return false;
  return !expand(db, rule.block).has(cc);
}
// Is this card for sale everywhere, with no rule limiting it? Then any player may buy it.
function restricted(db, card) {
  const empty = (r) => !r.allow.length && !r.block.length;
  return !isGlobal(card) || !empty(ruleOf(db, 'all')) || !empty(ruleOf(db, card.category)) || supplierExcluded(card).length > 0;
}
// Can a player in country `cc` use (redeem) and buy this card?
function availableIn(db, card, cc) {
  if (!cc || !countries.NAME.has(cc)) return false;
  if (!isGlobal(card) && !expand(db, card.where).has(cc)) return false;
  if (supplierExcluded(card).includes(cc)) return false;
  return ruleAllows(db, ruleOf(db, 'all'), cc) && ruleAllows(db, ruleOf(db, card.category), cc);
}
// '' when this player may buy the card from this request, otherwise the reason. The country
// comes only from lib/location.js (trusted network country), never from the browser.
function regionBlock(db, user, card, req, loc = null) {
  if (!restricted(db, card)) return '';
  const l = loc || location.check(user, req);
  if (l.status !== 'verified') return NEEDS_COUNTRY;
  return availableIn(db, card, l.country) ? '' : NOT_AVAILABLE;
}

// ---------------- codes ----------------
function keys() {
  const security = require('./security');
  return { enc: security.derivedKey('giftshop-code-enc-v1'), mac: security.derivedKey('giftshop-code-mac-v1') };
}
function encryptCode(code) {
  const { enc } = keys();
  if (!enc) return null;
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', enc, iv);
  const data = Buffer.concat([c.update(String(code), 'utf8'), c.final()]);
  return [iv.toString('base64'), c.getAuthTag().toString('base64'), data.toString('base64')].join('.');
}
function decryptCode(blob) {
  const { enc } = keys();
  if (!enc || !blob) return null;
  try {
    const [iv, tag, data] = String(blob).split('.').map((x) => Buffer.from(x, 'base64'));
    const d = crypto.createDecipheriv('aes-256-gcm', enc, iv); d.setAuthTag(tag);
    return Buffer.concat([d.update(data), d.final()]).toString('utf8');
  } catch { return null; }
}
// The same code always gives the same fingerprint, so a code can never be stocked twice.
function codeHash(code) {
  const { mac } = keys();
  return crypto.createHmac('sha256', mac || 'giftshop').update(String(code)).digest('hex');
}

// ---------------- lists for players ----------------
// Kinguin cards are listed only while Kinguin purchases are open (lib/kinguin.js closedReason).
const visible = (db) => { const open = require('./kinguin').open(db); return state(db).cards.filter((c) => !c.hidden && (!c.kinguin || open)); };
// The 4 newest cards: a new card always replaces the oldest of the four.
function newest(db, n = 4) { return visible(db).slice().sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)).slice(0, n); }
// The 4 cards bought most often (only cards that sold at least once).
function mostPurchased(db, n = 4) { return visible(db).filter((c) => c.soldCount > 0).sort((a, b) => b.soldCount - a.soldCount || Date.parse(b.createdAt) - Date.parse(a.createdAt)).slice(0, n); }
function inCategory(db, category) { return visible(db).filter((c) => c.category === category).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)); }
// Search by name, brand, description, region (platform) or category.
function search(db, q) {
  const words = String(q || '').toLowerCase().split(/\s+/).filter(Boolean).slice(0, 8);
  if (!words.length) return [];
  return visible(db).filter((c) => { const text = [c.name, c.brand, c.description, whereLabel(db, c), ...(c.where || []).map((p) => placeLabel(db, p)), CATEGORY_NAME[c.category]].join(' ').toLowerCase(); return words.every((w) => text.includes(w)); });
}
// What a player can spend on gift cards: backed Tokens that have cleared.
function unlockedBalance(db, userId) { return require('./finance').spendable(db, userId, ['funded']); }

// ---------------- buying ----------------
function buy(db, user, cardId, { requestKey = null, req = null } = {}) {
  if (featurePaused(db, 'giftStore')) return { error: 'The gift card store is paused for maintenance. Try again soon.' };
  const card = cardById(db, cardId);
  if (!card || card.hidden) return { error: 'This gift card is not available.' };
  if (card.kinguin) return require('./kinguin').buy(db, user, card, { requestKey, req });
  const s = state(db);
  // A repeated click or a retry with the same request key returns the first purchase.
  if (requestKey) {
    const done = require('./economy').sales(db).find((o) => o.userId === user.id && o.requestKey === String(requestKey));
    if (done) { const d = s.deliveries.find((x) => x.orderId === done.id); return d ? { ok: true, duplicate: true, delivery: d } : { error: 'This purchase was already handled.' }; }
  }
  if (!requestKey) return { error: 'Reload the page and try again.' };
  if (!card.regionConfirmedAt) return { error: NOT_CONFIRMED };
  const blocked = regionBlock(db, user, card, req);
  if (blocked) return { error: blocked };
  if (!stockOf(card)) return { error: card.name + ' is out of stock right now.' };
  if (unlockedBalance(db, user.id) < card.priceCents) return { error: 'You need ' + money(card.priceCents) + ' unlocked to buy this. Tokens still clearing and legacy Tokens cannot buy gift cards.' };
  if (!keys().enc) return { error: 'The gift card store is not ready. Please contact support.' };
  let delivery = null;
  const r = require('./economy').sell(db, user, {
    sku: 'giftcard:' + card.id, name: card.name, priceCents: card.priceCents, category: 'giftcards', requestKey,
    type: 'gift_card_purchase', note: 'Gift card: ' + card.name, order: ['funded'],
    deliver: (order) => {
      const code = card.codes.find(isFree);
      if (!code) throw new Error('out of stock');
      if (decryptCode(code.enc) === null) throw new Error('code unreadable');
      code.soldAt = order.createdAt; code.orderId = order.id; code.userId = user.id;
      card.soldCount = (card.soldCount || 0) + 1;
      delivery = { id: 'gcp_' + crypto.randomBytes(8).toString('hex'), orderId: order.id, userId: user.id, cardId: card.id, codeId: code.id, name: card.name, brand: card.brand, priceCents: order.priceCents, createdAt: order.createdAt };
      s.deliveries.push(delivery);
    }
  });
  if (r.error) return r;
  notify(db, user.id, 'wallet', 'Gift card ready', card.name + ': reveal your code in My gift cards when you need it.', '/gift-cards/mine');
  return { ok: true, delivery };
}
// The player's own gift cards, newest first. The code is only included once its buyer has
// revealed it (and never after a refund).
function deliveriesFor(db, userId) {
  const sales = require('./economy').sales(db);
  return state(db).deliveries.filter((d) => d.userId === userId).slice().reverse().map((d) => {
    const card = cardById(db, d.cardId), code = card?.codes.find((c) => c.id === d.codeId);
    const sale = sales.find((o) => o.id === d.orderId);
    const refunded = sale?.status === 'refunded';
    // A Kinguin key: text is kept on the delivery; an image key is served by its own route.
    const text = d.keyKind ? (d.keyKind === 'text' ? decryptCode(d.keyEnc) : null) : code ? decryptCode(code.enc) : null;
    const shown = d.revealedAt && !refunded;
    return { ...d, keyEnc: undefined, code: shown ? text : null, imageKey: shown && d.keyKind === 'image', refunded, revealed: Boolean(d.revealedAt), image: card?.image || null, color: card?.color || '#1e1e24' };
  });
}
// The buyer reveals their code (after one confirmation). Recorded for good: who and when.
// Another player's purchase answers exactly like a missing one. A card that does not work in
// the buyer's verified country is not revealed, so it can still be refunded through support.
function reveal(db, user, deliveryId, { req = null } = {}) {
  const d = state(db).deliveries.find((x) => x.id === String(deliveryId || '') && x.userId === user.id);
  if (!d) return { error: 'Gift card not found.' };
  if (require('./economy').sales(db).find((o) => o.id === d.orderId)?.status === 'refunded') return { error: 'This purchase was refunded, so its code is no longer yours.' };
  if (d.manualAt) return { error: 'The TokenBlox team sent this prize to you directly: ' + d.manualNote };
  if (d.revealedAt) return { ok: true, already: true, delivery: d };
  const card = cardById(db, d.cardId);
  if (card && restricted(db, card)) {
    const l = location.check(user, req);
    if (l.status === 'verified' && !availableIn(db, card, l.country)) return { error: NOT_AVAILABLE + ' Contact support about a refund.' };
  }
  const readable = d.keyKind === 'text' ? decryptCode(d.keyEnc) !== null : d.keyKind === 'image' ? require('./kinguin').readImageKey(d) !== null : (() => { const code = card?.codes.find((c) => c.id === d.codeId); return Boolean(code) && decryptCode(code.enc) !== null; })();
  if (!readable) return { error: 'The code could not be read. Contact support.' };
  d.revealedAt = now(); d.revealedBy = user.id;
  require('./store').audit(db, { actorUserId: user.id, action: 'gift_store_code_revealed', targetType: 'gift_store', targetId: d.id, after: { cardId: d.cardId, orderId: d.orderId, revealedAt: d.revealedAt } });
  return { ok: true, delivery: d };
}

// ---------------- owner tools ----------------
// Checks the card fields from the admin form. Returns { card fields } or { error }.
function cleanCard(db, body) {
  const t = (v, max) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
  const where = parsePlaces(db, body.where, { global: true });
  if (where.error) return where;
  const f = { brand: t(body.brand, 30), name: t(body.name, 60), category: t(body.category, 20), where: where.places, description: t(body.description, 200), color: t(body.color, 7).toLowerCase(), priceCents: Math.round(Number(body.priceTokens) * 100) };
  if (f.brand.length < 1) return { error: 'Write the brand (for example Steam).' };
  if (f.name.length < 2) return { error: 'Write the gift card name (2 to 60 characters).' };
  if (!CATEGORY_NAME[f.category]) return { error: 'Choose a category.' };
  if (!f.where.length) return { error: 'Choose where the card works: Global, a country, a region or several countries.' };
  if (String(body.confirmRegion || '') !== '1') return { error: 'Tick the box to confirm you checked where these codes work (the supplier\'s region).' };
  if (!/^#[0-9a-f]{6}$/.test(f.color)) return { error: 'Choose a colour.' };
  if (!Number.isSafeInteger(f.priceCents) || f.priceCents < 100 || f.priceCents > MAX_PRICE_CENTS) return { error: 'The price must be between 1 and 10 000 Tokens.' };
  const badwords = require('./badwords');
  if (badwords.badName(f.name) || badwords.badName(f.brand)) return { error: 'That name cannot be used.' };
  return { fields: f };
}
function addCard(db, actor, body, image = null) {
  const c = cleanCard(db, body); if (c.error) return c;
  const card = newCard(c.fields);
  if (image) card.image = image;
  Object.assign(card, { regionConfirmedAt: now(), regionConfirmedBy: actor.id });
  state(db).cards.push(card);
  require('./store').audit(db, { actorUserId: actor.id, action: 'gift_store_card_added', targetType: 'gift_store', targetId: card.id, after: { ...c.fields, image: Boolean(image) } });
  return { ok: true, card };
}
// `image`: a new picture's file name, false to remove the picture, or null to keep it.
function updateCard(db, actor, cardId, body, image = null) {
  const card = cardById(db, cardId); if (!card) return { error: 'Gift card not found.' };
  if (card.kinguin && !require('./roles').isOwner(actor)) return { error: KINGUIN_OWNER_ONLY };
  const c = cleanCard(db, body); if (c.error) return c;
  // A lower price sells stocked codes for less: only the owner lowers prices (security review, October 2026).
  if (c.fields.priceCents < card.priceCents && !require('./roles').isOwner(actor)) return { error: 'Only the owner can lower a gift card price.' };
  const before = { brand: card.brand, name: card.name, category: card.category, where: card.where, description: card.description, color: card.color, priceCents: card.priceCents, image: card.image };
  Object.assign(card, c.fields, image ? { image } : image === false ? { image: null } : {}, { updatedAt: now(), regionConfirmedAt: now(), regionConfirmedBy: actor.id });
  require('./store').audit(db, { actorUserId: actor.id, action: 'gift_store_card_changed', targetType: 'gift_store', targetId: card.id, before, after: { ...c.fields, image: card.image } });
  return { ok: true, card };
}
function setHidden(db, actor, cardId, hidden) {
  const card = cardById(db, cardId); if (!card) return { error: 'Gift card not found.' };
  if (card.kinguin && !require('./roles').isOwner(actor)) return { error: KINGUIN_OWNER_ONLY };
  card.hidden = Boolean(hidden); card.updatedAt = now();
  require('./store').audit(db, { actorUserId: actor.id, action: hidden ? 'gift_store_card_hidden' : 'gift_store_card_shown', targetType: 'gift_store', targetId: card.id });
  return { ok: true, card };
}
// A card that never sold can be deleted (its unsold codes go with it); a sold one can only be
// hidden, so every buyer keeps their code.
function deleteCard(db, actor, cardId) {
  const s = state(db), card = cardById(db, cardId); if (!card) return { error: 'Gift card not found.' };
  if (card.kinguin && !require('./roles').isOwner(actor)) return { error: KINGUIN_OWNER_ONLY };
  if (card.codes.some((c) => c.soldAt) || s.deliveries.some((d) => d.cardId === card.id) || require('./kinguin').state(db).orders.some((o) => o.cardId === card.id)) return { error: 'This card was already bought, so it can only be hidden.' };
  if (card.codes.some((c) => c.reservedFor)) return { error: 'Codes of this card are reserved for a giveaway, so it cannot be deleted.' };
  s.cards = s.cards.filter((c) => c.id !== card.id);
  require('./store').audit(db, { actorUserId: actor.id, action: 'gift_store_card_deleted', targetType: 'gift_store', targetId: card.id, before: { name: card.name, unsoldCodes: stockOf(card) } });
  return { ok: true, card };
}
// Adds codes, one per line. Blank lines are skipped; a code already stocked (on any card) or
// repeated in the batch is refused and counted, never added twice.
function addCodes(db, actor, cardId, text) {
  const card = cardById(db, cardId); if (!card) return { error: 'Gift card not found.' };
  if (card.kinguin) return { error: 'Kinguin gift cards get their codes from Kinguin when a player buys one.' };
  if (!keys().enc) return { error: 'Codes cannot be stored safely: the ledger key is missing.' };
  if (!card.regionConfirmedAt) return { error: 'Confirm where this card\'s codes work first: check the region above, tick the box and save.' };
  const lines = String(text || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return { error: 'Paste at least one code (one per line).' };
  if (lines.length > MAX_CODES_PER_BATCH) return { error: 'Add at most ' + MAX_CODES_PER_BATCH + ' codes at a time.' };
  const known = new Set(state(db).cards.flatMap((c) => c.codes.map((x) => x.hash)));
  let added = 0, duplicates = 0, invalid = 0;
  for (const code of lines) {
    if (code.length < 4 || code.length > 200 || /[\u0000-\u001f\u007f]/.test(code)) { invalid++; continue; }
    const hash = codeHash(code);
    if (known.has(hash)) { duplicates++; continue; }
    known.add(hash);
    card.codes.push({ id: 'gcc_' + crypto.randomBytes(8).toString('hex'), enc: encryptCode(code), hash, last4: code.slice(-4), addedAt: now(), addedBy: actor.id, soldAt: null, orderId: null, userId: null });
    added++;
  }
  card.updatedAt = now();
  require('./store').audit(db, { actorUserId: actor.id, action: 'gift_store_codes_added', targetType: 'gift_store', targetId: card.id, after: { added, duplicates, invalid, inStock: stockOf(card) } });
  return { ok: true, added, duplicates, invalid, inStock: stockOf(card) };
}
// Takes an unsold code out (for example one the seller cancelled). Sold codes stay.
function removeCode(db, actor, cardId, codeId) {
  const card = cardById(db, cardId); if (!card) return { error: 'Gift card not found.' };
  const code = card.codes.find((c) => c.id === codeId);
  if (!code) return { error: 'Code not found.' };
  if (code.soldAt) return { error: 'A sold code cannot be removed.' };
  if (code.reservedFor) return { error: 'This code is reserved for a giveaway. Cancel the giveaway to free it.' };
  card.codes = card.codes.filter((c) => c.id !== codeId);
  require('./store').audit(db, { actorUserId: actor.id, action: 'gift_store_code_removed', targetType: 'gift_store', targetId: card.id, before: { last4: code.last4 } });
  return { ok: true };
}

// Sets where a card's codes work and records that staff confirmed it (used by the preview seed
// and tests; the admin form does the same through updateCard).
function confirmRegion(db, actor, cardId, whereText) {
  const card = cardById(db, cardId); if (!card) return { error: 'Gift card not found.' };
  const w = parsePlaces(db, whereText, { global: true }); if (w.error) return w;
  if (!w.places.length) return { error: 'Choose where the card works.' };
  const before = card.where;
  Object.assign(card, { where: w.places, regionConfirmedAt: now(), regionConfirmedBy: actor.id, updatedAt: now() });
  require('./store').audit(db, { actorUserId: actor.id, action: 'gift_store_region_confirmed', targetType: 'gift_store', targetId: card.id, before: { where: before }, after: { where: card.where } });
  return { ok: true, card };
}
// Staff edit the regions: rows of { key (empty for a new one), name, countries, remove }.
// A region still used by a card or a buying rule cannot be removed.
function saveRegions(db, actor, rows) {
  const s = state(db), next = [], seen = new Set();
  for (const row of rows) {
    const key = String(row.key || ''), name = String(row.name || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 40);
    const old = key ? s.regions.find((r) => r.key === key) : null;
    if (key && !old) return { error: 'Region not found. Reload the page.' };
    if (old && row.remove) continue; // checked below with every other region that is left out
    if (!key && !name && !String(row.countries || '').trim()) continue; // the empty "new region" row
    if (name.length < 2) return { error: 'Give every region a name (2 to 40 characters).' };
    if (seen.has(name.toLowerCase())) return { error: 'Two regions are called ' + name + '.' };
    seen.add(name.toLowerCase());
    const list = [];
    for (const raw of String(row.countries || '').split(',').map((x) => x.trim()).filter(Boolean)) {
      const c = countryCode(raw);
      if (!c) return { error: 'Unknown country in ' + name + ': ' + raw.slice(0, 40) + '.' };
      if (!list.includes(c)) list.push(c);
    }
    if (!list.length) return { error: 'Add at least one country to ' + name + '.' };
    let k = old?.key || name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 20) || 'region';
    if (!old) { const base = k; let i = 2; while (s.regions.some((r) => r.key === k) || next.some((r) => r.key === k)) k = base + '-' + i++; }
    next.push({ key: k, name, countries: list });
  }
  // A region that is removed (or missing from the form) must not be in use.
  for (const old of s.regions.filter((r) => !next.some((n) => n.key === r.key))) {
    const tag = 'R:' + old.key, uses = s.cards.filter((c) => (c.where || []).includes(tag)).length + [s.rules.all, ...Object.values(s.rules.byType)].filter((r) => [...(r?.allow || []), ...(r?.block || [])].includes(tag)).length;
    if (uses) return { error: old.name + ' is still used by ' + uses + ' card' + (uses === 1 ? '' : 's') + ' or rule' + (uses === 1 ? '' : 's') + '. Change those first.' };
  }
  const before = s.regions;
  s.regions = next;
  require('./store').audit(db, { actorUserId: actor.id, action: 'gift_store_regions_changed', targetType: 'gift_store', targetId: 'regions', before, after: next });
  return { ok: true, count: next.length };
}
// Staff set where players may buy: body fields all_allow, all_block, <type>_allow, <type>_block
// (places separated by commas; an empty Allowed list means every country).
function saveRules(db, actor, body) {
  const s = state(db), next = { all: null, byType: {} };
  for (const key of ['all', ...CATEGORIES.map((c) => c.key)]) {
    const allow = parsePlaces(db, body[key + '_allow']), block = parsePlaces(db, body[key + '_block']);
    if (allow.error || block.error) return { error: (key === 'all' ? 'All gift cards' : CATEGORY_NAME[key]) + ': ' + (allow.error || block.error) };
    const rule = { allow: allow.places, block: block.places };
    if (key === 'all') next.all = rule; else if (rule.allow.length || rule.block.length) next.byType[key] = rule;
  }
  const before = s.rules;
  s.rules = next;
  require('./store').audit(db, { actorUserId: actor.id, action: 'gift_store_rules_changed', targetType: 'gift_store', targetId: 'rules', before, after: next });
  return { ok: true };
}

// ---------------- giveaway prizes ----------------
// A gift card giveaway reserves real, readable codes from the store when it opens, so no
// purchase can take them and no other giveaway can reserve them. Winners get a normal
// delivery (source 'giveaway', no order) and reveal it through the same reveal flow; the
// code never leaves the website. Codes that are not won go back to stock.
function freeCodes(card) { return (card?.codes || []).filter((c) => isFree(c) && decryptCode(c.enc) !== null); }
function reserveCodes(db, cardId, count, key, actor) {
  const card = cardById(db, cardId);
  if (!card || card.hidden) return { error: 'Choose a gift card that is in the store.' };
  if (!card.regionConfirmedAt) return { error: NOT_CONFIRMED };
  if (!keys().enc) return { error: 'Gift card codes cannot be read right now (the ledger key is missing).' };
  const free = freeCodes(card);
  if (free.length < count) return { error: 'Only ' + free.length + ' unreserved ' + card.name + ' code' + (free.length === 1 ? ' is' : 's are') + ' in stock; this giveaway needs ' + count + '.' };
  const at = now();
  for (const c of free.slice(0, count)) { c.reservedFor = key; c.reservedAt = at; c.reservedBy = actor?.id || null; }
  card.updatedAt = at;
  require('./store').audit(db, { actorUserId: actor?.id || null, action: 'gift_store_codes_reserved', targetType: 'gift_store', targetId: card.id, after: { key, count, inStock: stockOf(card) } });
  return { ok: true, card, count };
}
function reservedCodes(db, key) { const out = []; for (const card of state(db).cards) for (const c of card.codes) if (c.reservedFor === key) out.push({ card, code: c }); return out; }
// Puts every code still reserved under `key` back in stock.
function releaseCodes(db, key, actor = null) {
  const list = reservedCodes(db, key);
  for (const { code } of list) { delete code.reservedFor; delete code.reservedAt; delete code.reservedBy; }
  if (list.length) require('./store').audit(db, { actorUserId: actor?.id || null, action: 'gift_store_codes_released', targetType: 'gift_store', targetId: list[0].card.id, after: { key, count: list.length } });
  return { ok: true, released: list.length };
}
// Gives one reserved code to a winner. Idempotent per (key, user, slot): a repeat returns the
// delivery that already exists, so a retry never hands out a second code.
function giveReservedCode(db, key, userId, { giveawayId, slot = 0, title = '' } = {}) {
  const s = state(db), dedupe = key + ':' + userId + ':' + slot;
  const done = s.deliveries.find((d) => d.giftKey === dedupe);
  if (done) return { ok: true, duplicate: true, delivery: done };
  const hit = reservedCodes(db, key).find(({ code }) => decryptCode(code.enc) !== null);
  if (!hit) return { error: 'No reserved code is left for this prize.' };
  const { card, code } = hit, at = now();
  delete code.reservedFor; delete code.reservedAt; delete code.reservedBy;
  code.soldAt = at; code.givenAt = at; code.giveawayId = giveawayId || null; code.orderId = null; code.userId = userId;
  const delivery = { id: 'gcp_' + crypto.randomBytes(8).toString('hex'), orderId: null, source: 'giveaway', giveawayId: giveawayId || null, giftKey: dedupe, userId, cardId: card.id, codeId: code.id, name: card.name, brand: card.brand, priceCents: card.priceCents, createdAt: at, note: title ? 'Won in "' + title + '"' : 'Won in a giveaway' };
  s.deliveries.push(delivery);
  return { ok: true, delivery, card };
}
// Owner tools for a giveaway gift card the winner could not use (for example a region the
// code does not work in). Only unrevealed codes can move: nobody has seen them yet.
function giveawayDeliveries(db) { return state(db).deliveries.filter((d) => d.source === 'giveaway'); }
function swapGiveawayCode(db, actor, deliveryId, newCardId) {
  if (!require('./roles').isOwner(actor)) return { error: 'Only the owner can change a giveaway prize.' };
  const s = state(db), d = s.deliveries.find((x) => x.id === deliveryId && x.source === 'giveaway');
  if (!d) return { error: 'Prize not found.' };
  if (d.revealedAt) return { error: 'The winner already revealed this code, so it cannot be changed.' };
  if (d.manualAt) return { error: 'This prize was already fulfilled by hand.' };
  const card = cardById(db, newCardId || d.cardId);
  const next = freeCodes(card)[0];
  if (!next) return { error: 'No unreserved code of that card is in stock.' };
  const oldCard = cardById(db, d.cardId), old = oldCard?.codes.find((c) => c.id === d.codeId);
  if (old) { old.soldAt = null; old.givenAt = null; old.giveawayId = null; old.userId = null; }
  const at = now();
  next.soldAt = at; next.givenAt = at; next.giveawayId = d.giveawayId; next.userId = d.userId; next.orderId = null;
  const before = { cardId: d.cardId, last4: old?.last4 || null };
  d.cardId = card.id; d.codeId = next.id; d.name = card.name; d.brand = card.brand; d.priceCents = card.priceCents; d.swappedAt = at;
  require('./store').audit(db, { actorUserId: actor.id, action: 'giveaway_giftcard_swapped', targetType: 'gift_store', targetId: d.id, before, after: { cardId: card.id, last4: next.last4 } });
  notify(db, d.userId, 'wallet', 'Your gift card prize was updated', card.name + ': reveal it in My gift cards.', '/gift-cards/mine');
  return { ok: true, delivery: d };
}
function fulfilGiveawayByHand(db, actor, deliveryId, note) {
  if (!require('./roles').isOwner(actor)) return { error: 'Only the owner can fulfil a prize by hand.' };
  const why = String(note || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 300);
  if (why.length < 5) return { error: 'Write what you sent the winner (5 characters or more).' };
  const d = state(db).deliveries.find((x) => x.id === deliveryId && x.source === 'giveaway');
  if (!d) return { error: 'Prize not found.' };
  if (d.revealedAt) return { error: 'The winner already revealed this code.' };
  if (d.manualAt) return { error: 'Already fulfilled by hand.' };
  const card = cardById(db, d.cardId), code = card?.codes.find((c) => c.id === d.codeId);
  if (code) { code.soldAt = null; code.givenAt = null; code.giveawayId = null; code.userId = null; }
  d.manualAt = now(); d.manualBy = actor.id; d.manualNote = why;
  require('./store').audit(db, { actorUserId: actor.id, action: 'giveaway_giftcard_manual', targetType: 'gift_store', targetId: d.id, after: { note: why, codeBackInStock: Boolean(code) } });
  notify(db, d.userId, 'wallet', 'Your gift card prize was sent by the TokenBlox team', why, '/gift-cards/mine');
  return { ok: true };
}

module.exports = { isFree, freeCodes, reserveCodes, reservedCodes, releaseCodes, giveReservedCode, giveawayDeliveries, swapGiveawayCode, fulfilGiveawayByHand, CATEGORIES, CATEGORY_NAME, IMAGE_FILE, MAX_CODES_PER_BATCH, NOT_AVAILABLE, NEEDS_COUNTRY, NOT_CONFIRMED, confirmRegion, state, cardById, stockOf, placeLabel, whereLabel, parsePlaces, ruleOf, restricted, availableIn, regionBlock, reveal, saveRegions, saveRules, newest, mostPurchased, inCategory, search, visible, unlockedBalance, buy, deliveriesFor, cleanCard, addCard, updateCard, setHidden, deleteCard, addCodes, removeCode, encryptCode, decryptCode, codeHash };
