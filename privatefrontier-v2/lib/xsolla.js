// Xsolla Pay Station adapter (Token purchases, paid gift cards, owner deposits).
//
// Built from Xsolla's documentation and Xsolla's official SDK (github.com/xsolla/xsolla-sdk-php:
// WebhookAuthenticator, Message/*). Switched off until these server-side environment variables
// are set (never in the repository, never sent to the browser):
//   XSOLLA_PROJECT_ID      Publisher Account project id (TokenBlox: 317537)
//   XSOLLA_MERCHANT_ID     Company settings → Company → Merchant ID (used for the API login)
//   XSOLLA_API_KEY         Company or Project settings → API keys (shown once when created)
//   XSOLLA_WEBHOOK_SECRET  Project → Webhooks → secret key (signs every webhook)
// Optional:
//   XSOLLA_SANDBOX=1       test payments only (sandbox Pay Station, dry-run webhooks accepted);
//                          refused when NODE_ENV=production
//   XSOLLA_IP_CHECK=1      also require Xsolla's published webhook addresses (needs a correct
//                          client IP, i.e. TRUST_PROXY set up)
//   XSOLLA_API_BASE        default https://api.xsolla.com
// Webhook URL to enter in Publisher Account: <PUBLIC_URL>/api/payments/webhook/xsolla
//
// Trust model. Every webhook must carry "Authorization: Signature <sha1(raw body + secret)>";
// anything else is refused with 400 INVALID_SIGNATURE. A signed payment is applied only when
// the order id (our external_id), the amount and the currency match the order exactly, and a
// test (dry-run) payment is applied only in sandbox mode. Each Xsolla transaction is applied
// once (event id xsolla:<transaction>:<type>), so a resent webhook never credits twice.
// Real money stays off anyway until Admin → Finance's launch checklist is complete.
const crypto = require('crypto');

// Xsolla's webhook addresses (xsolla-sdk-php WebhookAuthenticator).
const XSOLLA_SUBNETS = ['185.30.20.0/24', '185.30.21.0/24', '185.30.22.0/24', '185.30.23.0/24', '34.102.38.178/32', '34.94.43.207/32', '35.236.73.234/32', '34.94.69.44/32', '34.102.22.197/32'];
// Refund reason codes (Xsolla refund webhook, refund_details.code). 2 is a chargeback.
const REFUND_CODES = { 1: 'cancelled by the user or game', 2: 'chargeback', 3: 'integration error', 4: 'anti-fraud rejection', 5: 'test payment', 6: 'expired invoice', 7: 'payment system fraud notice' };

function config() {
  const env = process.env;
  return {
    projectId: String(env.XSOLLA_PROJECT_ID || '').trim(),
    merchantId: String(env.XSOLLA_MERCHANT_ID || '').trim(),
    apiKey: String(env.XSOLLA_API_KEY || ''),
    secret: String(env.XSOLLA_WEBHOOK_SECRET || ''),
    sandbox: env.XSOLLA_SANDBOX === '1' && env.NODE_ENV !== 'production',
    ipCheck: env.XSOLLA_IP_CHECK === '1',
    apiBase: String(env.XSOLLA_API_BASE || 'https://api.xsolla.com').replace(/\/+$/, ''),
    publicUrl: String(env.PUBLIC_URL || env.PRIVATEFRONTIER_URL || '').replace(/\/+$/, '')
  };
}
// Webhooks can be verified as soon as the project and secret are set; checkout also needs the
// merchant id and API key.
function webhooksConfigured() { const c = config(); return /^\d+$/.test(c.projectId) && c.secret.length >= 8; }
function configured() { const c = config(); return webhooksConfigured() && /^\d+$/.test(c.merchantId) && c.apiKey.length >= 8; }
function payStationUrl(token) { return (config().sandbox ? 'https://sandbox-secure.xsolla.com' : 'https://secure.xsolla.com') + '/paystation4/?token=' + encodeURIComponent(token); }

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
async function call(method, pathname, body, { fetchImpl = globalThis.fetch, timeoutMs = 15000 } = {}) {
  const c = config();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(c.apiBase + pathname, { method, signal: ctrl.signal, headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: 'Basic ' + Buffer.from(c.merchantId + ':' + c.apiKey).toString('base64') }, body: body ? JSON.stringify(body) : undefined });
    const text = await res.text();
    let json = null; try { json = JSON.parse(text); } catch {}
    return { status: res.status, json, text: text.slice(0, 400) };
  } finally { clearTimeout(timer); }
}

