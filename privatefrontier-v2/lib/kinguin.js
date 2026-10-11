// Kinguin gift cards in the TokenBlox gift card store (owner decisions, October 2026).
//
// Built from Kinguin's public eCommerce API documentation (github.com/kinguinltdhk/
// Kinguin-eCommerce-API, read October 2026). Off until the owner sets the credentials:
//   KINGUIN_API_KEY         the store's API key (Kinguin Integration → MY STORES)
//   KINGUIN_WEBHOOK_SECRET  the secret entered in the store's WEBHOOKS form
//   KINGUIN_ENV             'sandbox' (default) or 'production'
// Optional, outside production only (tests): KINGUIN_API_BASE.
//
// What it does
// - The owner picks Kinguin products one by one (Admin → Gift card store → Kinguin). Each
//   becomes an ordinary gift card in the store with an owner-set Token price, a maximum
//   Kinguin cost in EUR, where the code works, and daily limits. Nothing is listed on its own.
// - Buying: the player's backed, cleared Tokens are reserved at once (economy.sell with
//   hold: the sale waits in deferred:sale:<id>). The background job then checks the live
//   Kinguin price and stock, the Kinguin balance and the cost against the locked ECB rate,
//   places the Kinguin order (orderExternalId = our order id), follows it, downloads the key,
//   checks it and delivers it into My gift cards. Then the sale is earned (economy.completeHeld).
//   If Kinguin confirms it cannot or did not deliver, the Tokens go back (economy.releaseHeld).
// - Nothing uncertain is retried blindly: an order whose creation got no clear answer is
//   'unknown' and is looked up by orderExternalId; it is never placed a second time. An
//   order that stays unclear, or a key that fails the checks, waits for the owner
//   ('needs_review'); nothing is refunded or delivered automatically then.
// - Every network call runs in the background job, never inside a request (POSTs run one at
//   a time). Order state is saved before each call, so a restart resumes where it stopped.
// - Webhooks (product.update, order.status and the older order.complete) only say "look
//   again": the job reads the real state from Kinguin's API. Kinguin sends them unordered and
//   may repeat them. Other events with the right secret are answered 204 and only logged.
// - Sandbox (KINGUIN_ENV=sandbox): purchases run only while the whole site is in sandbox money
//   mode (lib/sandbox.js, never production), so sandbox keys can never be sold for real.
// - Production (KINGUIN_ENV=production): real Kinguin orders are placed only while the Railway
//   variable KINGUIN_LIVE_ORDERS=true is set (owner decision, October 2026). Without it the
//   production key is used read-only (catalog, prices, stock, balance): call() refuses any
//   non-GET request, players on the live site cannot buy, and orders can only be SIMULATED (the
//   owner's test purchases, no Tokens; dummy-Token purchases on a sandbox-mode site).
// - Supplier costs are booked in the finance journal when a real order is delivered:
//   expense:giftcard_supplier_cost against supplier:kinguin:prepaid (the Kinguin balance, funded
//   by the owner's recorded top-ups from owner capital). A Kinguin refund books it back.
//
// Data: db.kinguin = { fx, orders: [...], searchCache: {...}, webhookEvents: [...], balance }.
// Card fields: card.kinguin = { productId, kinguinId, maxCostEurCents, keyType: 'text'|'any',
// limitPerProduct, product: {...last product data from Kinguin} }.
const crypto = require('crypto');
const fx = require('./fx');
const { now, money, notify, audit } = require('./store');

const SANDBOX_BASE = 'https://gateway.sandbox.kinguin.net/esa/api';
const PRODUCTION_BASE = 'https://gateway.kinguin.net/esa/api';
// Image keys are kept encrypted inside the database (so they are in every backup), up to 1 MB.
const MAX_IMAGE_KEY_BYTES = 1024 * 1024;
const PREPAID = 'supplier:kinguin:prepaid';
const COST_ACCOUNT = 'expense:giftcard_supplier_cost';
const MAX_TEXT_KEY = 2000;
const MIN = 60000, HOUR = 3600000, DAY = 86400000;
const PRODUCT_REFRESH_MS = 30 * MIN;
const UNKNOWN_REVIEW_AFTER_MS = 30 * MIN;
// Before the owner may give Tokens back for an order whose creation got no clear answer,
// Kinguin must have said "no such order" this many times, the last one this recently, and the
// order must be this old (Kinguin's own lookups can lag a fresh order).
const RELEASE_MIN_LOOKUPS = 3, RELEASE_FRESH_MS = 15 * MIN, RELEASE_MIN_AGE_MS = 15 * MIN;
const REFUND_WATCH_MS = 3 * DAY;
const WEBHOOK_EVENTS = ['product.update', 'order.status', 'order.complete'];
const MAX_SUBMIT_ATTEMPTS = 3;
const PENDING = new Set(['queued', 'submitting', 'processing', 'unknown', 'needs_review']);
// Kinguin error kinds that mean no order was created (api/ErrorsCodes.md).
// The live API answers a bad key with kind "Authentication" (checked October 2026); the docs say "Authorization".
const NO_ORDER_KINDS = new Set(['ConstraintViolation', 'Authorization', 'Authentication', 'InsufficientBalance', 'OrderFailed', 'Preorder', 'ProductUnavailable', 'ProductNotFound', 'OrderNotSupported', 'Http']);
const IMAGE_TYPES = { 'image/jpeg': [0xff, 0xd8, 0xff], 'image/png': [0x89, 0x50, 0x4e, 0x47], 'image/gif': [0x47, 0x49, 0x46, 0x38] };
const PLAYER_STATUS = { queued: 'Pending', submitting: 'Pending', processing: 'Pending', unknown: 'Pending', needs_review: 'Pending', delivered: 'Completed', failed: 'Failed' };

// ---------------- configuration ----------------
function config() {
  const env = process.env;
  const mode = env.KINGUIN_ENV === 'production' ? 'production' : 'sandbox';
  const override = env.NODE_ENV !== 'production' && env.KINGUIN_API_BASE ? String(env.KINGUIN_API_BASE).replace(/\/+$/, '') : '';
  return { mode, apiKey: String(env.KINGUIN_API_KEY || ''), webhookSecret: String(env.KINGUIN_WEBHOOK_SECRET || ''), base: override || (mode === 'production' ? PRODUCTION_BASE : SANDBOX_BASE), liveOrdersEnv: String(env.KINGUIN_LIVE_ORDERS || '').trim().toLowerCase() === 'true' };
}
// Real (paid) Kinguin orders: KINGUIN_ENV=production and KINGUIN_LIVE_ORDERS=true.
function realOrders() {
  const c = config();
  return c.mode === 'production' && c.liveOrdersEnv;
}
// May anything be sent to Kinguin that changes something (orders, returns)? The sandbox API
// only moves sandbox balance; production only with KINGUIN_LIVE_ORDERS=true.
const writesAllowed = () => config().mode === 'sandbox' || realOrders();
// Real paid orders are only for real Tokens: a site in sandbox money mode (dummy Tokens) only
// ever gets simulated orders from the production API, even with KINGUIN_LIVE_ORDERS=true.
const simulatedOnly = () => config().mode === 'production' && (!realOrders() || require('./sandbox').on());
const configured = () => config().apiKey.length >= 16;
const webhookConfigured = () => config().webhookSecret.length >= 16;

const DEFAULTS = { enabled: false, feeBps: 0, feeFixedCents: 0, maxRateAgeDays: fx.DEFAULT_MAX_AGE_DAYS, limitPerPlayer: 2, showImages: false };
function settings(db) {
  const s = db.settings?.kinguin && typeof db.settings.kinguin === 'object' ? db.settings.kinguin : {};
  return { ...DEFAULTS, ...s };
}
function state(db) {
  if (!db.kinguin || typeof db.kinguin !== 'object') db.kinguin = {};
  const s = db.kinguin;
  if (!Array.isArray(s.orders)) s.orders = [];
  if (!Array.isArray(s.webhookEvents)) s.webhookEvents = [];
  if (!s.searchCache || typeof s.searchCache !== 'object') s.searchCache = {};
  return s;
}
// Why players cannot buy Kinguin cards right now, or '' when they can.
function closedReason(db) {
  if (!settings(db).enabled) return 'Kinguin gift cards are switched off.';
  if (!configured()) return 'Kinguin is not connected (no API key on the server).';
  const site = require('./sandbox').on();
  if (config().mode === 'sandbox' && !site) return 'Kinguin is in sandbox mode: test purchases run only on a site in sandbox money mode.';
  if (config().mode === 'production' && !realOrders() && !site) return 'Real Kinguin purchases are off: set KINGUIN_LIVE_ORDERS=true on Railway to turn them on.';
  return '';
}
const open = (db) => !closedReason(db);

// ---------------- amounts ----------------
// Kinguin prices are EUR floats (5.79). Cents, rounded up so a cost is never understated.
function eurCents(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.ceil(Math.round(n * 1e6) / 1e4);
}
const eurText = (c) => '€' + (Number(c) / 100).toFixed(2);

