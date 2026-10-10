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
// Data: db.giftShop = { cards: [...], deliveries: [...], seededAt }.
const crypto = require('crypto');
const { now, money, notify, featurePaused } = require('./store');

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
// [brand, name, category, region, price in Tokens, colour, description]
const STARTER = [
  ['Steam', 'Steam Wallet ($20)', 'gaming', 'Global', 20, '#1b2838', 'Steam Wallet credit for games, DLC and in-game items.'],
  ['Steam', 'Steam Wallet ($50)', 'gaming', 'Global', 50, '#1b2838', 'Steam Wallet credit for games, DLC and in-game items.'],
  ['Xbox', 'Xbox Gift Card ($25)', 'gaming', 'United States', 25, '#107c10', 'Credit for games, add-ons and Game Pass on Xbox and Windows.'],
  ['Xbox', 'Xbox Game Pass Ultimate (1 month)', 'gaming', 'United States', 20, '#107c10', 'One month of Xbox Game Pass Ultimate.'],
  ['PlayStation', 'PlayStation Store ($20)', 'gaming', 'United States', 20, '#0b3c91', 'PlayStation Store credit for games and add-ons.'],
  ['Nintendo', 'Nintendo eShop ($20)', 'gaming', 'United States', 20, '#c81e1e', 'Nintendo eShop credit for Switch games.'],
  ['Battle.net', 'Battle.net Balance ($20)', 'gaming', 'Global', 20, '#0e86d4', 'Balance for Blizzard games: World of Warcraft, Overwatch, Diablo and more.'],
  ['Roblox', 'Roblox Gift Card ($25)', 'gaming', 'Global', 25, '#2b2d31', 'Robux or Roblox Premium.'],
  ['Minecraft', 'Minecraft: Java & Bedrock Edition', 'gaming', 'Global', 30, '#5b8c32', 'The full game for PC (Java and Bedrock).'],
  ['ARC Raiders', 'ARC Raiders (game key)', 'gaming', 'Global', 40, '#c2410c', 'A game key for ARC Raiders.'],
  ['Valorant', 'Valorant Points ($25)', 'gaming', 'United States', 25, '#be123c', 'Valorant Points for skins and the battle pass.'],
  ['Fortnite', 'Fortnite V-Bucks (2,800)', 'gaming', 'Global', 23, '#6d28d9', 'V-Bucks for Fortnite.'],
  ['Binance', 'Binance USDT ($25)', 'finance', 'Global', 25, '#b7791f', 'A Binance gift card paid out in USDT.'],
  ['Binance', 'Binance BTC ($50)', 'finance', 'Global', 50, '#b7791f', 'A Binance gift card paid out in Bitcoin.'],
  ['Crypto Voucher', 'Crypto Voucher (BTC €25)', 'finance', 'Global', 28, '#0891b2', 'Redeem for Bitcoin.'],
  ['Crypto Voucher', 'Crypto Voucher (BTC €50)', 'finance', 'Global', 55, '#be123c', 'Redeem for Bitcoin.'],
  ['Bitrefill', 'Bitrefill Gift Card ($25)', 'finance', 'Global', 25, '#1d4ed8', 'Credit at Bitrefill.'],
  ['Netflix', 'Netflix ($25)', 'entertainment', 'United States', 25, '#b91c1c', 'Netflix subscription credit.'],
  ['Spotify', 'Spotify Premium (3 months)', 'entertainment', 'Global', 30, '#15803d', 'Three months of Spotify Premium.'],
  ['Disney+', 'Disney+ ($25)', 'entertainment', 'United States', 25, '#1e3a8a', 'Disney+ subscription credit.'],
  ['YouTube', 'YouTube Premium (1 month)', 'entertainment', 'Global', 14, '#dc2626', 'One month of YouTube Premium.'],
  ['Twitch', 'Twitch Gift Card ($25)', 'entertainment', 'United States', 25, '#7c3aed', 'Credit for subs, Bits and Turbo.'],
  ['Amazon', 'Amazon.com ($25)', 'shopping', 'United States', 25, '#1f2937', 'Amazon.com balance.'],
  ['Amazon', 'Amazon.de (€25)', 'shopping', 'Germany', 28, '#1f2937', 'Amazon.de balance.'],
  ['Zalando', 'Zalando (€25)', 'shopping', 'EU (all EU countries)', 28, '#ea580c', 'Zalando fashion credit.'],
  ['eBay', 'eBay ($25)', 'shopping', 'United States', 25, '#0369a1', 'eBay credit.'],
  ['Uber Eats', 'Uber Eats ($25)', 'food', 'United States', 25, '#065f46', 'Uber Eats balance for food delivery.'],
  ['DoorDash', 'DoorDash ($25)', 'food', 'United States', 25, '#c2410c', 'DoorDash credit.'],
  ['Starbucks', 'Starbucks ($15)', 'food', 'United States', 15, '#166534', 'Starbucks card credit.'],
  ['Deliveroo', 'Deliveroo (£20)', 'food', 'United Kingdom', 26, '#0d9488', 'Deliveroo credit.'],
  ['Apple', 'Apple Gift Card ($25)', 'technology', 'United States', 25, '#374151', 'For apps, games, iCloud and Apple devices.'],
  ['Google Play', 'Google Play ($25)', 'technology', 'United States', 25, '#0f766e', 'For apps, games and subscriptions on Android.'],
  ['Razer Gold', 'Razer Gold ($20)', 'technology', 'Global', 20, '#15803d', 'Razer Gold for games and in-game items.'],
  ['Airbnb', 'Airbnb ($50)', 'travel', 'United States', 50, '#e11d48', 'Airbnb credit for stays and experiences.'],
  ['Uber', 'Uber ($25)', 'travel', 'United States', 25, '#111827', 'Uber ride credit.'],
  ['Booking.com', 'Booking.com (€50)', 'travel', 'EU (all EU countries)', 55, '#1e40af', 'Booking.com credit for hotels.'],
  ['Discord', 'Discord Nitro (1 month)', 'social', 'Global', 10, '#5865f2', 'One month of Discord Nitro.'],
  ['Discord', 'Discord Nitro (1 year)', 'social', 'Global', 100, '#5865f2', 'One year of Discord Nitro.'],
  ['X', 'X Premium (1 month)', 'social', 'Global', 8, '#0f172a', 'One month of X Premium.']
];