// Server-side Pay Station token for one TokenBlox order (price decided by TokenBlox, never by
// the browser). Returns { token, url } or { error }.
async function createToken(order, user, opts = {}) {
  const c = config();
  if (!configured()) return { error: 'Xsolla is not configured.' };
  const back = c.publicUrl + '/wallet/orders/' + order.id;
  const body = {
    user: { id: { value: String(user.id) }, name: { value: String(user.username || user.id).slice(0, 60) } },
    settings: { project_id: Number(c.projectId), external_id: order.id, currency: order.currency || 'USD', language: 'en', return_url: back, ...(c.sandbox ? { mode: 'sandbox' } : {}) },
    purchase: { checkout: { amount: Number(order.totalCents || order.priceCents) / 100, currency: order.currency || 'USD' }, description: { value: order.kind === 'giftcard' ? 'TokenBlox gift card' : order.kind === 'capital' ? 'TokenBlox business deposit' : 'TokenBlox Tokens' } },
    custom_parameters: { order_id: order.id, kind: order.kind }
  };
  let r;
  try { r = await call('POST', '/merchant/v2/merchants/' + encodeURIComponent(c.merchantId) + '/token', body, opts); } catch (e) { return { error: 'Xsolla did not answer: ' + e.message }; }
  const token = r.json && typeof r.json.token === 'string' ? r.json.token : null;
  if (r.status < 200 || r.status >= 300 || !token) return { error: 'Xsolla refused the token (' + r.status + '): ' + String(r.json?.message || r.json?.error?.message || r.text).slice(0, 160) };
  return { token, url: payStationUrl(token) };
}
// Owner refund (Xsolla API). The refund itself is applied only when Xsolla's signed refund
// webhook arrives.
async function requestRefund(transactionId, description, opts) {
  const c = config();
  const r = await call('PUT', '/merchant/v2/merchants/' + encodeURIComponent(c.merchantId) + '/reports/transactions/' + encodeURIComponent(transactionId) + '/refund', { description: String(description || 'Refund').slice(0, 200) }, opts);
  if (r.status >= 200 && r.status < 300) return { ok: true };
  return { error: 'Xsolla refused the refund (' + r.status + '): ' + String(r.json?.message || r.json?.error?.message || r.text).slice(0, 160), definite: r.status >= 400 && r.status < 500 };
}

// ---------------- webhooks ----------------
const reply = (status, code = null, message = '') => ({ status, body: code ? { error: { code, message } } : null });
const toCents = (v) => { const n = Number(v); return Number.isFinite(n) ? Math.round(n * 100) : NaN; };
function amountOf(body) {
  // What TokenBlox asked for: purchase.checkout (fallback purchase.total). Xsolla's own fees
  // and taxes are outside this amount.
  const a = body?.purchase?.checkout || body?.purchase?.total || {};
  return { cents: toCents(a.amount), currency: String(a.currency || '').toUpperCase() };
}

