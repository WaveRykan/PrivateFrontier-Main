// Plisio (plisio.net) crypto payments: BTC and USDT on Ethereum (ERC-20).
//
// Built from Plisio's API documentation (plisio.net/documentation, read October 2026):
// "Create an invoice" (GET /invoices/new), "Manage invoice updates and cash-in" (the status
// callback and its verify_hash), "Transaction details" (GET /operations/<id>) and "Supported
// cryptocurrencies" (IDs BTC and USDT = Tether ERC-20). Every API call is a GET with the secret
// key as `api_key`; it is only ever sent from the server.
//
// Switched off until the owner sets, in the server environment (never in code or GitHub):
//   PLISIO_SECRET_KEY   the shop's secret key (Plisio → API → API settings)
//   PLISIO_PUBLIC       "1" makes Plisio a live payment provider for players (owner decision,
//                       October 2026: public launch). Players still buy only while Token sales
//                       are switched on in Admin → Finance (owner, two-step code, every Token
//                       sales condition met) and their country allows it; nothing else opens it.
//   PLISIO_OWNER_TEST   "1" keeps the owner-only live test: the owner (alone) can pay with
//                       Plisio while Token sales are closed (ownerBypass). Optional.
//   PUBLIC_URL          https://tokenblox.site (already used by the other providers)
// Optional: PLISIO_API_BASE (default https://api.plisio.net/api/v1), PLISIO_EXPIRE_MIN
// (invoice lifetime, default 60), PLISIO_CALLBACK_IPS (comma list; when set, callbacks from
// other addresses are refused. Plisio does not publish its addresses).
//
// How a payment is trusted. Plisio's callback is signed (verify_hash, HMAC-SHA1 with the secret
// key over the JSON body without verify_hash, exactly as in Plisio's Node example), but it is
// still only a hint: it is checked and recorded, never credited from. The payout job (sync,
// never a POST handler) asks Plisio's authenticated API for the invoice's status and credits
// the order once, and only when all of these hold:
//   - the invoice is the one TokenBlox created for this order (txn_id stored at creation),
//   - Plisio's API says completed (or mismatch = overpaid),
//   - a verified callback for that invoice names this order, USD, the order's exact total and
//     the coin the buyer chose, and shows a received amount at least the invoice total.
// Plisio's "Underpayment allowed %" setting can mark an underpaid invoice completed; the
// received-amount check above refuses that, so a partial payment never buys Tokens. An invoice
// that ends underpaid shows as "expired" with the amount received: no Tokens, and the owner is
// told to return the money in Plisio. Only the chosen coin is offered (allowed_psys_cids), so
// the buyer cannot switch currency (a switch would make a new invoice id, which is never
// credited automatically).
// Tokens are credited through payments.applyVerified (event id plisio:<txn>:paid), so a
// repeated callback, a replay or a second job run can never credit twice. Coming back to the
// website (Success URL) proves nothing and credits nothing.
//
// Not connected on purpose: Plisio withdrawals and mass withdrawals (never called), refunds
// (done by hand in Plisio; the order is then recorded by the owner), white-label checkout.
const crypto = require('crypto');

const COINS = [
  { id: 'BTC', psys: 'BTC', label: 'Bitcoin (BTC)', symbol: '₿', network: 'Bitcoin network' },
  { id: 'USDT', psys: 'USDT', label: 'Tether (USDT)', symbol: '₮', network: 'Ethereum network (ERC-20)' }
];
const PAID = ['completed', 'mismatch'];
const FAILED = ['expired', 'cancelled', 'error', 'cancelled duplicate'];
const WAITING = ['new', 'pending', 'pending internal'];
const POLL_MS = 2 * 60000;

const on = (v) => /^(1|true|yes)$/i.test(String(v || '').trim());
function config() {
  const env = process.env;
  const expire = Math.round(Number(env.PLISIO_EXPIRE_MIN || 60));
  return {
    secretKey: String(env.PLISIO_SECRET_KEY || ''),
    // The key travels in the query, so production only ever talks to Plisio's own https host.
    apiBase: (env.NODE_ENV === 'production' && !/^https:\/\/api\.plisio\.net\//.test(String(env.PLISIO_API_BASE || '') + '/') ? '' : String(env.PLISIO_API_BASE || '')).replace(/\/+$/, '') || 'https://api.plisio.net/api/v1',
    ownerTest: on(env.PLISIO_OWNER_TEST),
    public: on(env.PLISIO_PUBLIC),
    expireMin: Number.isFinite(expire) ? Math.min(1440, Math.max(10, expire)) : 60,
    publicUrl: String(env.PUBLIC_URL || env.PRIVATEFRONTIER_URL || '').replace(/\/+$/, ''),
    callbackIps: String(env.PLISIO_CALLBACK_IPS || '').split(',').map((s) => s.trim()).filter(Boolean)
  };
}
// Credentials and an address Plisio can call back. Production needs https.
function configured() {
  const c = config();
  const urlOk = process.env.NODE_ENV === 'production' ? /^https:\/\//.test(c.publicUrl) : /^https?:\/\//.test(c.publicUrl);
  return c.secretKey.length >= 16 && urlOk;
}
// Plisio is on for players (PLISIO_PUBLIC) or for the owner's live test (PLISIO_OWNER_TEST).
function enabled() { const c = config(); return configured() && (c.public || c.ownerTest); }
// A live provider for the launch checklists (Token sales, real money): only in public mode.
function live() { return configured() && config().public; }
const paused = (db) => { try { return Boolean(require('./financeAdmin').settings(db).emergencyPause); } catch { return true; } };
// Who may pay with Plisio. Tokens: every player in public mode (Token sales, countries and the
// payment hold are checked as for any provider), else the owner alone in the live test. A
// business deposit (kind 'capital'): the owner alone. Never while money is paused.
function allowedFor(db, user, kind = 'tokens') {
  if (!user || !enabled() || paused(db)) return false;
  const owner = require('./roles').isOwner(user);
  if (kind === 'capital') return owner;
  // Other kinds (gift cards, products) get the same answer as Tokens here; createOrder then
  // explains that crypto pays for Token packages only.
  return config().public || owner;
}
// The owner's live test may buy Tokens with Plisio while Token sales are closed to players.
function ownerBypass(db, user) {
  return Boolean(user) && configured() && config().ownerTest && !paused(db) && !require('./financeAdmin').windDownOn(db) && require('./roles').isOwner(user);
}
function coin(idOrPsys) { return COINS.find((c) => c.id === String(idOrPsys || '').toUpperCase()) || null; }

const usdText = (cents) => (Number(cents) / 100).toFixed(2);
const toCents = (v) => { const s = String(v ?? '').trim(); if (!/^\d+(\.\d+)?$/.test(s)) return NaN; return Math.round(Number(s) * 100); };
// Exact comparison of crypto amounts given as decimal strings (no floating point).
function units(v) {
  const s = String(v ?? '').trim();
  if (!/^\d+(\.\d+)?$/.test(s)) return null;
  const [i, f = ''] = s.split('.');
  return BigInt(i + (f + '0'.repeat(18)).slice(0, 18));
}
// The decimal text of an amount in those units (the reverse of units(), no trailing zeros).
function unitsText(u) {
  const s = u.toString().padStart(19, '0'), f = s.slice(-18).replace(/0+$/, '');
  return s.slice(0, -18) + (f ? '.' + f : '');
}

// ---------------- money owed back to payers ----------------
// Coin that Plisio reported received for an order but that TokenBlox did not use for it: more than
// the invoice, a short or late payment, a second payment, a payment to another invoice of the
// order. It is never credited: it is kept on the order (order.plisio.owedBack) as owed back to the
// payer until the owner records that it was returned by hand in Plisio. Open amounts are left out
// of Plisio's balance in the settlement check, so they can never hide money that left Plisio.
// status: open | returned (owner, with the transaction) | applied (the order was later credited
// through the normal check, which used this money).
const FINAL = [...PAID, ...FAILED];
const OWED_KINDS = { overpaid: 'paid more than the invoice', partial: 'the invoice ended with only part paid', late: 'paid after the order had ended', extra: 'paid again after the order was paid', other_invoice: 'paid to another Plisio invoice for this order', review: 'paid, but it could not be confirmed for the order' };
function owedOf(order) { return Array.isArray(order?.plisio?.owedBack) ? order.plisio.owedBack : []; }
// Records what `amount` (Plisio's received amount for invoice txnId, a total) shows beyond `used`
// and beyond what is already recorded for that invoice (open or returned). Once per amount: a
// repeated or lower figure records nothing. Returns the new entry or null.
function recordOwed(db, order, { txnId, coin: c, amount, used = 0n, kind, nowMs = Date.now() }) {
  const got = units(amount);
  if (got === null || !order.plisio || !txnId) return null;
  const list = owedOf(order);
  const known = list.filter((x) => x.txnId === txnId && x.status !== 'applied').reduce((s, x) => s + (units(x.amount) ?? 0n), 0n);
  const more = got - used - known;
  if (more <= 0n) return null;
  const entry = { id: require('./store').id('owe'), txnId: String(txnId), coin: String(c || order.cryptoCoin || '').toUpperCase().slice(0, 20), amount: unitsText(more), kind, status: 'open', recordedAt: new Date(nowMs).toISOString() };
  order.plisio.owedBack = [...list, entry];
  require('./store').audit(db, { action: 'finance_plisio_owed_recorded', targetType: 'order', targetId: order.id, after: { owedId: entry.id, txnId: entry.txnId, coin: entry.coin, amount: entry.amount, kind } });
  // The payer is told once per amount, so money owed back is never silent (the order page says how it is returned).
  require('./store').notify(db, order.userId, 'wallet', 'Crypto payment not added', entry.amount + ' ' + entry.coin + ' that Plisio received for order ' + order.id + ' was not added as Tokens. It is owed back to you and returned by hand: open the order to see how.', '/wallet/orders/' + order.id);
  return entry;
}
// Coin still owed back to payers (open), for one coin: in Plisio's balance, not TokenBlox's money.
function owedCoin(db, c) {
  let sum = 0n;
  for (const o of db.finance?.orders || []) if (o.provider === 'plisio') for (const x of owedOf(o)) if (x.status === 'open' && x.coin === c) sum += units(x.amount) ?? 0n;
  return sum;
}
// The verified notice with the most received for an invoice (Plisio's amount is a running total).
function mostReceived(db, txnId, statuses = null) {
  let best = null;
  for (const x of notices(db)) if (x.provider === 'plisio' && x.txid === txnId && (!statuses || statuses.includes(x.status)) && (units(x.amount) ?? -1n) > (units(best?.amount) ?? -1n)) best = x;
  return best;
}

async function call(pathname, params, { fetchImpl = globalThis.fetch, timeoutMs = 15000 } = {}) {
  const c = config();
  const q = new URLSearchParams({ ...params, api_key: c.secretKey });
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(c.apiBase + pathname + '?' + q.toString(), { method: 'GET', signal: ctrl.signal, headers: { Accept: 'application/json' } });
    const text = await res.text();
    let json = null; try { json = JSON.parse(text); } catch {}
    return { status: res.status, json };
  } finally { clearTimeout(timer); }
}
// Plisio's error text, never including the key (it is only ever in the query we send).
const plisioError = (r) => { const key = config().secretKey; let t = String(r?.json?.data?.message || r?.json?.data?.name || ('HTTP ' + r?.status)).replace(/api_key=[^&\s]+/g, 'api_key=…'); if (key) t = t.split(key).join('…'); return t.slice(0, 200); };

