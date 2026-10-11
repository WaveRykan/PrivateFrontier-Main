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
// - Webhooks (product.update, order.status) only say "look again": the job reads the real
//   state from Kinguin's API. Kinguin sends them unordered and may repeat them.
// - Sandbox (KINGUIN_ENV=sandbox): purchases run only while the whole site is in sandbox money
//   mode (lib/sandbox.js, never production), so sandbox keys can never be sold for real.
//
// Data: db.kinguin = { fx, orders: [...], searchCache: {...}, webhookEvents: [...], balance }.
// Card fields: card.kinguin = { productId, kinguinId, maxCostEurCents, keyType: 'text'|'any',
// limitPerProduct, product: {...last product data from Kinguin} }.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const fx = require('./fx');
const { now, money, notify, audit, DATA_DIR } = require('./store');

const SANDBOX_BASE = 'https://gateway.sandbox.kinguin.net/esa/api';
const PRODUCTION_BASE = 'https://gateway.kinguin.net/esa/api';
// Image keys are files (encrypted). Tests may use their own folder; production always uses DATA_DIR.
const keyDir = () => (process.env.NODE_ENV !== 'production' && process.env.KINGUIN_KEY_DIR) || path.join(DATA_DIR, 'kinguin-keys');
const MAX_IMAGE_KEY_BYTES = 3 * 1024 * 1024;
const MAX_TEXT_KEY = 2000;
const MIN = 60000, HOUR = 3600000, DAY = 86400000;
const PRODUCT_REFRESH_MS = 30 * MIN;
const UNKNOWN_REVIEW_AFTER_MS = 30 * MIN;
const MAX_SUBMIT_ATTEMPTS = 3;
const PENDING = new Set(['queued', 'submitting', 'processing', 'unknown', 'needs_review']);
// Kinguin error kinds that mean no order was created (api/ErrorsCodes.md).
const NO_ORDER_KINDS = new Set(['ConstraintViolation', 'Authorization', 'InsufficientBalance', 'OrderFailed', 'Preorder', 'ProductUnavailable', 'ProductNotFound', 'OrderNotSupported', 'Http']);
const IMAGE_TYPES = { 'image/jpeg': [0xff, 0xd8, 0xff], 'image/png': [0x89, 0x50, 0x4e, 0x47], 'image/gif': [0x47, 0x49, 0x46, 0x38] };
const PLAYER_STATUS = { queued: 'Pending', submitting: 'Pending', processing: 'Pending', unknown: 'Pending', needs_review: 'Pending', delivered: 'Completed', failed: 'Failed' };

