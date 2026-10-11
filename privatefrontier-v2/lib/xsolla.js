// Xsolla adapter (Token packages and paid gift cards).
//
// Built from Xsolla's official documentation (developers.xsolla.com, read October 2026: Catalog
// API "Create payment token for purchase", the combined webhooks "Successful payment for order"
// and "Order cancellation (with payment and transaction details)", Pay Station API refunds and
// reports) and Xsolla's official SDK (github.com/xsolla/xsolla-sdk-php, WebhookAuthenticator).
//
// Server-side environment variables only (never in the repository, never sent to a browser):
//   XSOLLA_PROJECT_ID      project id (TokenBlox: 317537)
//   XSOLLA_API_KEY         API key. Checkout needs a key valid for the project; refunds,
//                          transaction checks and payout reports have no project id in their
//                          path, so Xsolla requires a key valid for ALL company projects
//                          (Company settings → API keys).
//   XSOLLA_WEBHOOK_SECRET  Project → Webhooks secret key
//   XSOLLA_MERCHANT_ID     Company settings → Company (refunds, transaction checks, payouts)
// Optional:
//   XSOLLA_SANDBOX=1       sandbox checkout and test payments only; ignored in production
//   XSOLLA_SKU_PREFIX      catalog SKU for a package is <prefix><package id> (default tokenblox_)
//   XSOLLA_IP_CHECK=1      also require Xsolla's webhook addresses (needs TRUST_PROXY)
//   XSOLLA_STORE_BASE / XSOLLA_API_BASE   API hosts (tests point them at a stand-in)
// Webhook URL: <PUBLIC_URL>/api/payments/webhook/xsolla
//
// Checkout. Xsolla's documented server-side purchase is the Catalog API token
// (POST https://store.xsolla.com/api/v3/project/<project>/admin/payment/token, Basic
// project_id:api_key) for catalog items. Each Token package is an Xsolla item whose price must
// equal the package price; the token carries settings.external_id = our order id, and the
// Xsolla order id it returns is kept to match the webhooks.
//
// Webhooks. Every webhook needs "Authorization: Signature <sha1(raw body + secret)>". Projects
// registered after 22 January 2025 receive combined webhooks: order_paid / order_canceled with
// the payment inside `billing` (billing.notification_type payment / refund). Older projects
// receive separate payment / refund webhooks (and order_paid / order_canceled without
// `billing`, which only repeat the item side). Both formats are turned into the same event, keyed
// by Xsolla's transaction id (xsolla:<transaction>:payment / :refund), so one transaction is
// credited once and reversed once whichever format, retry or mix of both arrives.
//
// Settlement. Paid orders stay clearing money. They become settled only after the background
// job has (1) found the owner's payout reference with status paid in Xsolla's payout report and
// (2) re-checked every order's transaction with Xsolla (status done, our project, our user, a USD
// payout amount). The fee is what Xsolla really kept (total − payout). Nothing typed by hand is
// counted as settled money.
const crypto = require('crypto');

const XSOLLA_SUBNETS = ['185.30.20.0/24', '185.30.21.0/24', '185.30.22.0/24', '185.30.23.0/24', '34.102.38.178/32', '34.94.43.207/32', '35.236.73.234/32', '34.94.69.44/32', '34.102.22.197/32'];
// refund_details.code. 2 is a chargeback; 4 is an anti-fraud (potential fraud) cancellation.
const REFUND_CODES = { 1: 'cancelled by the user or game', 2: 'chargeback', 3: 'integration error', 4: 'potential fraud', 5: 'test payment', 6: 'expired invoice', 7: 'payment system fraud notice' };

function config() {
  const env = process.env;
  return {
    projectId: String(env.XSOLLA_PROJECT_ID || '').trim(),
    merchantId: String(env.XSOLLA_MERCHANT_ID || '').trim(),
    apiKey: String(env.XSOLLA_API_KEY || ''),
    secret: String(env.XSOLLA_WEBHOOK_SECRET || ''),
    sandbox: env.XSOLLA_SANDBOX === '1' && env.NODE_ENV !== 'production',
    ipCheck: env.XSOLLA_IP_CHECK === '1',
    skuPrefix: String(env.XSOLLA_SKU_PREFIX || 'tokenblox_'),
    storeBase: String(env.XSOLLA_STORE_BASE || 'https://store.xsolla.com/api').replace(/\/+$/, ''),
    apiBase: String(env.XSOLLA_API_BASE || 'https://api.xsolla.com/merchant/v2').replace(/\/+$/, ''),
    publicUrl: String(env.PUBLIC_URL || env.PRIVATEFRONTIER_URL || '').replace(/\/+$/, '')
  };
}
function webhooksConfigured() { const c = config(); return /^\d+$/.test(c.projectId) && c.secret.length >= 8; }
function configured() { const c = config(); return webhooksConfigured() && c.apiKey.length >= 8; }
function merchantConfigured() { return configured() && /^\d+$/.test(config().merchantId); }
function payStationUrl(token) { return (config().sandbox ? 'https://sandbox-secure.xsolla.com' : 'https://secure.xsolla.com') + '/paystation4/?token=' + encodeURIComponent(token); }
// The SKU of a package's item in Xsolla's catalog: set per package in Admin → Finance → Token
// packages, or <XSOLLA_SKU_PREFIX><package id>. Stored on the order when it is created.
function skuForPackage(pkg) { return pkg ? (pkg.xsollaSku || config().skuPrefix + pkg.id) : null; }
function skuFor(order) { return order.xsollaSku || (order.packageId ? config().skuPrefix + order.packageId : null); }