// ---------------- the Kinguin API ----------------
async function call(method, pathname, { query = null, body = null, fetchImpl = globalThis.fetch, timeoutMs = 15000, write = false } = {}) {
  const c = config();
  // Read-only lock: nothing but GET leaves this server unless the caller says it may write
  // (writesAllowed) AND, in production, KINGUIN_LIVE_ORDERS=true is set.
  if (method !== 'GET' && (!write || (c.mode === 'production' && !c.liveOrdersEnv))) throw Object.assign(new Error('Kinguin is read-only: ' + method + ' ' + pathname + ' was not sent.'), { readOnly: true });
  const qs = query ? '?' + new URLSearchParams(Object.entries(query).filter(([, v]) => v !== undefined && v !== null && v !== '').map(([k, v]) => [k, String(v)])) : '';
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(c.base + pathname + qs, { method, signal: ctrl.signal, headers: { 'X-Api-Key': c.apiKey, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const text = await res.text();
    let json = null; try { json = JSON.parse(text); } catch {}
    return { status: res.status, json, text: text.slice(0, 300) };
  } finally { clearTimeout(timer); }
}
// A short description of a Kinguin error for the owner (never the API key).
function errorText(r) {
  if (!r) return 'No answer from Kinguin.';
  const j = r.json || {};
  return (j.kind ? j.kind + ': ' : '') + String(j.detail || j.title || ('HTTP ' + r.status)).slice(0, 200);
}

// The product fields TokenBlox uses (api/products/v1 Product Object).
function normalizeProduct(p) {
  if (!p || typeof p !== 'object' || !p.productId) return null;
  const cover = p.images?.cover?.thumbnail || p.images?.cover?.url || '';
  const safeCover = /^https:\/\/cdns\.kinguin\.net\/[^\s"'<>]+$/.test(cover) ? cover : '';
  return {
    productId: String(p.productId).slice(0, 40), kinguinId: Number.isSafeInteger(Number(p.kinguinId)) ? Number(p.kinguinId) : null,
    name: String(p.name || '').slice(0, 120), platform: String(p.platform || '').slice(0, 60),
    priceEurCents: eurCents(p.price), qty: Math.max(0, Number(p.qty) || 0), textQty: Math.max(0, Number(p.textQty) || 0),
    isPreorder: Boolean(p.isPreorder), regionId: Number(p.regionId) || null, regionalLimitations: String(p.regionalLimitations || '').slice(0, 80),
    countryLimitation: (Array.isArray(p.countryLimitation) ? p.countryLimitation : []).map((c) => String(c).toUpperCase()).filter((c) => /^[A-Z]{2}$/.test(c)).slice(0, 300),
    tags: (Array.isArray(p.tags) ? p.tags : []).map((t) => String(t).slice(0, 30)).slice(0, 10), cover: safeCover,
    updatedAt: String(p.updatedAt || '').slice(0, 40)
  };
}
const productAvailableQty = (p, keyType) => (p ? (keyType === 'text' ? p.textQty : p.qty) : 0);

// ---------------- cards ----------------
const gs = () => require('./giftshop');
const isKinguinCard = (card) => Boolean(card && card.kinguin && card.kinguin.productId);
// What the store shows as stock: the last known Kinguin quantity, 0 when it cannot be sold.
function stockOf(card) {
  const k = card.kinguin, p = k?.product;
  if (!p || p.isPreorder || p.priceEurCents === null || p.priceEurCents > k.maxCostEurCents) return 0;
  return productAvailableQty(p, k.keyType);
}
// The cheapest Token price that covers `maxCostEurCents` at today's rate with the owner's fee allowance.
function minimumPriceCents(db, maxCostEurCents) {
  const u = fx.usable(db);
  if (u.error) return null;
  const s = settings(db);
  return fx.costWithFees(maxCostEurCents, u.fx.rateMicros, { feeBps: s.feeBps, feeFixedCents: s.feeFixedCents });
}
function recentOrders(db, filter, nowMs = Date.now()) {
  return state(db).orders.filter((o) => o.status !== 'failed' && nowMs - Date.parse(o.createdAt) < DAY && filter(o));
}

// ---------------- buying (inside a request: no network) ----------------
function buy(db, user, card, { requestKey = null, req = null, nowMs = Date.now() } = {}) {
  const s = state(db), set = settings(db), k = card.kinguin;
  if (!requestKey) return { error: 'Reload the page and try again.' };
  // A repeated click or a retry with the same request key returns the first order.
  const again = s.orders.find((o) => o.userId === user.id && o.requestKey === String(requestKey));
  if (again) return { ok: true, duplicate: true, order: again };
  if (require('./economy').sales(db).some((o) => o.userId === user.id && o.requestKey === String(requestKey))) return { error: 'This purchase was already handled.' };
  const closed = closedReason(db);
  if (closed) return { error: 'This gift card is not available right now.' };
  if (!card.regionConfirmedAt) return { error: gs().NOT_CONFIRMED };
  // Both TokenBlox's places and Kinguin's excluded countries must allow the purchase.
  const loc = require('./location').check(user, req);
  const blocked = gs().regionBlock(db, user, card, req, loc);
  if (blocked) return { error: blocked };
  const p = k.product;
  if (!p) return { error: card.name + ' is not ready yet. Try again in a few minutes.' };
  if (p.isPreorder) return { error: card.name + ' is not available right now.' };
  if (!stockOf(card)) return { error: card.name + ' is out of stock right now.' };
  const rate = fx.usable(db, nowMs);
  if (rate.error) return { error: 'Gift cards from our supplier are paused for a moment. Try again later.' };
  const need = fx.costWithFees(k.maxCostEurCents, rate.fx.rateMicros, { feeBps: set.feeBps, feeFixedCents: set.feeFixedCents });
  if (need > card.priceCents) return { error: card.name + ' is not available right now.', ownerNote: 'price below cost' };
  if (recentOrders(db, (o) => o.userId === user.id, nowMs).length >= set.limitPerPlayer) return { error: 'You reached the limit of ' + set.limitPerPlayer + ' supplier gift card' + (set.limitPerPlayer === 1 ? '' : 's') + ' per 24 hours. Try again later.' };
  if (k.limitPerProduct && recentOrders(db, (o) => o.cardId === card.id, nowMs).length >= k.limitPerProduct) return { error: card.name + ' sold out for today. Try again tomorrow.' };
  if (!require('./giftshop').encryptCode('x')) return { error: 'The gift card store is not ready. Please contact support.' };
  if (gs().unlockedBalance(db, user.id) < card.priceCents) return { error: 'You need ' + money(card.priceCents) + ' unlocked to buy this. Tokens still clearing and legacy Tokens cannot buy gift cards.' };
  let order = null;
  const r = require('./economy').sell(db, user, {
    sku: 'giftcard:' + card.id, name: card.name, priceCents: card.priceCents, category: 'giftcards', requestKey,
    type: 'gift_card_purchase', note: 'Gift card: ' + card.name, order: ['funded'], hold: true,
    deliver: (sale) => {
      order = {
        id: 'kgo_' + crypto.randomBytes(8).toString('hex'), userId: user.id, cardId: card.id, saleId: sale.id, requestKey: String(requestKey),
        productId: k.productId, kinguinId: k.kinguinId, name: card.name, brand: card.brand, priceCents: card.priceCents,
        maxCostEurCents: k.maxCostEurCents, keyType: k.keyType === 'text' ? 'text' : 'any',
        rateMicros: rate.fx.rateMicros, rateDate: rate.fx.date, feeBps: set.feeBps, feeFixedCents: set.feeFixedCents,
        buyerCountry: loc.status === 'verified' ? loc.country : null, mode: config().mode, simulated: simulatedOnly(),
        status: 'queued', attempts: 0, createdAt: new Date(nowMs).toISOString(), updatedAt: new Date(nowMs).toISOString(), checkAfter: new Date(nowMs).toISOString(),
        history: [{ at: new Date(nowMs).toISOString(), status: 'queued', note: 'Tokens reserved at ' + fx.microsText(rate.fx.rateMicros) + ' USD/EUR (ECB ' + rate.fx.date + ').' }]
      };
      s.orders.push(order);
    }
  }, nowMs);
  if (r.error) return r;
  notify(db, user.id, 'wallet', 'Gift card ordered', card.name + ': we are getting your code from our supplier. It appears in My gift cards, usually within a few minutes.', '/gift-cards/mine');
  return { ok: true, order };
}

// ---------------- order state changes (inside the queue) ----------------
function step(order, status, note, nowMs = Date.now()) {
  order.status = status; order.updatedAt = new Date(nowMs).toISOString();
  order.history = (order.history || []).concat({ at: order.updatedAt, status, note: String(note || '').slice(0, 240) }).slice(-40);
}
function ownerIds(db) { return (db.users || []).filter((u) => require('./roles').isOwner(u)).map((u) => u.id); }
function alertOwner(db, order, title, text) {
  for (const id of ownerIds(db)) notify(db, id, 'admin', title, (order.name || 'Kinguin order') + ' (' + order.id + '): ' + text, '/admin/gift-store/kinguin#orders');
}
// The player's Tokens go back (Kinguin confirmed it did not deliver). Exactly once.
function failAndRelease(db, order, why, nowMs = Date.now(), actorUserId = null) {
  if (!PENDING.has(order.status)) return false;
  if (order.testOnly) { step(order, 'failed', why, nowMs); return true; } // the owner's test: no Tokens were taken
  const r = require('./economy').releaseHeld(db, order.saleId, 'Gift card not delivered: ' + why, actorUserId);
  if (r.error) { step(order, 'needs_review', 'Could not return the Tokens: ' + r.error, nowMs); return false; }
  step(order, 'failed', why, nowMs);
  order.releasedAt = order.updatedAt;
  notify(db, order.userId, 'wallet', 'Gift card not delivered', order.name + ' could not be delivered by our supplier, so your ' + money(order.priceCents) + ' were returned.', '/gift-cards/mine');
  return true;
}
function review(db, order, why, nowMs = Date.now()) {
  const first = order.status !== 'needs_review';
  step(order, 'needs_review', why, nowMs);
  order.lastError = String(why).slice(0, 240);
  if (first) alertOwner(db, order, 'Kinguin order needs you', why);
}

// Checks a key from Kinguin (api/order/v2 Key Object). { kind, mime, value } or { error }.
function checkKey(key, keyType) {
  if (!key || typeof key !== 'object' || typeof key.serial !== 'string') return { error: 'A key arrived without a serial.' };
  const type = String(key.type || '');
  if (type === 'text/plain') {
    const v = key.serial.trim();
    if (!v || v.length > MAX_TEXT_KEY || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(v)) return { error: 'A text key was empty or not readable.' };
    return { kind: 'text', mime: type, value: v };
  }
  if (!IMAGE_TYPES[type]) return { error: 'A key arrived in an unknown format (' + type.slice(0, 30) + ').' };
  if (keyType === 'text') return { error: 'An image key arrived for a product set to text keys only.' };
  if (!/^[A-Za-z0-9+/=\s]+$/.test(key.serial)) return { error: 'An image key was not valid base64.' };
  const data = Buffer.from(key.serial, 'base64');
  if (!data.length || data.length > MAX_IMAGE_KEY_BYTES) return { error: 'An image key was empty or larger than 1 MB.' };
  if (!IMAGE_TYPES[type].every((b, i) => data[i] === b)) return { error: 'An image key did not match its stated type.' };
  return { kind: 'image', mime: type, value: data.toString('base64') };
}
// An image key's bytes, from its delivery (encrypted base64 in keyEnc), or null.
function readImageKey(delivery) {
  if (!delivery || delivery.keyKind !== 'image' || !delivery.keyEnc) return null;
  const b64 = gs().decryptCode(delivery.keyEnc);
  if (!b64) return null;
  const data = Buffer.from(b64, 'base64');
  return data.length ? data : null;
}
// Hands the checked key to the player (a gift card delivery) and earns the sale. Exactly once.
function deliver(db, order, keys, nowMs = Date.now()) {
  const s = gs().state(db);
  if (order.testOnly) {
    // The owner's simulated test purchase: nothing is handed out and no Tokens move.
    order.deliveredAt = new Date(nowMs).toISOString(); order.testKeyLast4 = String(keys[0].value || '').slice(-4);
    step(order, 'delivered', 'Simulated key received and checked (ends ' + order.testKeyLast4 + '). Test purchase: nothing delivered, no Tokens moved.', nowMs);
    return { ok: true };
  }
  if (order.status === 'delivered' || s.deliveries.some((d) => d.kinguinOrderId === order.id)) return { ok: true, already: true };
  const key = keys[0];
  const delivery = { id: 'gcp_' + crypto.randomBytes(8).toString('hex'), orderId: order.saleId, userId: order.userId, cardId: order.cardId, kinguinOrderId: order.id, kinguinKeyId: String(key.id || '').slice(0, 40), keyKind: key.kind, keyMime: key.mime, name: order.name, brand: order.brand, priceCents: order.priceCents, createdAt: new Date(nowMs).toISOString() };
  delivery.keyEnc = gs().encryptCode(key.value);
  if (!delivery.keyEnc) return { error: 'The key could not be stored safely.' };
  const done = require('./economy').completeHeld(db, order.saleId, nowMs);
  if (done.error) return done;
  s.deliveries.push(delivery);
  const card = gs().cardById(db, order.cardId);
  if (card) card.soldCount = (card.soldCount || 0) + 1;
  order.deliveryId = delivery.id; order.deliveredAt = delivery.createdAt;
  step(order, 'delivered', 'Key delivered to the player.', nowMs);
  bookCost(db, order, 'Delivered');
  notify(db, order.userId, 'wallet', 'Gift card ready', order.name + ': reveal your code in My gift cards when you need it.', '/gift-cards/mine');
  return { ok: true, delivery };
}

// ---------------- supplier costs in the finance journal ----------------
// A real order's cost (Kinguin's charge at the locked ECB rate) is booked once, when it is
// delivered or when the owner gives the Tokens back after Kinguin charged it. A Kinguin refund
// books it back once. Simulated and test orders never touch the journal.
function bookCost(db, o, why) {
  if (o.simulated || o.testOnly || o.costBookedAt || o.kinguinRefundedAt) return false;
  // Kinguin's answer normally carries what it charged; otherwise the price the order was placed at.
  if (!(o.costUsdCents > 0) && o.submittedPriceEurCents > 0) { o.eurPaidCents = o.submittedPriceEurCents; o.costUsdCents = fx.eurToUsdCents(o.submittedPriceEurCents, o.rateMicros); }
  if (!(o.costUsdCents > 0)) return false;
  return postCost(db, o, 'costBookedAt', { kind: 'kinguin_supplier_cost', idemKey: 'kinguin:' + o.id + ':cost', refs: { kinguinOrderId: o.id, saleId: o.saleId, kinguinId: o.kinguinOrderId }, note: String(why || '').slice(0, 120) + ' · ' + kinguin_eur(o.eurPaidCents) + ' at ' + fx.microsText(o.rateMicros),
    lines: [{ account: COST_ACCOUNT, currency: 'USD', amount: o.costUsdCents }, { account: PREPAID, currency: 'USD', amount: -o.costUsdCents }] });
}
function reverseCost(db, o, why) {
  if (!o.costBookedAt || o.costReversedAt) return false;
  return postCost(db, o, 'costReversedAt', { kind: 'kinguin_supplier_refund', idemKey: 'kinguin:' + o.id + ':cost-reversal', refs: { kinguinOrderId: o.id, saleId: o.saleId, kinguinId: o.kinguinOrderId }, note: String(why || '').slice(0, 120),
    lines: [{ account: PREPAID, currency: 'USD', amount: o.costUsdCents }, { account: COST_ACCOUNT, currency: 'USD', amount: -o.costUsdCents }] });
}
// Never throws: the order and the player's delivery are already decided when this runs.
function postCost(db, o, field, entry) {
  try { require('./journal').post(db, entry); }
  catch (e) {
    if (e.code !== 'DUPLICATE') { o.costError = String(e.message || e).slice(0, 160); alertOwner(db, o, 'Kinguin cost not booked', 'the finance journal refused the entry (' + o.costError + '). Book it by hand.'); return false; }
  }
  o[field] = now(); o.costError = null;
  return true;
}
const kinguin_eur = (c) => (c === undefined || c === null ? '€?' : eurText(c));
// What TokenBlox's books say is on the Kinguin balance (USD): recorded top-ups minus costs.
function booksBalance(db) { return require('./journal').balance(db, PREPAID); }

// ---------------- the background job ----------------
let running = false;
async function sync(loadDb, saveDb, opts = {}) {
  if (running) return { skipped: true };
  running = true;
  try { return await syncOnce(loadDb, saveDb, opts); } finally { running = false; }
}
async function syncOnce(loadDb, saveDb, opts = {}) {
  const security = require('./security');
  const nowMs = opts.nowMs || Date.now();
  const io = { fetchImpl: opts.fetchImpl, timeoutMs: opts.timeoutMs };
  const out = { submitted: 0, delivered: 0, failed: 0, review: 0, products: 0 };
  if (!configured()) return out;
  // The ECB rate is kept current whenever Kinguin is connected, so the owner can price the
  // first product before anything is on sale.
  await fx.refresh(loadDb, saveDb, { fetchImpl: io.fetchImpl, nowMs });
  const plan = await security.serialize(async () => {
    const db = loadDb(), s = state(db);
    const cards = gs().state(db).cards.filter(isKinguinCard);
    const used = s.orders.some((o) => PENDING.has(o.status) || o.returnRequest?.status === 'queued');
    if (!cards.length && !used) return null;
    // A creation that was in flight when the server stopped never got its answer.
    let changed = false;
    for (const o of s.orders) if (o.status === 'submitting' && nowMs - Date.parse(o.updatedAt) > 2 * MIN) { step(o, 'unknown', 'No answer was recorded for the order creation (restart or timeout). Looking it up by our order id; it will not be placed again.', nowMs); o.unknownSince = o.updatedAt; changed = true; }
    if (changed) saveDb(db);
    const due = (o) => !o.checkAfter || Date.parse(o.checkAfter) <= nowMs;
    return {
      products: cards.filter((c) => opts.forceProducts || !c.kinguin.product || c.kinguin.refreshNow || nowMs - Date.parse(c.kinguin.fetchedAt || 0) >= PRODUCT_REFRESH_MS).map((c) => c.kinguin.productId),
      queued: s.orders.filter((o) => o.status === 'queued' && due(o)).map((o) => o.id),
      processing: s.orders.filter((o) => o.status === 'processing' && due(o)).map((o) => o.id),
      unknown: s.orders.filter((o) => o.status === 'unknown' && due(o)).map((o) => o.id),
      returns: s.orders.filter((o) => o.returnRequest?.status === 'queued' && o.kinguinOrderId).map((o) => o.id),
      open: open(db), writes: writesAllowed(db)
    };
  });
  if (!plan) return out;

  // Products: the selected ones, refreshed every 30 minutes or when a webhook says they changed.
  for (const pid of [...new Set(plan.products)]) {
    let r = null; try { r = await call('GET', '/v2/products/' + encodeURIComponent(pid), io); } catch {}
    await security.serialize(async () => {
      const db = loadDb();
      for (const c of gs().state(db).cards.filter((x) => isKinguinCard(x) && x.kinguin.productId === pid)) {
        if (r && r.status === 200 && normalizeProduct(r.json)) { c.kinguin.product = normalizeProduct(r.json); c.kinguin.fetchedAt = new Date(nowMs).toISOString(); c.kinguin.productError = null; }
        else if (r && r.status === 404) { c.kinguin.product = { ...(c.kinguin.product || { productId: pid }), qty: 0, textQty: 0 }; c.kinguin.fetchedAt = new Date(nowMs).toISOString(); c.kinguin.productError = 'Not found or out of stock at Kinguin.'; }
        else c.kinguin.productError = r ? errorText(r) : 'Kinguin could not be reached.';
        c.kinguin.refreshNow = false;
      }
      saveDb(db);
    });
    out.products++;
  }

  // New orders: check live price, stock, balance and cost, then place the order once.
  let balanceEurCents = null;
  for (const oid of plan.queued) {
    const testOnly = await security.serialize(async () => Boolean(state(loadDb()).orders.find((x) => x.id === oid)?.testOnly));
    if (!plan.open && !testOnly) {
      await security.serialize(async () => { const db = loadDb(); const o = state(db).orders.find((x) => x.id === oid); if (o && o.status === 'queued') { failAndRelease(db, o, 'Kinguin purchases were switched off before the order was placed.', nowMs); saveDb(db); } });
      out.failed++; continue;
    }
    const snap = await security.serialize(async () => { const o = state(loadDb()).orders.find((x) => x.id === oid); return o && o.status === 'queued' ? JSON.parse(JSON.stringify(o)) : null; });
    if (!snap) continue;
    let live = null, liveErr = null;
    try { const r = await call('GET', '/v2/products/' + encodeURIComponent(snap.productId), io); if (r.status === 200) live = normalizeProduct(r.json); else liveErr = r.status === 404 ? 'not found or out of stock' : errorText(r); } catch (e) { liveErr = 'unreachable'; }
    if (live && balanceEurCents === null) { try { const b = await call('GET', '/v1/balance', io); if (b.status === 200 && Number.isFinite(Number(b.json?.balance))) balanceEurCents = Math.floor(Number(b.json.balance) * 100 + 1e-6); } catch {} }
    // Decide (inside the queue, on the current order).
    const decision = await security.serialize(async () => {
      const db = loadDb(), o = state(db).orders.find((x) => x.id === oid);
      if (!o || o.status !== 'queued') return null;
      const failIf = (why) => { failAndRelease(db, o, why, nowMs); saveDb(db); out.failed++; return null; };
      if (!live) {
        if (liveErr === 'not found or out of stock') return failIf('Kinguin has no stock of this product.');
        o.attempts = (o.attempts || 0) + 1; o.lastError = 'Product check: ' + liveErr; o.checkAfter = new Date(nowMs + 2 * MIN).toISOString();
        if (o.attempts >= MAX_SUBMIT_ATTEMPTS) return failIf('Kinguin could not be reached to check the price and stock (' + liveErr + ').');
        saveDb(db); return null;
      }
      if (live.isPreorder) return failIf('The product became a pre-order at Kinguin.');
      if (productAvailableQty(live, o.keyType) < 1) return failIf('Kinguin is out of stock of this product.');
      if (live.priceEurCents === null || live.priceEurCents > o.maxCostEurCents) return failIf('Kinguin\'s price (' + eurText(live.priceEurCents) + ') is above the approved maximum (' + eurText(o.maxCostEurCents) + ').');
      const cost = fx.costWithFees(live.priceEurCents, o.rateMicros, { feeBps: o.feeBps, feeFixedCents: o.feeFixedCents });
      if (cost > o.priceCents) return failIf('Kinguin\'s price with exchange and fees (' + money(cost) + ') is above the sale price.');
      if (o.buyerCountry && live.countryLimitation.includes(o.buyerCountry)) return failIf('Kinguin does not sell this product to the buyer\'s country.');
      if (balanceEurCents !== null && balanceEurCents < live.priceEurCents) { alertOwner(db, o, 'Kinguin balance too low', 'the Kinguin balance (' + eurText(balanceEurCents) + ') does not cover ' + eurText(live.priceEurCents) + '. Top up the Kinguin balance.'); return failIf('The supplier balance was too low.'); }
      if (balanceEurCents !== null && !o.simulated) balanceEurCents -= live.priceEurCents; // the next order in this run sees what is left
      // Saved before the network call: if the answer is lost, the order is looked up, never placed again.
      o.submittedPriceEurCents = live.priceEurCents; o.submittedAt = new Date(nowMs).toISOString(); o.attempts = (o.attempts || 0) + 1;
      step(o, 'submitting', 'Placing the Kinguin order at ' + eurText(live.priceEurCents) + '.', nowMs);
      saveDb(db);
      // A real order is never turned into a simulated one: if real orders were switched off
      // before it was placed, it is refused and the Tokens go back.
      if (!o.simulated && (!writesAllowed() || (o.mode === 'production' && simulatedOnly()))) return failIf('Real Kinguin orders were switched off before this order was placed.');
      if (o.mode !== config().mode) return failIf('The Kinguin connection changed (' + o.mode + ' → ' + config().mode + ') before this order was placed.');
      return { price: live.priceEurCents / 100, productId: o.productId, keyType: o.keyType, simulated: Boolean(o.simulated) };
    });
    if (!decision) continue;
    let r = null, err = null;
    if (decision.simulated) r = { status: 201, json: { orderId: 'SIM-' + crypto.randomBytes(5).toString('hex').toUpperCase(), orderExternalId: oid, status: 'processing', paymentPrice: decision.price, totalPrice: decision.price, simulated: true } };
    else { try { r = await call('POST', '/v2/order', { ...io, write: true, body: { products: [{ productId: decision.productId, qty: 1, price: decision.price, ...(decision.keyType === 'text' ? { keyType: 'text' } : {}) }], orderExternalId: oid } }); } catch (e) { err = e; } }
    await security.serialize(async () => {
      const db = loadDb(), o = state(db).orders.find((x) => x.id === oid);
      if (!o || o.status !== 'submitting') return;
      const wrong = r && (r.status === 200 || r.status === 201) && r.json?.orderId && !o.simulated && ((r.json.orderExternalId && r.json.orderExternalId !== oid) || (Array.isArray(r.json.products) && r.json.products.length && r.json.products.some((p) => p?.productId && p.productId !== o.productId)));
      if (wrong) { applyKinguinOrder(o, r.json, nowMs); review(db, o, 'Kinguin answered with a different order or product (' + String(r.json.orderExternalId || '') .slice(0, 40) + '). Nothing was delivered.', nowMs); out.review++; }
      else if (r && (r.status === 200 || r.status === 201) && r.json?.orderId) { applyKinguinOrder(o, r.json, nowMs); step(o, 'processing', o.simulated ? 'SIMULATED order ' + o.kinguinOrderId + ' (nothing was sent to Kinguin).' : 'Kinguin order ' + o.kinguinOrderId + ' placed.', nowMs); o.checkAfter = new Date(nowMs + (o.simulated ? 0 : MIN)).toISOString(); out.submitted++; }
      else if (err && err.readOnly) { failAndRelease(db, o, 'Kinguin is read-only, so the order was not placed.', nowMs); out.failed++; }
      else if (r && (r.status === 401 || r.status === 403 || (r.status >= 400 && r.status < 500 && NO_ORDER_KINDS.has(String(r.json?.kind || ''))))) {
        if (r.json?.kind === 'InsufficientBalance') alertOwner(db, o, 'Kinguin balance too low', 'Kinguin refused the order for lack of balance. Top up the Kinguin balance.');
        failAndRelease(db, o, 'Kinguin refused the order (' + errorText(r) + ').', nowMs); out.failed++;
      } else { step(o, 'unknown', 'No clear answer to the order creation (' + (err ? 'no answer' : errorText(r)) + '). Looking it up by our order id; it will not be placed again.', nowMs); o.unknownSince = o.updatedAt; o.checkAfter = new Date(nowMs + MIN).toISOString(); }
      saveDb(db);
    });
  }

  // Unclear creations: look them up by orderExternalId.
  for (const oid of plan.unknown) {
    let r = null; try { r = await call('GET', '/v1/order', { ...io, query: { orderExternalId: oid } }); } catch {}
    await security.serialize(async () => {
      const db = loadDb(), o = state(db).orders.find((x) => x.id === oid);
      if (!o || o.status !== 'unknown') return;
      const found = r && r.status === 200 && Array.isArray(r.json?.results) ? r.json.results.find((x) => x && x.orderExternalId === oid) : null;
      if (found) { applyKinguinOrder(o, found, nowMs); step(o, 'processing', 'Found Kinguin order ' + o.kinguinOrderId + ' by our order id.', nowMs); o.checkAfter = new Date(nowMs).toISOString(); }
      else {
        if (r && r.status === 200) { o.notFoundChecks = (o.notFoundChecks || 0) + 1; o.lastNotFoundAt = new Date(nowMs).toISOString(); }
        if (nowMs - Date.parse(o.unknownSince || o.updatedAt) >= UNKNOWN_REVIEW_AFTER_MS) { review(db, o, 'Kinguin has no order with our id after 30 minutes (' + (o.notFoundChecks || 0) + ' look-ups). Check the Kinguin dashboard, then give the Tokens back or keep waiting.', nowMs); out.review++; }
        o.checkAfter = new Date(nowMs + 2 * MIN).toISOString();
      }
      saveDb(db);
    });
  }

  // Placed orders: follow them until completed, canceled or refunded. Read again here, so an
  // order placed in this run (a simulated one completes at once) is not left for the next run.
  const processing = await security.serialize(async () => state(loadDb()).orders.filter((o) => o.status === 'processing' && (!o.checkAfter || Date.parse(o.checkAfter) <= nowMs)).map((o) => o.id));
  for (const oid of processing) {
    const cur = await security.serialize(async () => { const o = state(loadDb()).orders.find((x) => x.id === oid); return o ? { kid: o.kinguinOrderId || null, simulated: Boolean(o.simulated), productId: o.productId, price: o.submittedPriceEurCents } : null; });
    if (!cur?.kid) continue;
    let r = null, keysRes = null;
    if (cur.simulated) {
      // A simulated order completes at once with a simulated text key (never sold for real).
      r = { status: 200, json: { orderId: cur.kid, status: 'completed', paymentPrice: (cur.price || 0) / 100, simulated: true } };
      keysRes = { status: 200, json: [{ id: 'sim_' + crypto.randomBytes(6).toString('hex'), serial: 'SIMULATED-' + crypto.randomBytes(6).toString('hex').toUpperCase(), type: 'text/plain', productId: cur.productId }] };
    } else {
      try { r = await call('GET', '/v1/order/' + encodeURIComponent(cur.kid), io); } catch {}
    }
    const st = r && r.status === 200 ? String(r.json?.status || '') : '';
    if (st === 'completed' && !cur.simulated) { try { keysRes = await call('GET', '/v2/order/' + encodeURIComponent(cur.kid) + '/keys', { ...io, query: { page: 1, limit: 100 } }); } catch {} }
    await security.serialize(async () => {
      const db = loadDb(), o = state(db).orders.find((x) => x.id === oid);
      if (!o || o.status !== 'processing') return;
      if (r && r.status === 200) applyKinguinOrder(o, r.json, nowMs);
      if (!o.simulated && o.eurPaidCents > o.maxCostEurCents && !o.overMaxAlertAt) { o.overMaxAlertAt = new Date(nowMs).toISOString(); alertOwner(db, o, 'Kinguin charged more than the maximum', 'Kinguin charged ' + eurText(o.eurPaidCents) + ', above the approved ' + eurText(o.maxCostEurCents) + '.'); }
      const age = nowMs - Date.parse(o.submittedAt || o.createdAt);
      const later = (ms) => { o.checkAfter = new Date(nowMs + ms).toISOString(); };
      if (st === 'canceled' || st === 'refunded') { failAndRelease(db, o, 'Kinguin ' + st + ' the order before delivering a key.', nowMs); out.failed++; }
      else if (st === 'completed') {
        const list = keysRes && keysRes.status === 200 && Array.isArray(keysRes.json) ? keysRes.json.filter((k) => k && typeof k === 'object' && (!k.productId || k.productId === o.productId)) : null;
        if (!list) { o.lastError = 'Keys could not be downloaded (' + (keysRes ? errorText(keysRes) : 'no answer') + ').'; later(MIN); }
        else if (list.length !== 1) { storeRawKeys(o, list); review(db, o, 'Kinguin delivered ' + list.length + ' keys for an order of 1.', nowMs); out.review++; }
        else {
          const checked = checkKey(list[0], o.keyType);
          if (checked.error) { storeRawKeys(o, list); review(db, o, checked.error, nowMs); out.review++; }
          else { const d = deliver(db, o, [{ ...checked, id: list[0].id }], nowMs); if (d.error) { review(db, o, d.error, nowMs); out.review++; } else if (!d.already) out.delivered++; }
        }
      } else {
        if (r && r.status === 404) { review(db, o, 'Kinguin says order ' + o.kinguinOrderId + ' does not exist.', nowMs); out.review++; }
        if (!o.slowAlertAt && age > HOUR) { o.slowAlertAt = new Date(nowMs).toISOString(); alertOwner(db, o, 'Kinguin order is slow', 'still processing after an hour. The player sees Pending.'); }
        later(age < 10 * MIN ? MIN : age < DAY ? 5 * MIN : 30 * MIN);
      }
      saveDb(db);
    });
  }

  // Owner return requests (Kinguin allows one per order; features/ReturnKeys.md).
  for (const oid of plan.returns) {
    const kid = await security.serialize(async () => {
      const db = loadDb(), o = state(db).orders.find((x) => x.id === oid);
      if (!o || o.returnRequest?.status !== 'queued') return null;
      o.returnRequest.status = 'sending'; o.returnRequest.sentAt = new Date(nowMs).toISOString(); saveDb(db);
      return o.kinguinOrderId;
    });
    if (!kid) continue;
    let r = null, readOnly = false;
    try { r = await call('POST', '/v2/order/' + encodeURIComponent(kid) + '/keys/return', { ...io, write: plan.writes }); } catch (e) { readOnly = Boolean(e.readOnly); }
    await security.serialize(async () => {
      const db = loadDb(), o = state(db).orders.find((x) => x.id === oid);
      if (!o || o.returnRequest?.status !== 'sending') return;
      const rr = o.returnRequest;
      rr.answeredAt = new Date(nowMs).toISOString();
      if (r && r.status === 200 && Array.isArray(r.json)) { rr.status = 'answered'; rr.keys = r.json.slice(0, 10).map((k) => ({ id: String(k?.id || '').slice(0, 40), status: String(k?.status || '').slice(0, 20) })); watchRefund(o, nowMs + 5 * MIN); }
      else if (readOnly) { rr.status = 'refused'; rr.error = 'Kinguin is read-only: the return was not sent.'; }
      else if (r) { rr.status = 'refused'; rr.error = errorText(r); }
      else { rr.status = 'unknown'; rr.error = 'No answer from Kinguin. Do not send again: check the Kinguin dashboard.'; }
      audit(db, { actorUserId: rr.byUserId || null, action: 'kinguin_return_answer', targetType: 'kinguin_order', targetId: o.id, after: { status: rr.status, keys: rr.keys || null, error: rr.error || null } });
      saveDb(db);
    });
  }

  // Refund watch: a real order whose cost is booked (delivered, or given back by the owner) is
  // read again after a return request or a "refunded" webhook. When Kinguin refunded it, the
  // cost is booked back once and the owner decides about the player's purchase.
  const watch = await security.serialize(async () => state(loadDb()).orders.filter((o) => o.refundCheckAfter && Date.parse(o.refundCheckAfter) <= nowMs && o.kinguinOrderId && !o.simulated).map((o) => ({ id: o.id, kid: o.kinguinOrderId })));
  for (const w of watch) {
    let r = null; try { r = await call('GET', '/v1/order/' + encodeURIComponent(w.kid), io); } catch {}
    await security.serialize(async () => {
      const db = loadDb(), o = state(db).orders.find((x) => x.id === w.id);
      if (!o || !o.refundCheckAfter) return;
      const st = r && r.status === 200 ? String(r.json?.status || '') : '';
      if (st) o.kinguinStatus = st.slice(0, 20);
      if (st === 'refunded' || st === 'canceled') {
        o.refundCheckAfter = null; o.kinguinRefundedAt = new Date(nowMs).toISOString();
        const booked = reverseCost(db, o, 'Kinguin ' + st + ' order ' + o.kinguinOrderId);
        alertOwner(db, o, 'Kinguin refunded an order', 'Kinguin ' + st + ' order ' + o.kinguinOrderId + (booked ? ' and its cost (' + usd(o.costUsdCents) + ') was booked back to the Kinguin balance' : '') + '. ' + (o.deliveryId ? 'The player still has the key: refund the purchase in Admin → Finance → Sales if the key did not work.' : PENDING.has(o.status) ? 'Give the player\'s Tokens back in Orders.' : 'The player\'s Tokens were already returned.'));
        o.history = (o.history || []).concat({ at: o.kinguinRefundedAt, status: o.status, note: 'Kinguin ' + st + ' the order' + (booked ? '; cost booked back.' : '.') }).slice(-40);
      } else if (nowMs - Date.parse(o.refundWatchSince || o.updatedAt) > REFUND_WATCH_MS) o.refundCheckAfter = null;
      else o.refundCheckAfter = new Date(nowMs + 30 * MIN).toISOString();
      saveDb(db);
    });
  }
  return out;
}
function watchRefund(o, atMs) {
  if (o.simulated || o.testOnly || !o.kinguinOrderId || o.kinguinRefundedAt) return;
  // Watched once its cost is booked, or while it still waits for the owner (after a return).
  if (!o.refundCheckAfter) o.refundWatchSince = new Date(atMs).toISOString();
  o.refundCheckAfter = new Date(atMs).toISOString();
}
const usd = (c) => '$' + (Number(c || 0) / 100).toFixed(2);
function applyKinguinOrder(o, k, nowMs) {
  if (!k || typeof k !== 'object') return; // an answer without JSON changes nothing
  o.kinguinOrderId = String(k.orderId || o.kinguinOrderId || '').slice(0, 40);
  o.kinguinStatus = String(k.status || '').slice(0, 20);
  const paid = eurCents(k.paymentPrice ?? k.totalPrice);
  if (paid !== null && !o.costBookedAt) { o.eurPaidCents = paid; o.costUsdCents = fx.eurToUsdCents(paid, o.rateMicros); }
  o.kinguinCheckedAt = new Date(nowMs).toISOString();
}
// Keys that failed the checks are kept encrypted on the order for the owner to look at.
function storeRawKeys(o, list) {
  o.rawKeys = list.filter((k) => k && typeof k === 'object').slice(0, 5).map((k) => ({ id: String(k.id || '').slice(0, 40), type: String(k.type || '').slice(0, 30), enc: typeof k.serial === 'string' && k.serial.length <= Math.ceil(MAX_IMAGE_KEY_BYTES * 1.4) ? gs().encryptCode(k.serial) : null }));
}

// ---------------- webhooks (inside a request: record only) ----------------
// Returns the HTTP status to answer with.
function webhook(db, headers, rawBody, nowMs = Date.now()) {
  const c = config();
  const given = String(headers['x-event-secret'] || '');
  if (!webhookConfigured() || !given || given.length !== c.webhookSecret.length || !crypto.timingSafeEqual(Buffer.from(given), Buffer.from(c.webhookSecret))) return { status: 401 };
  const name = String(headers['x-event-name'] || '').slice(0, 40);
  let body = null; try { body = JSON.parse(String(rawBody || '')); } catch {}
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { status: 400 };
  const s = state(db);
  const updatedAt = String(body.updatedAt || '').slice(0, 40);
  const known = WEBHOOK_EVENTS.includes(name);
  const key = (known ? name : 'other:' + name) + ':' + String(body.orderId || body.productId || '').slice(0, 40) + ':' + String(body.status || '').slice(0, 20) + ':' + updatedAt;
  if (s.webhookEvents.some((e) => e.key === key)) return { status: 204, duplicate: true };
  const event = { key, name: name || '(no name)', at: new Date(nowMs).toISOString(), known, ref: String(body.orderExternalId || body.orderId || body.productId || '').slice(0, 40), status: String(body.status || '').slice(0, 20) };
  s.webhookEvents.push(event);
  if (s.webhookEvents.length > 500) s.webhookEvents.splice(0, s.webhookEvents.length - 500);
  // An event TokenBlox does not use (Kinguin may add more): answered 204 so Kinguin does not
  // retry it, and only logged for the owner.
  if (!known) return { status: 204, ignored: true };
  const newer = (prev) => !prev || !updatedAt || updatedAt >= prev;
  if (name === 'order.status' || name === 'order.complete') {
    // order.complete is Kinguin's older event (no status field): the order finished.
    const st = name === 'order.complete' ? 'completed' : String(body.status || '').slice(0, 20);
    const o = s.orders.find((x) => x.id === String(body.orderExternalId || '') || (x.kinguinOrderId && x.kinguinOrderId === String(body.orderId || '')));
    event.matched = Boolean(o);
    if (o && newer(o.webhookUpdatedAt)) {
      o.webhookStatus = st; o.webhookUpdatedAt = updatedAt;
      if (['processing', 'unknown'].includes(o.status)) o.checkAfter = new Date(nowMs).toISOString();
      // A refund after delivery (or after the owner gave the Tokens back) is read from the API.
      if (['refunded', 'canceled'].includes(st) && ((o.costBookedAt && !o.costReversedAt) || o.status === 'needs_review')) watchRefund(o, nowMs);
    }
  } else {
    const cards = gs().state(db).cards.filter((x) => isKinguinCard(x) && x.kinguin.productId === String(body.productId || ''));
    event.matched = cards.length > 0;
    for (const card of cards) {
      const p = card.kinguin.product;
      if (p && newer(card.kinguin.webhookUpdatedAt)) {
        card.kinguin.webhookUpdatedAt = updatedAt;
        if (Number.isFinite(Number(body.qty))) p.qty = Math.max(0, Number(body.qty));
        if (Number.isFinite(Number(body.textQty))) p.textQty = Math.max(0, Number(body.textQty));
        if (body.price !== undefined && eurCents(body.price) !== null) p.priceEurCents = eurCents(body.price);
      }
      card.kinguin.refreshNow = true;
    }
  }
  return { status: 204 };
}

// ---------------- owner tools (inside a request: no network) ----------------
// Every owner tool checks the role itself too (the routes check it first).
const OWNER_ONLY = { error: 'Only the owner can manage Kinguin.' };
const isOwner = (actor) => require('./roles').isOwner(actor);
function setSettings(db, actor, body) {
  if (!isOwner(actor)) return OWNER_ONLY;
  const cur = settings(db);
  const int = (v, lo, hi) => { const n = Number(v); return Number.isInteger(n) && n >= lo && n <= hi ? n : null; };
  const next = {
    enabled: String(body.enabled || '') === '1',
    feeBps: int(Math.round(Number(body.feePercent) * 100), 0, 5000),
    feeFixedCents: int(Math.round(Number(body.feeFixed) * 100), 0, 10000),
    maxRateAgeDays: int(body.maxRateAgeDays, 1, 10),
    limitPerPlayer: int(body.limitPerPlayer, 1, 50),
    showImages: String(body.showImages || '') === '1'
  };
  if (next.feeBps === null) return { error: 'The fee allowance must be between 0% and 50%.' };
  if (next.feeFixedCents === null) return { error: 'The fixed fee must be between $0 and $100.' };
  if (next.maxRateAgeDays === null) return { error: 'The exchange rate age must be 1 to 10 days.' };
  if (next.limitPerPlayer === null) return { error: 'The limit per player must be 1 to 50 per 24 hours.' };
  db.settings.kinguin = { ...cur, ...next };
  audit(db, { actorUserId: actor.id, action: 'kinguin_settings_saved', targetType: 'kinguin', targetId: 'settings', before: cur, after: db.settings.kinguin });
  return { ok: true };
}
// Kinguin fields of the add/edit form. { fields } or { error }.
function cleanKinguinFields(db, body, product) {
  const max = Math.round(Number(body.maxCostEur) * 100);
  if (!Number.isSafeInteger(max) || max < 1 || max > 100000) return { error: 'Set the maximum Kinguin cost in EUR (0.01 to 1 000).' };
  const limit = Number(body.limitPerProduct);
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) return { error: 'Set the daily limit for this product (1 to 1 000 per 24 hours).' };
  const keyType = body.keyType === 'any' ? 'any' : 'text';
  if (product?.isPreorder) return { error: 'Pre-orders cannot be sold.' };
  return { fields: { maxCostEurCents: max, limitPerProduct: limit, keyType } };
}
// The price check: the Token price must cover the maximum Kinguin cost at today's rate plus
// the owner's fee allowance. '' when it does, otherwise the reason.
function priceProblem(db, priceCents, maxCostEurCents) {
  const min = minimumPriceCents(db, maxCostEurCents);
  if (min === null) return 'There is no current EUR/USD rate yet, so the price cannot be checked. Wait for the ECB rate to load.';
  return priceCents >= min ? '' : 'At today\'s rate a maximum cost of ' + eurText(maxCostEurCents) + ' needs a price of at least ' + money(min) + '.';
}
function addCard(db, actor, productId, body) {
  if (!isOwner(actor)) return OWNER_ONLY;
  const product = state(db).searchCache[String(productId || '')]?.product;
  if (!product) return { error: 'Search for the product again, then add it.' };
  if (gs().state(db).cards.some((c) => isKinguinCard(c) && c.kinguin.productId === product.productId)) return { error: 'This Kinguin product is already in the store.' };
  const base = gs().cleanCard(db, body); if (base.error) return base;
  const k = cleanKinguinFields(db, body, product); if (k.error) return k;
  const why = priceProblem(db, base.fields.priceCents, k.fields.maxCostEurCents); if (why) return { error: why };
  const r = gs().addCard(db, actor, body, null);
  if (r.error) return r;
  r.card.kinguin = { productId: product.productId, kinguinId: product.kinguinId, ...k.fields, product, fetchedAt: state(db).searchCache[product.productId].at, addedAt: now() };
  // A Kinguin card is on sale as soon as it is added; its region was confirmed in the form.
  audit(db, { actorUserId: actor.id, action: 'kinguin_card_added', targetType: 'gift_store', targetId: r.card.id, after: { productId: product.productId, priceCents: r.card.priceCents, ...k.fields } });
  return r;
}
function updateCard(db, actor, cardId, body) {
  if (!isOwner(actor)) return OWNER_ONLY;
  const card = gs().cardById(db, cardId);
  if (!isKinguinCard(card)) return { error: 'Not a Kinguin gift card.' };
  const base = gs().cleanCard(db, body); if (base.error) return base;
  const k = cleanKinguinFields(db, body, card.kinguin.product); if (k.error) return k;
  const why = priceProblem(db, base.fields.priceCents, k.fields.maxCostEurCents); if (why) return { error: why };
  const before = { priceCents: card.priceCents, ...card.kinguin, product: undefined };
  const r = gs().updateCard(db, actor, cardId, body, null);
  if (r.error) return r;
  Object.assign(card.kinguin, k.fields);
  audit(db, { actorUserId: actor.id, action: 'kinguin_card_updated', targetType: 'gift_store', targetId: card.id, before, after: { priceCents: card.priceCents, ...k.fields } });
  return { ok: true, card };
}
// Was a real order (possibly) sent to Kinguin? Then giving the Tokens back needs the checks below.
const wasSent = (o) => !o.simulated && !o.testOnly && Boolean(o.submittedAt || o.kinguinOrderId || (o.history || []).some((h) => h.status === 'submitting' || h.status === 'unknown'));
// opts: { dashboardChecked, absorbCost } from the owner's form.
function releaseProblem(o, opts, nowMs) {
  if (!wasSent(o)) return '';
  if (!o.kinguinOrderId) {
    // Creation without a clear answer: Kinguin may still have the order. Only after repeated,
    // recent "no such order" answers and the owner's own look at the Kinguin dashboard.
    if (!(nowMs - Date.parse(o.submittedAt || o.unknownSince || o.updatedAt) >= RELEASE_MIN_AGE_MS)) return 'Wait until 15 minutes after the order was sent to Kinguin, then check again.';
    if ((o.notFoundChecks || 0) < RELEASE_MIN_LOOKUPS) return 'Kinguin has not yet said ' + RELEASE_MIN_LOOKUPS + ' times that it has no such order (' + (o.notFoundChecks || 0) + ' so far). Press Check again and wait.';
    if (!o.lastNotFoundAt || nowMs - Date.parse(o.lastNotFoundAt) > RELEASE_FRESH_MS) return 'The last look-up is older than 15 minutes. Press Check again first.';
    if (!opts.dashboardChecked) return 'Tick that you searched the Kinguin dashboard for ' + o.id + ' and found no order.';
    return '';
  }
  // Kinguin has this order (and charged for it, unless it cancels or refunds it).
  if (o.kinguinRefundedAt || ['canceled', 'refunded'].includes(o.kinguinStatus)) return '';
  if (!opts.absorbCost) return 'Kinguin has order ' + o.kinguinOrderId + '. Tick that TokenBlox pays its cost: giving the Tokens back does not cancel it at Kinguin.';
  return '';
}
function orderAction(db, actor, orderId, action, reason, nowMs = Date.now(), opts = {}) {
  if (!isOwner(actor)) return OWNER_ONLY;
  const o = state(db).orders.find((x) => x.id === orderId);
  if (!o) return { error: 'Order not found.' };
  const why = String(reason || '').trim().slice(0, 300);
  if (action === 'check') {
    if (!['processing', 'unknown', 'needs_review'].includes(o.status)) return { error: 'This order is ' + o.status + '.' };
    if (o.status === 'needs_review') { step(o, o.kinguinOrderId ? 'processing' : 'unknown', 'The owner asked to check Kinguin again.', nowMs); if (!o.kinguinOrderId) o.unknownSince = o.updatedAt; }
    o.checkAfter = new Date(nowMs).toISOString();
    audit(db, { actorUserId: actor.id, action: 'kinguin_order_check', targetType: 'kinguin_order', targetId: o.id });
    return { ok: true, message: 'Checked again at the next background run (within a minute).' };
  }
  if (why.length < 5) return { error: 'Write a reason (5 characters or more).' };
  if (action === 'release') {
    if (!['unknown', 'needs_review'].includes(o.status)) return { error: 'Only orders that are unclear or waiting for you can be given back here.' };
    if (o.deliveryId) return { error: 'The key was already delivered. Refund it in Admin → Finance → Sales instead.' };
    const problem = releaseProblem(o, opts, nowMs);
    if (problem) return { error: problem };
    const placed = Boolean(o.kinguinOrderId && !o.simulated && !o.testOnly && !o.kinguinRefundedAt && !['canceled', 'refunded'].includes(o.kinguinStatus));
    if (!failAndRelease(db, o, 'Returned by the owner: ' + why, nowMs, actor.id)) return { error: o.lastError || 'The Tokens could not be returned.' };
    // The order exists at Kinguin, so its cost is TokenBlox's (booked back if Kinguin refunds it).
    if (placed && bookCost(db, o, 'Owner gave the Tokens back; TokenBlox keeps the cost')) watchRefund(o, nowMs + 30 * MIN);
    audit(db, { actorUserId: actor.id, action: 'kinguin_order_released', targetType: 'kinguin_order', targetId: o.id, reason: why, after: { kinguinOrderId: o.kinguinOrderId || null, notFoundChecks: o.notFoundChecks || 0, dashboardChecked: Boolean(opts.dashboardChecked), absorbCost: Boolean(opts.absorbCost) } });
    return { ok: true, message: 'The player\'s ' + money(o.priceCents) + ' were returned.' + (placed ? ' The Kinguin cost stays with TokenBlox unless Kinguin refunds it.' : '') };
  }
  if (action === 'deliver') {
    if (o.status !== 'needs_review' || !Array.isArray(o.rawKeys) || o.rawKeys.length !== 1) return { error: 'Only an order waiting for you with exactly one stored key can be delivered by hand.' };
    const raw = o.rawKeys[0], serial = raw.enc ? gs().decryptCode(raw.enc) : null;
    if (!serial) return { error: 'The stored key could not be read.' };
    const checked = raw.type === 'text/plain' ? { kind: 'text', mime: 'text/plain', value: serial.trim() } : checkKey({ type: raw.type, serial }, 'any');
    if (checked.error || !checked.value) return { error: checked.error || 'The stored key is empty.' };
    const d = deliver(db, o, [{ ...checked, id: raw.id }], nowMs);
    if (d.error) return d;
    audit(db, { actorUserId: actor.id, action: 'kinguin_order_delivered_by_owner', targetType: 'kinguin_order', targetId: o.id, reason: why });
    return { ok: true, message: 'The key was delivered to the player.' };
  }
  if (action === 'return') {
    if (o.simulated) return { error: 'This was a simulated order: there is nothing to return at Kinguin.' };
    if (!o.kinguinOrderId) return { error: 'This order was never placed at Kinguin.' };
    if (o.returnRequest) return { error: 'Kinguin allows one return request per order, and it was already sent.' };
    const at = Date.parse(o.deliveredAt || o.kinguinCheckedAt || 0);
    if (!['delivered', 'needs_review'].includes(o.status)) return { error: 'Only delivered orders or orders waiting for you can be returned.' };
    if (at && nowMs - at > DAY) return { error: 'Kinguin accepts returns only within 24 hours of delivery.' };
    o.returnRequest = { status: 'queued', byUserId: actor.id, reason: why, at: new Date(nowMs).toISOString() };
    audit(db, { actorUserId: actor.id, action: 'kinguin_return_requested', targetType: 'kinguin_order', targetId: o.id, reason: why });
    return { ok: true, message: 'The return request is sent at the next background run. Kinguin refuses keys that were claimed, wholesale items, pre-orders and keys older than 24 hours.' };
  }
  return { error: 'Unknown action.' };
}

// The owner's simulated test purchase: the whole workflow (live price, stock, balance and cost
// checks against real Kinguin data, order, status, key check) with a simulated order and key.
// No Tokens move, nothing is delivered, nothing is sent to Kinguin.
function simulatePurchase(db, actor, cardId, nowMs = Date.now()) {
  if (!isOwner(actor)) return OWNER_ONLY;
  if (!configured()) return { error: 'Kinguin is not connected.' };
  const card = gs().cardById(db, cardId);
  if (!isKinguinCard(card)) return { error: 'Not a Kinguin gift card.' };
  const rate = fx.usable(db, nowMs);
  if (rate.error) return { error: rate.error };
  const set = settings(db), k = card.kinguin;
  const o = {
    id: 'kgo_' + crypto.randomBytes(8).toString('hex'), userId: actor.id, cardId: card.id, saleId: null, requestKey: null, testOnly: true, simulated: true,
    productId: k.productId, kinguinId: k.kinguinId, name: card.name, brand: card.brand, priceCents: card.priceCents,
    maxCostEurCents: k.maxCostEurCents, keyType: k.keyType === 'text' ? 'text' : 'any', rateMicros: rate.fx.rateMicros, rateDate: rate.fx.date,
    feeBps: set.feeBps, feeFixedCents: set.feeFixedCents, buyerCountry: null, mode: config().mode,
    status: 'queued', attempts: 0, createdAt: new Date(nowMs).toISOString(), updatedAt: new Date(nowMs).toISOString(), checkAfter: new Date(nowMs).toISOString(),
    history: [{ at: new Date(nowMs).toISOString(), status: 'queued', note: 'Owner\'s SIMULATED test purchase: live checks against real Kinguin data; no Tokens, no real order.' }]
  };
  state(db).orders.push(o);
  audit(db, { actorUserId: actor.id, action: 'kinguin_simulated_purchase', targetType: 'kinguin_order', targetId: o.id, after: { cardId: card.id } });
  return { ok: true, order: o, message: 'Simulated test purchase queued. It runs within a minute; the result shows in Orders.' };
}
// The owner records money paid into the Kinguin balance (owner + fresh two-step code), so the
// books follow it: supplier:kinguin:prepaid grows, from the owner's own money (owner capital)
// or from settled business money (only what is available above the reserve).
function topUpSources(db) {
  const b = require('./journal').balances(db, 'USD');
  return Object.entries(b).filter(([a, v]) => v > 0 && (/^provider:.+:settled$/.test(a) || a.startsWith('bank:'))).map(([account, cents]) => ({ account, cents }));
}
function recordTopUp(db, actor, body, { mfaFresh = false, nowMs = Date.now() } = {}) {
  if (!isOwner(actor)) return OWNER_ONLY;
  if (!mfaFresh) return { error: 'Enter your two-step code first (Admin → Finance).' };
  const cents = Math.round(Number(body.amountUsd) * 100);
  if (!Number.isSafeInteger(cents) || cents < 1 || cents > 10000000) return { error: 'Enter the amount in USD that left your money (0.01 to 100 000).' };
  const eurPart = String(body.amountEur || '').trim() ? Math.round(Number(body.amountEur) * 100) : null;
  if (eurPart !== null && (!Number.isSafeInteger(eurPart) || eurPart < 1)) return { error: 'The EUR amount is not valid.' };
  const ref = String(body.reference || '').trim().slice(0, 80);
  if (ref.length < 3) return { error: 'Write the Kinguin top-up reference (3 characters or more).' };
  const source = String(body.source || '');
  let from = null;
  if (source === 'owner') from = 'equity:owner_capital';
  else {
    const src = topUpSources(db).find((x) => x.account === source);
    if (!src) return { error: 'Choose where the money came from.' };
    if (src.cents < cents) return { error: 'That account holds only ' + usd(src.cents) + '.' };
    const avail = require('./economy').position(db, nowMs).available;
    if (avail < cents) return { error: 'Only ' + usd(avail) + ' of business money is available above the reserve. Pay the rest from your own money.' };
    from = source;
  }
  try {
    require('./journal').post(db, { kind: 'kinguin_top_up', idemKey: 'kinguin:topup:' + crypto.createHash('sha256').update(ref.toLowerCase()).digest('hex').slice(0, 24), actorUserId: actor.id, refs: { reference: ref }, note: 'Kinguin balance top-up ' + ref + (eurPart ? ' (' + eurText(eurPart) + ')' : ''),
      lines: [{ account: PREPAID, currency: 'USD', amount: cents }, { account: from, currency: 'USD', amount: -cents }] });
  } catch (e) {
    if (e.code === 'DUPLICATE') return { error: 'A top-up with this reference is already recorded.' };
    return { error: 'The top-up could not be recorded: ' + String(e.message || e).slice(0, 120) };
  }
  audit(db, { actorUserId: actor.id, action: 'kinguin_top_up_recorded', targetType: 'kinguin', targetId: 'balance', after: { cents, eurCents: eurPart, source: from, reference: ref } });
  return { ok: true, message: usd(cents) + ' top-up recorded (' + (from === 'equity:owner_capital' ? 'your own money' : from) + ').' };
}

// The owner's connection check (GET only, nothing is bought): balance, one catalog page and,
// when a product is in the store, its live data.
async function connectionCheck(db, { fetchImpl } = {}) {
  const c = config(), io = { fetchImpl, timeoutMs: 10000 };
  const out = { at: new Date().toISOString(), mode: c.mode, realOrders: realOrders(), webhookSecret: webhookConfigured(), steps: [] };
  if (!configured()) { out.steps.push({ name: 'API key', ok: false, text: 'KINGUIN_API_KEY is not set.' }); return out; }
  const tryGet = async (name, pathname, query, okText) => {
    let r = null; try { r = await call('GET', pathname, { ...io, query }); } catch {}
    const ok = Boolean(r && r.status === 200);
    out.steps.push({ name, ok, text: ok ? okText(r.json) : (r ? errorText(r) : 'Kinguin could not be reached.') });
    return ok ? r.json : null;
  };
  const bal = await tryGet('Balance', '/v1/balance', null, (j) => Number.isFinite(Number(j?.balance)) ? eurText(Math.floor(Number(j.balance) * 100 + 1e-6)) + ' on the Kinguin balance' : 'answered without a balance');
  if (bal && Number.isFinite(Number(bal.balance))) out.balanceEurCents = Math.floor(Number(bal.balance) * 100 + 1e-6);
  await tryGet('Catalog', '/v1/products', { limit: 1, tags: 'prepaid' }, (j) => (Number(j?.item_count) || 0) + ' gift card products');
  const card = gs().state(db).cards.find(isKinguinCard);
  if (card) await tryGet('Product ' + card.kinguin.productId, '/v2/products/' + encodeURIComponent(card.kinguin.productId), null, (j) => { const p = normalizeProduct(j); return p ? p.name + ' · ' + eurText(p.priceEurCents) + ' · ' + p.textQty + ' text keys' + (p.regionalLimitations ? ' · ' + p.regionalLimitations : '') : 'answered without product data'; });
  return out;
}

// ---------------- what players see ----------------
// The player's Kinguin orders that are not delivered yet (delivered ones are gift card deliveries).
function openOrdersFor(db, userId) {
  return state(db).orders.filter((o) => o.userId === userId && o.status !== 'delivered').slice().reverse().slice(0, 20).map((o) => ({ id: o.id, cardId: o.cardId, name: o.name, brand: o.brand, priceCents: o.priceCents, createdAt: o.createdAt, status: PLAYER_STATUS[o.status] || 'Pending', releasedAt: o.releasedAt || null }));
}

module.exports = { PREPAID, COST_ACCOUNT, WEBHOOK_EVENTS, realOrders, writesAllowed, simulatePurchase, recordTopUp, topUpSources, booksBalance, connectionCheck, releaseProblem, wasSent, simulatedOnly, SANDBOX_BASE, PRODUCTION_BASE, PLAYER_STATUS, config, configured, webhookConfigured, settings, state, closedReason, open, eurCents, eurText, call, errorText, normalizeProduct, isKinguinCard, stockOf, minimumPriceCents, priceProblem, buy, checkKey, readImageKey, deliver, sync, webhook, setSettings, addCard, updateCard, orderAction, openOrdersFor };
