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
//   PLISIO_OWNER_TEST   "1" opens the owner-only live test. Only the owner sees and can use
//                       the Crypto option; players never can (allowedFor, enforced in
//                       payments.createOrder and the routes). Leave unset until authorised.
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
    apiBase: String(env.PLISIO_API_BASE || 'https://api.plisio.net/api/v1').replace(/\/+$/, ''),
    ownerTest: on(env.PLISIO_OWNER_TEST),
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
// Plisio is on only for the owner's live test (PLISIO_OWNER_TEST).
function enabled() { return configured() && config().ownerTest; }
// Who may pay with Plisio: the owner alone, while the test is on and money is not paused.
function allowedFor(db, user) {
  if (!user || !enabled()) return false;
  if (!require('./roles').isOwner(user)) return false;
  try { if (require('./financeAdmin').settings(db).emergencyPause) return false; } catch { return false; }
  return true;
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
const plisioError = (r) => String(r?.json?.data?.message || r?.json?.data?.name || ('HTTP ' + r?.status)).replace(/api_key=[^&\s]+/g, 'api_key=…').slice(0, 200);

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
    order_name: 'TokenBlox ' + (Number(order.tokens) / 100) + ' Tokens',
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
  const n = { provider: 'plisio', txid: txnId, orderId, status: short(data.status, 30), amount: short(data.amount, 40), currency: short(data.currency, 20), psysCid: short(data.psys_cid, 20), sourceCurrency: short(data.source_currency, 10), sourceAmount: short(data.source_amount, 20), invoiceTotalSum: short(data.invoice_total_sum, 40), invoiceSum: short(data.invoice_sum, 40), commission: short(data.invoice_commission, 40), pendingAmount: short(data.pending_amount, 40), confirmations: short(data.confirmations, 10), switchId: short(data.switch_id, 64), ours };
  const list = notices(db);
  const same = list.find((x) => x.provider === 'plisio' && x.txid === txnId && x.status === n.status && x.amount === n.amount && x.confirmations === n.confirmations);
  if (same) return { status: 200, message: 'Already recorded.', save: false };
  list.push({ id: require('./store').id('pnt'), ...n, receivedAt: new Date().toISOString(), state: 'pending' });
  if (!ours) {
    order.plisio.review = 'Plisio sent a payment for another invoice (' + txnId + ') of this order. Check it in Plisio; it is not credited automatically.';
    security.logEvent(db, { type: 'finance_plisio_review', severity: 'high', userId: order.userId, detail: 'Order ' + order.id + ': ' + order.plisio.review });
  } else if (order.status !== 'created') {
    // The order already ended (credited, or failed after expiring). A paid notice now means money
    // arrived late: kept apart and sent to the owner, never credited and never shown as "Paid".
    order.plisio.lateStatus = n.status;
    if (PAID.includes(n.status) && order.status !== 'captured' && !order.plisio.lateFlagged) {
      order.plisio.lateFlagged = new Date().toISOString();
      flagOwner(db, order, 'plisio_late_payment', 'Order ' + order.id + ' is ' + order.status + ' but Plisio reports ' + n.status + ' (' + n.amount + ' ' + (n.currency || '') + '). No Tokens were added; return the money in Plisio by hand.');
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
  const n = latestNotice(db, order, { paidOnly: true });
  if (!n) return { wait: 'Plisio says paid; waiting for its signed notice with the amounts.', paidNoNotice: true };
  const received = units(n.amount);
  if (String(n.sourceCurrency || '').toUpperCase() !== 'USD') return { review: 'The invoice is not in USD.' };
  if (toCents(n.sourceAmount) !== Number(order.totalCents || order.priceCents)) return { review: 'The invoice total (' + n.sourceAmount + ' USD) is not the order total.' };
  if (String(n.psysCid || n.currency || '').toUpperCase() !== k.psys) return { review: 'Paid in ' + (n.psysCid || n.currency) + ', not ' + k.psys + '.' };
  const due = units(p.invoiceTotalSum) ?? units(n.invoiceTotalSum);
  if (due === null || received === null) return { review: 'Plisio did not report the amounts.' };
  if (received < due) return { review: 'Underpaid: received ' + n.amount + ' ' + k.psys + ' of ' + (p.invoiceTotalSum || n.invoiceTotalSum) + '.' };
  return { event: { provider: 'plisio', eventId: 'plisio:' + p.txnId + ':paid', type: 'captured', orderId: order.id, txnId: p.txnId, amountCents: Number(order.totalCents || order.priceCents), currency: 'USD', feeCents: 0 }, overpaid: status === 'mismatch' || received > due ? n.amount + ' ' + k.psys + ' received for ' + (p.invoiceTotalSum || n.invoiceTotalSum) : null };
}

// Background job (payout tick). Network calls happen outside the one-at-a-time request queue;
// every change is applied inside it. loadDb/saveDb are the server's.
async function sync(loadDb, saveDb, opts = {}) {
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
  if (!answers.length) return { checked: 0, applied: 0 };
  // 3. Apply what Plisio confirmed.
  return security.serialize(async () => {
    const db = loadDb(), payments = require('./payments');
    let applied = 0;
    for (const a of answers) {
      const order = (db.finance?.orders || []).find((o) => o.id === a.oid);
      if (!order || order.status !== 'created' || order.plisio?.txnId !== a.txnId) continue;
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
      if (d.event) {
        const r = payments.applyVerified(db, 'plisio', d.event, nowMs);
        if (r.applied) { applied++; order.plisio.status = 'completed'; delete order.plisio.review; }
        if (d.overpaid) flagOwner(db, order, 'plisio_overpaid', 'Order ' + order.id + ' was overpaid (' + d.overpaid + '). The Tokens for the order were added; return the difference in Plisio by hand if needed.');
      } else if (d.fail) {
        payments.applyVerified(db, 'plisio', { provider: 'plisio', eventId: 'plisio:' + a.txnId + ':' + d.fail.replace(/\s+/g, '_'), type: 'failed', orderId: order.id, txnId: a.txnId, amountCents: Number(order.totalCents || order.priceCents), currency: 'USD', feeCents: 0 }, nowMs);
        order.plisio.status = d.fail;
        if (d.partial) flagOwner(db, order, 'plisio_partial_payment', 'Order ' + order.id + ' ended ' + d.fail + ' after ' + d.partial + ' arrived. No Tokens were added; return the money in Plisio by hand.');
      } else if (d.review && order.plisio.review !== d.review) {
        order.plisio.review = d.review;
        flagOwner(db, order, 'plisio_review', 'Order ' + order.id + ': ' + d.review + ' No Tokens were added.');
      }
    }
    saveDb(db);
    return { checked: answers.length, applied };
  });
}
function flagOwner(db, order, type, detail) {
  const f = require('./financeAdmin').ensure(db);
  f.riskFlags = Array.isArray(f.riskFlags) ? f.riskFlags : [];
  if (f.riskFlags.some((x) => x.type === type && x.detail === detail)) return;
  f.riskFlags.push({ id: require('./store').id('risk'), userId: order.userId, type, detail, createdAt: new Date().toISOString() });
  require('./security').logEvent(db, { type: 'finance_' + type, severity: 'high', userId: order.userId, detail });
}

module.exports = { COINS, PAID, FAILED, WAITING, config, configured, enabled, allowedFor, coin, units, invoiceParams, callbackUrl, createInvoice, openInvoice, getOperation, verifyHash, receiveCallback, latestNotice, decide, sync, notices };