// Xsolla's token call needs the buyer's country or public IPv4 address ("pass either the
// user.country.value parameter or the X-User-Ip header"); without it Pay Station cannot pick a
// currency or payment methods. In order: the player's country of residence, the country from
// our verified Cloudflare edge, the player's public IPv4, XSOLLA_DEFAULT_COUNTRY, and in the
// sandbox only, US. Private, Railway-internal (100.64/10) and IPv6 addresses are never sent.
function buyerLocation(user, req = null) {
  const countries = require('./countries'), security = require('./security');
  const res = countries.residence(user);
  if (res) return { country: res, source: 'residence' };
  const net = req ? countries.networkCountry(req) : null;
  if (net) return { country: net, source: 'edge' };
  const ip = req ? String(security.clientIp(req) || '').replace(/^::ffff:/, '') : '';
  if (ipToInt(ip) !== null && !security.isPrivateAddress(ip)) return { ip, source: 'ip' };
  const def = String(process.env.XSOLLA_DEFAULT_COUNTRY || '').trim().toUpperCase();
  if (countries.NAME.has(def)) return { country: def, source: 'default', allowModify: true };
  if (config().sandbox) return { country: 'US', source: 'sandbox default', allowModify: true };
  return { error: 'Set your country of residence in Settings first, so the payment page can show the right payment methods.' };
}

// The catalog item behind an order, read from Xsolla (Catalog API admin "Get virtual item" and
// "Get virtual currency package", Basic project_id:api_key). Answers why checkout would fail
// before asking for a token: no such SKU, disabled, or no enabled USD price equal to ours.
async function catalogCheck(sku, priceCents, opts = {}) {
  const c = config();
  const base = c.storeBase + '/v2/project/' + encodeURIComponent(c.projectId) + '/admin/items/';
  let item = null, kind = null, status = null;
  for (const [k, path] of [['virtual item', 'virtual_items/sku/'], ['virtual currency package', 'virtual_currency/package/sku/']]) {
    let r; try { r = await call('GET', base + path + encodeURIComponent(sku), null, c.projectId, opts); } catch (e) { return { ok: false, problem: 'Xsolla did not answer: ' + e.message }; }
    status = r.status;
    if (r.status === 200 && r.json) { item = r.json; kind = k; break; }
    if (r.status === 401 || r.status === 403) return { ok: false, problem: 'Xsolla refused the API key for project ' + c.projectId + ' (' + r.status + '): ' + errText(r) };
  }
  if (!item) return { ok: false, problem: 'Xsolla has no catalog item with SKU "' + sku + '" in project ' + c.projectId + ' (' + status + ').' };
  if (item.is_enabled === false) return { ok: false, kind, problem: 'The Xsolla item "' + sku + '" is disabled.' };
  const prices = Array.isArray(item.prices) ? item.prices : [];
  const usdPrices = prices.filter((p) => String(p.currency || '').toUpperCase() === 'USD' && p.is_enabled !== false && !p.country_iso);
  const want = Number(priceCents);
  if (!usdPrices.some((p) => toCents(p.amount) === want)) return { ok: false, kind, problem: 'The Xsolla item "' + sku + '" has no enabled USD price of $' + (want / 100).toFixed(2) + ' (it has ' + (prices.map((p) => p.amount + ' ' + p.currency + (p.is_enabled === false ? ' (off)' : '') + (p.country_iso ? ' for ' + p.country_iso : '')).join(', ') || 'no prices') + ').' };
  return { ok: true, kind, item: { sku: item.sku, name: item.name?.en || item.name || null, type: item.type || null } };
}
const catalogCache = new Map(); // sku → { at, result }: one lookup per 5 minutes per SKU
async function catalogCheckCached(sku, priceCents, opts) {
  const key = sku + ':' + priceCents, hit = catalogCache.get(key);
  if (hit && Date.now() - hit.at < 300000 && hit.result.ok) return hit.result;
  const result = await catalogCheck(sku, priceCents, opts);
  catalogCache.set(key, { at: Date.now(), result });
  return result;
}
// Xsolla sells catalog items at their catalog price, so only package orders without a TokenBlox
// surcharge or tax can go through it (Xsolla adds taxes itself).
function orderProblem(order) {
  if (!['tokens', 'giftcard'].includes(order.kind) || !order.packageId) return 'Xsolla sells the Token packages only.';
  if (Number(order.surchargeCents || 0) || Number(order.taxCents || 0)) return 'Xsolla adds its own taxes and fees; TokenBlox surcharges are not used with Xsolla.';
  return '';
}

// ---------------- signature and addresses ----------------
function signatureOf(raw, secret) { return crypto.createHash('sha1').update(String(raw) + secret).digest('hex'); }
function verifySignature(raw, headers) {
  const secret = config().secret;
  const m = /^Signature ([0-9a-f]{40})$/.exec(String(headers?.authorization || '').trim());
  if (!secret || !m) return false;
  return crypto.timingSafeEqual(Buffer.from(m[1]), Buffer.from(signatureOf(raw, secret)));
}
function ipToInt(ip) { const p = String(ip || '').replace(/^::ffff:/, '').split('.').map(Number); return p.length === 4 && p.every((n) => Number.isInteger(n) && n >= 0 && n < 256) ? ((p[0] << 24) >>> 0) + (p[1] << 16) + (p[2] << 8) + p[3] : null; }
function fromXsolla(ip) {
  const n = ipToInt(ip); if (n === null) return false;
  return XSOLLA_SUBNETS.some((cidr) => { const [base, bits] = cidr.split('/'); const mask = bits === '0' ? 0 : (~0 << (32 - Number(bits))) >>> 0; return (n & mask) === (ipToInt(base) & mask); });
}