// ---------------- state ----------------
function state(db) {
  if (!db.giftShop || typeof db.giftShop !== 'object') db.giftShop = {};
  const s = db.giftShop;
  if (!Array.isArray(s.cards)) s.cards = [];
  if (!Array.isArray(s.deliveries)) s.deliveries = [];
  if (!s.seededAt) {
    const t = Date.parse(now());
    STARTER.forEach((c, i) => s.cards.push(newCard({ brand: c[0], name: c[1], category: c[2], region: c[3], priceCents: c[4] * 100, color: c[5], description: c[6] }, new Date(t - (STARTER.length - i) * 1000).toISOString())));
    s.seededAt = now();
  }
  return s;
}
function newCard(f, at = now()) {
  return { id: 'gcd_' + crypto.randomBytes(8).toString('hex'), brand: f.brand, name: f.name, category: f.category, region: f.region, description: f.description || '', priceCents: f.priceCents, color: f.color, image: null, hidden: false, codes: [], soldCount: 0, createdAt: at, updatedAt: at };
}
const cardById = (db, cardId) => state(db).cards.find((c) => c.id === cardId) || null;
const stockOf = (card) => (card.codes || []).filter((c) => !c.soldAt).length;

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
const visible = (db) => state(db).cards.filter((c) => !c.hidden);
// The 4 newest cards: a new card always replaces the oldest of the four.
function newest(db, n = 4) { return visible(db).slice().sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)).slice(0, n); }
// The 4 cards bought most often (only cards that sold at least once).
function mostPurchased(db, n = 4) { return visible(db).filter((c) => c.soldCount > 0).sort((a, b) => b.soldCount - a.soldCount || Date.parse(b.createdAt) - Date.parse(a.createdAt)).slice(0, n); }
function inCategory(db, category) { return visible(db).filter((c) => c.category === category).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)); }
// Search by name, brand, description, region (platform) or category.
function search(db, q) {
  const words = String(q || '').toLowerCase().split(/\s+/).filter(Boolean).slice(0, 8);
  if (!words.length) return [];
  return visible(db).filter((c) => { const text = [c.name, c.brand, c.description, c.region, CATEGORY_NAME[c.category]].join(' ').toLowerCase(); return words.every((w) => text.includes(w)); });
}
// What a player can spend on gift cards: backed Tokens that have cleared.
function unlockedBalance(db, userId) { return require('./finance').spendable(db, userId, ['funded']); }