// Handles one webhook. Returns { status, body } for the HTTP answer: 204 when handled (or
// already handled), 400 with Xsolla's error format otherwise.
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
  if (String(body?.settings?.project_id ?? c.projectId) !== c.projectId) return reply(400, 'INVALID_PARAMETER', 'Wrong project.');
  const type = String(body.notification_type || '');

  // Xsolla asks whether the user exists before a payment.
  if (type === 'user_validation') {
    const uid = String(body?.user?.id || '');
    const u = (db.users || []).find((x) => x.id === uid);
    return u && !u.bannedAt ? reply(204) : reply(400, 'INVALID_USER', 'Unknown user.');
  }

  const tx = body.transaction || {};
  const txnId = String(tx.id ?? '');
  const orderId = String(tx.external_id ?? body?.custom_parameters?.order_id ?? '');
  const order = (db.finance?.orders || []).find((o) => o.id === orderId && o.provider === 'xsolla');
  const dryRun = Number(tx.dry_run) === 1 || tx.dry_run === true;
  const known = ['payment', 'refund', 'partial_refund', 'afs_reject', 'dispute'];
  if (!known.includes(type)) return reply(204); // other notification types are not used by TokenBlox
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(txnId)) return reply(400, 'INVALID_PARAMETER', 'Missing transaction id.');
  if (!order) {
    security.logEvent(db, { type: 'payment_event_refused', severity: 'high', detail: 'Xsolla ' + type + ' for transaction ' + txnId + ': no TokenBlox order ' + orderId.slice(0, 40) });
    return reply(400, 'INVALID_PARAMETER', 'Unknown order.');
  }
  // A test payment must never become real Tokens on a live site.
  if (dryRun && !c.sandbox) {
    security.logEvent(db, { type: 'payment_event_refused', severity: 'high', detail: 'Xsolla test (dry-run) ' + type + ' for ' + order.id + ' refused: sandbox is off' });
    return reply(400, 'INVALID_PARAMETER', 'Test payments are not accepted here.');
  }
  if (!dryRun && c.sandbox) return reply(400, 'INVALID_PARAMETER', 'This server only accepts test payments.');

  const amt = amountOf(body);
  const base = { provider: 'xsolla', orderId: order.id, txnId, currency: amt.currency || order.currency || 'USD', amountCents: Number.isFinite(amt.cents) ? amt.cents : NaN, feeCents: 0 };
  let ev = null;
  if (type === 'payment') ev = { ...base, eventId: 'xsolla:' + txnId + ':payment', type: 'captured' };
  else if (type === 'refund') {
    const code = Number(body?.refund_details?.code);
    ev = { ...base, eventId: 'xsolla:' + txnId + ':refund', type: code === 2 ? 'chargeback' : 'refunded', amountCents: Number(order.totalCents || order.priceCents), currency: order.currency || 'USD' };
    order.refundReason = REFUND_CODES[code] || ('code ' + (Number.isFinite(code) ? code : '?'));
  } else if (type === 'afs_reject') {
    if (order.status !== 'created') return flagForOwner(db, order, txnId, 'Xsolla anti-fraud rejected a transaction for an order that is already ' + order.status);
    ev = { ...base, eventId: 'xsolla:' + txnId + ':afs_reject', type: 'failed' };
  } else if (type === 'partial_refund') {
    // TokenBlox sells whole packages; a partial refund is put on hold for the owner.
    return flagForOwner(db, order, txnId, 'Xsolla sent a partial refund; the order needs the owner review');
  } else if (type === 'dispute') {
    const status = String(body?.dispute?.status || body?.action || '').toLowerCase();
    if (/won/.test(status)) ev = { ...base, eventId: 'xsolla:' + txnId + ':dispute_won', type: 'dispute_won' };
    else if (/lost|closed/.test(status)) return reply(204); // a lost dispute arrives as a refund with code 2
    else ev = { ...base, eventId: 'xsolla:' + txnId + ':dispute:' + (status || 'opened').slice(0, 20), type: 'dispute_opened' };
  }
  const r = payments.applyVerified(db, 'xsolla', ev, nowMs);
  if (r.duplicate || r.applied) return reply(204);
  return reply(400, 'INVALID_PARAMETER', String(r.error || 'Refused.').slice(0, 120));
}
function flagForOwner(db, order, txnId, why) {
  const payments = require('./payments');
  payments.hold(db, order.userId, why + ' (' + order.id + ')', order.id);
  require('./security').logEvent(db, { type: 'finance_payment_review', severity: 'high', userId: order.userId, detail: why + ' (' + order.id + ', transaction ' + txnId + ')' });
  return reply(204);
}