// ---------------- API ----------------
async function call(method, url, body, login, { fetchImpl = globalThis.fetch, timeoutMs = 15000, headers = {} } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, { method, signal: ctrl.signal, headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: 'Basic ' + Buffer.from(login + ':' + config().apiKey).toString('base64'), ...headers }, body: body ? JSON.stringify(body) : undefined });
    const text = await res.text();
    let json = null; try { json = JSON.parse(text); } catch {}
    return { status: res.status, json, text: text.slice(0, 400) };
  } finally { clearTimeout(timer); }
}
const merchantUrl = (p) => config().apiBase + '/merchants/' + encodeURIComponent(config().merchantId) + p;
const errText = (r) => String(r.json?.errorMessage || r.json?.message || r.json?.error?.message || r.text).slice(0, 160);

// Which optional parts go into the token request. 'full' is the documented request with every
// optional field TokenBlox uses; the others leave parts out. The owner can switch profile after
// the checkout diagnostic shows which one Xsolla accepts (Admin → Finance → Xsolla).
const REQUEST_PROFILES = {
  full: { label: 'Full request (recommended)', omit: [] },
  no_custom: { label: 'Without custom_parameters', omit: ['custom_parameters'] },
  no_settings: { label: 'Without settings (currency, language, return page, external id)', omit: ['settings'] },
  minimal: { label: 'Xsolla\'s minimal example', omit: ['custom_parameters', 'settings', 'name'] }
};
// Webhooks still find the order without settings.external_id: the Xsolla order id returned with
// the token is stored on the order and matched (handleWebhook).
function tokenBody({ sku, user, loc, order = null, profile = 'full' }) {
  const c = config(), omit = new Set((REQUEST_PROFILES[profile] || REQUEST_PROFILES.full).omit);
  const body = {
    sandbox: c.sandbox,
    user: { id: { value: String(user.id) }, ...(omit.has('name') ? {} : { name: { value: String(user.username || user.id).slice(0, 60) } }), ...(loc.country ? { country: { value: loc.country, allow_modify: Boolean(loc.allowModify) } } : {}) },
    purchase: { items: [{ sku, quantity: 1 }] }
  };
  if (!omit.has('settings') && order) body.settings = { external_id: order.id, currency: order.currency || 'USD', language: 'en', return_url: c.publicUrl + '/wallet/orders/' + order.id };
  if (!omit.has('custom_parameters') && order) body.custom_parameters = { order_id: order.id, kind: order.kind };
  return body;
}
async function postToken(body, loc, opts = {}) {
  const c = config();
  const headers = loc.ip ? { 'X-User-Ip': loc.ip } : {};
  let r;
  try { r = await call('POST', c.storeBase + '/v3/project/' + encodeURIComponent(c.projectId) + '/admin/payment/token', body, c.projectId, { ...opts, headers }); }
  catch (e) { return { ok: false, status: 0, errorMessage: 'Xsolla did not answer: ' + e.message }; }
  const token = r.json && typeof r.json.token === 'string' ? r.json.token : null;
  return { ok: r.status >= 200 && r.status < 300 && Boolean(token), status: r.status, token, orderId: r.json?.order_id != null ? String(r.json.order_id) : null, errorCode: r.json?.errorCode ?? null, errorMessage: token ? '' : errText(r), transactionId: r.json?.transactionId || null };
}

// What the player is told when a checkout cannot open (shown on the order's own page): what
// TokenBlox knows (no payment confirmed for this order), never a claim about the provider's side,
// and what to do next. Xsolla's own error stays on the order for the owner (Admin → Finance → Xsolla
// check).
function playerMessage(result, orderId) {
  const d = result?.detail || {}, ref = orderId ? ' Order ' + orderId + '.' : '';
  const raw = String(d.errorMessage || '') + ' ' + String(d.errorCode || '');
  if (result?.error && !/not available right now/.test(result.error)) return result.error + ' No payment has been confirmed for this order.';
  if (d.reason && /catalog item|disabled|price/i.test(d.reason)) return 'This package cannot be bought right now. No payment has been confirmed for this order. Pick another package, or contact Support if it keeps happening.' + ref;
  if (d.status === 0) return 'The payment provider did not answer. No payment has been confirmed for this order. Try again in a minute.' + ref;
  if (d.status === 401 || d.status === 403) return 'Payments are not set up correctly on our side. No payment has been confirmed for this order. Staff can see the details; please contact Support.' + ref;
  if (/0401-2000/.test(raw)) return 'The payment provider refused to open a payment page for this purchase (Xsolla code 0401-2000). No payment has been confirmed for this order. Try again later, or contact Support with this order.' + ref;
  if (d.status === 429) return 'Too many payment attempts right now. No payment has been confirmed for this order. Wait a minute and try again.' + ref;
  return 'The payment page could not be opened. No payment has been confirmed for this order. Try again in a minute, or contact Support if it keeps happening.' + ref;
}