function callbackUrl() { return config().publicUrl + '/api/payments/webhook/plisio?json=true'; }
// The invoice request for an order: the order's exact USD total, payable only in the chosen
// coin, numbered with the order id, calling back to TokenBlox. Both "To the site" buttons lead
// to the order page, which only shows what the server knows.
function invoiceParams(order) {
  const c = config(), k = coin(order.cryptoCoin);
  const page = c.publicUrl + '/wallet/orders/' + order.id;
  return {
    source_currency: 'USD',
    source_amount: usdText(order.totalCents || order.priceCents),
    order_number: order.id,
    order_name: order.kind === 'capital' ? 'TokenBlox business deposit' : 'TokenBlox ' + (Number(order.tokens) / 100) + ' Tokens',
    description: 'TokenBlox order ' + order.id,
    currency: k.psys,
    allowed_psys_cids: k.psys,
    callback_url: callbackUrl(),
    success_invoice_url: page,
    fail_invoice_url: page,
    expire_min: String(c.expireMin),
    language: 'en_US'
  };
}
// Creates the Plisio invoice. Returns { record, invoiceUrl } or { error }.
async function createInvoice(order, user, opts = {}) {
  if (!enabled()) return { error: 'Plisio is not switched on.' };
  if (!coin(order.cryptoCoin)) return { error: 'The order has no coin.' };
  let r;
  try { r = await call('/invoices/new', invoiceParams(order), opts); } catch (e) { return { error: 'Plisio did not answer (' + (e.name === 'AbortError' ? 'timeout' : String(e.message || e).slice(0, 80)) + ').' }; }
  const d = r.json?.status === 'success' ? r.json.data : null;
  const txnId = String(d?.txn_id || ''), invoiceUrl = String(d?.invoice_url || '');
  if (r.status !== 200 || !/^[A-Za-z0-9]{8,64}$/.test(txnId) || !/^https:\/\/([a-z0-9-]+\.)*plisio\.net\//.test(invoiceUrl)) return { error: 'Plisio refused the invoice (' + r.status + '): ' + plisioError(r) };
  const nowMs = opts.nowMs || Date.now();
  const k = coin(order.cryptoCoin);
  const record = { txnId, invoiceUrl, coin: k.id, psys: k.psys, network: k.network, invoiceTotalSum: units(d.invoice_total_sum) !== null ? String(d.invoice_total_sum) : null, status: 'new', createdAt: new Date(nowMs).toISOString(), expiresAt: new Date(nowMs + config().expireMin * 60000).toISOString() };
  return { record, invoiceUrl };
}
// The order's invoice page while it can still be paid; null when there is none or it expired.
function openInvoice(order, nowMs = Date.now()) {
  const p = order.plisio;
  if (!p?.invoiceUrl || FAILED.includes(p.status) || PAID.includes(p.status)) return null;
  return Date.parse(p.expiresAt || 0) > nowMs ? p.invoiceUrl : null;
}
async function getOperation(txnId, opts) {
  const r = await call('/operations/' + encodeURIComponent(txnId), {}, opts);
  return r.status === 200 && r.json?.status === 'success' && r.json.data ? r.json.data : null;
}

// ---------------- the status callback (a verified hint; see the top of this file) ----------------
// Plisio's Node example: drop verify_hash, JSON.stringify the rest in the order received, and
// compare the HMAC-SHA1 (hex) made with the secret key.
function verifyHash(data, secretKey = config().secretKey) {
  if (!data || typeof data !== 'object' || Array.isArray(data) || typeof data.verify_hash !== 'string' || !secretKey) return false;
  const rest = { ...data }; delete rest.verify_hash;
  const want = crypto.createHmac('sha1', secretKey).update(JSON.stringify(rest)).digest('hex');
  const got = data.verify_hash.toLowerCase();
  return /^[a-f0-9]{40}$/.test(got) && crypto.timingSafeEqual(Buffer.from(want), Buffer.from(got));
}
function notices(db) {
  const f = require('./financeAdmin').ensure(db);
  if (!Array.isArray(f.providerNotices)) f.providerNotices = [];
  return f.providerNotices;
}
const short = (v, n = 80) => (v === undefined || v === null ? null : String(v).slice(0, n));
// Checks and records one callback. Returns { status, message, save }.
function receiveCallback(db, raw, headers, ip) {
  const security = require('./security');
  if (!configured()) return { status: 404, message: 'Unknown provider.' };
  const c = config();
  const refuse = (detail, status = 422) => { security.logEvent(db, { type: 'payment_webhook_refused', severity: 'high', ip: ip || null, detail: 'Plisio callback refused: ' + detail }); return { status, message: 'Refused.', save: true }; };
  if (c.callbackIps.length && !c.callbackIps.includes(String(ip || ''))) return refuse('sent from ' + String(ip || 'unknown') + ', not a Plisio address in PLISIO_CALLBACK_IPS', 403);
  let data; try { data = JSON.parse(String(raw || '')); } catch { return refuse('not JSON (the callback URL must end with ?json=true)'); }
  if (!verifyHash(data)) return refuse('verify_hash does not match (not signed with this shop\'s secret key)');
  const orderId = String(data.order_number || ''), txnId = String(data.txn_id || '');
  if (!/^ord_[a-f0-9]{16}$/.test(orderId) || !/^[A-Za-z0-9]{8,64}$/.test(txnId)) return { status: 200, message: 'Ignored.', save: false };
  const order = (db.finance?.orders || []).find((o) => o.id === orderId && o.provider === 'plisio');
  if (!order || !order.plisio?.txnId) return refuse('order ' + orderId + ' has no Plisio invoice', 200);
  // An invoice TokenBlox did not create for this order (a switched currency makes a new one,
  // pointing back with switch_id) is kept for the owner, never credited automatically.
  const ours = txnId === order.plisio.txnId;
  const n = { provider: 'plisio', txid: txnId, orderId, status: short(data.status, 30), amount: short(data.amount, 40), currency: short(data.currency, 20), psysCid: short(data.psys_cid, 20), sourceCurrency: short(data.source_currency, 10), sourceAmount: short(data.source_amount, 20), invoiceTotalSum: short(data.invoice_total_sum, 40), invoiceSum: short(data.invoice_sum, 40), commission: short(data.invoice_commission, 40), sourceRate: short(data.source_rate, 40), pendingAmount: short(data.pending_amount, 40), confirmations: short(data.confirmations, 10), switchId: short(data.switch_id, 64), ours };
  const list = notices(db);
  const same = list.find((x) => x.provider === 'plisio' && x.txid === txnId && x.status === n.status && x.amount === n.amount && x.confirmations === n.confirmations);
  if (same) return { status: 200, message: 'Already recorded.', save: false };
  list.push({ id: require('./store').id('pnt'), ...n, receivedAt: new Date().toISOString(), state: 'pending' });
  if (!ours) {
    order.plisio.review = 'Plisio sent a payment for another invoice (' + txnId + ') of this order. Check it in Plisio; it is not credited automatically.';
    security.logEvent(db, { type: 'finance_plisio_review', severity: 'high', userId: order.userId, detail: 'Order ' + order.id + ': ' + order.plisio.review });
    // Money on that invoice is owed back to its payer (never credited automatically).
    if (FINAL.includes(n.status)) recordOwed(db, order, { txnId, coin: n.psysCid || n.currency, amount: n.amount, kind: 'other_invoice' });
  } else if (order.status !== 'created') {
    // The order already ended (credited, or failed after expiring). Money beyond what the order
    // used (nothing, or the invoice total once credited) arrived late: recorded as owed back and
    // sent to the owner, never credited and never shown as "Paid". A repeated notice for the
    // payment that was credited records nothing.
    order.plisio.lateStatus = n.status;
    if (FINAL.includes(n.status)) {
      const credited = order.providerTxnId === txnId;
      const used = credited ? units(order.plisio.invoiceTotalSum) ?? units(n.invoiceTotalSum) : 0n;
      const e = used === null ? null : recordOwed(db, order, { txnId, coin: n.psysCid || n.currency, amount: n.amount, used, kind: credited ? 'extra' : 'late' });
      if (e) flagOwner(db, order, 'plisio_late_payment', 'Order ' + order.id + ' is ' + order.status + ' but Plisio reports ' + n.status + ' (' + n.amount + ' ' + (n.currency || '') + '): ' + e.amount + ' ' + e.coin + ' was not added as Tokens. Return it in Plisio by hand, then record it in Admin → Finance → Plisio settlement → Owed back to payers.');
    }
  } else {
    // What the order page shows while the payment is under way (Plisio's own figures).
    Object.assign(order.plisio, { status: n.status, received: n.amount, pendingAmount: n.pendingAmount, confirmations: n.confirmations, commission: n.commission, invoiceSum: n.invoiceSum, callbackTotalSum: n.invoiceTotalSum, updatedAt: new Date().toISOString() });
  }
  return { status: 200, message: 'Recorded.', save: true };
}

// The newest verified callback for the order's own invoice (with `paidOnly`, the newest one that
// says paid: Plisio's retries can arrive out of order, so a late "pending" never hides it).
function latestNotice(db, order, { paidOnly = false } = {}) {
  const list = notices(db).filter((x) => x.provider === 'plisio' && x.orderId === order.id && x.txid === order.plisio?.txnId && (!paidOnly || PAID.includes(x.status)));
  return list[list.length - 1] || null;
}
// Decides what Plisio's API answer (and the verified callbacks) mean for the order.
// Returns { event } (credit), { fail } (the invoice ended unpaid), { review } (money arrived
// but something does not match: never credited, the owner checks it), or { wait }.
function decide(db, order, op) {
  const p = order.plisio || {};
  if (!op || typeof op !== 'object') return { wait: 'Plisio did not answer.' };
  if (op.id && String(op.id) !== p.txnId) return { review: 'Plisio answered for another invoice.' };
  const status = String(op.status || '');
  const k = coin(order.cryptoCoin);
  // Fields Plisio returns only to white-label shops are checked when present.
  if (op.params?.order_number !== undefined && String(op.params.order_number) !== order.id) return { review: 'Plisio lists this invoice under another order number.' };
  if ((op.psys_cid || op.currency) && String(op.psys_cid || op.currency).toUpperCase() !== k.psys) return { review: 'Paid in ' + String(op.psys_cid || op.currency) + ', not ' + k.psys + '.' };
  if (WAITING.includes(status) || !status) return { wait: 'Waiting for the payment (' + (status || 'unknown') + ').' };
  const last = latestNotice(db, order);
  if (FAILED.includes(status)) { const got = last ? units(last.amount) : null; return { fail: status, partial: got !== null && got > 0n ? last.amount + ' ' + k.psys : null }; }
  if (!PAID.includes(status)) return { wait: 'Unknown Plisio status ' + status + '.' };
  // Paid after Plisio itself had called the invoice expired: the coin amount was fixed at the old
  // rate, so the owner checks it instead of an automatic credit.
  if (notices(db).some((x) => x.provider === 'plisio' && x.txid === p.txnId && x.ours && x.status === 'expired')) return { review: 'Plisio reported this invoice expired before calling it paid. Check the payment and the rate in Plisio.' };
  const n = latestNotice(db, order, { paidOnly: true });
  if (!n) return { wait: 'Plisio says paid; waiting for its signed notice with the amounts.', paidNoNotice: true };
  const received = units(n.amount);
  if (String(n.sourceCurrency || '').toUpperCase() !== 'USD') return { review: 'The invoice is not in USD.' };
  if (toCents(n.sourceAmount) !== Number(order.totalCents || order.priceCents)) return { review: 'The invoice total (' + n.sourceAmount + ' USD) is not the order total.' };
  if (String(n.psysCid || n.currency || '').toUpperCase() !== k.psys) return { review: 'Paid in ' + (n.psysCid || n.currency) + ', not ' + k.psys + '.' };
  const due = units(p.invoiceTotalSum) ?? units(n.invoiceTotalSum);
  if (due === null || received === null) return { review: 'Plisio did not report the amounts.' };
  if (received < due) return { review: 'Underpaid: received ' + n.amount + ' ' + k.psys + ' of ' + (p.invoiceTotalSum || n.invoiceTotalSum) + '.' };
  return { notice: n, due, event: { provider: 'plisio', eventId: 'plisio:' + p.txnId + ':paid', type: 'captured', orderId: order.id, txnId: p.txnId, amountCents: Number(order.totalCents || order.priceCents), currency: 'USD', feeCents: 0 }, overpaid: status === 'mismatch' || received > due ? n.amount + ' ' + k.psys + ' received for ' + (p.invoiceTotalSum || n.invoiceTotalSum) : null };
}

// Plisio's commission on one paid invoice, from Plisio's own figures in its signed notice
// (invoice_commission, invoice_sum, invoice_total_sum, source_rate). Nothing is assumed: when a
// figure is missing or they do not add up, the fee is "unknown" and the owner is told.
//   Plisio: "shop pays commission: invoice_sum = amount - commission, invoice_total_sum = amount;
//            client pays commission: invoice_sum = amount, invoice_total_sum = commission + sum".
// The order's value in the coin (source_amount x source_rate) tells which case it is: if it is
// the invoice_sum, the buyer paid the commission on top (TokenBlox's cost is 0); if it is the
// invoice_total_sum, TokenBlox paid it, and its cost is the order total x commission / total sum
// (a share of the order, so the coin's exchange rate does not matter). Percentage and minimum
// fees (USDT ERC-20: 0.5%, at least $0.50) need no special case: the commission is what Plisio
// reports. Returns { status: 'ok', payer: 'client' | 'shop' | 'none', feeCents, buyerFeeCents,
// commission, coin } or { status: 'unknown', reason }.
function reconcileFee(order, n) {
  const total = Number(order.totalCents || order.priceCents);
  const k = coin(order.cryptoCoin) || {};
  const rate = units(n?.sourceRate), sum = units(n?.invoiceSum), due = units(n?.invoiceTotalSum), comm = units(n?.commission);
  if (rate === null || sum === null || due === null || comm === null || rate <= 0n || sum <= 0n || due <= 0n || !(total > 0)) return { status: 'unknown', reason: 'Plisio did not report the commission, the sums and the rate for this invoice.' };
  if (sum + comm !== due) return { status: 'unknown', reason: 'Plisio\'s figures do not add up (' + n.invoiceSum + ' + ' + n.commission + ' is not ' + n.invoiceTotalSum + ' ' + (k.psys || '') + ').' };
  const base = { coin: k.psys || null, commission: n.commission, invoiceSum: n.invoiceSum, invoiceTotalSum: n.invoiceTotalSum, sourceRate: n.sourceRate };
  if (comm === 0n) return { status: 'ok', payer: 'none', feeCents: 0, buyerFeeCents: 0, ...base };
  const value = rate * BigInt(total) / 100n;
  const off = (a) => (a > value ? a - value : value - a);
  const share = (num, den) => Number((BigInt(total) * num * 2n + den) / (den * 2n));
  // source_rate is rounded, so the order's value in the coin is only known to within one step of
  // its last digit (times the order total). A sum "matches" within that plus a quarter of the
  // commission. When the commission is too small to tell the two sums apart at that precision, or
  // both or neither match, who paid is unclear and nothing is guessed.
  const dec = (String(n.sourceRate).split('.')[1] || '').length;
  const slack = (10n ** BigInt(Math.max(0, 18 - dec)) * BigInt(total) + 99n) / 100n;
  const tol = slack + comm / 4n;
  const client = off(sum) <= tol, shop = off(due) <= tol;
  if (comm > 2n * tol && client && !shop) return { status: 'ok', payer: 'client', feeCents: 0, buyerFeeCents: share(comm, sum), ...base };
  if (comm > 2n * tol && shop && !client) return { status: 'ok', payer: 'shop', feeCents: Math.min(total - 1, share(comm, due)), buyerFeeCents: 0, ...base };
  return { status: 'unknown', reason: 'Neither of Plisio\'s sums matches the order total at Plisio\'s rate, so who paid the commission is unclear.' };
}
// Books Plisio's commission for a credited order once: TokenBlox's own cost moves from the
// money clearing at Plisio to expense:provider_fees. The player's Tokens and their backing are
// not touched. A fee the buyer paid on top never enters TokenBlox's books.
function bookFee(db, order, n, nowMs = Date.now()) {
  if (order.plisio?.fee?.status === 'ok') return order.plisio.fee;
  const fee = { ...reconcileFee(order, n), at: new Date(nowMs).toISOString() };
  if (fee.status === 'ok' && fee.feeCents > 0) require('./journal').post(db, { kind: 'payment_fee', idemKey: 'order:' + order.id + ':fee', refs: { orderId: order.id, provider: 'plisio' }, lines: [{ account: 'expense:provider_fees', currency: 'USD', amount: fee.feeCents }, { account: 'provider:plisio:clearing', currency: 'USD', amount: -fee.feeCents }] });
  order.plisio.fee = fee;
  if (fee.status !== 'ok') { flagOwner(db, order, 'plisio_fee_unknown', 'Order ' + order.id + ': ' + fee.reason + ' No fee was booked; check the commission in Plisio.'); return fee; }
  // Booked here, so a later settlement of this order does not book it again.
  order.feeBookedCents = fee.feeCents;
  order.feeCents = fee.feeCents;
  const total = Number(order.totalCents || order.priceCents);
  try { require('./economy').recordOrderMargin(db, order, { settlementCents: total - fee.feeCents - Number(order.taxCents || 0), source: 'plisio_invoice' }); } catch (e) { console.error('[plisio] margin record', String(e?.message || e).slice(0, 120)); }
  return fee;
}

// Background job (payout tick). Network calls happen outside the one-at-a-time request queue;
// every change is applied inside it. loadDb/saveDb are the server's.
// After a queued step failed half way: drop its unsaved changes before anything is recorded, so a
// later save can never write them out. (Newer builds of the one-at-a-time queue do this
// themselves; doing it here as well is harmless.)
function dropFailedStep() { try { require('./store').discardUncommitted(); } catch {} }
// A queued step whose half-made changes are dropped the moment it fails, before the next queued
// request (or a timer) can load and save them.
const atomic = (fn) => async () => { try { return await fn(); } catch (e) { dropFailedStep(); throw e; } };
// One run at a time: a slow Plisio answer never lets two runs overlap (the payout tick runs
// every minute).
let syncRunning = false;
async function sync(loadDb, saveDb, opts = {}) {
  if (syncRunning) return { checked: 0, applied: 0, settled: 0, busy: true };
  syncRunning = true;
  try { return await syncOnce(loadDb, saveDb, opts); } finally { syncRunning = false; }
}
async function syncOnce(loadDb, saveDb, opts = {}) {
  if (!configured()) return { checked: 0, applied: 0 };
  const security = require('./security');
  const nowMs = opts.nowMs || Date.now();
  // 1. Which invoices to ask about: every open one with a new callback, and every open one not
  //    asked about for two minutes (a lost callback), for up to three days.
  const todo = await security.serialize(async () => {
    const db = loadDb();
    const waiting = new Set(notices(db).filter((x) => x.provider === 'plisio' && x.state === 'pending').map((x) => x.orderId));
    // Unfinished invoices older than three days are no longer asked about: the owner is told once.
    let stale = false;
    for (const o of (db.finance?.orders || []).filter((x) => x.provider === 'plisio' && x.status === 'created' && x.plisio?.txnId && !x.plisio.staleFlagged && nowMs - Date.parse(x.createdAt) >= 3 * 86400000)) {
      o.plisio.staleFlagged = new Date(nowMs).toISOString(); stale = true;
      flagOwner(db, o, 'plisio_review', 'Order ' + o.id + ' was not confirmed by Plisio within 3 days (last Plisio status: ' + (o.plisio.apiStatus || o.plisio.status || 'unknown') + '). No Tokens were added; check it in Plisio.');
    }
    if (stale) saveDb(db);
    return (db.finance?.orders || []).filter((o) => o.provider === 'plisio' && o.status === 'created' && o.plisio?.txnId && nowMs - Date.parse(o.createdAt) < 3 * 86400000 && (waiting.has(o.id) || nowMs - Date.parse(o.plisio.checkedAt || 0) >= POLL_MS)).map((o) => [o.id, o.plisio.txnId]);
  });
  // 2. Ask Plisio.
  const answers = [];
  for (const [oid, txnId] of todo) { try { answers.push({ oid, txnId, op: await getOperation(txnId, opts) }); } catch (e) { answers.push({ oid, txnId, op: null, err: String(e.message || e).slice(0, 80) }); } }
  if (!answers.length) return { checked: 0, applied: 0, settled: await settleWaiting(loadDb, saveDb, opts) };
  // 3. Apply what Plisio confirmed, one order per step: a failure drops only that order's changes
  //    (the queue discards them), the owner is told, and the other orders still go through.
  const payments = require('./payments');
  let applied = 0;
  for (const a of answers) {
    try {
      applied += await security.serialize(atomic(async () => { const db = loadDb(); const r = applyAnswer(db, payments, a, nowMs); saveDb(db); return r; }));
    } catch (e) {
      const why = String(e?.message || e).slice(0, 120);
      await security.serialize(async () => {
        dropFailedStep();
        const db = loadDb(), order = (db.finance?.orders || []).find((o) => o.id === a.oid);
        if (!order?.plisio) return;
        order.plisio.checkedAt = new Date(nowMs).toISOString();
        flagOwner(db, order, 'plisio_review', 'Order ' + order.id + ': checking Plisio\'s answer failed (' + why + '). No Tokens were added; check it in Plisio.');
        saveDb(db);
      }).catch(() => {});
    }
  }
  return { checked: answers.length, applied, settled: await settleWaiting(loadDb, saveDb, opts) };
}
function applyAnswer(db, payments, a, nowMs) {
  const order = (db.finance?.orders || []).find((o) => o.id === a.oid);
  if (!order || order.status !== 'created' || order.plisio?.txnId !== a.txnId) return 0;
  let applied = 0;
  order.plisio.checkedAt = new Date(nowMs).toISOString();
  if (a.op?.status) order.plisio.apiStatus = String(a.op.status).slice(0, 30);
  const d = decide(db, order, a.op);
  for (const n of notices(db)) if (n.provider === 'plisio' && n.orderId === order.id && n.state === 'pending') { n.state = 'checked'; n.checkedAt = new Date(nowMs).toISOString(); }
  // Plisio says paid but its signed notice with the amounts never came (a wrong Status URL?):
  // after 30 minutes the owner is told once; the order keeps being checked.
  if (d.paidNoNotice) {
    order.plisio.paidSeenAt = order.plisio.paidSeenAt || new Date(nowMs).toISOString();
    if (!order.plisio.noNoticeFlagged && nowMs - Date.parse(order.plisio.paidSeenAt) >= 30 * 60000) { order.plisio.noNoticeFlagged = new Date(nowMs).toISOString(); flagOwner(db, order, 'plisio_review', 'Order ' + order.id + ': Plisio says paid, but its signed notice with the amounts has not arrived. Check the Status URL in Plisio. No Tokens were added yet.'); }
  }
  // Money from this invoice the owner already recorded as returned to the payer is not counted
  // again: a later top-up does not credit the order; it goes to review instead (review finding, Oct 2026).
  if (d.event && owedOf(order).some((x) => x.txnId === a.txnId && x.status === 'returned')) {
    if (!order.plisio.returnedTopUpFlagged) { order.plisio.returnedTopUpFlagged = new Date(nowMs).toISOString(); order.plisio.review = 'Part of this payment was already returned to the payer; check it in Plisio before doing anything.'; flagOwner(db, order, 'plisio_review', 'Order ' + order.id + ': Plisio now reports it paid, but money from this invoice was already recorded as returned to the payer. Not credited; check it in Plisio.'); }
    // Anything received beyond what was already returned is owed back too.
    if (d.notice) recordOwed(db, order, { txnId: a.txnId, coin: d.notice.psysCid || d.notice.currency, amount: d.notice.amount, kind: 'review', nowMs });
    d.event = null;
  }
  if (d.event) {
    const r = payments.applyVerified(db, 'plisio', d.event, nowMs);
    if (r.applied) {
      applied++; order.plisio.status = 'completed'; delete order.plisio.review;
      // Money recorded as owed back while the order waited (a short payment then topped up) is part
      // of the payment Plisio has now confirmed in full.
      for (const x of owedOf(order)) if (x.txnId === a.txnId && x.status === 'open') { x.status = 'applied'; x.appliedAt = new Date(nowMs).toISOString(); }
    }
    // A problem with the fee never undoes the credit: the owner is told and checks the fee.
    if (order.status === 'captured') { try { bookFee(db, order, d.notice, nowMs); } catch (e) { order.plisio.fee = { status: 'unknown', reason: 'booking failed', at: new Date(nowMs).toISOString() }; flagOwner(db, order, 'plisio_fee_unknown', 'Order ' + order.id + ': booking Plisio\'s fee failed (' + String(e?.message || e).slice(0, 120) + '). No fee was booked; check the commission in Plisio.'); } }
    // What was received beyond the invoice total is owed back to the payer.
    if (order.status === 'captured' && order.providerTxnId === a.txnId) recordOwed(db, order, { txnId: a.txnId, coin: d.notice.psysCid || d.notice.currency, amount: d.notice.amount, used: d.due, kind: 'overpaid', nowMs });
    if (d.overpaid) flagOwner(db, order, 'plisio_overpaid', 'Order ' + order.id + ' was overpaid (' + d.overpaid + '). The Tokens for the order were added; the difference is recorded as owed back: return it in Plisio by hand, then record it in Admin → Finance → Plisio settlement.');
  } else if (d.fail) {
    payments.applyVerified(db, 'plisio', { provider: 'plisio', eventId: 'plisio:' + a.txnId + ':' + d.fail.replace(/\s+/g, '_'), type: 'failed', orderId: order.id, txnId: a.txnId, amountCents: Number(order.totalCents || order.priceCents), currency: 'USD', feeCents: 0 }, nowMs);
    order.plisio.status = d.fail;
    // Whatever arrived for the invoice is owed back (Plisio's own invoice has ended).
    const m = mostReceived(db, a.txnId);
    if (m) recordOwed(db, order, { txnId: a.txnId, coin: m.psysCid || m.currency, amount: m.amount, kind: 'partial', nowMs });
    if (d.partial) flagOwner(db, order, 'plisio_partial_payment', 'Order ' + order.id + ' ended ' + d.fail + ' after ' + d.partial + ' arrived. No Tokens were added; it is recorded as owed back: return it in Plisio by hand, then record it in Admin → Finance → Plisio settlement.');
  } else if (d.review) {
    if (order.plisio.review !== d.review) {
      order.plisio.review = d.review;
      flagOwner(db, order, 'plisio_review', 'Order ' + order.id + ': ' + d.review + ' No Tokens were added.');
    }
    // Money Plisio reported as finally received but not credited (underpaid, paid after expiring,
    // wrong total or coin) is owed back unless the order is later credited through this check.
    const m = mostReceived(db, a.txnId, FINAL);
    if (m) recordOwed(db, order, { txnId: a.txnId, coin: m.psysCid || m.currency, amount: m.amount, kind: 'review', nowMs });
  }
  return applied;
}
// ---------------- settlement (owner decision, October 2026: option A with safeguards) ----------------
// A credited Plisio payment counts as settled (provider:plisio:settled = business money; its
// Tokens become usable after clearingDays, through payments.clearDue) once Plisio has confirmed
// it, but only while the settled money still sitting at Plisio stays within the owner's limit
// (Admin → Finance, settings.finance.plisioHeldCapCents; 0 = nothing settles). How much sits at
// Plisio comes only from Plisio's API, never from typed figures: the BTC and USDT balances
// (GET /balances/<coin>) at Plisio's USD rates (GET /currencies/USD), less the money of confirmed
// payments not settled yet. When the owner withdraws to their own wallet the balance drops, and
// waiting payments settle, oldest first. If Plisio cannot be read, nothing settles.
const capCents = (db) => Math.max(0, Math.round(Number(require('./financeAdmin').settings(db).plisioHeldCapCents) || 0));
const netOf = (o) => Number(o.totalCents || o.priceCents) - Number(o.feeBookedCents || 0);
const isOwner = (u) => Boolean(u) && require('./roles').isOwner(u);
const cleanReason = (r) => String(r || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
// Confirmed Plisio payments not settled yet (credited, not refunded), oldest first.
function unsettled(db) {
  return (db.finance?.orders || []).filter((o) => o.provider === 'plisio' && o.status === 'captured' && !o.settledAt && o.plisio?.txnId)
    // Stable sort: orders created in the same millisecond keep the order they were made in.
    .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
}
// Why a confirmed payment may not settle yet, or null. Its Token credit is never touched.
//   fee: Plisio's commission is not known (a fee TokenBlox paid would be counted as money it has);
//   review / blocked: set aside for the owner.
function settleStop(o) {
  if (o.plisio.review) return 'review';
  if (o.plisio.settleBlocked) return 'blocked';
  if (o.plisio.fee?.status !== 'ok') return 'fee';
  return null;
}
function waitingSettlement(db) { return unsettled(db).filter((o) => !settleStop(o)); }
// The coin a confirmed payment left in the Plisio balance (Plisio's invoice_sum: the order's
// value in the coin, after any commission), from its signed notice, or null when unknown.
function keptCoin(db, o) {
  return units(o.plisio?.fee?.invoiceSum) ?? units(latestNotice(db, o, { paidOnly: true })?.invoiceSum);
}
// USD cents for an amount of one coin at Plisio's current price, rounded up.
function usdCentsOf(entry, amount) {
  if (amount <= 0n) return 0;
  const price = units(entry.priceUsd), rate = units(entry.rateUsd);
  const E36 = 10n ** 36n;
  if (price !== null && price > 0n) return Number((amount * price * 100n + E36 - 1n) / E36);
  return Number((amount * 100n + rate - 1n) / rate);
}
// Plisio's balances, valued in USD cents at Plisio's price (price_usd, else 1 / rate_usd), or null.
async function heldAtPlisio(opts = {}) {
  const r = await call('/currencies/USD', {}, opts);
  const list = r.status === 200 && r.json?.status === 'success' && Array.isArray(r.json.data) ? r.json.data : null;
  if (!list) return null;
  const coins = [];
  let usdCents = 0;
  for (const k of COINS) {
    const row = list.find((x) => String(x?.cid || '').toUpperCase() === k.psys) || {};
    const rate = units(row.rate_usd), price = units(row.price_usd);
    const b = await call('/balances/' + encodeURIComponent(k.psys), {}, opts);
    const balText = b.status === 200 && b.json?.status === 'success' ? b.json.data?.balance : undefined;
    const bal = units(balText);
    if (bal === null || !((price !== null && price > 0n) || (rate !== null && rate > 0n))) return null;
    const entry = { coin: k.psys, balance: String(balText).slice(0, 40), rateUsd: row.rate_usd === undefined ? null : String(row.rate_usd).slice(0, 40), priceUsd: price !== null && price > 0n ? String(row.price_usd).slice(0, 40) : null };
    entry.usdCents = usdCentsOf(entry, bal);
    if (!Number.isSafeInteger(entry.usdCents)) return null;
    coins.push(entry);
    usdCents += entry.usdCents;
  }
  return Number.isSafeInteger(usdCents) ? { usdCents, coins } : null;
}
const coinOf = (o) => coin(o.cryptoCoin)?.psys;
const keptSum = (db, list, c) => list.filter((o) => coinOf(o) === c).reduce((s, o) => s + (keptCoin(db, o) ?? 0n), 0n);
// Settled money left at Plisio once `others` (payments still waiting) are taken out: per coin,
// the balance less the coin they left there, at today's price (never below 0 per coin).
function countedAt(db, held, others) {
  // A payment the owner confirmed as withdrawn is no longer in the balance, so it is not taken
  // out of it either.
  const stillHeld = others.filter((o) => !o.plisio?.withdrawnConfirmed);
  let cents = 0;
  // Coin owed back to payers is not TokenBlox's money either.
  for (const c of held.coins) cents += usdCentsOf(c, units(c.balance) - owedCoin(db, c.coin) - keptSum(db, stillHeld, c.coin));
  return cents;
}
// The oldest payment that may settle, and whether it can now. It must still be in Plisio's
// balance: the coin of every payment still waiting must be there. A shortfall means money left
// Plisio before it settled (a refund made by hand in Plisio, or a withdrawal of unsettled money);
// nothing settles until the owner records the refund or confirms the withdrawal.
function nextSettlement(db, held) {
  const waiting = waitingSettlement(db);
  if (!waiting.length || !held) return null;
  const o = waiting[0];
  // Every coin is checked, not only the oldest payment's: one short coin stops all settling. A
  // payment the owner confirmed as withdrawn is no longer expected in the balance. The oldest
  // payment that is not held (or whose coin amount is unknown) is the one named to the owner.
  const expected = waiting.filter((x) => !x.plisio.withdrawnConfirmed);
  // Coin owed back to payers (open) sits in the balance too, so it is taken out first: it can never
  // stand in for a payment that left Plisio.
  const owed = new Map(held.coins.map((y) => [y.coin, owedCoin(db, y.coin)]));
  for (const x of expected) {
    const kept = keptCoin(db, x), c = held.coins.find((y) => y.coin === coinOf(x));
    if (!c || kept === null || kept <= 0n || units(c.balance) - owed.get(c.coin) < keptSum(db, expected, c.coin)) return { order: x, fits: false, shortfall: true };
  }
  const counted = countedAt(db, held, waiting.slice(1));
  return { order: o, counted, fits: counted <= capCents(db) };
}
async function settleWaiting(loadDb, saveDb, opts = {}) {
  if (!configured()) return 0;
  const security = require('./security'), payments = require('./payments');
  const nowMs = opts.nowMs || Date.now();
  const due = await security.serialize(async () => {
    const db = loadDb(), last = Date.parse(db.finance?.plisioHeld?.at || 0);
    return capCents(db) > 0 && waitingSettlement(db).length > 0 && !(nowMs - last < POLL_MS && nowMs >= last);
  });
  if (!due) return 0;
  let held = null;
  try { held = await heldAtPlisio(opts); } catch { held = null; }
  await security.serialize(async () => {
    const db = loadDb(), f = require('./financeAdmin').ensure(db);
    f.plisioHeld = { at: new Date(nowMs).toISOString(), ok: Boolean(held), usdCents: held ? held.usdCents : null, coins: held ? held.coins : [], error: held ? null : 'Plisio\'s balance or rates could not be read; nothing was settled.', shortfallOrderId: null };
    saveDb(db);
  });
  if (!held) return 0;
  // One payment per queued step: a failure drops only that step, and the owner is told.
  let settled = 0;
  for (let i = 0; i < 200; i++) {
    let step;
    try {
      step = await security.serialize(atomic(async () => {
        const db = loadDb(), next = nextSettlement(db, held);
        if (next?.shortfall) {
          const o = next.order;
          db.finance.plisioHeld.shortfallOrderId = o.id;
          flagOwner(db, o, 'plisio_review', 'Order ' + o.id + ' has not settled: Plisio\'s ' + coinOf(o) + ' balance no longer holds the payments waiting to settle (money owed back to payers is not counted as part of it). If you refunded it in Plisio, record the refund in Admin → Finance → Plisio settlement; if you withdrew it, confirm the withdrawal there; if you returned money owed back to a payer, record that there too.');
          saveDb(db);
          return { done: true };
        }
        if (!next || !next.fits) return { done: true };
        const o = next.order, n = Number(o.plisio.settleAttempt || 0);
        const r = payments.applyVerified(db, 'plisio', { provider: 'plisio', eventId: 'plisio:' + o.plisio.txnId + ':settled' + (n ? ':' + n : ''), type: 'settled', orderId: o.id, txnId: o.plisio.txnId, amountCents: Number(o.totalCents || o.priceCents), currency: 'USD', feeCents: Number(o.feeBookedCents || 0) }, nowMs);
        if (!r.applied) {
          // Set aside (shown in Admin → Finance) so the payments behind it still settle.
          o.plisio.settleBlocked = { at: new Date(nowMs).toISOString(), reason: String(r.error || r.message || 'refused').slice(0, 160) };
          flagOwner(db, o, 'plisio_review', 'Order ' + o.id + ' could not be settled (' + o.plisio.settleBlocked.reason + '). It is set aside; allow it again in Admin → Finance → Plisio settlement once checked.');
          saveDb(db);
          return { done: false, settled: false };
        }
        saveDb(db);
        return { done: false, settled: true };
      }));
    } catch (e) {
      await security.serialize(async () => {
        dropFailedStep();
        const db = loadDb(), o = waitingSettlement(db)[0];
        if (o) { o.plisio.settleBlocked = { at: new Date(nowMs).toISOString(), reason: 'settling failed: ' + String(e?.message || e).slice(0, 120) }; flagOwner(db, o, 'plisio_review', 'Order ' + o.id + ': settling it failed (' + String(e?.message || e).slice(0, 120) + '). It is set aside; allow it again in Admin → Finance → Plisio settlement once checked.'); saveDb(db); }
      }).catch(() => {});
      continue;
    }
    if (step.done) break;
    if (step.settled) settled++;
  }
  // The settled payments' Tokens become usable now (their own step: a failure here drops only
  // its own changes; the clearing job on the server tick tries again).
  if (settled) {
    await security.serialize(atomic(async () => { const db = loadDb(); payments.clearDue(db, nowMs); saveDb(db); }))
      .catch((e) => { dropFailedStep(); console.error('[plisio] clearing after settlement', String(e?.message || e).slice(0, 120)); });
  }
  return settled;
}

// ---------------- owner actions (Admin → Finance → Plisio settlement; owner + two-step code) ----------------
// Each is audited and raises a security event. Plisio is never called: refunds and withdrawals
// are made by hand in Plisio's dashboard and only recorded here.
const REFUNDABLE = ['captured', 'settled', 'cleared', 'dispute_won'];
function plisioOrder(db, orderId) { return (db.finance?.orders || []).find((x) => x.id === orderId && x.provider === 'plisio' && x.plisio?.txnId) || null; }
function ownerAudit(db, actor, action, o, why, before, after) {
  require('./store').audit(db, { actorUserId: actor.id, action: 'finance_plisio_' + action, targetType: 'order', targetId: o.id, reason: why, before, after });
  require('./security').logEvent(db, { type: 'finance_plisio_' + action, severity: 'high', userId: o.userId, detail: '@' + actor.username + ' ' + action.replace(/_/g, ' ') + ' for order ' + o.id + ': ' + why });
}
// A refund the owner made by hand in Plisio, for the order's full total. It goes through the
// same refund path as every provider (payments.applyVerified → reverseOrder), so the site's
// refund rule decides which Tokens come back and how the payment hold ends (PR #88 brings the
// agreed hybrid rule and hold lifting). Clearing or settled money at Plisio goes down by the
// total. Once per order (event plisio:<txn>:refunded); a refunded order never settles.
function recordManualRefund(db, actor, orderId, reason, nowMs = Date.now()) {
  if (!isOwner(actor)) return { error: 'Only the owner can record a Plisio refund.' };
  const o = plisioOrder(db, orderId);
  if (!o) return { error: 'Plisio order not found.' };
  if (o.status === 'refunded') return { error: 'This refund is already recorded.' };
  if (!REFUNDABLE.includes(o.status)) return { error: 'Only a paid Plisio order can be refunded (this one is ' + o.status + ').' };
  const why = cleanReason(reason);
  if (why.length < 10) return { error: 'Write what you refunded in Plisio (at least 10 characters).' };
  const before = { status: o.status, settledAt: o.settledAt || null };
  const r = require('./payments').applyVerified(db, 'plisio', { provider: 'plisio', eventId: 'plisio:' + o.plisio.txnId + ':refunded', type: 'refunded', orderId: o.id, txnId: o.plisio.txnId, amountCents: Number(o.totalCents || o.priceCents), currency: 'USD', feeCents: 0 }, nowMs);
  if (!r.applied) return { error: r.duplicate ? 'This refund is already recorded.' : 'The refund could not be recorded: ' + String(r.error || 'refused') };
  o.plisio.manualRefund = { at: new Date(nowMs).toISOString(), byUserId: actor.id, reason: why.slice(0, 300) };
  const x = (db.finance.exposures || []).find((e) => e.orderId === o.id);
  ownerAudit(db, actor, 'manual_refund', o, why, before, { status: o.status, owedTokens: x ? x.tokens : 0 });
  return { ok: true, order: o, exposure: x || null };
}
// Plisio's commission for a payment whose figures were unclear (fee "unknown"), as the owner
// reads it in Plisio: TokenBlox's own cost in cents (0 when the buyer paid it on top). Booked
// once like an automatic fee; the payment may then settle.
function resolveFee(db, actor, orderId, feeDollars, reason, nowMs = Date.now()) {
  if (!isOwner(actor)) return { error: 'Only the owner can record a Plisio fee.' };
  const o = plisioOrder(db, orderId);
  if (!o || o.status !== 'captured') return { error: 'That Plisio payment is not waiting to settle.' };
  if (o.plisio.fee?.status === 'ok') return { error: 'This payment\'s fee is already recorded.' };
  const total = Number(o.totalCents || o.priceCents), raw = String(feeDollars ?? '').trim();
  const cents = /^\d+(\.\d{1,2})?$/.test(raw) ? Math.round(Number(raw) * 100) : NaN;
  if (!Number.isSafeInteger(cents) || cents < 0 || cents >= total) return { error: 'Enter TokenBlox\'s part of Plisio\'s fee in dollars, from 0 up to less than the order total.' };
  const why = cleanReason(reason);
  if (why.length < 10) return { error: 'Write where the figure comes from (at least 10 characters).' };
  const before = { fee: o.plisio.fee || null };
  // A fee entry already booked for this order (an earlier, interrupted booking) must match.
  const booked = (db.finance?.journal || []).find((e) => e.idemKey === 'order:' + o.id + ':fee');
  if (booked) { const amt = (booked.lines || []).find((l) => l.account === 'expense:provider_fees')?.amount || 0; if (amt !== cents) return { error: 'A fee of ' + (amt / 100).toFixed(2) + ' USD is already booked for this payment; enter that figure.' }; }
  else if (cents > 0) require('./journal').post(db, { kind: 'payment_fee', idemKey: 'order:' + o.id + ':fee', refs: { orderId: o.id, provider: 'plisio' }, lines: [{ account: 'expense:provider_fees', currency: 'USD', amount: cents }, { account: 'provider:plisio:clearing', currency: 'USD', amount: -cents }] });
  o.plisio.fee = { status: 'ok', payer: cents > 0 ? 'shop' : 'client_or_none', feeCents: cents, buyerFeeCents: null, source: 'owner', invoiceSum: o.plisio.fee?.invoiceSum || null, at: new Date(nowMs).toISOString(), byUserId: actor.id };
  o.feeBookedCents = cents;
  o.feeCents = cents;
  require('./economy').recordOrderMargin(db, o, { settlementCents: total - cents - Number(o.taxCents || 0), source: 'plisio_owner_fee' });
  ownerAudit(db, actor, 'fee_recorded', o, why, before, { feeCents: cents });
  return { ok: true, order: o };
}
// The owner confirms that a waiting payment's money left Plisio because they withdrew it (not a
// refund), so it may settle without the balance check; or allows a payment whose settlement was
// refused to try again.
function confirmSettlement(db, actor, orderId, action, reason) {
  if (!isOwner(actor)) return { error: 'Only the owner can change Plisio settlement.' };
  const o = plisioOrder(db, orderId);
  if (!o || o.status !== 'captured' || o.settledAt) return { error: 'That Plisio payment is not waiting to settle.' };
  const why = cleanReason(reason);
  if (why.length < 10) return { error: 'Write why (at least 10 characters).' };
  const before = { withdrawnConfirmed: o.plisio.withdrawnConfirmed || null, settleBlocked: o.plisio.settleBlocked || null };
  if (action === 'withdrawn') {
    if (o.plisio.withdrawnConfirmed) return { error: 'Already confirmed.' };
    o.plisio.withdrawnConfirmed = { at: new Date().toISOString(), byUserId: actor.id, reason: why.slice(0, 300) };
  } else if (action === 'allow') {
    // Also ends a review left on a paid order by a payment to another invoice of it (that money
    // is owed back on its own; the order's own payment was confirmed).
    if (!o.plisio.settleBlocked && !o.plisio.review) return { error: 'This payment is not set aside.' };
    before.review = o.plisio.review || null;
    if (o.plisio.settleBlocked) { delete o.plisio.settleBlocked; o.plisio.settleAttempt = Number(o.plisio.settleAttempt || 0) + 1; }
    delete o.plisio.review;
  } else return { error: 'Unknown action.' };
  ownerAudit(db, actor, 'settlement_' + action, o, why, before, { withdrawnConfirmed: o.plisio.withdrawnConfirmed || null, settleBlocked: o.plisio.settleBlocked || null });
  return { ok: true, order: o };
}
// The owner returned money owed back to a payer by hand (from Plisio's balance) and records it
// with the return transaction. Owner + two-step code (the route), reason, audited. Nothing in the
// books changes: that money was never TokenBlox's. Once only. Never blocked by the emergency pause
// (or any shutdown mode): it only settles an existing obligation (finance review, October 2026).
function recordOwedReturned(db, actor, orderId, owedId, txid, reason, nowMs = Date.now()) {
  if (!isOwner(actor)) return { error: 'Only the owner can record a returned payment.' };
  const o = plisioOrder(db, orderId), x = o ? owedOf(o).find((y) => y.id === owedId) : null;
  if (!x) return { error: 'That amount owed back was not found.' };
  if (x.status !== 'open') return { error: 'This amount is already ' + x.status + '.' };
  const tx = String(txid || '').trim();
  const okTx = x.coin === 'BTC' ? /^[0-9a-fA-F]{64}$/.test(tx) : x.coin === 'USDT' ? /^0x[0-9a-fA-F]{64}$/.test(tx) : /^(0x)?[0-9a-fA-F]{64}$/.test(tx);
  if (!okTx) return { error: x.coin === 'BTC' ? 'Enter the Bitcoin transaction id of the return (64 characters).' : 'Enter the transaction hash of the return (0x and 64 characters).' };
  const why = cleanReason(reason);
  if (why.length < 10) return { error: 'Write what you returned and to which address (at least 10 characters).' };
  const before = { owedId: x.id, status: x.status };
  x.status = 'returned';
  x.returned = { at: new Date(nowMs).toISOString(), byUserId: actor.id, txid: tx.toLowerCase(), reason: why.slice(0, 300) };
  ownerAudit(db, actor, 'owed_returned', o, why, before, { owedId: x.id, status: x.status, coin: x.coin, amount: x.amount, txid: x.returned.txid });
  return { ok: true, order: o, owed: x };
}
// For Admin → Finance: the limit, Plisio's last balance check, the payments waiting or stopped,
// and recent paid payments (for recording a refund made in Plisio).
function settlementView(db) {
  const waiting = waitingSettlement(db), held = db.finance?.plisioHeld || null;
  const stopped = unsettled(db).filter((o) => settleStop(o)).map((o) => ({ order: o, why: settleStop(o) }));
  const refundable = (db.finance?.orders || []).filter((o) => o.provider === 'plisio' && REFUNDABLE.includes(o.status) && o.plisio?.txnId).slice(-50).reverse();
  // Money owed back to payers: every open amount, and the last 20 returned or applied.
  const owedAll = (db.finance?.orders || []).filter((o) => o.provider === 'plisio').flatMap((o) => owedOf(o).map((x) => ({ order: o, owed: x })));
  const owedOpen = owedAll.filter((r) => r.owed.status === 'open');
  const owedDone = owedAll.filter((r) => r.owed.status !== 'open').slice(-20).reverse();
  const owedTotals = [...new Set(owedOpen.map((r) => r.owed.coin))].map((c) => unitsText(owedCoin(db, c)) + ' ' + c);
  return { owedOpen, owedDone, owedTotals, capCents: capCents(db), held, waiting, stopped, refundable, shortfallOrderId: held?.shortfallOrderId || null, waitingCount: waiting.length, waitingCents: waiting.reduce((s, o) => s + netOf(o), 0), countedCents: held?.ok ? countedAt(db, held, waiting) : null, settledBookedCents: require('./journal').balance(db, 'provider:plisio:settled') };
}

function flagOwner(db, order, type, detail) {
  const f = require('./financeAdmin').ensure(db);
  f.riskFlags = Array.isArray(f.riskFlags) ? f.riskFlags : [];
  if (f.riskFlags.some((x) => x.type === type && x.detail === detail)) return;
  f.riskFlags.push({ id: require('./store').id('risk'), userId: order.userId, type, detail, createdAt: new Date().toISOString() });
  require('./security').logEvent(db, { type: 'finance_' + type, severity: 'high', userId: order.userId, detail });
}

module.exports = { OWED_KINDS, owedOf, owedCoin, recordOwedReturned, live, ownerBypass, recordManualRefund, resolveFee, confirmSettlement, heldAtPlisio, settleWaiting, waitingSettlement, settlementView, reconcileFee, bookFee, COINS, PAID, FAILED, WAITING, config, configured, enabled, allowedFor, coin, units, invoiceParams, callbackUrl, createInvoice, openInvoice, getOperation, verifyHash, receiveCallback, latestNotice, decide, sync, notices };