// Owner refunds: queued in Admin → Finance, sent here once (outside the request queue). A lost
// answer becomes "unknown" and is never resent; the refund webhook applies the refund.
async function sync(loadDb, saveDb, opts = {}) {
  if (!configured()) return { sent: 0 };
  const security = require('./security');
  const todo = await security.serialize(async () => {
    const db = loadDb();
    const list = (db.finance?.orders || []).filter((o) => o.provider === 'xsolla' && o.refundRequest?.status === 'queued' && o.providerTxnId);
    for (const o of list) { o.refundRequest.status = 'sending'; o.refundRequest.sentAt = new Date().toISOString(); }
    if (list.length) saveDb(db);
    return list.map((o) => [o.id, o.providerTxnId, o.refundRequest.reason]);
  });
  const answers = [];
  for (const [oid, txid, reason] of todo) { let r; try { r = await requestRefund(txid, reason, opts); } catch (e) { r = { error: e.message, definite: false }; } answers.push([oid, r]); }
  if (!answers.length) return { sent: 0 };
  return security.serialize(async () => {
    const db = loadDb();
    for (const [oid, r] of answers) {
      const o = (db.finance?.orders || []).find((x) => x.id === oid);
      if (!o?.refundRequest || o.refundRequest.status !== 'sending') continue;
      if (r.ok) o.refundRequest.status = 'sent';
      else { o.refundRequest.status = r.definite ? 'refused' : 'unknown'; o.refundRequest.error = String(r.error || '').slice(0, 200); security.logEvent(db, { type: 'finance_refund_problem', severity: 'high', detail: 'Xsolla refund for ' + oid + ': ' + o.refundRequest.error }); }
    }
    saveDb(db);
    return { sent: answers.filter(([, r]) => r.ok).length };
  });
}

// Xsolla pays merchants out on its own schedule, so a captured payment counts as clearing money
// until the owner confirms an Xsolla payout report that covers it.
function markSettled(db, owner, { beforeIso, payoutRef, feePercent = 0 }) {
  if (!require('./roles').isOwner(owner)) return { error: 'Only the owner can confirm Xsolla payouts.' };
  const ref = String(payoutRef || '').trim().slice(0, 120);
  // A plain date (from the form) covers that whole day, up to now.
  let before = Date.parse(String(beforeIso || ''));
  if (/^\d{4}-\d{2}-\d{2}$/.test(String(beforeIso || '')) && Number.isFinite(before)) before = Math.min(before + 86400000 - 1, Date.now());
  if (ref.length < 3) return { error: 'Enter the Xsolla payout report reference.' };
  if (!Number.isFinite(before) || before > Date.now()) return { error: 'Choose a date that is not in the future.' };
  // Xsolla's commission (from the contract or the payout report) is a TokenBlox cost; the Token
  // backing players are owed never changes.
  const pct = Number(feePercent);
  if (!Number.isFinite(pct) || pct < 0 || pct > 30) return { error: 'The Xsolla fee is 0 to 30 percent.' };
  const payments = require('./payments');
  let n = 0;
  for (const o of (db.finance?.orders || []).filter((x) => x.provider === 'xsolla' && x.status === 'captured' && x.providerTxnId)) {
    const at = Date.parse(o.history?.find((h) => h.status === 'captured')?.at || o.createdAt);
    if (at > before) continue;
    const r = payments.applyVerified(db, 'xsolla', { provider: 'xsolla', eventId: 'xsolla:' + o.providerTxnId + ':settled', type: 'settled', orderId: o.id, txnId: o.providerTxnId, amountCents: Number(o.totalCents || o.priceCents), currency: o.currency || 'USD', feeCents: Math.round(Number(o.totalCents || o.priceCents) * pct / 100) });
    if (r.applied) n++;
  }
  payments.clearDue(db);
  require('./store').audit(db, { actorUserId: owner.id, action: 'xsolla_payout_confirmed', targetType: 'provider', targetId: 'xsolla', after: { before: new Date(before).toISOString(), payoutRef: ref, orders: n, feePercent: pct } });
  return { settled: n };
}

module.exports = { XSOLLA_SUBNETS, REFUND_CODES, config, configured, webhooksConfigured, payStationUrl, signatureOf, verifySignature, fromXsolla, createToken, requestRefund, handleWebhook, sync, markSettled };
