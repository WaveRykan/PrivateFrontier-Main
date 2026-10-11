// PayDo (paydo.com) payment adapter.
//
// Built from PayDo's public API documentation (github.com/PaydoW/paydo-api-doc and
// docs.paydo.com, read October 2026). Switched off until the owner sets the credentials:
//   PAYDO_PUBLIC_KEY   project public key        (Projects → Projects list → Details)
//   PAYDO_SECRET_KEY   project secret key        (same page; signs invoices)
//   PAYDO_API_TOKEN    Bearer API token          (Account → API tokens → Add new token)
// Optional: PAYDO_API_BASE (default https://paydo.com/v1), PAYDO_CHECKOUT_BASE
// (default https://checkout.paydo.com), PAYDO_IPN_IPS (default PayDo's published addresses),
// PAYDO_SETTLE_DAYS (days after a successful payment before it is treated as settled money;
// default 7 until PayDo confirms the account's real settlement schedule).
// Real money stays off anyway until Admin → Finance's launch checklist is complete.
//
// How a payment is trusted. PayDo's IPN is NOT signed and carries no amount, so it is only a
// hint: it is recorded and answered with 200. A background job (never a POST handler) then
// asks PayDo's authenticated API for the transaction and applies it only when the order id,
// the amount, the currency and the state match. Orders that never got an IPN are found by
// looking up their invoice (reconciliation). Duplicates are dropped by event id
// (paydo:<transaction>:<state>), so a repeated IPN or lookup can never credit twice.
//
// Not available through PayDo's public API (ask PayDo): signed notifications, dispute and
// chargeback notifications, and payouts to banks or cards (the documented payout only moves
// money to another PayDo wallet, with an encrypted payload, and is not connected here).
const crypto = require('crypto');

const DEFAULT_IPN_IPS = ['52.49.204.201', '54.229.170.212'];
const STATE = { 1: 'new', 2: 'accepted', 3: 'failed', 4: 'pending', 5: 'failed' };

function config() {
  const env = process.env;
  return {
    publicKey: String(env.PAYDO_PUBLIC_KEY || ''),
    secretKey: String(env.PAYDO_SECRET_KEY || ''),
    token: String(env.PAYDO_API_TOKEN || ''),
    apiBase: String(env.PAYDO_API_BASE || 'https://paydo.com/v1').replace(/\/+$/, ''),
    checkoutBase: String(env.PAYDO_CHECKOUT_BASE || 'https://checkout.paydo.com').replace(/\/+$/, ''),
    ipnIps: String(env.PAYDO_IPN_IPS || DEFAULT_IPN_IPS.join(',')).split(',').map((s) => s.trim()).filter(Boolean),
    settleDays: Math.max(0, Number(env.PAYDO_SETTLE_DAYS ?? 7) || 0),
    publicUrl: String(env.PUBLIC_URL || env.PRIVATEFRONTIER_URL || '').replace(/\/+$/, '')
  };
}
function configured() { const c = config(); return Boolean(c.publicKey && c.secretKey.length >= 8 && c.token.length >= 16); }

// Invoice signature: SHA-256 of "amount:currency:orderId:secretKey" (PayDo, Create invoice).
function signature(amount, currency, orderId, secretKey) {
  return crypto.createHash('sha256').update([amount, currency, orderId, secretKey].join(':')).digest('hex');
}
const amountText = (cents) => (Number(cents) / 100).toFixed(2);
const toCents = (v) => { const n = Number(v); return Number.isFinite(n) ? Math.round(n * 100) : NaN; };
function checkoutUrl(invoiceId, lang = 'en') { return config().checkoutBase + '/' + lang + '/payment/invoice-preprocessing/' + encodeURIComponent(invoiceId); }

async function call(method, pathname, body = null, { fetchImpl = globalThis.fetch, timeoutMs = 15000 } = {}) {
  const c = config();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(c.apiBase + pathname, { method, signal: ctrl.signal, headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: 'Bearer ' + c.token }, body: body ? JSON.stringify(body) : undefined });
    const text = await res.text();
    let json = null; try { json = JSON.parse(text); } catch {}
    return { status: res.status, json, text: text.slice(0, 500) };
  } finally { clearTimeout(timer); }
}