// Catalog API payment token for one TokenBlox order. `location` comes from buyerLocation().
// Returns { token, orderId, url } or { error, detail } (detail: Xsolla's own error, kept for
// the owner and Xsolla support).
async function createToken(order, user, { location = null, req = null, skipCatalogCheck = false, profile = 'full', ...opts } = {}) {
  const c = config();
  if (!configured()) return { error: 'Xsolla is not configured.' };
  const problem = orderProblem(order); if (problem) return { error: problem };
  const loc = location || buyerLocation(user, req);
  if (loc.error) return { error: loc.error, detail: { reason: 'no country or public IPv4 for the buyer' } };
  const sku = skuFor(order);
  if (!skipCatalogCheck) {
    const cat = await catalogCheckCached(sku, Number(order.totalCents || order.priceCents), opts);
    if (!cat.ok) return { error: 'The payment page is not available right now.', detail: { reason: cat.problem } };
  }
  const r = await postToken(tokenBody({ sku, user, loc, order, profile: REQUEST_PROFILES[profile] ? profile : 'full' }), loc, opts);
  if (!r.ok) return { error: 'The payment page is not available right now.', detail: { status: r.status, errorCode: r.errorCode, errorMessage: r.errorMessage, transactionId: r.transactionId, sku, profile, location: loc.country ? 'country ' + loc.country + ' (' + loc.source + ')' : 'IP (' + loc.source + ')', sandbox: c.sandbox } };
  return { token: r.token, orderId: r.orderId, url: payStationUrl(r.token), location: loc };
}

// Owner's checkout diagnostic (GET): asks Xsolla for a payment token in six ways for the first
// package and reports each answer, then what it means. Only unpaid orders are created at Xsolla
// (a token charges nothing). Credentials are never shown.
async function diagnose(db, user, req, opts = {}) {
  const c = config();
  const out = { sandbox: c.sandbox, projectId: c.projectId || null, configured: configured(), results: [], verdict: null };
  if (!out.configured) { out.verdict = { kind: 'config', text: 'Set XSOLLA_PROJECT_ID, XSOLLA_API_KEY and XSOLLA_WEBHOOK_SECRET on the server first.' }; return out; }
  const pkg = require('./payments').packages(db)[0];
  if (!pkg) { out.verdict = { kind: 'config', text: 'Add a Token package first (Admin → Finance → Token packages).' }; return out; }
  const sku = skuForPackage(pkg);
  out.sku = sku; out.priceCents = pkg.priceCents;
  out.catalog = await catalogCheck(sku, pkg.priceCents, opts);
  const loc = buyerLocation(user, req);
  const country = loc.country || require('./countries').residence(user) || 'US';
  const fake = { id: 'ord_diag' + crypto.randomBytes(6).toString('hex'), kind: 'tokens', currency: 'USD' };
  const variants = [
    ['minimal_country', 'Xsolla\'s minimal example, country ' + country, tokenBody({ sku, user, loc: { country }, profile: 'minimal' }), { country }],
    ...(loc.ip ? [['minimal_ip', 'Minimal example, your public IP (no country)', tokenBody({ sku, user, loc: { ip: loc.ip }, profile: 'minimal' }), { ip: loc.ip }]] : []),
    ['minimal_us', 'Minimal example, country US', tokenBody({ sku, user, loc: { country: 'US' }, profile: 'minimal' }), { country: 'US' }],
    ['full', 'TokenBlox full request', tokenBody({ sku, user, loc: { country }, order: fake, profile: 'full' }), { country }],
    ['no_custom', 'Full request without custom_parameters', tokenBody({ sku, user, loc: { country }, order: fake, profile: 'no_custom' }), { country }],
    ['no_settings', 'Full request without settings', tokenBody({ sku, user, loc: { country }, order: fake, profile: 'no_settings' }), { country }]
  ];
  for (const [key, label, body, l] of variants) {
    const r = await postToken(body, l, opts);
    out.results.push({ key, label, ok: r.ok, status: r.status, errorCode: r.errorCode, errorMessage: r.errorMessage, transactionId: r.transactionId, sentFields: Object.keys(body).concat(Object.keys(body.user || {}).map((k) => 'user.' + k)).join(', ') });
  }
  const ok = (k) => out.results.find((x) => x.key === k)?.ok;
  const anyOk = out.results.some((x) => x.ok);
  if (!out.catalog.ok) out.verdict = { kind: 'catalog', text: 'Fix the catalog item first: ' + out.catalog.problem };
  else if (ok('full')) out.verdict = { kind: 'ok', text: 'Xsolla accepts TokenBlox\'s full request: checkout works with the recommended profile.' };
  else if (anyOk) {
    const best = ok('no_custom') ? 'no_custom' : ok('no_settings') ? 'no_settings' : 'minimal';
    out.verdict = { kind: 'code', profile: best, text: 'Xsolla refuses the full request but accepts "' + REQUEST_PROFILES[best].label + '". Switch the request profile below; checkout then uses the shape Xsolla accepts.' };
  } else out.verdict = { kind: 'provider', text: 'Xsolla refuses even its own minimal documented example with valid credentials and an enabled catalog item. The cause is in the Xsolla project (Pay Station not activated for this project, or an account restriction), not in TokenBlox. Send the message below to Xsolla Support.' };
  return out;
}