// ---------------- buying ----------------
function buy(db, user, cardId, { requestKey = null } = {}) {
  if (featurePaused(db, 'giftStore')) return { error: 'The gift card store is paused for maintenance. Try again soon.' };
  const card = cardById(db, cardId);
  if (!card || card.hidden) return { error: 'This gift card is not available.' };
  const s = state(db);
  // A repeated click or a retry with the same request key returns the first purchase.
  if (requestKey) {
    const done = require('./economy').sales(db).find((o) => o.userId === user.id && o.requestKey === String(requestKey));
    if (done) { const d = s.deliveries.find((x) => x.orderId === done.id); return d ? { ok: true, duplicate: true, delivery: d } : { error: 'This purchase was already handled.' }; }
  }
  if (!requestKey) return { error: 'Reload the page and try again.' };
  if (!stockOf(card)) return { error: card.name + ' is out of stock right now.' };
  if (unlockedBalance(db, user.id) < card.priceCents) return { error: 'You need ' + money(card.priceCents) + ' unlocked to buy this. Tokens still clearing and legacy Tokens cannot buy gift cards.' };
  if (!keys().enc) return { error: 'The gift card store is not ready. Please contact support.' };
  let delivery = null;
  const r = require('./economy').sell(db, user, {
    sku: 'giftcard:' + card.id, name: card.name, priceCents: card.priceCents, category: 'giftcards', requestKey,
    type: 'gift_card_purchase', note: 'Gift card: ' + card.name, order: ['funded'],
    deliver: (order) => {
      const code = card.codes.find((c) => !c.soldAt);
      if (!code) throw new Error('out of stock');
      if (decryptCode(code.enc) === null) throw new Error('code unreadable');
      code.soldAt = order.createdAt; code.orderId = order.id; code.userId = user.id;
      card.soldCount = (card.soldCount || 0) + 1;
      delivery = { id: 'gcp_' + crypto.randomBytes(8).toString('hex'), orderId: order.id, userId: user.id, cardId: card.id, codeId: code.id, name: card.name, brand: card.brand, priceCents: order.priceCents, createdAt: order.createdAt };
      s.deliveries.push(delivery);
    }
  });
  if (r.error) return r;
  notify(db, user.id, 'wallet', 'Gift card ready', card.name + ': your code is in My gift cards.', '/gift-cards/mine');
  return { ok: true, delivery };
}
// The player's own gift cards, newest first, with the code (only ever for its owner).
function deliveriesFor(db, userId) {
  const sales = require('./economy').sales(db);
  return state(db).deliveries.filter((d) => d.userId === userId).slice().reverse().map((d) => {
    const card = cardById(db, d.cardId), code = card?.codes.find((c) => c.id === d.codeId);
    const sale = sales.find((o) => o.id === d.orderId);
    const refunded = sale?.status === 'refunded';
    return { ...d, code: code && !refunded ? decryptCode(code.enc) : null, refunded, image: card?.image || null, color: card?.color || '#1e1e24' };
  });
}