// Creates the PayDo invoice for a TokenBlox order. Returns { invoiceId, url } or { error }.
async function createInvoice(order, opts = {}) {
  const c = config();
  if (!configured()) return { error: 'PayDo is not configured.' };
  const amount = amountText(order.totalCents || order.priceCents);
  const back = c.publicUrl + '/wallet/orders/' + order.id;
  const body = {
    publicKey: c.publicKey,
    order: { id: order.id, amount, currency: order.currency || 'USD', description: 'TokenBlox order ' + order.id, items: [] },
    language: 'en',
    resultUrl: back,
    failPath: back + '?msg=' + encodeURIComponent('The payment did not go through.'),
    productUrl: c.publicUrl + '/wallet/buy',
    signature: signature(amount, order.currency || 'USD', order.id, c.secretKey),
    metadata: { orderId: order.id, kind: order.kind }
  };
  let r;
  try { r = await call('POST', '/invoices/create', body, opts); } catch (e) { return { error: 'PayDo did not answer: ' + e.message }; }
  const invoiceId = r.json && r.json.status === 1 && typeof r.json.data === 'string' ? r.json.data : null;
  if (r.status !== 200 || !invoiceId) return { error: 'PayDo refused the invoice (' + r.status + '): ' + String(r.json?.message || r.text).slice(0, 160) };
  return { invoiceId, url: checkoutUrl(invoiceId) };
}
async function getTransaction(txid, opts) {
  const r = await call('GET', '/transactions/' + encodeURIComponent(txid), null, opts);
  return r.status === 200 && r.json?.data ? r.json.data : null;
}
async function getInvoice(invoiceId, opts) {
  const r = await call('GET', '/invoices/' + encodeURIComponent(invoiceId), null, opts);
  return r.status === 200 && r.json?.data ? r.json.data : null;
}
async function createRefund(txid, cents, orderId, opts) {
  const r = await call('POST', '/refunds/create', { transactionIdentifier: txid, refundType: 1, amount: Number(amountText(cents)), metadata: { orderId } }, opts);
  if (r.status === 200 && r.json?.status === 1) return { ok: true, refundId: String(r.json.identifier || '') || null };
  return { error: 'PayDo refused the refund (' + r.status + '): ' + String(r.json?.message || r.text).slice(0, 160), definite: r.status >= 400 && r.status < 500 };
}

// ---------------- IPN (a hint only; see the top of this file) ----------------
function notices(db) {
  const f = require('./financeAdmin').ensure(db);
  if (!Array.isArray(f.providerNotices)) f.providerNotices = [];
  return f.providerNotices;
}
// Records an IPN. Returns { status, message } for the HTTP answer.
function receiveIpn(db, raw, ip) {
  const security = require('./security');
  if (!configured()) return { status: 404, message: 'Unknown provider.' };
  if (!config().ipnIps.includes(String(ip || ''))) {
    security.logEvent(db, { type: 'payment_webhook_refused', severity: 'high', ip: ip || null, detail: 'PayDo notification from an address PayDo does not use (' + String(ip || 'unknown') + ')' });
    return { status: 403, message: 'Refused.' };
  }
  let body; try { body = JSON.parse(String(raw || '')); } catch { return { status: 400, message: 'Bad JSON.' }; }
  const txid = String(body?.transaction?.id || body?.invoice?.txid || '');
  const orderId = String(body?.transaction?.order?.id || '');
  if (!/^[A-Za-z0-9-]{8,80}$/.test(txid) || !/^ord_[a-f0-9]{16}$/.test(orderId)) return { status: 200, message: 'Ignored.' };
  const list = notices(db);
  const state = Number(body?.transaction?.state) || 0;
  if (!list.some((n) => n.provider === 'paydo' && n.txid === txid && n.state === state)) {
    list.push({ id: require('./store').id('pnt'), provider: 'paydo', txid, invoiceId: String(body?.invoice?.id || '').slice(0, 80) || null, orderId, state, receivedAt: new Date().toISOString(), status: 'pending' });
  }
  return { status: 200, message: 'Recorded.' };
}

// Turns PayDo's own (authenticated) transaction record into a TokenBlox provider event, or
// explains why it can't be trusted.
function eventFrom(order, tx) {
  if (!tx || typeof tx !== 'object') return { error: 'no transaction record' };
  if (String(tx.orderId || '') !== order.id) return { error: 'the transaction belongs to another order' };
  const state = Number(tx.state);
  const type = state === 2 ? 'captured' : (state === 3 || state === 5) ? 'failed' : null;
  if (!type) return { wait: true };
  return { event: { provider: 'paydo', eventId: 'paydo:' + tx.identifier + ':' + state, type, orderId: order.id, txnId: String(tx.identifier), amountCents: toCents(tx.amount), currency: String(tx.currency || '').toUpperCase(), feeCents: 0 } };
}