// Owner's "Check Xsolla setup": configuration, the catalog item of every package, and where the
// owner's own request would be placed. Never shows a credential.
async function setupReport(db, user, req, opts = {}) {
  const c = config();
  const pkgs = require('./payments').packages(db);
  const out = { projectId: c.projectId || null, merchantIdSet: Boolean(c.merchantId), apiKeySet: Boolean(c.apiKey), secretSet: Boolean(c.secret), sandbox: c.sandbox, publicUrl: c.publicUrl || null, webhookUrl: (c.publicUrl || '<PUBLIC_URL>') + '/api/payments/webhook/xsolla', location: null, packages: [] };
  const loc = buyerLocation(user, req);
  out.location = loc.error ? { problem: loc.error } : loc.country ? { country: loc.country, source: loc.source } : { ip: 'public IPv4', source: loc.source };
  if (!configured()) return out;
  for (const p of pkgs) {
    const sku = skuForPackage(p);
    const r = await catalogCheck(sku, p.priceCents, opts);
    out.packages.push({ id: p.id, sku, priceCents: p.priceCents, ok: r.ok, kind: r.kind || null, problem: r.problem || null });
  }
  return out;
}

// Owner refund. Applied only when Xsolla's signed cancellation webhook arrives.
async function requestRefund(transactionId, description, opts) {
  const r = await call('PUT', merchantUrl('/reports/transactions/' + encodeURIComponent(transactionId) + '/refund'), { description: String(description || 'Refund').slice(0, 200) }, config().merchantId, opts);
  if (r.status >= 200 && r.status < 300) return { ok: true, message: errText(r) };
  return { error: 'Xsolla refused the refund (' + r.status + '): ' + errText(r), definite: r.status >= 400 && r.status < 500 };
}
async function transactionDetails(transactionId, opts) {
  const r = await call('GET', merchantUrl('/reports/transactions/' + encodeURIComponent(transactionId) + '/details'), null, config().merchantId, opts);
  return r.status === 200 && r.json ? r.json : null;
}
async function paidPayouts(fromIso, toIso, opts) {
  const q = new URLSearchParams({ datetime_from: fromIso, datetime_to: toIso, status: 'paid' });
  const r = await call('GET', merchantUrl('/reports/transfers?' + q), null, config().merchantId, opts);
  return r.status === 200 ? r.json : null;
}
// Xsolla does not publish the payout report's fields, so the payout is accepted only when an
// entry in the paid-payouts answer carries the owner's reference and, if it states a status,
// that status is "paid".
function payoutListed(report, ref) {
  let found = false;
  const walk = (v) => {
    if (found || !v || typeof v !== 'object') return;
    if (!Array.isArray(v)) {
      const vals = Object.values(v);
      if (vals.some((x) => (typeof x === 'string' || typeof x === 'number') && String(x) === ref) && (v.status === undefined || String(v.status).toLowerCase() === 'paid')) { found = true; return; }
    }
    for (const x of Array.isArray(v) ? v : Object.values(v)) walk(x);
  };
  walk(report);
  return found;
}

// ---------------- webhooks ----------------
const reply = (status, code = null, message = '') => ({ status, body: code ? { error: { code, message } } : null });
const toCents = (v) => { const n = Number(v); return Number.isFinite(n) ? Math.round(n * 100) : NaN; };
const usdCents = (o) => (o && String(o.currency || '').toUpperCase() === 'USD' ? toCents(o.amount) : null);

// The buyer's country as Xsolla reports it (for the margin report only; it never unlocks anything).
const countryOf = (u) => { const c = String((u?.country && typeof u.country === 'object' ? u.country.value : u?.country) || '').toUpperCase(); return /^[A-Z]{2}$/.test(c) ? c : null; };

// One shape for both formats. Returns null for messages that carry no payment.
function normalize(body) {
  const type = String(body?.notification_type || '');
  if (type === 'order_paid' || type === 'order_canceled') {
    const b = body.billing;
    // Separate model: order_paid / order_canceled without billing only repeat the item side; the
    // money moves with the payment / refund webhooks.
    if (!b || typeof b !== 'object') return { kind: 'items_only', type };
    return {
      format: 'combined', type, inner: String(b.notification_type || (type === 'order_paid' ? 'payment' : 'refund')),
      projectId: b.settings?.project_id, tx: b.transaction || {}, refund: b.refund_details || null, paymentDetails: b.payment_details || {},
      amount: { cents: toCents(body.order?.amount), currency: String(body.order?.currency || '').toUpperCase(), type: body.order?.currency_type || null },
      xsollaOrderId: body.order?.id != null ? String(body.order.id) : null, mode: body.order?.mode || null, userId: body.user?.external_id != null ? String(body.user.external_id) : null,
      customOrderId: body.custom_parameters?.order_id || null, country: countryOf(body.user)
    };
  }
  if (['payment', 'refund', 'partial_refund', 'afs_reject', 'dispute'].includes(type)) {
    const a = body.purchase?.checkout || body.purchase?.total || {};
    return {
      format: 'separate', type, inner: type, projectId: body.settings?.project_id, tx: body.transaction || {}, refund: body.refund_details || null, paymentDetails: body.payment_details || {},
      amount: { cents: toCents(a.amount), currency: String(a.currency || '').toUpperCase(), type: null }, xsollaOrderId: null, mode: null,
      userId: body.user?.id != null ? String(body.user.id) : null, customOrderId: body.custom_parameters?.order_id || null, dispute: body.dispute || null, action: body.action || null, country: countryOf(body.user)
    };
  }
  return null;
}

