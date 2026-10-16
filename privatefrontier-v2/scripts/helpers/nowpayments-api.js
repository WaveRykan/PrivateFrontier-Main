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
// Stand-in for api.nowpayments.io (fetchImpl in memory; `answer` can back a local HTTP server).
// It behaves like "fee paid by user" at a fixed rate: the buyer is asked for the price in the coin
// plus NOWPayments' service fee (1.5%) plus a network fee (BTC 500 sats, USDT ERC-20 1 USDT, SOL
// 5000 lamports, USDC / USDT on Solana 0.01), and
// the price itself is forwarded to TokenBlox's wallet (less `shortfall`, to test a payment that
// arrives short). Rates: 1 USDT = 1 USDC = $1, 1 BTC = $62,500 (0.000016 BTC per dollar), 1 SOL =
// $125 (0.008 SOL per dollar). Amounts are worked out in whole coin units (satoshis, lamports,
// token millionths), so nothing is rounded twice.
const COIN = {
  btc: { places: 8, perCent: 16n, network: 500n },
  usdterc20: { places: 6, perCent: 10000n, network: 1000000n },
  sol: { places: 9, perCent: 80000n, network: 5000n },
  usdcsol: { places: 6, perCent: 10000n, network: 10000n },
  usdtsol: { places: 6, perCent: 10000n, network: 10000n }
};
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function base58(bytes) {
  let n = BigInt('0x' + (Buffer.from(bytes).toString('hex') || '0')), out = '';
  while (n > 0n) { out = B58[Number(n % 58n)] + out; n /= 58n; }
  for (const b of bytes) { if (b) break; out = '1' + out; }
  return out;
}
// A random Solana transaction signature (base58 of 64 bytes).
const solSignature = () => { let s; do { s = base58(crypto.randomBytes(64)); } while (s.length < 64); return s; };
const SOL_CODES = ['sol', 'usdcsol', 'usdtsol'];
const payoutHashFor = (code) => (code === 'btc' ? crypto.randomBytes(32).toString('hex') : SOL_CODES.includes(code) ? solSignature() : '0x' + crypto.randomBytes(32).toString('hex'));
const text = (u, places) => { const s = u.toString().padStart(places + 1, '0'); return s.slice(0, -places) + '.' + s.slice(-places); };
const toUnits = (v, places) => { const [i, f = ''] = String(v).split('.'); return BigInt(i + (f + '0'.repeat(places)).slice(0, places)); };
// What NOWPayments asks for a USD amount in a coin: { base (the price), service, network, due }.
// `perCent` overrides the coin's rate (a price move: fewer units per cent when the coin rises).
function quote(cents, code, perCent = null) {
  const c = COIN[code], base = BigInt(cents) * BigInt(perCent ?? c.perCent), service = (base * 15n + 999n) / 1000n;
  return { base, service, network: c.network, due: base + service + c.network, places: c.places };
}
// The invoice answer follows NOWPayments' documented example, which does not repeat is_fixed_rate
// or is_fee_paid_by_user; `echo` adds them (some answers carry them).
function npApi({ apiKey, echo = false }) {
  // rate[code]: the coin's current rate in units per cent (unset: the fixed rates above). A payment
  // keeps the rate it was created at (fixed rate), as NOWPayments' does.
  // refuse[code]: NOWPayments' minimum in USD; an invoice under it is refused (AMOUNT_MINIMAL_ERROR).
  const invoices = new Map(), pays = new Map(), min = { btc: 1, usdterc20: 1, sol: 1, usdcsol: 1, usdtsol: 1 }, rate = {}, refuse = {};
  let n = 0, m = 0;
  const answer = (method, u, body, headers) => {
    if (headers['x-api-key'] !== apiKey) return [403, { statusCode: 403, code: 'INVALID_API_KEY', message: 'Invalid api key' }];
    if (method === 'POST' && u.pathname.endsWith('/invoice')) {
      if (refuse[body.pay_currency] && Number(body.price_amount) < refuse[body.pay_currency]) return [400, { status: false, statusCode: 400, code: 'AMOUNT_MINIMAL_ERROR', message: 'Crypto amount 0.00005 is less than minimal' }];
      const id = String(4500000000 + ++n);
      invoices.set(id, { ...body, id });
      return [200, { id, token_id: 'tok' + id, order_id: body.order_id, order_description: body.order_description, price_amount: String(body.price_amount), price_currency: body.price_currency, pay_currency: body.pay_currency, ipn_callback_url: body.ipn_callback_url, invoice_url: 'https://nowpayments.io/payment/?iid=' + id, success_url: body.success_url, cancel_url: body.cancel_url, partially_paid_url: body.partially_paid_url, ...(echo ? { is_fixed_rate: Boolean(body.is_fixed_rate || body.is_fee_paid_by_user), is_fee_paid_by_user: Boolean(body.is_fee_paid_by_user) } : {}), created_at: new Date().toISOString(), updated_at: new Date().toISOString() }];
    }
    const pm = u.pathname.match(/\/payment\/(\d+)$/);
    if (method === 'GET' && pm) return pays.has(pm[1]) ? [200, pays.get(pm[1])] : [404, { statusCode: 404, message: 'Payment not found' }];
    if (method === 'GET' && u.pathname.endsWith('/min-amount')) { const c = u.searchParams.get('currency_from'); return [200, { currency_from: c, currency_to: u.searchParams.get('currency_to'), min_amount: 0.0001, fiat_equivalent: min[c] }]; }
    // The price in a coin without any fee (NOWPayments: "excluding the applicable fees").
    if (method === 'GET' && u.pathname.endsWith('/estimate')) {
      const code = u.searchParams.get('currency_to'), cents = Math.round(Number(u.searchParams.get('amount')) * 100);
      if (!COIN[code] || u.searchParams.get('currency_from') !== 'usd' || !(cents > 0)) return [400, { message: 'bad estimate request' }];
      const q = quote(cents, code, rate[code]);
      return [200, { currency_from: 'usd', amount_from: Number(u.searchParams.get('amount')), currency_to: code, estimated_amount: Number(text(q.base, q.places)) }];
    }
    return [404, { message: 'Not found' }];
  };
  // A payment for the order's invoice as NOWPayments would report it. `paid` is what arrived (by
  // default the full total asked); `shortfall` is coin NOWPayments did not forward of the price.
  const pay = (order, { status = 'finished', paid = null, shortfall = '0', parent = null, coinCode = null, price = null, invoiceId = null } = {}) => {
    const code = coinCode || order.nowpayments.payCurrency, q = quote(order.totalCents, code, rate[code]);
    const got = paid === null ? q.due : toUnits(paid, q.places);
    const kept = q.service + q.network;
    let out = got >= q.due ? q.base + (got - q.due) : got > kept ? got - kept : 0n;
    out -= toUnits(shortfall, q.places);
    if (out < 0n) out = 0n;
    const id = String(6000000000 + ++m), at = new Date().toISOString();
    const rec = { payment_id: Number(id), invoice_id: Number(invoiceId || order.nowpayments.invoiceId), parent_payment_id: parent ? Number(parent) : null, payment_status: status, pay_address: code === 'btc' ? 'bc1qpayinaddress' : SOL_CODES.includes(code) ? base58(crypto.randomBytes(32)) : '0x' + '33'.repeat(20), payin_extra_id: null, price_amount: Number(price || (order.totalCents / 100).toFixed(2)), price_currency: 'usd', pay_amount: Number(text(q.due, q.places)), actually_paid: Number(text(got, q.places)), actually_paid_at_fiat: 0, pay_currency: code, order_id: order.id, order_description: 'TokenBlox order', purchase_id: String(7000000000 + m), outcome_amount: Number(text(out, q.places)), outcome_currency: code, payout_hash: status === 'finished' ? payoutHashFor(code) : null, payin_hash: crypto.randomBytes(32).toString('hex'), created_at: at, updated_at: at, type: 'crypto2crypto' };
    pays.set(id, rec);
    return rec;
  };
  const fetchImpl = async (url, opts = {}) => { const [status, body] = answer(opts.method || 'GET', new URL(url), opts.body ? JSON.parse(opts.body) : null, opts.headers || {}); return { status, text: async () => JSON.stringify(body) }; };
  return { invoices, pays, min, rate, refuse, answer, pay, fetchImpl };
}
// The amounts of quote() as decimal text, for tests: { price, service, network, total }.
function quoteText(cents, code) { const q = quote(cents, code); return { price: text(q.base, q.places), service: text(q.service, q.places), network: text(q.network, q.places), total: text(q.due, q.places) }; }

module.exports = { sortObject, sigOf, notification, npApi, quoteText, quote, base58, solSignature };