// Background job (server tick). Network calls happen outside the one-at-a-time request queue;
// every change is applied inside it. loadDb/saveDb are the server's.
async function sync(loadDb, saveDb, opts = {}) {
  if (!configured()) return { checked: 0, applied: 0 };
  const security = require('./security');
  const nowMs = opts.nowMs || Date.now();
  const settleMs = config().settleDays * 86400000;
  // 1. What needs asking (inside the queue, so the list is consistent).
  const todo = await security.serialize(async () => {
    const db = loadDb(), f = db.finance || {};
    const orders = (f.orders || []).filter((o) => o.provider === 'paydo');
    const byId = Object.fromEntries(orders.map((o) => [o.id, o]));
    const look = new Map();
    for (const n of notices(db).filter((x) => x.status === 'pending')) if (byId[n.orderId]) look.set(n.txid, n.orderId);
    const invoices = orders.filter((o) => o.status === 'created' && o.providerInvoiceId && nowMs - Date.parse(o.invoiceCreatedAt || o.createdAt) > 60000 && nowMs - Date.parse(o.createdAt) < 3 * 86400000).map((o) => [o.id, o.providerInvoiceId]);
    const settle = orders.filter((o) => o.status === 'captured' && o.providerTxnId && Date.parse(o.history?.find((h) => h.status === 'captured')?.at || o.createdAt) + settleMs <= nowMs).map((o) => [o.id, o.providerTxnId]);
    // A refund left "sending" by a crash becomes "unknown" (never sent again).
    const stuck = require('./payments').markStuckRefunds(db, 'paydo', 'PayDo', nowMs);
    const refunds = orders.filter((o) => o.refundRequest && o.refundRequest.status === 'queued' && o.providerTxnId).map((o) => o.id);
    for (const oid of refunds) { const o = byId[oid]; o.refundRequest.status = 'sending'; o.refundRequest.sentAt = new Date(nowMs).toISOString(); }
    if (refunds.length || stuck) saveDb(db);
    return { look: [...look], invoices, settle, refunds: refunds.map((oid) => [oid, byId[oid].providerTxnId, byId[oid].totalCents || byId[oid].priceCents]) };
  });
  // 2. Ask PayDo.
  const answers = [];
  for (const [oid, invoiceId] of todo.invoices) { try { const i = await getInvoice(invoiceId, opts); if (i?.transactionIdentifier) todo.look.push([String(i.transactionIdentifier), oid]); } catch {} }
  for (const [txid, oid] of todo.look) { try { answers.push({ kind: 'tx', oid, txid, tx: await getTransaction(txid, opts) }); } catch (e) { answers.push({ kind: 'tx', oid, txid, tx: null, err: e.message }); } }
  for (const [oid, txid] of todo.settle) { try { answers.push({ kind: 'settle', oid, txid, tx: await getTransaction(txid, opts) }); } catch {} }
  for (const [oid, txid, cents] of todo.refunds) { let r; try { r = await createRefund(txid, cents, oid, opts); } catch (e) { r = { error: e.message, definite: false }; } answers.push({ kind: 'refund', oid, r }); }
  // 3. Apply what PayDo confirmed.
  return security.serialize(async () => {
    const db = loadDb(), payments = require('./payments');
    let applied = 0;
    const orderOf = (oid) => (db.finance?.orders || []).find((o) => o.id === oid);
    for (const a of answers) {
      const order = orderOf(a.oid);
      if (!order) continue;
      if (a.kind === 'tx') {
        const e = eventFrom(order, a.tx);
        for (const n of notices(db)) if (n.txid === a.txid && n.status === 'pending') { n.status = e.wait ? 'pending' : e.error ? 'refused' : 'checked'; n.checkedAt = new Date().toISOString(); if (e.error) n.reason = e.error; }
        if (e.error) security.logEvent(db, { type: 'payment_event_refused', severity: 'high', detail: 'PayDo transaction ' + a.txid + ' for ' + order.id + ': ' + e.error });
        if (e.event) { const r = payments.applyVerified(db, 'paydo', e.event); if (r.applied) applied++; }
      } else if (a.kind === 'settle') {
        if (Number(a.tx?.state) !== 2 || String(a.tx?.orderId) !== order.id) continue;
        const r = payments.applyVerified(db, 'paydo', { provider: 'paydo', eventId: 'paydo:' + order.providerTxnId + ':settled', type: 'settled', orderId: order.id, txnId: order.providerTxnId, amountCents: toCents(a.tx.amount), currency: String(a.tx.currency || '').toUpperCase(), feeCents: 0 });
        if (r.applied) applied++;
      } else if (a.kind === 'refund') {
        const rr = order.refundRequest;
        if (!rr || rr.status !== 'sending') continue;
        if (a.r.ok) {
          rr.status = 'sent'; rr.refundId = a.r.refundId;
          const r = payments.applyVerified(db, 'paydo', { provider: 'paydo', eventId: 'paydo:refund:' + (a.r.refundId || order.id), type: 'refunded', orderId: order.id, txnId: order.providerTxnId, amountCents: Number(order.totalCents || order.priceCents), currency: order.currency || 'USD', feeCents: 0 });
          if (r.applied) applied++;
        } else {
          // A clear refusal can be retried by the owner; no answer at all must be checked in
          // PayDo's panel first, so it is never sent twice.
          rr.status = a.r.definite ? 'refused' : 'unknown'; rr.error = String(a.r.error || '').slice(0, 200);
          security.logEvent(db, { type: 'finance_refund_problem', severity: 'high', detail: 'PayDo refund for ' + order.id + ': ' + rr.error });
        }
      }
    }
    saveDb(db);
    return { checked: answers.length, applied };
  });
}

module.exports = { DEFAULT_IPN_IPS, STATE, config, configured, signature, checkoutUrl, createInvoice, getTransaction, getInvoice, createRefund, receiveIpn, eventFrom, sync, notices };