// ---------------- configuration ----------------
function config() {
  const env = process.env;
  const mode = env.KINGUIN_ENV === 'production' ? 'production' : 'sandbox';
  const override = env.NODE_ENV !== 'production' && env.KINGUIN_API_BASE ? String(env.KINGUIN_API_BASE).replace(/\/+$/, '') : '';
  return { mode, apiKey: String(env.KINGUIN_API_KEY || ''), webhookSecret: String(env.KINGUIN_WEBHOOK_SECRET || ''), base: override || (mode === 'production' ? PRODUCTION_BASE : SANDBOX_BASE) };
}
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
  if (config().mode === 'sandbox' && !require('./sandbox').on()) return 'Kinguin is in sandbox mode: test purchases run only on a site in sandbox money mode.';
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
async function call(method, pathname, { query = null, body = null, fetchImpl = globalThis.fetch, timeoutMs = 15000 } = {}) {
  const c = config();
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
        buyerCountry: loc.status === 'verified' ? loc.country : null, mode: config().mode,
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
  if (!data.length || data.length > MAX_IMAGE_KEY_BYTES) return { error: 'An image key was empty or larger than 3 MB.' };
  if (!IMAGE_TYPES[type].every((b, i) => data[i] === b)) return { error: 'An image key did not match its stated type.' };
  return { kind: 'image', mime: type, value: data.toString('base64') };
}
function keyFileKey() { return require('./security').derivedKey('kinguin-image-key-v1'); }
function writeImageKey(deliveryId, base64) {
  const k = keyFileKey();
  if (!k) throw new Error('no key');
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', k, iv);
  const data = Buffer.concat([c.update(Buffer.from(base64, 'base64')), c.final()]);
  fs.mkdirSync(keyDir(), { recursive: true });
  fs.writeFileSync(path.join(keyDir(), deliveryId + '.bin'), Buffer.concat([iv, c.getAuthTag(), data]), { flag: 'wx' });
}
function readImageKey(deliveryId) {
  const k = keyFileKey();
  if (!k || !/^gcp_[a-f0-9]{16}$/.test(deliveryId)) return null;
  try {
    const raw = fs.readFileSync(path.join(keyDir(), deliveryId + '.bin'));
    const d = crypto.createDecipheriv('aes-256-gcm', k, raw.subarray(0, 12)); d.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([d.update(raw.subarray(28)), d.final()]);
  } catch { return null; }
}
// Hands the checked key to the player (a gift card delivery) and earns the sale. Exactly once.
function deliver(db, order, keys, nowMs = Date.now()) {
  const s = gs().state(db);
  if (order.status === 'delivered' || s.deliveries.some((d) => d.kinguinOrderId === order.id)) return { ok: true, already: true };
  const key = keys[0];
  const delivery = { id: 'gcp_' + crypto.randomBytes(8).toString('hex'), orderId: order.saleId, userId: order.userId, cardId: order.cardId, kinguinOrderId: order.id, kinguinKeyId: String(key.id || '').slice(0, 40), keyKind: key.kind, keyMime: key.mime, name: order.name, brand: order.brand, priceCents: order.priceCents, createdAt: new Date(nowMs).toISOString() };
  if (key.kind === 'text') { delivery.keyEnc = gs().encryptCode(key.value); if (!delivery.keyEnc) return { error: 'The key could not be stored safely.' }; }
  else { try { writeImageKey(delivery.id, key.value); } catch (e) { return { error: 'The image key could not be stored safely.' }; } }
  const done = require('./economy').completeHeld(db, order.saleId, nowMs);
  if (done.error) return done;
  s.deliveries.push(delivery);
  const card = gs().cardById(db, order.cardId);
  if (card) card.soldCount = (card.soldCount || 0) + 1;
  order.deliveryId = delivery.id; order.deliveredAt = delivery.createdAt;
  step(order, 'delivered', 'Key delivered to the player.', nowMs);
  notify(db, order.userId, 'wallet', 'Gift card ready', order.name + ': reveal your code in My gift cards when you need it.', '/gift-cards/mine');
  return { ok: true, delivery };
}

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
      open: open(db)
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
    if (!plan.open) {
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
      // Saved before the network call: if the answer is lost, the order is looked up, never placed again.
      o.submittedPriceEurCents = live.priceEurCents; o.submittedAt = new Date(nowMs).toISOString(); o.attempts = (o.attempts || 0) + 1;
      step(o, 'submitting', 'Placing the Kinguin order at ' + eurText(live.priceEurCents) + '.', nowMs);
      saveDb(db);
      return { price: live.priceEurCents / 100, productId: o.productId, keyType: o.keyType };
    });
    if (!decision) continue;
    let r = null, err = null;
    try { r = await call('POST', '/v2/order', { ...io, body: { products: [{ productId: decision.productId, qty: 1, price: decision.price, ...(decision.keyType === 'text' ? { keyType: 'text' } : {}) }], orderExternalId: oid } }); } catch (e) { err = e; }
    await security.serialize(async () => {
      const db = loadDb(), o = state(db).orders.find((x) => x.id === oid);
      if (!o || o.status !== 'submitting') return;
      if (r && (r.status === 200 || r.status === 201) && r.json?.orderId) { applyKinguinOrder(o, r.json, nowMs); step(o, 'processing', 'Kinguin order ' + o.kinguinOrderId + ' placed.', nowMs); o.checkAfter = new Date(nowMs + MIN).toISOString(); out.submitted++; }
      else if (r && r.status >= 400 && r.status < 500 && NO_ORDER_KINDS.has(String(r.json?.kind || ''))) {
        if (r.json.kind === 'InsufficientBalance') alertOwner(db, o, 'Kinguin balance too low', 'Kinguin refused the order for lack of balance. Top up the Kinguin balance.');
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

  // Placed orders: follow them until completed, canceled or refunded.
  for (const oid of plan.processing) {
    const kid = await security.serialize(async () => state(loadDb()).orders.find((x) => x.id === oid)?.kinguinOrderId || null);
    if (!kid) continue;
    let r = null, keysRes = null;
    try { r = await call('GET', '/v1/order/' + encodeURIComponent(kid), io); } catch {}
    const st = r && r.status === 200 ? String(r.json?.status || '') : '';
    if (st === 'completed') { try { keysRes = await call('GET', '/v2/order/' + encodeURIComponent(kid) + '/keys', { ...io, query: { page: 1, limit: 100 } }); } catch {} }
    await security.serialize(async () => {
      const db = loadDb(), o = state(db).orders.find((x) => x.id === oid);
      if (!o || o.status !== 'processing') return;
      if (r && r.status === 200) applyKinguinOrder(o, r.json, nowMs);
      const age = nowMs - Date.parse(o.submittedAt || o.createdAt);
      const later = (ms) => { o.checkAfter = new Date(nowMs + ms).toISOString(); };
      if (st === 'canceled' || st === 'refunded') { failAndRelease(db, o, 'Kinguin ' + st + ' the order before delivering a key.', nowMs); out.failed++; }
      else if (st === 'completed') {
        const list = keysRes && keysRes.status === 200 && Array.isArray(keysRes.json) ? keysRes.json.filter((k) => !k.productId || k.productId === o.productId) : null;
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
    let r = null; try { r = await call('POST', '/v2/order/' + encodeURIComponent(kid) + '/keys/return', io); } catch {}
    await security.serialize(async () => {
      const db = loadDb(), o = state(db).orders.find((x) => x.id === oid);
      if (!o || o.returnRequest?.status !== 'sending') return;
      const rr = o.returnRequest;
      rr.answeredAt = new Date(nowMs).toISOString();
      if (r && r.status === 200 && Array.isArray(r.json)) { rr.status = 'answered'; rr.keys = r.json.slice(0, 10).map((k) => ({ id: String(k.id || '').slice(0, 40), status: String(k.status || '').slice(0, 20) })); }
      else if (r) { rr.status = 'refused'; rr.error = errorText(r); }
      else { rr.status = 'unknown'; rr.error = 'No answer from Kinguin. Do not send again: check the Kinguin dashboard.'; }
      audit(db, { actorUserId: rr.byUserId || null, action: 'kinguin_return_answer', targetType: 'kinguin_order', targetId: o.id, after: { status: rr.status, keys: rr.keys || null, error: rr.error || null } });
      saveDb(db);
    });
  }
  return out;
}
function applyKinguinOrder(o, k, nowMs) {
  o.kinguinOrderId = String(k.orderId || o.kinguinOrderId || '').slice(0, 40);
  o.kinguinStatus = String(k.status || '').slice(0, 20);
  const paid = eurCents(k.paymentPrice ?? k.totalPrice);
  if (paid !== null) { o.eurPaidCents = paid; o.costUsdCents = fx.eurToUsdCents(paid, o.rateMicros); }
  o.kinguinCheckedAt = new Date(nowMs).toISOString();
}
// Keys that failed the checks are kept encrypted on the order for the owner to look at.
function storeRawKeys(o, list) {
  o.rawKeys = list.slice(0, 5).map((k) => ({ id: String(k.id || '').slice(0, 40), type: String(k.type || '').slice(0, 30), enc: typeof k.serial === 'string' && k.serial.length <= 8 * 1024 * 1024 ? gs().encryptCode(k.serial) : null }));
}

// ---------------- webhooks (inside a request: record only) ----------------
// Returns the HTTP status to answer with.
function webhook(db, headers, rawBody, nowMs = Date.now()) {
  const c = config();
  const given = String(headers['x-event-secret'] || '');
  if (!webhookConfigured() || !given || given.length !== c.webhookSecret.length || !crypto.timingSafeEqual(Buffer.from(given), Buffer.from(c.webhookSecret))) return { status: 401 };
  const name = String(headers['x-event-name'] || '');
  let body = null; try { body = JSON.parse(String(rawBody || '')); } catch {}
  if (!body || typeof body !== 'object' || !['product.update', 'order.status'].includes(name)) return { status: 400 };
  const s = state(db);
  const updatedAt = String(body.updatedAt || '').slice(0, 40);
  const key = name + ':' + String(body.orderId || body.productId || '').slice(0, 40) + ':' + String(body.status || '').slice(0, 20) + ':' + updatedAt;
  if (s.webhookEvents.some((e) => e.key === key)) return { status: 204, duplicate: true };
  s.webhookEvents.push({ key, name, at: new Date(nowMs).toISOString() });
  if (s.webhookEvents.length > 500) s.webhookEvents.splice(0, s.webhookEvents.length - 500);
  const newer = (prev) => !prev || !updatedAt || updatedAt >= prev;
  if (name === 'order.status') {
    const o = s.orders.find((x) => x.id === String(body.orderExternalId || '') || (x.kinguinOrderId && x.kinguinOrderId === String(body.orderId || '')));
    if (o && newer(o.webhookUpdatedAt)) {
      o.webhookStatus = String(body.status || '').slice(0, 20); o.webhookUpdatedAt = updatedAt;
      if (['processing', 'unknown'].includes(o.status)) o.checkAfter = new Date(nowMs).toISOString();
    }
  } else {
    for (const card of gs().state(db).cards.filter((x) => isKinguinCard(x) && x.kinguin.productId === String(body.productId || ''))) {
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
function orderAction(db, actor, orderId, action, reason, nowMs = Date.now()) {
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
    failAndRelease(db, o, 'Returned by the owner: ' + why, nowMs, actor.id);
    audit(db, { actorUserId: actor.id, action: 'kinguin_order_released', targetType: 'kinguin_order', targetId: o.id, reason: why });
    return { ok: true, message: 'The player\'s ' + money(o.priceCents) + ' were returned.' };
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

// ---------------- what players see ----------------
// The player's Kinguin orders that are not delivered yet (delivered ones are gift card deliveries).
function openOrdersFor(db, userId) {
  return state(db).orders.filter((o) => o.userId === userId && o.status !== 'delivered').slice().reverse().slice(0, 20).map((o) => ({ id: o.id, cardId: o.cardId, name: o.name, brand: o.brand, priceCents: o.priceCents, createdAt: o.createdAt, status: PLAYER_STATUS[o.status] || 'Pending', releasedAt: o.releasedAt || null }));
}

module.exports = { SANDBOX_BASE, PRODUCTION_BASE, PLAYER_STATUS, config, configured, webhookConfigured, settings, state, closedReason, open, eurCents, eurText, call, errorText, normalizeProduct, isKinguinCard, stockOf, minimumPriceCents, priceProblem, buy, checkKey, readImageKey, deliver, sync, webhook, setSettings, addCard, updateCard, orderAction, openOrdersFor };
