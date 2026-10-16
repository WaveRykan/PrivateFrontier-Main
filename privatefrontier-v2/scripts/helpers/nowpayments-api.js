'use strict';
// Test stand-in for NOWPayments (api.nowpayments.io): invoices, payments as its API reports them,
// minimum amounts, and signed notifications (IPN). Used by scripts/launch-smoke.js and
// scripts/nowpayments-smoke.js; never by the site. No network: fetchImpl answers in memory, and
// `answer` can back a local HTTP server.
const crypto = require('crypto');

// NOWPayments' signature, as its documentation shows for Node: HMAC-SHA512 of JSON.stringify of
// the body with its keys sorted.
function sortObject(obj) { return Object.keys(obj).sort().reduce((r, k) => { r[k] = obj[k] && typeof obj[k] === 'object' ? sortObject(obj[k]) : obj[k]; return r; }, {}); }
const sigOf = (body, secret) => crypto.createHmac('sha512', secret).update(JSON.stringify(sortObject(body))).digest('hex');
const notification = (rec, secret) => { const raw = JSON.stringify(rec); return { raw, headers: { 'x-nowpayments-sig': sigOf(JSON.parse(raw), secret), 'content-type': 'application/json' } }; };
// Stand-in for api.nowpayments.io (fetchImpl for Part A; the same logic serves HTTP in Part B).
// USDT is 1:1 with the dollar here, BTC is 0.000016 per dollar.
function npApi({ apiKey }) {
  const invoices = new Map(), pays = new Map(), min = { btc: 1, usdterc20: 1 };
  let n = 0, m = 0;
  const answer = (method, u, body, headers) => {
    if (headers['x-api-key'] !== apiKey) return [403, { statusCode: 403, code: 'INVALID_API_KEY', message: 'Invalid api key' }];
    if (method === 'POST' && u.pathname.endsWith('/invoice')) {
      const id = String(4500000000 + ++n);
      invoices.set(id, { ...body, id });
      return [200, { id, token_id: 'tok' + id, order_id: body.order_id, order_description: body.order_description, price_amount: String(body.price_amount), price_currency: body.price_currency, pay_currency: body.pay_currency, ipn_callback_url: body.ipn_callback_url, invoice_url: 'https://nowpayments.io/payment/?iid=' + id, success_url: body.success_url, cancel_url: body.cancel_url, created_at: new Date().toISOString(), updated_at: new Date().toISOString() }];
    }
    const pm = u.pathname.match(/\/payment\/(\d+)$/);
    if (method === 'GET' && pm) return pays.has(pm[1]) ? [200, pays.get(pm[1])] : [404, { statusCode: 404, message: 'Payment not found' }];
    if (method === 'GET' && u.pathname.endsWith('/min-amount')) { const c = u.searchParams.get('currency_from'); return [200, { currency_from: c, currency_to: u.searchParams.get('currency_to'), min_amount: 0.0001, fiat_equivalent: min[c] }]; }
    return [404, { message: 'Not found' }];
  };
  // A payment for the order's invoice as NOWPayments would report it.
  const pay = (order, { status = 'finished', paid = null, fee = null, parent = null, coinCode = null, price = null, invoiceId = null } = {}) => {
    const code = coinCode || order.nowpayments.payCurrency, usd = order.totalCents / 100;
    const due = code === 'btc' ? (usd * 0.000016).toFixed(8) : usd.toFixed(2);
    const got = paid === null ? due : paid;
    const kept = fee === null ? (code === 'btc' ? '0.00000160' : '0.10') : fee;
    const out = Math.max(0, Number(got) - Number(kept));
    const id = String(6000000000 + ++m), at = new Date().toISOString();
    const rec = { payment_id: Number(id), invoice_id: Number(invoiceId || order.nowpayments.invoiceId), parent_payment_id: parent ? Number(parent) : null, payment_status: status, pay_address: code === 'btc' ? 'bc1qpayinaddress' : '0x' + '33'.repeat(20), payin_extra_id: null, price_amount: Number(price || usd.toFixed(2)), price_currency: 'usd', pay_amount: Number(due), actually_paid: Number(got), actually_paid_at_fiat: 0, pay_currency: code, order_id: order.id, order_description: 'TokenBlox order', purchase_id: String(7000000000 + m), outcome_amount: Number(out.toFixed(code === 'btc' ? 8 : 6)), outcome_currency: code, payout_hash: status === 'finished' ? (code === 'btc' ? crypto.randomBytes(32).toString('hex') : '0x' + crypto.randomBytes(32).toString('hex')) : null, payin_hash: crypto.randomBytes(32).toString('hex'), created_at: at, updated_at: at, type: 'crypto2crypto' };
    pays.set(id, rec);
    return rec;
  };
  const fetchImpl = async (url, opts = {}) => { const [status, body] = answer(opts.method || 'GET', new URL(url), opts.body ? JSON.parse(opts.body) : null, opts.headers || {}); return { status, text: async () => JSON.stringify(body) }; };
  return { invoices, pays, min, answer, pay, fetchImpl };
}

module.exports = { sortObject, sigOf, notification, npApi };