// Handles one webhook. Returns { status, body }: 204 when handled (or already handled), 400 with
// Xsolla's error format otherwise.
function handleWebhook(db, raw, headers, ip, nowMs = Date.now()) {
  const security = require('./security'), payments = require('./payments');
  const c = config();
  if (!webhooksConfigured()) return reply(404, 'INVALID_PARAMETER', 'Xsolla is not configured.');
  if (c.ipCheck && !fromXsolla(ip)) {
    security.logEvent(db, { type: 'payment_webhook_refused', severity: 'high', ip: ip || null, detail: 'Xsolla webhook from an address Xsolla does not use (' + String(ip || 'unknown') + ')' });
    return reply(400, 'INVALID_CLIENT_IP', 'Unknown address.');
  }
  if (!verifySignature(raw, headers)) {
    security.logEvent(db, { type: 'payment_webhook_refused', severity: 'high', ip: ip || null, detail: 'Xsolla webhook refused: bad or missing signature' });
    return reply(400, 'INVALID_SIGNATURE', 'Invalid signature.');
  }
  let body; try { body = JSON.parse(String(raw)); } catch { return reply(400, 'INVALID_PARAMETER', 'Bad JSON.'); }
  if (String(body?.notification_type) === 'user_validation') {
    if (body?.settings?.project_id != null && String(body.settings.project_id) !== c.projectId) return reply(400, 'INVALID_PARAMETER', 'Wrong project.');
    const u = (db.users || []).find((x) => x.id === String(body?.user?.id || ''));
    return u && !u.bannedAt ? reply(204) : reply(400, 'INVALID_USER', 'Unknown user.');
  }
  const n = normalize(body);
  if (!n || n.kind === 'items_only') return reply(204); // nothing to move (or not used by TokenBlox)
  if (n.projectId != null && String(n.projectId) !== c.projectId) return reply(400, 'INVALID_PARAMETER', 'Wrong project.');

  const txnId = String(n.tx.id ?? '');
  if (!/^[0-9A-Za-z_-]{1,40}$/.test(txnId)) return reply(400, 'INVALID_PARAMETER', 'Missing transaction id.');
  const ourId = String(n.tx.external_id ?? n.customOrderId ?? '');
  const order = (db.finance?.orders || []).find((o) => o.provider === 'xsolla' && (o.id === ourId || (n.xsollaOrderId && o.xsollaOrderId === n.xsollaOrderId)));
  const refuse = (why) => { security.logEvent(db, { type: 'payment_event_refused', severity: 'high', detail: 'Xsolla ' + n.type + ' (transaction ' + txnId + ')' + (order ? ' for ' + order.id : '') + ': ' + why }); return reply(400, 'INVALID_PARAMETER', why); };
  if (!order) return refuse('no matching TokenBlox order');
  // Every identifier that is present must agree.
  if (ourId && ourId !== order.id) return refuse('external id does not match the order');
  if (n.xsollaOrderId && order.xsollaOrderId && n.xsollaOrderId !== order.xsollaOrderId) return refuse('Xsolla order id does not match');
  if (n.userId && n.userId !== order.userId) return refuse('the buyer does not match the order');
  // Once paid, an order belongs to that one transaction; any other transaction is refused.
  if (order.providerTxnId && order.providerTxnId !== txnId) return refuse('the order was paid by another transaction');
  // Test or real must match this server: a test payment is never real Tokens, and the sandbox
  // never takes real money.
  const dryRun = Number(n.tx.dry_run) === 1 || n.tx.dry_run === true;
  if (n.mode && (n.mode === 'sandbox') !== dryRun) return refuse('order mode and transaction test flag disagree');
  if (dryRun && !c.sandbox) return refuse('test payments are not accepted on this server');
  if (!dryRun && c.sandbox) return refuse('this server only accepts test payments');

  const total = Number(order.totalCents || order.priceCents);
  const base = { provider: 'xsolla', orderId: order.id, txnId, feeCents: 0 };
  let ev;
  if (n.inner === 'payment') {
    if (n.amount.type && n.amount.type !== 'real') return refuse('not a real-currency payment');
    ev = { ...base, eventId: 'xsolla:' + txnId + ':payment', type: 'captured', amountCents: n.amount.cents, currency: n.amount.currency };
    // Xsolla's own numbers, kept for reconciliation (the payout amount is checked again later).
    const pd = n.paymentDetails || {};
    // VAT / sales tax: Xsolla is the merchant of record and pays them itself, so TokenBlox never
    // charges them again; they are kept here only to show where the money went.
    order.xsollaDetails = { paidCents: usdCents(pd.payment), payoutCents: usdCents(pd.payout), xsollaFeeCents: usdCents(pd.xsolla_fee), methodFeeCents: usdCents(pd.payment_method_fee), vatCents: usdCents(pd.vat), salesTaxCents: usdCents(pd.sales_tax), directWhtCents: usdCents(pd.direct_wht), repatriationCents: usdCents(pd.repatriation_commission), payoutCurrencyRate: Number.isFinite(Number(pd.payout_currency_rate)) ? Number(pd.payout_currency_rate) : null, country: n.country || null, format: n.format };
  } else if (n.inner === 'refund') {
    const code = Number(n.refund?.code);
    order.refundReason = (REFUND_CODES[code] || ('code ' + (Number.isFinite(code) ? code : '?'))) + (n.refund?.reason ? ': ' + String(n.refund.reason).slice(0, 80) : '');
    // A cancellation before TokenBlox credited anything just closes the order.
    const type = order.status === 'created' ? 'failed' : code === 2 ? 'chargeback' : 'refunded';
    ev = { ...base, eventId: 'xsolla:' + txnId + ':refund', type, amountCents: total, currency: order.currency || 'USD' };
  } else if (n.inner === 'afs_reject') {
    if (order.status !== 'created') return flagForOwner(db, order, txnId, 'Xsolla anti-fraud rejected a transaction for an order that is already ' + order.status);
    ev = { ...base, eventId: 'xsolla:' + txnId + ':afs_reject', type: 'failed', amountCents: total, currency: order.currency || 'USD' };
  } else if (n.inner === 'partial_refund') {
    return flagForOwner(db, order, txnId, 'Xsolla sent a partial refund; the order needs the owner review');
  } else if (n.inner === 'dispute') {
    const status = String(n.dispute?.status || n.action || '').toLowerCase();
    if (/won/.test(status)) ev = { ...base, eventId: 'xsolla:' + txnId + ':dispute_won', type: 'dispute_won' };
    else if (/lost|closed/.test(status)) return reply(204); // a lost dispute arrives as a refund with code 2
    else ev = { ...base, eventId: 'xsolla:' + txnId + ':dispute:' + (status || 'opened').slice(0, 20), type: 'dispute_opened' };
  } else return reply(204);
  const r = payments.applyVerified(db, 'xsolla', ev, nowMs);
  // Xsolla's reported payout gives the margin early; the verified settlement replaces it later.
  if (r.applied && ev.type === 'captured' && Number.isSafeInteger(order.xsollaDetails?.payoutCents) && !order.settledAt) require('./economy').recordOrderMargin(db, order, { settlementCents: order.xsollaDetails.payoutCents, source: 'xsolla_reported' });
  if (r.refused) return reply(400, 'INVALID_PARAMETER', 'Refused before.');
  if (r.duplicate || r.applied) return reply(204);
  return refuse(String(r.error || 'refused').slice(0, 120));
}
function flagForOwner(db, order, txnId, why) {
  require('./payments').hold(db, order.userId, why + ' (' + order.id + ')', order.id, 'review');
  require('./security').logEvent(db, { type: 'finance_payment_review', severity: 'high', userId: order.userId, detail: why + ' (' + order.id + ', transaction ' + txnId + ')' });
  return reply(204);
}