// ---------------- owner tools ----------------
// Checks the card fields from the admin form. Returns { card fields } or { error }.
function cleanCard(body) {
  const t = (v, max) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
  const f = { brand: t(body.brand, 30), name: t(body.name, 60), category: t(body.category, 20), region: t(body.region, 30), description: t(body.description, 200), color: t(body.color, 7).toLowerCase(), priceCents: Math.round(Number(body.priceTokens) * 100) };
  if (f.brand.length < 1) return { error: 'Write the brand (for example Steam).' };
  if (f.name.length < 2) return { error: 'Write the gift card name (2 to 60 characters).' };
  if (!CATEGORY_NAME[f.category]) return { error: 'Choose a category.' };
  if (f.region.length < 2) return { error: 'Write where the card works (for example Global or United States).' };
  if (!/^#[0-9a-f]{6}$/.test(f.color)) return { error: 'Choose a colour.' };
  if (!Number.isSafeInteger(f.priceCents) || f.priceCents < 100 || f.priceCents > MAX_PRICE_CENTS) return { error: 'The price must be between 1 and 10 000 Tokens.' };
  const badwords = require('./badwords');
  if (badwords.badName(f.name) || badwords.badName(f.brand)) return { error: 'That name cannot be used.' };
  return { fields: f };
}
function addCard(db, actor, body, image = null) {
  const c = cleanCard(body); if (c.error) return c;
  const card = newCard(c.fields);
  if (image) card.image = image;
  state(db).cards.push(card);
  require('./store').audit(db, { actorUserId: actor.id, action: 'gift_store_card_added', targetType: 'gift_store', targetId: card.id, after: { ...c.fields, image: Boolean(image) } });
  return { ok: true, card };
}
// `image`: a new picture's file name, false to remove the picture, or null to keep it.
function updateCard(db, actor, cardId, body, image = null) {
  const card = cardById(db, cardId); if (!card) return { error: 'Gift card not found.' };
  const c = cleanCard(body); if (c.error) return c;
  const before = { brand: card.brand, name: card.name, category: card.category, region: card.region, description: card.description, color: card.color, priceCents: card.priceCents, image: card.image };
  Object.assign(card, c.fields, image ? { image } : image === false ? { image: null } : {}, { updatedAt: now() });
  require('./store').audit(db, { actorUserId: actor.id, action: 'gift_store_card_changed', targetType: 'gift_store', targetId: card.id, before, after: { ...c.fields, image: card.image } });
  return { ok: true, card };
}
function setHidden(db, actor, cardId, hidden) {
  const card = cardById(db, cardId); if (!card) return { error: 'Gift card not found.' };
  card.hidden = Boolean(hidden); card.updatedAt = now();
  require('./store').audit(db, { actorUserId: actor.id, action: hidden ? 'gift_store_card_hidden' : 'gift_store_card_shown', targetType: 'gift_store', targetId: card.id });
  return { ok: true, card };
}
// A card that never sold can be deleted (its unsold codes go with it); a sold one can only be
// hidden, so every buyer keeps their code.
function deleteCard(db, actor, cardId) {
  const s = state(db), card = cardById(db, cardId); if (!card) return { error: 'Gift card not found.' };
  if (card.codes.some((c) => c.soldAt) || s.deliveries.some((d) => d.cardId === card.id)) return { error: 'This card was already bought, so it can only be hidden.' };
  s.cards = s.cards.filter((c) => c.id !== card.id);
  require('./store').audit(db, { actorUserId: actor.id, action: 'gift_store_card_deleted', targetType: 'gift_store', targetId: card.id, before: { name: card.name, unsoldCodes: stockOf(card) } });
  return { ok: true, card };
}
// Adds codes, one per line. Blank lines are skipped; a code already stocked (on any card) or
// repeated in the batch is refused and counted, never added twice.
function addCodes(db, actor, cardId, text) {
  const card = cardById(db, cardId); if (!card) return { error: 'Gift card not found.' };
  if (!keys().enc) return { error: 'Codes cannot be stored safely: the ledger key is missing.' };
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
  card.codes = card.codes.filter((c) => c.id !== codeId);
  require('./store').audit(db, { actorUserId: actor.id, action: 'gift_store_code_removed', targetType: 'gift_store', targetId: card.id, before: { last4: code.last4 } });
  return { ok: true };
}

module.exports = { CATEGORIES, CATEGORY_NAME, IMAGE_FILE, MAX_CODES_PER_BATCH, state, cardById, stockOf, newest, mostPurchased, inCategory, search, visible, unlockedBalance, buy, deliveriesFor, cleanCard, addCard, updateCard, setHidden, deleteCard, addCodes, removeCode, encryptCode, decryptCode, codeHash };