// ---------------- settlement (verified payouts only) ----------------
function settlements(db) { const f = require('./financeAdmin').ensure(db); if (!Array.isArray(f.xsollaSettlements)) f.xsollaSettlements = []; return f.xsollaSettlements; }
// Owner asks TokenBlox to verify a payout. Nothing is settled here; the background job checks
// the payout and every transaction with Xsolla first.
function requestSettlement(db, owner, { payoutRef, fromIso, toIso }) {
  if (!require('./roles').isOwner(owner)) return { error: 'Only the owner can reconcile Xsolla payouts.' };
  if (!merchantConfigured()) return { error: 'Set XSOLLA_MERCHANT_ID and a company-wide XSOLLA_API_KEY first.' };
  const ref = String(payoutRef || '').trim().slice(0, 120);
  if (ref.length < 3) return { error: 'Enter the payout reference from Xsolla\'s payout report.' };
  const dayStart = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? Date.parse(v + 'T00:00:00Z') : Date.parse(String(v || ''));
  const from = dayStart(fromIso), to0 = dayStart(toIso);
  const to = /^\d{4}-\d{2}-\d{2}$/.test(String(toIso || '')) ? to0 + 86400000 - 1 : to0;
  if (!Number.isFinite(from) || !Number.isFinite(to) || from > to || to > Date.now() + 86400000) return { error: 'Choose the payout period (from, to).' };
  const list = settlements(db);
  if (list.some((s) => s.ref === ref && ['queued', 'checking', 'done'].includes(s.status))) return { error: 'That payout is already being reconciled or done.' };
  const s = { id: require('./store').id('xst'), ref, from: new Date(from).toISOString(), to: new Date(to).toISOString(), status: 'queued', byUserId: owner.id, createdAt: new Date().toISOString(), settled: 0, skipped: [] };
  list.push(s);
  require('./store').audit(db, { actorUserId: owner.id, action: 'xsolla_payout_reconcile_requested', targetType: 'provider', targetId: 'xsolla', after: { ref, from: s.from, to: s.to } });
  return { settlement: s };
}

// Which captured orders a payout reconciliation checks: those captured within its period, plus
// orders captured BEFORE it whose dispute TokenBlox won by the end of the period. Such an order
// was disputed (so skipped) when its own period was reconciled, and Xsolla pays its money out
// later. Each is still verified with Xsolla's transaction check (status done) like any other;
// no other order is looked at outside the period.
function capturedAt(o) { return Date.parse(o.history?.find((h) => h.status === 'captured')?.at || o.createdAt); }
function capturedIn(o, s) { const at = capturedAt(o); return at >= Date.parse(s.from) && at <= Date.parse(s.to); }
// When the order's last dispute was won: recorded since this change (disputeWonAt); older
// orders show it in their history as the return from "disputed" to "captured".
function disputeWonAt(o) {
  if (o.disputeWonAt) return Date.parse(o.disputeWonAt);
  const h = o.history || [];
  for (let i = h.length - 1; i > 0; i--) if (h[i].status === 'captured' && h[i - 1].status === 'disputed') return Date.parse(h[i].at);
  return NaN;
}
function inPayout(o, s) {
  if (capturedIn(o, s)) return true;
  const won = disputeWonAt(o);
  return capturedAt(o) < Date.parse(s.from) && Number.isFinite(won) && won <= Date.parse(s.to);
}

// Background job (payout tick): sends queued owner refunds once, and reconciles queued payouts.
// Network calls happen outside the one-at-a-time request queue; changes inside it.
async function sync(loadDb, saveDb, opts = {}) {
  if (!merchantConfigured()) return { sent: 0, settled: 0 };
  const security = require('./security');
  const nowMs = opts.nowMs || Date.now();
  const todo = await security.serialize(async () => {
    const db = loadDb();
    // A refund left "sending" by a crash becomes "unknown" (never sent again).
    const stuck = require('./payments').markStuckRefunds(db, 'xsolla', 'Xsolla', nowMs);
    const refunds = (db.finance?.orders || []).filter((o) => o.provider === 'xsolla' && o.refundRequest?.status === 'queued' && o.providerTxnId);
    for (const o of refunds) { o.refundRequest.status = 'sending'; o.refundRequest.sentAt = new Date(nowMs).toISOString(); }
    const s = settlements(db).find((x) => x.status === 'queued') || null;
    let orders = [];
    if (s) {
      s.status = 'checking';
      orders = (db.finance?.orders || []).filter((o) => o.provider === 'xsolla' && o.status === 'captured' && o.providerTxnId).filter((o) => inPayout(o, s)).map((o) => ({ id: o.id, txid: o.providerTxnId, userId: o.userId, total: Number(o.totalCents || o.priceCents), late: !capturedIn(o, s) }));
    }
    if (refunds.length || s || stuck) saveDb(db);
    return { refunds: refunds.map((o) => [o.id, o.providerTxnId, o.refundRequest.reason]), settlement: s ? { id: s.id, ref: s.ref, from: s.from, to: s.to } : null, orders };
  });
  const refundAnswers = [];
  for (const [oid, txid, reason] of todo.refunds) { let r; try { r = await requestRefund(txid, reason, opts); } catch (e) { r = { error: e.message, definite: false }; } refundAnswers.push([oid, r]); }
  let payoutOk = false; const checks = [];
  if (todo.settlement) {
    try { payoutOk = payoutListed(await paidPayouts(todo.settlement.from, todo.settlement.to, opts), todo.settlement.ref); } catch { payoutOk = false; }
    if (payoutOk) for (const o of todo.orders) { let d = null; try { d = await transactionDetails(o.txid, opts); } catch {} checks.push([o, d]); }
  }
  return security.serialize(async () => {
    const db = loadDb(), payments = require('./payments');
    for (const [oid, r] of refundAnswers) {
      const o = (db.finance?.orders || []).find((x) => x.id === oid);
      if (!o?.refundRequest || o.refundRequest.status !== 'sending') continue;
      if (r.ok) { o.refundRequest.status = 'sent'; o.refundRequest.note = r.message || null; }
      else { o.refundRequest.status = r.definite ? 'refused' : 'unknown'; o.refundRequest.error = String(r.error || '').slice(0, 200); security.logEvent(db, { type: 'finance_refund_problem', severity: 'high', detail: 'Xsolla refund for ' + oid + ': ' + o.refundRequest.error }); }
    }
    let settled = 0;
    const s = todo.settlement && settlements(db).find((x) => x.id === todo.settlement.id);
    if (s && s.status === 'checking') {
      if (!payoutOk) {
        s.status = 'refused'; s.reason = 'Xsolla\'s payout report has no paid payout with this reference for this period.';
        security.logEvent(db, { type: 'finance_payout_unverified', severity: 'high', detail: 'Xsolla payout ' + s.ref + ' could not be verified; nothing was counted as settled.' });
      } else {
        const c = config();
        for (const [o, d] of checks) {
          const order = (db.finance?.orders || []).find((x) => x.id === o.id);
          const td = d?.transaction_details || {}, fd = d?.finance_details || {};
          const why = !d ? 'Xsolla did not return the transaction'
            : String(td.status) !== 'done' ? 'Xsolla status is ' + String(td.status || 'unknown')
            : String(td.project ?? '') !== c.projectId ? 'another project'
            : td.user_id != null && String(td.user_id) !== o.userId ? 'another user'
            : usdCents(fd.payout) == null ? 'no USD payout amount'
            : '';
          if (why || !order || order.status !== 'captured') { s.skipped.push({ orderId: o.id, why: why || 'order changed' }); continue; }
          const payout = usdCents(fd.payout);
          const fee = Math.max(0, Math.min(o.total - 1, o.total - payout));
          const r = payments.applyVerified(db, 'xsolla', { provider: 'xsolla', eventId: 'xsolla:' + o.txid + ':settled', type: 'settled', orderId: o.id, txnId: o.txid, amountCents: o.total, currency: order.currency || 'USD', feeCents: fee });
          if (r.applied) { settled++; order.settlementRef = s.ref; if (o.late) order.settledAfterDispute = true; }
        }
        payments.clearDue(db);
        s.status = 'done'; s.settled = settled; s.doneAt = new Date().toISOString();
        require('./store').audit(db, { action: 'xsolla_payout_reconciled', targetType: 'provider', targetId: 'xsolla', after: { ref: s.ref, settled, skipped: s.skipped.length } });
      }
    }
    saveDb(db);
    return { sent: refundAnswers.filter(([, r]) => r.ok).length, settled };
  });
}

module.exports = { inPayout, playerMessage, REQUEST_PROFILES, tokenBody, diagnose, XSOLLA_SUBNETS, REFUND_CODES, config, configured, webhooksConfigured, merchantConfigured, payStationUrl, skuFor, skuForPackage, buyerLocation, catalogCheck, setupReport, orderProblem, signatureOf, verifySignature, fromXsolla, createToken, requestRefund, transactionDetails, paidPayouts, payoutListed, normalize, handleWebhook, settlements, requestSettlement, sync };
